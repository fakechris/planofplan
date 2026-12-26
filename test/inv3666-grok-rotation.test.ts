import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { collectUsageReport, scanGrokLogs } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

const H = 3_600_000;
const now = Date.now();

/** unified.jsonl 里一条带用量的事件;prompt 各不相同,用来认出是哪一条。 */
const event = (promptTokens: number, hoursAgo: number) => ({
  ts: new Date(now - hoursAgo * H).toISOString(),
  sid: 'grok-session',
  ctx: { prompt_tokens: promptTokens, cached_prompt_tokens: 10, completion_tokens: 20, reasoning_tokens: 0 },
});

/** 「含缓存的 prompt 总数」:只取决于事件本身,与行号、id、拆缓存的口径都无关。 */
const promptTotal = (record: UsageRecord) =>
  record.inputTokens + record.cachedInputTokens + record.cacheCreationInputTokens;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pop-grok-rotation-'));
  const grokRoot = join(root, 'grok');
  const file = join(grokRoot, 'logs', 'unified.jsonl');
  mkdirSync(join(grokRoot, 'logs'), { recursive: true });
  const empty = (name: string) => join(root, name);
  const options = {
    since: now - 86_400_000,
    until: now + 60_000,
    includeOfficial: false,
    codexRoot: empty('codex'),
    claudeRoots: [empty('claude')],
    zcodeRoot: empty('zcode'),
    kimiRoot: empty('kimi'),
    grokRoot,
    dshRoot: empty('dsh'),
    droidRoot: empty('droid'),
    antigravityRoot: empty('antigravity'),
    opencodeRoot: empty('opencode'),
    ampRoot: empty('amp'),
    workbuddyRoot: empty('workbuddy'),
    doubaoRoot: empty('doubao'),
    minimaxCodeRoot: empty('minimax-code'),
    devinRoot: empty('devin'),
  };
  const write = (...events: unknown[]) => {
    writeFileSync(file, events.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8');
    const at = new Date();
    utimesSync(file, at, at);
  };
  return { file, options, write, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

type MemoryStore = ReturnType<typeof openMemoryDb>;
/** prompt 总数 → id。每个事件的 prompt 总数唯一,所以它就是「哪一条事件」的身份证。 */
const idsByPrompt = (store: MemoryStore) =>
  new Map(store.getUsageRecords(0, now + 60_000).map((record) => [promptTotal(record), record.id]));
const sortedPrompts = (store: MemoryStore) => [...idsByPrompt(store).keys()].sort((a, b) => a - b);
const scanFile = (path: string) => ({ path, provider: 'grok-cli', size: 10, mtimeMs: 1 });

describe('Grok unified.jsonl 原地轮转 (INV-3666)', () => {
  test('history rows survive a refresh after the file is rotated in place, and an event keeps its id', async () => {
    const { options, write, cleanup } = fixture();
    const store = openMemoryDb();
    const e1 = event(100, 8);
    const e2 = event(200, 7);
    const e3 = event(300, 6);
    const e4 = event(400, 1);

    try {
      write(e1, e2, e3);
      await collectUsageReport(store, options);
      expect(sortedPrompts(store)).toEqual([100, 200, 300]);
      const e3Id = idsByPrompt(store).get(300);

      // Grok 原地轮转:较早的 e1、e2 被丢掉,只剩 e3 和新事件 e4。索引是 e1、e2 唯一的记录。
      write(e3, e4);
      await collectUsageReport(store, options);

      expect(sortedPrompts(store)).toEqual([100, 200, 300, 400]);
      // e3 从第 3 行变成了第 1 行:行号变了,事件没变。
      expect(idsByPrompt(store).get(300)).toBe(e3Id);
    } finally {
      cleanup();
    }
  });

  test('rows stored under line-number ids are superseded without doubling, and rotated-out ones stay', async () => {
    const { file, options, write, cleanup } = fixture();
    const store = openMemoryDb();
    const e1 = event(100, 8);
    const e2 = event(200, 7);
    const e3 = event(300, 6);
    const e4 = event(400, 1);

    try {
      // 升级前入库的样子:id 以行号结尾。
      write(e1, e2, e3);
      const legacy = scanGrokLogs(file, options.since, options.until).map(
        (record, index): UsageRecord => ({ ...record, id: `local:grok-cli:${file}:${index + 1}` }),
      );
      expect(legacy.map((record) => record.id.split(':').pop())).toEqual(['1', '2', '3']);
      store.replaceUsageRecordsForFile(scanFile(file), legacy, 0);
      expect(sortedPrompts(store)).toEqual([100, 200, 300]);
      const tokensBefore = [...idsByPrompt(store).keys()].reduce((sum, prompt) => sum + prompt, 0);

      // 文件轮转成 e3 + e4 之后,用新的扫描器刷新。
      write(e3, e4);
      await collectUsageReport(store, options);

      // e1、e2 的事件已不在文件里:旧行是唯一副本,保留。e3 仍在文件里:旧行被新 id 的行取代。
      expect(sortedPrompts(store)).toEqual([100, 200, 300, 400]);
      expect(idsByPrompt(store).get(100)).toBe(`local:grok-cli:${file}:1`);
      expect(idsByPrompt(store).get(200)).toBe(`local:grok-cli:${file}:2`);
      expect(idsByPrompt(store).get(300)).not.toBe(`local:grok-cli:${file}:3`);
      // 不翻倍:原来三条的合计,加上新事件 e4。
      const tokensAfter = [...idsByPrompt(store).keys()].reduce((sum, prompt) => sum + prompt, 0);
      expect(tokensAfter).toBe(tokensBefore + 400);
      expect(store.getUsageRecords(0, now + 60_000)).toHaveLength(4);

      // 再刷一次不重复、不丢行。
      await collectUsageReport(store, options);
      expect(sortedPrompts(store)).toEqual([100, 200, 300, 400]);
    } finally {
      cleanup();
    }
  });
});
