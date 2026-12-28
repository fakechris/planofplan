import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSessionCatalog } from '../src/sessions.ts';
import { openMemoryDb } from '../src/db.ts';
import { isolatedRoots } from './isolated-roots.ts';

// 金丝雀(INV-3233):用「全隔离根」跑一轮目录扫描,不许碰到开发机上的真实会话。
// 根因是漏传 provider 根时它回落到真实 home,真实会话混进用例后,materializePlanFiles
// 对上百个真实仓库跑 git,用例稳定超过 5 秒超时。新接入 agent 的根若没加进
// isolatedRoots、而本机恰好有它的数据,这里会失败——这是要把新根加进 helper 的信号。

describe('collectSessionCatalog 的全隔离根(INV-3233)', () => {
  test('空扫描什么都不发现:没有会话、没有 cwd、没有项目根、没有计划文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-isolated-roots-'));
    const store = openMemoryDb();
    try {
      const changed = await collectSessionCatalog(store, isolatedRoots(root, { since: 0, until: Date.now() + 3_600_000 }));
      expect(changed).toBe(0);
      expect(store.countSessionMessages()).toBe(0);
      expect(store.sessionCwds()).toEqual([]);
      expect(store.projectRoots()).toEqual([]);
      expect(store.listPlanFiles()).toEqual([]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test('只放两个夹具会话时,扫完只剩夹具数据', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-isolated-roots-fx-'));
    const store = openMemoryDb();
    try {
      const dir = join(root, 'claude', 'projects', '-Users-test-demo');
      mkdirSync(dir, { recursive: true });
      for (const uuid of ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']) {
        writeFileSync(join(dir, `${uuid}.jsonl`), `${JSON.stringify({
          type: 'user', uuid: `${uuid}-u1`, timestamp: new Date().toISOString(), cwd: join(root, 'fixture-cwd'),
          message: { content: [{ type: 'text', text: '只属于夹具的会话' }] },
        })}\n`);
      }
      await collectSessionCatalog(store, isolatedRoots(root, {
        claudeRoots: [join(root, 'claude', 'projects')],
        since: 0, until: Date.now() + 3_600_000,
      }));
      expect(store.countSessionMessages()).toBe(2);
      // 只有夹具记下的 cwd;没有任何真实 home 下的路径,也没有计划文件
      expect(store.sessionCwds()).toEqual([join(root, 'fixture-cwd')]);
      expect(store.projectRoots().some((path) => path.startsWith(process.env.HOME ?? '/nonexistent-home'))).toBe(false);
      expect(store.listPlanFiles()).toEqual([]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
