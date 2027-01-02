import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { CODEX_SUBAGENT_REPAIR_STATE, collectSessionCatalog } from '../src/sessions.ts';
import { scanCodexLogs } from '../src/usage.ts';
import type { UsageRecord } from '../src/types.ts';

const CHILD = '0198aaaa-0000-7000-8000-000000000001';
const PARENT = '0198bbbb-0000-7000-8000-000000000002';
const now = Date.now();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-repair-followup-'));
  const codexRoot = join(root, 'codex');
  const dir = join(codexRoot, 'sessions', '2026', '12', '20');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-12-20T10-00-00-${CHILD}.jsonl`);
  const token = (offset: number, input: number) => ({
    type: 'event_msg',
    timestamp: new Date(now - 600_000 + offset * 120_000).toISOString(),
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 2, total_tokens: input + 2 } } },
  });
  const write = (rows: unknown[]) => appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(file, '');
  write([
    { type: 'session_meta', timestamp: new Date(now - 600_000).toISOString(), payload: {
      id: CHILD, session_id: PARENT, cwd: '/repo/child',
      source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } },
    } },
    { type: 'session_meta', timestamp: new Date(now - 600_000).toISOString(), payload: { id: PARENT, cwd: '/repo/parent' } },
    { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '检查子任务并汇总结果' }] } },
    token(1, 10),
  ]);
  const options = {
    codexRoot,
    claudeRoots: [join(root, 'claude')], droidRoot: join(root, 'droid'), zcodeRoot: join(root, 'zcode'),
    kimiRoot: join(root, 'kimi'), grokRoot: join(root, 'grok'), dshRoot: join(root, 'dsh'),
    antigravityRoot: join(root, 'antigravity'), opencodeRoot: join(root, 'opencode'), ampRoot: join(root, 'amp'),
    workbuddyRoot: join(root, 'workbuddy'), doubaoRoot: join(root, 'doubao'), minimaxCodeRoot: join(root, 'minimax'),
    devinRoot: join(root, 'devin'), git: null, messageRetentionDays: 0,
    since: now - 86_400_000, until: now + 86_400_000,
  };
  const store = openMemoryDb();
  return { root, codexRoot, file, token, write, options, store, close: () => rmSync(root, { recursive: true, force: true }) };
}

describe('Codex subagent repair follow-up', () => {
  test('usage follows the filename thread id for new and stored records', async () => {
    const f = fixture();
    try {
      await collectSessionCatalog(f.store, f.options);
      // Simulate an index created before the catalog repair.
      f.store.deleteSessionIndexStates([CODEX_SUBAGENT_REPAIR_STATE]);

      const scanned = scanCodexLogs(f.codexRoot, 0, now + 86_400_000);
      expect(scanned).toHaveLength(1);
      expect(scanned[0]!.sessionId).toBe(CHILD);

      // Seed the legacy parent and legacy usage directly.
      const child = f.store.listSessionRows().find((r) => r.id === `codex:${CHILD}`)!;
      f.store.upsertSessions([{ ...child, id: `codex:${PARENT}`, nativeId: PARENT, title: null, parentId: null }]);
      f.store.upsertUsageRecords(scanned);
      f.store.db.query("UPDATE usage_records SET session_id = ? WHERE source_file = ?").run(PARENT, f.file);
      f.store.db.query("UPDATE sessions SET input_tokens = 10, output_tokens = 2, total_tokens = 12 WHERE id = ?").run(`codex:${PARENT}`);
      f.store.db.query(
        "INSERT INTO usage_scan_files(path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json) VALUES (?, 'codex', 1, 1, 1, 0, 1, ?)",
      ).run(f.file, JSON.stringify({ v: 3, parsedBytes: 1, eventIndex: 1, model: 'unknown', sessionId: PARENT }));
      f.store.db.query("DELETE FROM maintenance_state WHERE key = 'codex_usage_filename_attribution_v1'").run();

      await collectSessionCatalog(f.store, { ...f.options, since: now + 1000 });
      const usage = f.store.db.query('SELECT session_id, total_tokens FROM usage_records').all();
      expect(usage).toEqual([{ session_id: CHILD, total_tokens: 12 }]);
      const cursor = f.store.db.query('SELECT cursor_json FROM usage_scan_files WHERE path = ?').get(f.file) as { cursor_json: string };
      expect(JSON.parse(cursor.cursor_json).sessionId).toBe(CHILD);
      expect(f.store.listSessionRows().map((r) => r.id)).toEqual([`codex:${CHILD}`]);
      expect(f.store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE)).not.toBeNull();
    } finally { f.close(); }
  });

  test('retained parent does not inherit child usage through its source file', async () => {
    const f = fixture();
    try {
      await collectSessionCatalog(f.store, f.options);
      // Simulate a titled parent retained by recovery of the previous repair.
      const scanned = scanCodexLogs(f.codexRoot, 0, now + 86_400_000);
      expect(scanned).toHaveLength(1);
      expect(scanned[0]!.sessionId).toBe(CHILD);

      // Seed the legacy parent and legacy usage directly.
      const child = f.store.listSessionRows().find((r) => r.id === `codex:${CHILD}`)!;
      f.store.upsertSessions([{ ...child, id: `codex:${PARENT}`, nativeId: PARENT, title: 'retained parent', parentId: null }]);
      f.store.upsertUsageRecords(scanned);
      f.store.db.query("UPDATE usage_records SET session_id = ? WHERE source_file = ?").run(PARENT, f.file);
      f.store.db.query("UPDATE sessions SET input_tokens = 10, output_tokens = 2, total_tokens = 12 WHERE id = ?").run(`codex:${PARENT}`);
      f.store.db.query(
        "INSERT INTO usage_scan_files(path, provider, size, mtime_ms, scanned_at, scanned_since, parsed_bytes, cursor_json) VALUES (?, 'codex', 1, 1, 1, 0, 1, ?)",
      ).run(f.file, JSON.stringify({ v: 3, parsedBytes: 1, eventIndex: 1, model: 'unknown', sessionId: PARENT }));
      f.store.db.query("DELETE FROM maintenance_state WHERE key = 'codex_usage_filename_attribution_v1'").run();

      f.store.db.query("DELETE FROM maintenance_state WHERE key = 'codex_subagent_repair_resumable_v2'").run();
      await collectSessionCatalog(f.store, f.options);
      for (let scan = 0; scan < 2; scan++) {
        const parent = f.store.listSessionRows().find((r) => r.id === `codex:${PARENT}`)!;
        expect(parent).toBeDefined();
        expect([parent.inputTokens, parent.outputTokens, parent.totalTokens]).toEqual([0, 0, 0]);
        expect(f.store.listSessionRows().find((r) => r.id === `codex:${CHILD}`)!.totalTokens).toBe(12);
        expect(f.store.db.query('SELECT session_id, total_tokens FROM usage_records').all()).toEqual([{ session_id: CHILD, total_tokens: 12 }]);
        if (scan === 0) await collectSessionCatalog(f.store, { ...f.options });
      }
    } finally { f.close(); }
  });

  test('interrupted rebuild resumes outside the scan window without repeating initial deletion', async () => {
    const f = fixture();
    try {
      await collectSessionCatalog(f.store, f.options);
      f.store.deleteSessionIndexStates([CODEX_SUBAGENT_REPAIR_STATE]);

      const real = f.store.replaceSessionRepos.bind(f.store);
      f.store.replaceSessionRepos = () => { throw new Error('simulated interruption'); };
      await expect(collectSessionCatalog(f.store, { ...f.options, since: now + 1000 })).rejects.toThrow('simulated interruption');
      expect(f.store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE)).toBeNull();
      expect(f.store.getMaintenanceState('codex_subagent_repair_pending_v2')).toContain(f.file);

      f.store.replaceSessionRepos = real;
      const deleted: string[] = [];
      const del = f.store.deleteSession.bind(f.store);
      f.store.deleteSession = (id) => { deleted.push(id); del(id); };
      await collectSessionCatalog(f.store, { ...f.options, since: now + 1000 });
      expect(deleted).not.toContain(`codex:${PARENT}`);
      expect(f.store.listSessionRows().map((r) => r.id)).toContain(`codex:${CHILD}`);
      expect(f.store.countSessionMessages(`codex:${CHILD}`)).toBe(1);
      expect(f.store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE)).not.toBeNull();
    } finally { f.close(); }
  });

  test('upgrade recovers a missing session after the old repair marked itself complete', async () => {
    const f = fixture();
    try {
      await collectSessionCatalog(f.store, f.options);
      const records: UsageRecord[] = scanCodexLogs(f.codexRoot, 0, now + 86_400_000);
      f.store.upsertUsageRecords(records);
      f.store.deleteSession(`codex:${CHILD}`);
      f.store.deleteSessionIndexStates([f.file]);
      expect(f.store.getSessionIndexState(CODEX_SUBAGENT_REPAIR_STATE)).not.toBeNull();
      f.store.db.query("DELETE FROM maintenance_state WHERE key = 'codex_subagent_repair_resumable_v2'").run();
      f.store.db.query("UPDATE usage_records SET session_id = ?").run(PARENT);
      f.store.db.query("DELETE FROM maintenance_state WHERE key = 'codex_usage_filename_attribution_v1'").run();

      await collectSessionCatalog(f.store, { ...f.options, since: now + 1000 });
      expect(f.store.listSessionRows().map((r) => r.id)).toEqual([`codex:${CHILD}`]);
      expect(f.store.countSessionMessages(`codex:${CHILD}`)).toBe(1);
    } finally { f.close(); }
  });
});
