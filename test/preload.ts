// bun test 全局预加载(bunfig.toml [test] preload):把 PLANOFPPLAN_HOME
// 指到每进程一次的临时目录。两重目的:
// 1. 定价快照等按 home 解析的数据文件不随开发机真实状态漂移;
// 2. 任何意外写 home 的测试路径(config/凭据)不污染真实 ~/.planofplan。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selfSpawn } from '../src/spawn.ts';
// 服务端用例默认的 spawnScan(INV-3667):createServer 不传 spawnScan 时默认真实重执行
// 本 CLI;空库上访问 /api/sessions 会派生 `sessions --refresh --days 30`,测试进程退出后
// 它成为孤儿(ppid 1)继续扫数分钟,还继承 stderr 让 `bun test | tail` 迟迟不返回。
// 这里把默认入口换成不派生进程、立即以 0 结束的桩:显式传 spawnScan 的四个用例文件
// 不受影响,daemon 运行时行为不变。锁定用例见 test/server-default-spawn.test.ts。
selfSpawn.scan = () => ({ exited: Promise.resolve(0) });

if (!process.env.PLANOFPPLAN_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'planofplan-test-home-'));
  process.env.PLANOFPPLAN_HOME = home;
  process.on('exit', () => {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  });
}
// provider 根隔离:不显式传 root 的发现路径不许碰真实 home(antigravity
// 实测踩过——本机有数据导致测试多扫一个文件)。指向不存在的临时路径。
if (!process.env.ANTIGRAVITY_HOME) {
  process.env.ANTIGRAVITY_HOME = join(tmpdir(), 'planofplan-test-none-');
}
