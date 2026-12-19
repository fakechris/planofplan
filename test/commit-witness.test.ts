import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDb } from '../src/db.ts';
import { wholeMtimeMs } from '../src/mtime.ts';
import { collectSessionCatalog, sessionKey } from '../src/sessions.ts';
import { collectSessionCommits } from '../src/commit-attribution.ts';
import {
  commitMessagesFromCommand,
  commitMessageWitnessesFromRecord,
  commitWitnessesFromRecord,
  execCommandsFromScript,
  extractHeredocWrites,
  isGitCommitCommand,
  witnessMatchesSha,
  type WitnessPairing,
} from '../src/commit-witness.ts';
import type { SessionRecord } from '../src/types.ts';

const UUID = 'cccccccc-dddd-4eee-8888-999999999999';
const SESSION_ID = `claude:${UUID}`;

function pairing(): WitnessPairing {
  return new Map();
}
// WitnessPairing 现为 Map<string, number>(antigravity 计数槽)

describe('isGitCommitCommand', () => {
  test('认得各种形态,拒绝浏览型命令', () => {
    expect(isGitCommitCommand('git commit -m "x"')).toBe(true);
    expect(isGitCommitCommand('git -C /repo commit -am "x"')).toBe(true);
    expect(isGitCommitCommand('git add a.ts && git commit -m "feat: x\n\n多行消息\n含 && 与 | 符号"')).toBe(true);
    expect(isGitCommitCommand('rtk proxy git add a && rtk proxy git commit -m x')).toBe(true);
    expect(isGitCommitCommand('cd /a && git commit -m y')).toBe(true);
    expect(isGitCommitCommand('git commit')).toBe(true);
    expect(isGitCommitCommand('git log --oneline')).toBe(false);
    expect(isGitCommitCommand('git log --grep commit -5')).toBe(false);
    expect(isGitCommitCommand('git status')).toBe(false);
    expect(isGitCommitCommand('git show HEAD~1')).toBe(false);
    expect(isGitCommitCommand('echo git commit')).toBe(false);
  });

  test('换行分隔的命令逐行判定(INV-3297)', () => {
    expect(isGitCommitCommand('set -e\ngit add .\ngit commit -m "feat: x"\ngit push')).toBe(true);
    expect(isGitCommitCommand('cd /repo\ngit commit -am "feat: y"')).toBe(true);
    expect(isGitCommitCommand('set -e\ngit add .\ngit push')).toBe(false);
    expect(isGitCommitCommand('git log --oneline\ngit status\ngit push')).toBe(false);
  });

  test('heredoc 正文里的 git commit 只是被写入的文本,不算命令', () => {
    expect(isGitCommitCommand('cat > docs/release.md <<\'EOF\'\n## 发版步骤\n\ngit commit -m "chore: release"\ngit push\nEOF')).toBe(false);
    expect(isGitCommitCommand('cat > notes.md <<EOF\ngit commit -m x && git push\nEOF')).toBe(false);
    expect(isGitCommitCommand('tee deploy.sh <<"SH"\nset -e\ngit commit -am release\nSH')).toBe(false);
  });

  test('heredoc 之外的命令照常判定:commit message heredoc、缩进终止符、正文之后还有 commit', () => {
    expect(isGitCommitCommand('git commit -F - <<\'EOF\'\nfeat: x\n\nbody\nEOF')).toBe(true);
    expect(isGitCommitCommand('cat > a.txt <<-EOF\n\tgit commit -m doc\n\tEOF\ngit commit -m real')).toBe(true);
    expect(isGitCommitCommand('python3 - <<\'PY\'\nprint("git commit -m x")\nPY\ngit status')).toBe(false);
    // 同一行开两个 heredoc:两段正文都跳过
    expect(isGitCommitCommand('cat <<A <<B\ngit commit -m first\nA\ngit commit -m second\nB\ngit commit -m third')).toBe(true);
    expect(isGitCommitCommand('cat <<A <<B\ngit commit -m first\nA\ngit commit -m second\nB\ngit status')).toBe(false);
  });
});

describe('commitMessagesFromCommand(INV-3296:命令里的 commit message 全文)', () => {
  const one = (subject: string, body = '') => [{ subject, body }];

  test('-m 单段 / 多段 / 合并短 flag / 全局 flag / 与其它命令同在一行', () => {
    expect(commitMessagesFromCommand('git commit -m "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand("git commit -m 'chore: single'")).toEqual(one('chore: single'));
    expect(commitMessagesFromCommand('git commit -m unquoted')).toEqual(one('unquoted'));
    expect(commitMessagesFromCommand('git commit -qm "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git commit -qam "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git commit -q -m "feat: x"')).toEqual(one('feat: x'));
    // 多个 -m / --message 之间是空行(git 把每段当独立段落)
    expect(commitMessagesFromCommand('git commit -m "feat: x" -m "正文第一段" -m "正文第二段"')).toEqual(
      one('feat: x', '正文第一段\n\n正文第二段'),
    );
    expect(commitMessagesFromCommand('git commit --message="feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git commit --message "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git -C /repo commit -m "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git add -A && git commit -m "feat: x" && git push')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('git commit -q -m "feat: x\n\n正文" -- path/to/file.ts')).toEqual(one('feat: x', '正文'));
    expect(commitMessagesFromCommand('git commit --no-verify -m "feat: x" -o')).toEqual(one('feat: x'));
  });

  test('多行消息按 git 口径清理:首段并成 subject,空行之后是 body,尾部空白去掉,连续空行并一行', () => {
    expect(commitMessagesFromCommand('git commit -m "feat: 标题很长\n换行继续\n\n正文一\n正文二"')).toEqual(
      one('feat: 标题很长 换行继续', '正文一\n正文二'),
    );
    expect(commitMessagesFromCommand('git commit -m "feat: x\n\n\n正文  \n\n\n"')).toEqual(one('feat: x', '正文'));
    expect(commitMessagesFromCommand('git commit -m "\n\nfeat: x\n"')).toEqual(one('feat: x'));
    // 双引号里的 \n 不是转义(shell 保留反斜杠),原样进消息
    expect(commitMessagesFromCommand('git commit -m "line\\nline"')).toEqual(one('line\\nline'));
  });

  test('-F - / heredoc 喂 stdin:正文就是消息', () => {
    expect(commitMessagesFromCommand("git commit -q -F - <<'EOF'\nfeat: x\n\n正文一\n正文二\nEOF")).toEqual(
      one('feat: x', '正文一\n正文二'),
    );
    expect(commitMessagesFromCommand("git commit -F- <<'EOF'\nfeat: dash glue\nEOF")).toEqual(one('feat: dash glue'));
    expect(commitMessagesFromCommand("git commit -F - <<'MSG'\nfeat: x\nMSG\ngit push")).toEqual(one('feat: x'));
    // <<- 形式:每行开头的 tab 不属于消息
    expect(commitMessagesFromCommand("git commit -F - <<-'EOF'\n\tfeat: x\n\n\t正文\n\tEOF")).toEqual(one('feat: x', '正文'));
    // 不带引号的定界符:正文里没有 $ / 反引号时同样是字面量;有则展开后不可知
    expect(commitMessagesFromCommand('git commit -F - <<EOF\nfeat: plain\nEOF')).toEqual(one('feat: plain'));
    expect(commitMessagesFromCommand('git commit -F - <<EOF\nfeat: $HOME\nEOF')).toEqual([]);
  });

  test('消息不确定的形态不产出', () => {
    expect(commitMessagesFromCommand('git commit --amend --no-edit')).toEqual([]);
    expect(commitMessagesFromCommand('git commit')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -q')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -m "feat: $(git rev-parse --short HEAD)"')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -m "fix $HOME path"')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -m `echo hi`')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -m $MSG')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -C HEAD')).toEqual([]);
    expect(commitMessagesFromCommand('git commit --reuse-message=HEAD')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -c HEAD')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -t template.txt')).toEqual([]);
    expect(commitMessagesFromCommand('git commit --fixup HEAD')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -F msg.txt')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -e -m "x"')).toEqual([]);
    expect(commitMessagesFromCommand('git commit --edit')).toEqual([]);
  });

  test('引号里的分隔符不属于命令边界;单引号里的 $ 是字面量;双引号里的引号转义', () => {
    expect(commitMessagesFromCommand('git commit -m "feat: a && b | c; d"')).toEqual(one('feat: a && b | c; d'));
    expect(commitMessagesFromCommand('git commit -m "say \\"hi\\""')).toEqual(one('say "hi"'));
    expect(commitMessagesFromCommand("git commit -m 'cost $5 and `tick`'")).toEqual(one('cost $5 and `tick`'));
    expect(commitMessagesFromCommand('git commit -m "it\'s"')).toEqual(one("it's"));
  });

  test('-m "$(cat <<\'EOF\' … EOF)":命令替换里只有带引号定界符的 heredoc,是字面量', () => {
    expect(commitMessagesFromCommand('git commit -q -m "$(cat <<\'EOF\'\nfeat: sub\n\n正文\nEOF\n)"')).toEqual(
      one('feat: sub', '正文'),
    );
    // 定界符没加引号(正文会展开)、替换前后还有别的内容:不认
    expect(commitMessagesFromCommand('git commit -m "$(cat <<EOF\nfeat: $HOME\nEOF\n)"')).toEqual([]);
    expect(commitMessagesFromCommand('git commit -m "pre $(cat <<\'EOF\'\nx\nEOF\n) post"')).toEqual([]);
  });

  test('非提交命令、浏览型命令、heredoc 正文里的示例都不产出', () => {
    expect(commitMessagesFromCommand('git log --oneline')).toEqual([]);
    expect(commitMessagesFromCommand('git log --grep commit -5')).toEqual([]);
    expect(commitMessagesFromCommand('git status')).toEqual([]);
    expect(commitMessagesFromCommand('echo git commit -m "x"')).toEqual([]);
    expect(commitMessagesFromCommand('')).toEqual([]);
    expect(commitMessagesFromCommand("cat > docs/release.md <<'EOF'\n## 步骤\n\ngit commit -m \"chore: release\"\nEOF")).toEqual([]);
    expect(commitMessagesFromCommand("python3 - <<'PY'\nprint('git commit -m x')\nPY")).toEqual([]);
  });

  test('一条命令里多次提交各自产出;包装前缀(bash -lc / sudo / env / rtk proxy)剥掉', () => {
    expect(commitMessagesFromCommand('git commit -qm "a"\ngit commit -qm "b"')).toEqual([...one('a'), ...one('b')]);
    expect(commitMessagesFromCommand(`bash -lc "git commit -q -m 'feat: wrapped'"`)).toEqual(one('feat: wrapped'));
    expect(commitMessagesFromCommand(`bash -lc 'git commit -q -m "feat: wrapped"'`)).toEqual(one('feat: wrapped'));
    expect(commitMessagesFromCommand('sudo git commit -q -m "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('env FOO=1 git commit -q -m "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('rtk proxy git commit -q -m "feat: x"')).toEqual(one('feat: x'));
    expect(commitMessagesFromCommand('cd /repo && git commit -q -m "feat: x"')).toEqual(one('feat: x'));
  });

  test('codex 三种 cmd 形态:execCommandsFromScript 取出的命令照样还原', () => {
    expect(
      execCommandsFromScript('const r = await tools.exec_command({cmd:"git add . && git commit -q -m \\"feat: bare key\\""});')
        .flatMap(commitMessagesFromCommand),
    ).toEqual(one('feat: bare key'));
    expect(
      execCommandsFromScript(`tools.exec_command({cmd:'git commit -q -m "feat: single"'})`).flatMap(commitMessagesFromCommand),
    ).toEqual(one('feat: single'));
    expect(
      execCommandsFromScript("tools.exec_command({workdir:load('w'),cmd:`git commit -q -F - <<'EOF'\nfeat: template\n\n正文\nEOF`})")
        .flatMap(commitMessagesFromCommand),
    ).toEqual(one('feat: template', '正文'));
  });
});

describe('extractHeredocWrites(INV-3296:heredoc 正文被写进文件)', () => {
  test('cat > f / cat >> f / cat <<EOF > f / tee f / tee -a f / cat <<EOF | tee f', () => {
    expect(extractHeredocWrites("cat > docs/release.md <<'EOF'\n# Release v1\n\nSteps here\nEOF")).toEqual([
      { filePath: 'docs/release.md', body: '# Release v1\n\nSteps here' },
    ]);
    expect(extractHeredocWrites("cat <<'EOF' >> src/notes.txt\nappended line\nEOF")).toEqual([
      { filePath: 'src/notes.txt', body: 'appended line' },
    ]);
    expect(extractHeredocWrites("cat >src/glued.txt <<'EOF'\nglued redirect\nEOF")).toEqual([
      { filePath: 'src/glued.txt', body: 'glued redirect' },
    ]);
    expect(extractHeredocWrites("tee src/config.json <<'EOF'\n{\"a\": 1}\nEOF")).toEqual([
      { filePath: 'src/config.json', body: '{"a": 1}' },
    ]);
    expect(extractHeredocWrites("tee -a docs/log.md <<'EOF'\nentry\nEOF")).toEqual([
      { filePath: 'docs/log.md', body: 'entry' },
    ]);
    expect(extractHeredocWrites("cat <<'EOF' | tee docs/piped.md\npiped body\nEOF")).toEqual([
      { filePath: 'docs/piped.md', body: 'piped body' },
    ]);
    // <<- 形式:每行开头的 tab 不属于正文;包装前缀照常剥掉
    expect(extractHeredocWrites("sudo tee docs/indented.md <<-'EOF'\n\tindented body line\n\tEOF")).toEqual([
      { filePath: 'docs/indented.md', body: 'indented body line' },
    ]);
    expect(extractHeredocWrites("bash -lc cat <<'EOF' > src/joined.txt\njoined words\nEOF")).toEqual([
      { filePath: 'src/joined.txt', body: 'joined words' },
    ]);
  });

  test('一条命令里多次写入各自产出', () => {
    expect(extractHeredocWrites(
      "cat > docs/a.md <<'EOF'\nfirst body\nEOF\ncat >> docs/b.md <<'EOF'\nsecond body\nEOF",
    )).toEqual([
      { filePath: 'docs/a.md', body: 'first body' },
      { filePath: 'docs/b.md', body: 'second body' },
    ]);
  });

  test('不是写文件的 heredoc:commit message、喂给解释器、只打印、/dev/null、经管道被别的命令改写', () => {
    expect(extractHeredocWrites("git commit -q -F - <<'EOF'\nfeat: x\nEOF")).toEqual([]);
    expect(extractHeredocWrites("python3 - <<'PY'\nprint('hi')\nPY")).toEqual([]);
    expect(extractHeredocWrites("bash <<'EOF'\necho hi\nEOF")).toEqual([]);
    expect(extractHeredocWrites("cat <<'EOF'\njust prints\nEOF")).toEqual([]);
    expect(extractHeredocWrites("cat <<'EOF' > /dev/null\nnothing\nEOF")).toEqual([]);
    expect(extractHeredocWrites("cat <<'EOF' | sed 's/a/b/' > docs/changed.md\nwill be rewritten\nEOF")).toEqual([]);
    expect(extractHeredocWrites('git add docs/a.md && git status')).toEqual([]);
    // 同一条命令里的 commit message heredoc 不产出,写文件的 heredoc 产出
    expect(extractHeredocWrites(
      "cat > docs/a.md <<'EOF'\nwritten\nEOF\ngit add docs/a.md && git commit -q -F - <<'EOF'\nfeat: a\nEOF",
    )).toEqual([{ filePath: 'docs/a.md', body: 'written' }]);
  });
});

describe('commit message 目击提取(INV-3296:与 sha 目击并列的独立通道)', () => {
  const TS = '2026-12-18T10:00:00.000Z';

  test('claude:Bash tool_use 的 command → 消息目击;-q 不影响,不需要配对输出', () => {
    expect(commitMessageWitnessesFromRecord('claude', SESSION_ID, {
      timestamp: TS,
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git commit -q -m "feat: quiet" -m "正文"' } }] },
    })).toEqual([{ sessionId: SESSION_ID, subject: 'feat: quiet', body: '正文', ts: Date.parse(TS) }]);
  });

  test('codex:exec 脚本与 function_call 都取;zcode 走同一段命令提取', () => {
    expect(commitMessageWitnessesFromRecord('codex', 'codex:s1', {
      type: 'response_item', timestamp: TS,
      payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'text(await tools.exec_command({cmd:"git commit -q -m \\"feat: bare\\""}))' },
    })).toEqual([{ sessionId: 'codex:s1', subject: 'feat: bare', body: '', ts: Date.parse(TS) }]);
    expect(commitMessageWitnessesFromRecord('codex', 'codex:s1', {
      type: 'response_item', timestamp: TS,
      payload: { type: 'function_call', call_id: 'c2', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', "git commit -q -F - <<'EOF'\nfeat: shell\nEOF"] }) },
    })).toEqual([{ sessionId: 'codex:s1', subject: 'feat: shell', body: '', ts: Date.parse(TS) }]);
  });

  test('非提交命令、消息不确定、时间缺失的记录不产出', () => {
    expect(commitMessageWitnessesFromRecord('claude', SESSION_ID, {
      timestamp: TS,
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git log --oneline' } }] },
    })).toEqual([]);
    expect(commitMessageWitnessesFromRecord('claude', SESSION_ID, {
      timestamp: TS,
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git commit --amend --no-edit' } }] },
    })).toEqual([]);
    expect(commitMessageWitnessesFromRecord('claude', SESSION_ID, {
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git commit -q -m "no timestamp"' } }] },
    })).toEqual([]);
  });
});

describe('claude 目击提取(配对制)', () => {
  test('tool_use git commit ↔ tool_result 输出 sha → 目击', () => {
    const p = pairing();
    const use = commitWitnessesFromRecord('claude', SESSION_ID, {
      type: 'assistant', uuid: 'a1', timestamp: '2026-08-29T10:00:00.000Z',
      message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git commit -m "feat: x"' } }] },
    }, p);
    expect(use).toEqual([]);
    expect(p.get('toolu_1')).toBe(1);
    const result = commitWitnessesFromRecord('claude', SESSION_ID, {
      type: 'user', uuid: 'u1', timestamp: '2026-08-29T10:00:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '[main a1b2c3d4e] feat: x\n 2 files changed' }] },
    }, p);
    expect(result).toEqual([{ sessionId: SESSION_ID, sha: 'a1b2c3d4e', ts: Date.parse('2026-08-29T10:00:01.000Z') }]);
    // 配对消费后不可重放
    expect(p.has('toolu_1')).toBe(false);
  });

  test('git log 的输出不算目击(无配对);非 commit 命令不登记', () => {
    const p = pairing();
    commitWitnessesFromRecord('claude', SESSION_ID, {
      type: 'assistant', uuid: 'a1',
      message: { content: [{ type: 'tool_use', id: 'toolu_log', name: 'Bash', input: { command: 'git log --oneline -5' } }] },
    }, p);
    const result = commitWitnessesFromRecord('claude', SESSION_ID, {
      type: 'user', uuid: 'u1',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_log', content: 'a1b2c3d first\nb2c3d4e second' }] },
    }, p);
    expect(result).toEqual([]);
    expect(p.size).toBe(0);
  });

  test('root-commit 输出形态也能取到 sha', () => {
    const p = pairing();
    p.set('toolu_2', 1);
    const result = commitWitnessesFromRecord('claude', SESSION_ID, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: '[main (root-commit) 99aabbccdd] init' }] },
    }, p);
    expect(result[0]?.sha).toBe('99aabbccdd');
  });
});

describe('codex 目击提取', () => {
  test('function_call(shell git commit) ↔ function_call_output 配对', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s1', {
      type: 'response_item', timestamp: '2026-08-29T10:00:00.000Z',
      payload: {
        type: 'function_call', call_id: 'call_1', name: 'shell',
        arguments: JSON.stringify({ command: ['bash', '-lc', 'git commit -m "y"'] }),
      },
    }, p);
    expect(p.get('call_1')).toBe(1);
    const result = commitWitnessesFromRecord('codex', 'codex:s1', {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ output: '[main fedcba98765] y' }) },
    }, p);
    expect(result[0]?.sha).toBe('fedcba98765');
  });
});

describe('归因级联 declared > witnessed > candidate', () => {
  function seededStore() {
    const store = openMemoryDb();
    const now = Date.now();
    const base = (id: string, nativeId: string): SessionRecord => ({
      id, nativeId, provider: 'claude', cwd: '/repo', title: id, sourceFile: `/tmp/${nativeId}.jsonl`,
      startedAt: now - 7200_000, updatedAt: now - 1000, inputTokens: 0, outputTokens: 0,
      totalTokens: 0, estimatedCostUsd: null, seenAt: now, gitRoot: '/repo',
    });
    store.upsertSessions([base('claude:w', 'w'), base('claude:c', 'c')]);
    store.replaceSessionRepos('claude:w', [{ sessionId: 'claude:w', role: 'work', url: 'https://x/repo.git', root: '/repo', name: 'repo', evidenceKind: 'observed' }]);
    store.replaceSessionRepos('claude:c', [{ sessionId: 'claude:c', role: 'work', url: 'https://x/repo.git', root: '/repo', name: 'repo', evidenceKind: 'observed' }]);
    return store;
  }

  const FULL = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
  function fakeGit(commits: Array<{ sha: string; subject: string; body?: string }>): (args: string[]) => string {
    const iso = new Date(Date.now() - 60_000).toISOString();
    return () => commits
      .map((c) => `${c.sha}\x00${iso}\x00${c.subject}\x00${c.body ?? ''}\x00`)
      .join('');
  }

  test('目击 session 拿 witnessed,未目击的退回 candidate;trailer 仍最高', async () => {
    const store = seededStore();
    store.upsertSessionCommitWitnesses([{ sessionId: 'claude:w', sha: FULL.slice(0, 10), ts: Date.now() }]);
    const sha2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await collectSessionCommits(store, {
      git: fakeGit([
        { sha: FULL, subject: 'feat: witnessed one' },
        { sha: sha2, subject: 'chore: plain candidate', body: `Harness-Session: ${'claude:c'}` },
      ]),
    });
    const rows = store.listSessionCommits();
    const w = rows.find((r) => r.sha === FULL && r.sessionId === 'claude:w');
    expect(w?.kind).toBe('witnessed');
    // 目击 commit 不再给其它 session 发 candidate
    expect(rows.filter((r) => r.sha === FULL)).toHaveLength(1);
    const d = rows.find((r) => r.sha === sha2);
    expect(d?.kind).toBe('declared');
    expect(d?.sessionId).toBe('claude:c');
  });

  test('witnessMatchesSha 前缀语义', () => {
    expect(witnessMatchesSha('a1b2c3d', FULL)).toBe(true);
    expect(witnessMatchesSha(FULL, FULL)).toBe(true);
    expect(witnessMatchesSha('a1b2c3', FULL)).toBe(false); // <7 位不算
    expect(witnessMatchesSha('ffffffff', FULL)).toBe(false);
  });
});

describe('扫描集成:fixture 文件 → witness 落库', () => {
  test('claude jsonl 里的 commit 对话产出目击行', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-witness-'));
    try {
      const dir = join(root, 'claude', 'projects', '-Users-test-demo');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${UUID}.jsonl`), [
        JSON.stringify({ type: 'user', uuid: 'u0', message: { content: '把目击归因做出来并写测试' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-08-29T10:00:00.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'git commit -m "feat: witness"' } }] } }),
        JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-08-29T10:00:02.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: '[main 1234567abc] feat: witness\n 1 file changed' }] } }),
      ].join('\n') + '\n');
      const store = openMemoryDb();
      await collectSessionCatalog(store, {
        claudeRoots: [join(root, 'claude', 'projects')],
        codexRoot: join(root, 'codex'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'kimi'),
        droidRoot: join(root, 'factory'),
        zcodeRoot: join(root, 'zcode'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
        since: Date.now() - 86_400_000,
        until: Date.now() + 86_400_000,
      });
      const witnesses = store.listCommitWitnesses();
      expect(witnesses).toHaveLength(1);
      expect(witnesses[0]).toMatchObject({ sessionId: SESSION_ID, sha: '1234567abc' });
      expect(sessionKey('claude', UUID)).toBe(SESSION_ID);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  test('claude jsonl 里的 -q commit(输出没有 sha)产出消息目击行(INV-3296)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-witness-msg-'));
    try {
      const dir = join(root, 'claude', 'projects', '-Users-test-demo');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${UUID}.jsonl`), [
        JSON.stringify({ type: 'user', uuid: 'u0', message: { content: '安静提交' } }),
        JSON.stringify({
          type: 'assistant', uuid: 'a1', timestamp: '2026-08-29T10:00:00.000Z',
          message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git add -A && git commit -q -m "feat: quiet" -m "正文"' } }] },
        }),
        // -q:输出里没有 [branch sha],sha 目击拿不到
        JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-08-29T10:00:02.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '' }] } }),
      ].join('\n') + '\n');
      const store = openMemoryDb();
      const path = (name: string) => join(root, name);
      await collectSessionCatalog(store, {
        claudeRoots: [path('claude/projects')], codexRoot: path('codex'), grokRoot: path('grok'), dshRoot: path('dsh'),
        kimiRoot: path('kimi'), droidRoot: path('factory'), zcodeRoot: path('zcode'), antigravityRoot: path('antigravity'),
        opencodeRoot: path('opencode'), ampRoot: path('amp'), workbuddyRoot: path('workbuddy'), doubaoRoot: path('doubao'),
        minimaxCodeRoot: path('minimax-code'), devinRoot: path('devin'),
        since: Date.now() - 86_400_000, until: Date.now() + 86_400_000,
      });
      expect(store.listCommitWitnesses()).toHaveLength(0);
      expect(store.listCommitMessageWitnesses()).toEqual([
        { sessionId: SESSION_ID, subject: 'feat: quiet', body: '正文', ts: Date.parse('2026-08-29T10:00:00.000Z') },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);
});

describe('归因窗口的活跃 session', () => {
  test('updatedAt 越过 until 快照(扫描期间活跃)的 session 仍参与归因', async () => {
    const store = openMemoryDb();
    const now = Date.now();
    const sid = 'claude:live';
    store.upsertSessions([{
      id: sid, nativeId: 'live', provider: 'claude', cwd: '/repo', title: 'live', sourceFile: '/tmp/live.jsonl',
      startedAt: now - 3_600_000, updatedAt: now + 5_000, inputTokens: 0, outputTokens: 0,
      totalTokens: 0, estimatedCostUsd: null, seenAt: now, gitRoot: '/repo',
    }]);
    store.replaceSessionRepos(sid, [{ sessionId: sid, role: 'work', url: 'https://x/repo.git', root: '/repo', name: 'repo', evidenceKind: 'observed' }]);
    const sha = 'cccccccccccccccccccccccccccccccccccccccc';
    const iso = new Date(now).toISOString();
    await collectSessionCommits(store, {
      since: now - 86_400_000,
      until: now, // 扫描开始时刻:session 已越过它 5 秒
      git: () => `${sha}\x00${iso}\x00feat: live\x00Harness-Session: ${sid}\x00`,
    });
    const rows = store.listSessionCommits();
    expect(rows.find((r) => r.sha === sha)?.kind).toBe('declared');
  });
});

describe('codex custom_tool_call(exec)形态', () => {
  test('JS 串里的 cmd 提取 + 字符串化分块输出取 sha', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s2', {
      type: 'response_item', timestamp: '2026-08-30T09:00:00.000Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call_c1', name: 'exec',
        input: 'const r = await tools.exec_command({"cmd":"cd /repo && git commit -m \\"feat: exec 形态\\""})',
      },
    }, p);
    expect(p.get('call_c1')).toBe(1);
    const result = commitWitnessesFromRecord('codex', 'codex:s2', {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output', call_id: 'call_c1',
        output: "[{'type': 'input_text', 'text': 'Script completed\\nOutput:\\n'}, {'type': 'input_text', 'text': '[main 1a2b3c4d5e] feat: exec 形态\\n 2 files changed'}]",
      },
    }, p);
    expect(result[0]?.sha).toBe('1a2b3c4d5e');
  });
});

describe('codex exec 脚本的 cmd 形态(INV-3297:键不带引号 / 模板串 / 多次 exec)', () => {
  const call = (callId: string, input: string) => ({
    type: 'response_item', timestamp: '2026-11-17T09:00:01.000Z',
    payload: { type: 'custom_tool_call', call_id: callId, name: 'exec', input },
  });
  const outputOf = (callId: string, text: string) => ({
    type: 'response_item', timestamp: '2026-11-17T09:00:02.000Z',
    payload: { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text }] },
  });

  test('对象字面量的键不带引号:cmd:"…"(2026-11 实测主形态)', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c1', 'text(await tools.exec_command({cmd:"git add a.ts; git commit -m \\"feat: bare key\\""}))'), p);
    expect(p.get('c1')).toBe(1);
    const result = commitWitnessesFromRecord('codex', 'codex:s3', outputOf('c1', '[main 0a1b2c3d4e] feat: bare key\n 1 file changed'), p);
    expect(result).toEqual([{ sessionId: 'codex:s3', sha: '0a1b2c3d4e', ts: Date.parse('2026-11-17T09:00:02.000Z') }]);
  });

  test('反引号模板串:真实换行、heredoc、workdir 前缀;分块 JSON 输出里取 sha', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c2', `text(await tools.exec_command({workdir:load('w'),cmd:\`git add -- backend/app/models.py frontend/src/App.vue && git commit -m 'Keep lead account navigation consistent'
git status --short --branch
tail -6 /tmp/acdim-vitest-final.log\`}))
`), p);
    expect(p.get('c2')).toBe(1);
    const result = commitWitnessesFromRecord('codex', 'codex:s3', outputOf('c2', JSON.stringify([
      { type: 'input_text', text: 'Script completed\nWall time 0.4 seconds\nOutput:\n' },
      { type: 'input_text', text: JSON.stringify({ chunk_id: '26aad6', exit_code: 0, output: '[fix/account-analysis-dimensions 7c9be668] Keep lead account navigation consistent and verify revenue report grouping\n 7 files changed, 185 insertions(+), 108 deletions(-)\n' }) },
    ])), p);
    expect(result).toEqual([{ sessionId: 'codex:s3', sha: '7c9be668', ts: Date.parse('2026-11-17T09:00:02.000Z') }]);
  });

  test('多行脚本首段不是 git;set -e\\ngit add\\ngit commit 也能认', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c3', 'text(await tools.exec_command({cmd:`set -e\ngit add .\ngit commit -qm "fix(bash): quiet commit"\n/opt/homebrew/bin/python3.11 scripts/gitlab_mr.py create --push`}))'), p);
    expect(p.get('c3')).toBe(1);
  });

  test('模板串里的 \\n 转义解成换行;单引号形态;一个脚本多次 exec_command 全部检查', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c4', 'text(await tools.exec_command({cmd:`git add .\\ngit commit -m "tpl escape"`}))'), p);
    expect(p.get('c4')).toBe(1);
    p.clear();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c5', "text(await tools.exec_command({cmd:'git commit -m \\'single\\''}))"), p);
    expect(p.get('c5')).toBe(1);
    p.clear();
    // 第一次 exec 不是 commit,第二次才是
    commitWitnessesFromRecord('codex', 'codex:s3', call('c6', 'const a = await tools.exec_command({cmd:"git status"});\nconst b = await tools.exec_command({cmd:"git add . && git commit -m \\"second\\""});\ntext(a);'), p);
    expect(p.get('c6')).toBe(1);
    p.clear();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c7', 'const a = await tools.exec_command({cmd:"git status"});\nconst b = await tools.exec_command({cmd:"git diff --stat"});'), p);
    expect(p.size).toBe(0);
  });

  test('模板串里 heredoc 正文的 git commit 不登记', () => {
    const p = pairing();
    commitWitnessesFromRecord('codex', 'codex:s3', call('c8', `text(await tools.exec_command({cmd:\`cat > docs/commit.md <<'EOF'
git commit -m "example"
EOF\`}))
`), p);
    expect(p.size).toBe(0);
  });
});

describe('zcode witness(同 part 输入输出)', () => {
  test('state.input.command 是 git commit 且 output 含 sha → 目击', () => {
    const { Database } = require('bun:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'pop-zcode-w-'));
    try {
      const dbPath = join(dir, 'db.sqlite');
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, data TEXT, time_created INTEGER);
               CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT, time_created INTEGER);`);
      db.query("INSERT INTO message VALUES ('m1', '{\"role\":\"assistant\"}', 100)").run();
      db.query(`INSERT INTO part VALUES ('p1', 'm1', 'sess_x', 1, ?, 100)`).run(JSON.stringify({
        type: 'tool', callID: 'call_z1', tool: 'Bash',
        state: {
          status: 'completed',
          input: { command: 'git add a.ts && git commit -m "feat: zcode"' },
          output: '[main 9f8e7d6c5b] feat: zcode\n 1 file changed',
          time: 1788090000000,
        },
      }));
      db.close();
      const { commitWitnessesFromZcodeDb } = require('../src/commit-witness.ts');
      const witnesses = commitWitnessesFromZcodeDb(dbPath, 'sess_x', 'zcode:sess_x');
      expect(witnesses.sha).toEqual([{ sessionId: 'zcode:sess_x', sha: '9f8e7d6c5b', ts: 1788090000000 }]);
      // 同一趟顺带取出消息目击(INV-3296):-q 提交没有 sha 时靠它
      expect(witnesses.message).toEqual([{ sessionId: 'zcode:sess_x', subject: 'feat: zcode', body: '', ts: 1788090000000 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('witness 直查(log 截断外的 sha)', () => {
  test('log 没给出的 commit,show 验证后仍落 witnessed', async () => {
    const store = openMemoryDb();
    const now = Date.now();
    store.upsertSessions([{
      id: 'claude:w2', nativeId: 'w2', provider: 'claude', cwd: '/repo', title: 'w2', sourceFile: '/tmp/w2.jsonl',
      startedAt: now - 7200_000, updatedAt: now - 1000, inputTokens: 0, outputTokens: 0,
      totalTokens: 0, estimatedCostUsd: null, seenAt: now, gitRoot: '/repo',
    }]);
    store.replaceSessionRepos('claude:w2', [{ sessionId: 'claude:w2', role: 'work', url: 'https://x/repo.git', root: '/repo', name: 'repo', evidenceKind: 'observed' }]);
    store.upsertSessionCommitWitnesses([{ sessionId: 'claude:w2', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', ts: now }]);
    const inLog = 'aaaa1111222233334444555566667777888899a0';
    const iso = new Date(now - 60_000).toISOString();
    const fakeGit = (args: string[]): string => {
      if (args.includes('show')) {
        return `deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n${iso}\nfeat: outside log cap`;
      }
      return `${inLog}\x00${iso}\x00feat: in log\x00\x00`; // log 只给一条,不含 deadbeef
    };
    await collectSessionCommits(store, { git: fakeGit });
    const rows = store.listSessionCommits();
    expect(rows.find((r) => r.sha === inLog)?.kind).toBe('candidate');
    const outside = rows.find((r) => r.sha.startsWith('deadbeef'));
    expect(outside?.kind).toBe('witnessed');
    expect(outside?.summary).toBe('feat: outside log cap');
  });
});

describe('解析器版本升级后存量会话补齐目击(INV-3297 修复的落地前提)', () => {
  test('已发布的 v14 水位算过期:codex exec 形态的 commit 重新解析后产出目击', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-witness-bump-'));
    try {
      const codexId = 'dddddddd-eeee-4fff-8888-999999999999';
      mkdirSync(join(root, 'codex'), { recursive: true });
      const file = join(root, 'codex', `rollout-2026-11-17T09-00-00-${codexId}.jsonl`);
      writeFileSync(file, [
        JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd: '/repo', timestamp: '2026-11-17T09:00:00.000Z' } }),
        JSON.stringify({
          timestamp: '2026-11-17T09:00:01.000Z', type: 'response_item',
          payload: {
            type: 'custom_tool_call', call_id: 'c1', name: 'exec',
            input: 'text(await tools.exec_command({cmd:"git add . && git commit -m \\"feat: bare key\\""}))',
          },
        }),
        JSON.stringify({
          timestamp: '2026-11-17T09:00:02.000Z', type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: '[main 0a1b2c3d4e] feat: bare key' }] },
        }),
      ].join('\n') + '\n');
      const store = openMemoryDb();
      // 旧版本(v14)解析过这个文件的水位:mtime / size 都对得上,只是 parserVersion 落后。
      // 版本号已追平 v14 → 必须把这个水位当作过期,存量会话的目击才会补齐。
      const stat = statSync(file);
      store.upsertSessionIndexState({
        path: file, mtimeMs: wholeMtimeMs(stat), size: stat.size, parsedBytes: stat.size, lines: 3, parserVersion: 14,
      });
      await collectSessionCatalog(store, {
        claudeRoots: [join(root, 'claude')],
        codexRoot: join(root, 'codex'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'kimi'),
        droidRoot: join(root, 'factory'),
        zcodeRoot: join(root, 'zcode'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
        since: Date.now() - 86_400_000,
        until: Date.now() + 86_400_000,
      });
      expect(store.listCommitWitnesses()).toEqual([
        expect.objectContaining({ sessionId: sessionKey('codex', codexId), sha: '0a1b2c3d4e' }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  test('已发布的 v15 水位同样算过期:存量会话重新解析后补出 commit message 目击(INV-3296)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pop-witness-msg-bump-'));
    try {
      const dir = join(root, 'claude', 'projects', '-repo');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${UUID}.jsonl`);
      writeFileSync(file, [
        JSON.stringify({
          type: 'assistant', uuid: 'a1', timestamp: '2026-11-17T09:00:00.000Z',
          message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'git commit -q -m "feat: quiet before bump"' } }] },
        }),
      ].join('\n') + '\n');
      const store = openMemoryDb();
      // v15 已经解析过这个文件(那时还没有消息目击):水位其它字段都对得上
      const stat = statSync(file);
      store.upsertSessionIndexState({
        path: file, mtimeMs: wholeMtimeMs(stat), size: stat.size, parsedBytes: stat.size, lines: 1, parserVersion: 15,
      });
      expect(store.listCommitMessageWitnesses()).toHaveLength(0);
      await collectSessionCatalog(store, {
        claudeRoots: [join(root, 'claude', 'projects')],
        codexRoot: join(root, 'codex'),
        grokRoot: join(root, 'grok'),
        dshRoot: join(root, 'dsh'),
        kimiRoot: join(root, 'kimi'),
        droidRoot: join(root, 'factory'),
        zcodeRoot: join(root, 'zcode'),
        antigravityRoot: join(root, 'antigravity'),
        opencodeRoot: join(root, 'opencode'),
        ampRoot: join(root, 'amp'),
        workbuddyRoot: join(root, 'workbuddy'),
        doubaoRoot: join(root, 'doubao'),
        minimaxCodeRoot: join(root, 'minimax-code'),
        devinRoot: join(root, 'missing-devin'),
        since: Date.now() - 86_400_000,
        until: Date.now() + 86_400_000,
      });
      expect(store.listCommitMessageWitnesses()).toEqual([
        { sessionId: SESSION_ID, subject: 'feat: quiet before bump', body: '', ts: Date.parse('2026-11-17T09:00:00.000Z') },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);
});

describe('antigravity witness(CommandLine 配对 GENERIC 输出)', () => {
  test('PLANNER 的 git commit 命令 + 紧随 GENERIC 的输出 sha → 目击;JSON 引号剥离', () => {
    const p = pairing();
    commitWitnessesFromRecord('antigravity', 'antigravity:s1', {
      type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 10, created_at: '2026-08-31T04:00:00.000Z',
      tool_calls: [{ name: 'run_shell', args: { CommandLine: '"git add a.ts && git commit -m \\"feat: agy\\""' } }],
    }, p);
    expect(p.get('antigravity:pending')).toBe(1);
    const result = commitWitnessesFromRecord('antigravity', 'antigravity:s1', {
      type: 'GENERIC', source: 'MODEL', step_index: 11, created_at: '2026-08-31T04:00:01.000Z',
      content: 'Created At: 2026-08-31T04:00:01Z\n\nThe command exited with code 0.\nOutput:\n[main 4d5e6f7a8] feat: agy\n 2 files changed',
    }, p);
    expect(result).toEqual([{ sessionId: 'antigravity:s1', sha: '4d5e6f7a8', ts: Date.parse('2026-08-31T04:00:01.000Z') }]);
    expect(p.get('antigravity:pending')).toBe(0);
  });

  test('git log 的命令不登记;输出无 pending 不消费', () => {
    const p = pairing();
    commitWitnessesFromRecord('antigravity', 'antigravity:s1', {
      type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_shell', args: { CommandLine: '"git log --oneline"' } }],
    }, p);
    expect(p.get('antigravity:pending')).toBeUndefined();
    const result = commitWitnessesFromRecord('antigravity', 'antigravity:s1', {
      type: 'GENERIC', source: 'MODEL', content: 'Output:\n[main 4d5e6f7a8] something',
    }, p);
    expect(result).toEqual([]);
  });
});
