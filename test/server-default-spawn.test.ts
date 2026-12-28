import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../src/db.ts';
import { createServer } from '../src/server.ts';
import { DEFAULT_PLANS } from '../src/config.ts';
import { selfSpawn, spawnSelf } from '../src/spawn.ts';

// createServer 不传 spawnScan 时,默认入口是 selfSpawn.scan:产品运行时就是 spawnSelf
// (真实重执行本 CLI)。服务端用例在空库上访问 /api/sessions 会触发 startSessionIndex,
// 真实的 `sessions --refresh --days 30` 子进程在测试进程退出后成为孤儿,继续扫数分钟
// (INV-3667)。test/preload.ts 把默认入口换成不派生进程的桩;这里锁定那件事。

const scheduler = { refreshPlan: async () => ({ ok: true, slug: 'kimi', windows: [] }) } as never;

describe('默认 spawnScan 在测试里不派生真实子进程(INV-3667)', () => {
  test('测试进程里默认入口已被预载换成桩:调用它只得到一个已结束的退出码', async () => {
    expect(selfSpawn.scan).not.toBe(spawnSelf);
    const child = selfSpawn.scan(['sessions', '--refresh', '--days', '30']);
    expect(await child.exited).toBe(0);
  });

  test('不传 spawnScan 的 server 在空库上访问 /api/sessions:触发会话索引,但不走 spawnSelf', async () => {
    const calls: string[][] = [];
    const original = selfSpawn.scan;
    selfSpawn.scan = (args) => {
      calls.push(args);
      return { exited: Promise.resolve(0) };
    };
    const store = openMemoryDb();
    try {
      const server = createServer(store, scheduler, { port: 9291, plans: DEFAULT_PLANS });
      const res = await server.request('http://localhost/api/sessions');
      expect(res.status).toBe(200);
      // 扫描队列单飞、异步起任务:等它跑到派生那一步
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(calls.some((args) => args[0] === 'sessions' && args.includes('--refresh'))).toBe(true);
      // 用量刷新走同一个默认入口
      const usage = await server.request('http://localhost/api/usage?refresh=1');
      expect([200, 202]).toContain(usage.status);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(calls.some((args) => args[0] === 'tokens')).toBe(true);
    } finally {
      selfSpawn.scan = original;
      store.close();
    }
  });
});
