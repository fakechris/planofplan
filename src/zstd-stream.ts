/**
 * zstd 压缩日志的同步读取(INV-1334 / INV-4000)。
 *
 * 此前 sessions.ts / session-origin.ts / session-repos.ts 各自整串
 * `execFileSync(zstd -dc, { maxBuffer: 8 MB })`,超限与失败一律 catch 成空串:
 * 解压后超过 8 MB 的 codex rollout 一条消息都不入索引,水位却记成已解析。
 *
 * - zstdPrefix:头部。`zstd -dc | head -c N`,输出天然有界,大文件也只解到头部。
 * - readZstdLines:正文,逐行回调,内存只占一个读缓冲。帧头写明解压后不超过
 *   ZSTD_INLINE_MAX_BYTES 的走 Bun 自带的进程内解压(不起子进程);更大的、
 *   或大小未知的,解到 0600 临时文件再分块读。不走管道:Bun 不暴露子进程的
 *   管道 fd,自建 FIFO 每次填充要等约 2ms(337MB 实测 11s,临时文件 0.4s)。
 *
 * 解压失败抛 ZstdError:调用方回滚、不写水位,下一轮重试。
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { forEachJsonlLine } from './jsonl-stream.ts';
import { wholeMtimeMs } from './mtime.ts';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** 帧头大小不超过它就留在进程内解压;更大的解到临时文件。 */
export const ZSTD_INLINE_MAX_BYTES = 8 * 1024 * 1024;
/** 压缩体积明显大于解压后大小,说明文件里不止头部描述的那一帧。 */
const INLINE_COMPRESSED_SLACK_BYTES = 64 * 1024;
const SPILL_PREFIX = 'planofplan-zstd-';
const STALE_SPILL_MS = 24 * 3600 * 1000;

export function zstdBinary(): string {
  return process.env.ZSTD_PATH?.trim()
    || (existsSync('/opt/homebrew/bin/zstd') ? '/opt/homebrew/bin/zstd' : 'zstd');
}

export class ZstdError extends Error {
  constructor(path: string, detail: string) {
    super(`zstd: ${detail} (${path})`);
    this.name = 'ZstdError';
  }
}

/**
 * 帧头里写明的解压后大小(Frame_Content_Size)。只描述第一帧,所以只对
 * 单帧文件有意义;字段缺失、帧头不完整或不是 zstd 时返回 null。
 */
export function zstdDecompressedSize(path: string): number | null {
  let head: Buffer;
  try {
    const fd = openSync(path, 'r');
    try {
      // magic(4) + 描述字节(1) + 窗口(0–1) + 字典 id(0–4) + 内容大小(0–8)
      head = Buffer.allocUnsafe(18);
      let total = 0;
      while (total < head.length) {
        const n = readSync(fd, head, total, head.length - total, null);
        if (n <= 0) break;
        total += n;
      }
      head = head.subarray(0, total);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  if (head.length < 5 || !head.subarray(0, 4).equals(ZSTD_MAGIC)) return null;
  const descriptor = head[4];
  const singleSegment = Boolean(descriptor & 0x20);
  const sizeField = descriptor >> 6;
  const dictIdBytes = [0, 1, 2, 4][descriptor & 3] ?? 0;
  // 单段帧必带内容大小:字段宽度 1 / 2 / 4 / 8;非单段 0 / 2 / 4 / 8
  const fieldBytes = (singleSegment ? [1, 2, 4, 8] : [0, 2, 4, 8])[sizeField] ?? 0;
  if (fieldBytes === 0) return null;
  const start = 5 + (singleSegment ? 0 : 1) + dictIdBytes;
  if (head.length < start + fieldBytes) return null;
  const value = head.readUIntLE(start, fieldBytes);
  // 2 字节的字段按规范存 value − 256(覆盖 256–65,791)
  return fieldBytes === 2 ? value + 256 : value;
}

/**
 * 文件开头至多 maxBytes 个字符(UTF-16 码元),与"整串解压后 slice(0, maxBytes)"
 * 逐字符相同:一个码元最多 3 字节,所以按 3 倍字节取再按字符截断。
 * 解压失败返回空串;失败前已解出的部分照样返回。
 */
export function zstdPrefix(path: string, maxBytes: number): string {
  const byteLimit = maxBytes * 3;
  const result = spawnSync('sh', ['-c', '"$1" -dc -- "$2" | head -c "$3"', 'sh', zstdBinary(), path, String(byteLimit)], {
    encoding: 'utf8',
    maxBuffer: byteLimit + 64 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error != null) return '';
  return result.stdout.slice(0, maxBytes);
}

/**
 * 逐行读出压缩文件的正文(只以 \n 分行,末尾残行也交出,由调用方取舍)。
 * 返回解压后的字节数。解压失败抛 ZstdError。
 */
export function readZstdLines(path: string, visit: (line: string) => void): number {
  const inline = inlinePayload(path);
  if (inline) {
    forEachBufferLine(inline, visit);
    return inline.length;
  }
  return readZstdLinesSpilled(path, visit);
}

function inlinePayload(path: string): Buffer | null {
  const expected = zstdDecompressedSize(path);
  if (expected == null || expected > ZSTD_INLINE_MAX_BYTES) return null;
  let compressed: Buffer;
  try {
    if (statSync(path).size > ZSTD_INLINE_MAX_BYTES + INLINE_COMPRESSED_SLACK_BYTES) return null;
    compressed = readFileSync(path);
  } catch {
    return null;
  }
  // 帧头只描述第一帧:文件里还有别的帧时总大小未知,交给临时文件那条路
  if (compressed.indexOf(ZSTD_MAGIC, ZSTD_MAGIC.length) !== -1) return null;
  try {
    const output = zstdDecompressSync(compressed) as Buffer;
    if (output.length !== expected) {
      throw new Error(`frame declares ${expected} bytes, got ${output.length}`);
    }
    return output;
  } catch (error) {
    throw new ZstdError(path, error instanceof Error ? error.message : String(error));
  }
}

function forEachBufferLine(buffer: Buffer, visit: (line: string) => void): void {
  let start = 0;
  for (;;) {
    const newline = buffer.indexOf(10, start);
    if (newline < 0) {
      if (start < buffer.length) visit(buffer.subarray(start).toString('utf8'));
      return;
    }
    visit(buffer.subarray(start, newline).toString('utf8'));
    start = newline + 1;
  }
}

let spillDirectory: string | null = null;
let spillSequence = 0;

/** 临时文件只活在读的过程中;进程被杀时留下的目录,下一次创建时顺手清掉。 */
function spillPath(): string {
  if (!spillDirectory) {
    const base = tmpdir();
    removeStaleSpillDirectories(base);
    spillDirectory = mkdtempSync(join(base, SPILL_PREFIX));
    process.on('exit', removeSpillDirectory);
  }
  spillSequence += 1;
  return join(spillDirectory, `${spillSequence}.jsonl`);
}

/** 进程退出时自动调用;bun test 的运行器结束进程不走 exit 钩子,测试里显式调用。 */
export function removeSpillDirectory(): void {
  const dir = spillDirectory;
  spillDirectory = null;
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function removeStaleSpillDirectories(base: string): void {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_SPILL_MS;
  for (const name of names) {
    if (!name.startsWith(SPILL_PREFIX)) continue;
    const dir = join(base, name);
    try {
      if (wholeMtimeMs(statSync(dir)) < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* someone else's or already gone */
    }
  }
}

function readZstdLinesSpilled(path: string, visit: (line: string) => void): number {
  const target = spillPath();
  const fd = openSync(target, 'w', 0o600);
  let status: number | null = null;
  let detail = '';
  try {
    const result = spawnSync(zstdBinary(), ['-dc', '--', path], { stdio: ['ignore', fd, 'pipe'] });
    status = result.status;
    if (status !== 0) {
      const stderr = (result.stderr as Buffer | undefined)?.toString('utf8') ?? '';
      detail = (stderr.split('\n').find((line) => line.trim()) ?? '') || result.error?.message || '';
    }
  } finally {
    closeSync(fd);
  }
  if (status !== 0) {
    rmSync(target, { force: true });
    throw new ZstdError(path, detail || `exit ${status ?? 'unknown'}`);
  }
  try {
    // 末尾残行也交出:与改动前 raw.split('\n') 的最后一个元素一致
    return forEachJsonlLine(target, 0, visit, true);
  } finally {
    rmSync(target, { force: true });
  }
}
