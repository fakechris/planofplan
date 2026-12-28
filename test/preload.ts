// bun test 全局预加载(bunfig.toml [test] preload):把 PLANOFPPLAN_HOME
// 指到每进程一次的临时目录。两重目的:
// 1. 定价快照等按 home 解析的数据文件不随开发机真实状态漂移;
// 2. 任何意外写 home 的测试路径(config/凭据)不污染真实 ~/.planofplan。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.PLANOFPPLAN_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'planofplan-test-home-'));
  process.env.PLANOFPPLAN_HOME = home;
  process.on('exit', () => {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  });
}
// Agent 记忆目录(INV-3747)同理:不显式传根的 collectSessionCatalog 不许扫真实的
// ~/.claude/projects/*/memory 与 ~/.codex/memories*(L0,且条数随开发机漂移)。
// Bun.spawn 子进程默认继承本进程环境,夹具子进程也随之隔离。
if (!process.env.PLANOFPLAN_AGENT_MEMORY_HOME) {
  process.env.PLANOFPLAN_AGENT_MEMORY_HOME = join(tmpdir(), 'planofplan-test-memory-none-');
}
// provider 根隔离:不显式传 root 的发现路径不许碰真实 home(antigravity
// 实测踩过——本机有数据导致测试多扫一个文件)。指向不存在的临时路径。
if (!process.env.ANTIGRAVITY_HOME) {
  process.env.ANTIGRAVITY_HOME = join(tmpdir(), 'planofplan-test-none-');
}
