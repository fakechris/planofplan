import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  ZSTD_INLINE_MAX_BYTES,
  ZstdError,
  readZstdLines,
  removeSpillDirectory,
  zstdBinary,
  zstdDecompressedSize,
  zstdPrefix,
} from '../src/zstd-stream.ts';

afterAll(removeSpillDirectory);

const hasZstd = spawnSync(zstdBinary(), ['--version']).status === 0;
const zst = (text: string): Buffer => zstdCompressSync(Buffer.from(text, 'utf8')) as Buffer;

function tempFile(name: string, bytes: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'planofplan-zstd-test-'));
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

/** 一份正文:普通行、空行、多字节字符、末尾不带换行的残行。 */
const SMALL_TEXT = [
  '{"type":"session_meta","payload":{"id":"a"}}',
  '',
  '{"text":"先补测试,再继续别的工作。日本語も OK,emoji 🧪 也在"}',
  '{"text":"tail without newline"}',
].join('\n');

function paddingText(targetBytes: number): string {
  const line = `{"type":"padding","payload":{"text":"${'压缩日志的读取测试'.repeat(2_000)}"}}\n`;
  const lines = Math.ceil(targetBytes / Buffer.byteLength(line, 'utf8')) + 1;
  return line.repeat(lines);
}

describe('zstd-stream: 压缩日志的有界同步读取 (INV-1334 / INV-4000)', () => {
  test('帧头里的解压后大小:各档字段宽度都读得对(含 256 上下的 1 / 2 字节档),非 zstd 返回 null', () => {
    for (const size of [10, 255, 256, 257, 1_000, 300_000, ZSTD_INLINE_MAX_BYTES, ZSTD_INLINE_MAX_BYTES + 1]) {
      const file = tempFile('sized.jsonl.zst', zst('x'.repeat(size)));
      try {
        expect(zstdDecompressedSize(file)).toBe(size);
      } finally {
        rmSync(join(file, '..'), { recursive: true, force: true });
      }
    }
    const plain = tempFile('plain.jsonl', Buffer.from('{"a":1}\n', 'utf8'));
    try {
      expect(zstdDecompressedSize(plain)).toBeNull();
    } finally {
      rmSync(join(plain, '..'), { recursive: true, force: true });
    }
  });

  test('小文件走进程内解压:逐行与原文一致,残行与空行都交出', () => {
    const file = tempFile('small.jsonl.zst', zst(SMALL_TEXT));
    try {
      expect(zstdDecompressedSize(file)).toBeLessThanOrEqual(ZSTD_INLINE_MAX_BYTES);
      const lines: string[] = [];
      const bytes = readZstdLines(file, (line) => { lines.push(line); });
      expect(lines).toEqual(SMALL_TEXT.split('\n'));
      expect(bytes).toBe(Buffer.byteLength(SMALL_TEXT, 'utf8'));
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('超过 8MB 的文件解到临时文件再分块读:行数、内容、字节数一致,读完不留临时文件', () => {
    const text = `${SMALL_TEXT}\n${paddingText(ZSTD_INLINE_MAX_BYTES + 1024 * 1024)}${'{"text":"last"}'}`;
    const expected = text.split('\n');
    const file = tempFile('big.jsonl.zst', zst(text));
    const before = spillDirectories();
    try {
      expect(zstdDecompressedSize(file)).toBeGreaterThan(ZSTD_INLINE_MAX_BYTES);
      let count = 0;
      let first = '';
      let last = '';
      let cjkSeen = false;
      const bytes = readZstdLines(file, (line) => {
        if (count === 0) first = line;
        last = line;
        if (line.includes('压缩日志的读取测试')) cjkSeen = true;
        count += 1;
      });
      expect(count).toBe(expected.length);
      expect(first).toBe(expected[0]);
      expect(last).toBe('{"text":"last"}');
      expect(cjkSeen).toBe(true);
      expect(bytes).toBe(Buffer.byteLength(text, 'utf8'));
      for (const dir of spillDirectories().filter((d) => !before.includes(d))) {
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true });
    }
  });

  test('损坏的压缩文件抛 ZstdError,不再当成空文件', () => {
    const whole = zst(SMALL_TEXT);
    const file = tempFile('corrupt.jsonl.zst', whole.subarray(0, Math.floor(whole.length / 2) + 4));
    try {
      expect(() => readZstdLines(file, () => {})).toThrow(ZstdError);
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true });
    }
  });

  test('多帧文件大小未知:不信任第一帧的帧头', () => {
    const frames = Buffer.concat([zst('{"a":1}\n'), zst('{"b":2}\n')]);
    const file = tempFile('frames.jsonl.zst', frames);
    try {
      const lines: string[] = [];
      readZstdLines(file, (line) => { lines.push(line); });
      expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('头部读取与"整串解压后按字符截断"逐字符相同,多字节字符不截半个', () => {
    const text = `${SMALL_TEXT}\n${paddingText(600_000)}`;
    const whole = zst(text);
    const file = tempFile('head.jsonl.zst', whole);
    try {
      for (const maxChars of [10, 77, 5_000, 262_144]) {
        expect(zstdPrefix(file, maxChars)).toBe(text.slice(0, maxChars));
      }
      expect(zstdPrefix(file, text.length * 2)).toBe(text);
    } finally {
      rmSync(join(file, '..'), { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('头部读取:损坏的文件返回空串(zstd 出错时不刷新 stdout,解出的前缀不作数)', () => {
    const whole = zst(`${SMALL_TEXT}\n${paddingText(400_000)}`);
    const corrupt = tempFile('corrupt-head.jsonl.zst', whole.subarray(0, 12));
    try {
      expect(zstdPrefix(corrupt, 1024)).toBe('');
    } finally {
      rmSync(join(corrupt, '..'), { recursive: true, force: true });
    }
  });
});

function spillDirectories(): string[] {
  const base = tmpdir();
  return readdirSync(base)
    .filter((name) => name.startsWith('planofplan-zstd-'))
    .map((name) => join(base, name));
}
