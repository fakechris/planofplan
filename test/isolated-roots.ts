import { join } from 'node:path';
import type { SessionCollectOptions } from '../src/sessions.ts';

/**
 * collectSessionCatalog 的「全隔离根」(INV-3233):每个 provider 的根都指到临时目录下
 * 不存在的子目录,git 归因关掉。漏传任何一个根,它就回落到真实 home——本机
 * ~/WorkBuddy 等目录里的真实会话会混进用例,随后 materializePlanFiles 对上百个真实仓库
 * 跑 git,用例稳定超过 5 秒默认超时。此前 INV-2194 是同一签名的另一根因(commit 归因
 * 里的 git log),所以 git 也在这里关掉;要测归因的用例自己传 git runner。
 *
 * 新接入 agent 时同步在这里加一行。test/isolated-roots.test.ts 的金丝雀用全隔离根跑一轮
 * 空扫描并断言什么都没发现:新根没加进来、而本机恰好有该 agent 的数据时,它会拦下来。
 */
export function isolatedRoots(base: string, extra: SessionCollectOptions = {}): SessionCollectOptions {
  const absent = (name: string): string => join(base, 'absent', name);
  return {
    codexRoot: absent('codex'),
    claudeRoots: [absent('claude')],
    droidRoot: absent('droid'),
    zcodeRoot: absent('zcode'),
    kimiRoot: absent('kimi'),
    grokRoot: absent('grok'),
    dshRoot: absent('dsh'),
    antigravityRoot: absent('antigravity'),
    opencodeRoot: absent('opencode'),
    ampRoot: absent('amp'),
    workbuddyRoot: absent('workbuddy'),
    doubaoRoot: absent('doubao'),
    minimaxCodeRoot: absent('minimax-code'),
    devinRoot: absent('devin'),
    git: null,
    ...extra,
  };
}
