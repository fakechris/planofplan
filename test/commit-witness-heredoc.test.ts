import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { execCommandsFromScript } from '../src/commit-witness.ts';

/**
 * `<<` 不是 heredoc 开头时 shellSegments 必须能走完(INV-4001)。
 *
 * 修复前这些调用是同步死循环:bun 的用例超时打断不了它(事件循环被占住),
 * 整个 `bun test` 会跟着挂死,而不是给出一个失败的用例。所以解析放在子进程里跑,
 * 由本用例从外部给 deadline——回归时得到的是一个有界的失败。
 * deadline 短于 bun 的 5 秒用例超时,失败信息才是"解析没有返回"而不是泛泛的超时。
 */
const PROBE_DEADLINE_MS = 4_000;
const PROBE_SOURCE = `
  const { commitMessagesFromCommand, isGitCommitCommand, messageWitnessesOfCommand } =
    await import(${JSON.stringify(join(import.meta.dir, '..', 'src', 'commit-witness.ts'))});
  const command = await Bun.stdin.text();
  const messages = commitMessagesFromCommand(command);
  console.log(JSON.stringify({
    isCommit: isGitCommitCommand(command),
    subjects: messages.map((message) => message.subject),
    bodies: messages.map((message) => message.body),
    witnesses: messageWitnessesOfCommand('s', command, 1_000).length,
  }));
`;

type Parsed = { isCommit: boolean; subjects: string[]; bodies: string[]; witnesses: number };

function parseInChildProcess(command: string): Parsed {
  const run = spawnSync(process.execPath, ['-e', PROBE_SOURCE], {
    input: command,
    encoding: 'utf8',
    timeout: PROBE_DEADLINE_MS,
  });
  if (run.error || run.signal != null || run.status !== 0) {
    throw new Error([
      `commitMessagesFromCommand did not finish within ${PROBE_DEADLINE_MS}ms (signal=${run.signal}, status=${run.status})`,
      run.error?.message,
      run.stderr?.trim(),
    ].filter(Boolean).join('\n'));
  }
  return JSON.parse(run.stdout) as Parsed;
}

describe('命令里不是 heredoc 开头的 << 不会让解析死循环 (INV-4001)', () => {
  // 每条都同时带 commit 字样,才会进入 commitMessagesFromCommand;第三项是应取到的 subject
  const notOpeners: Array<[string, string, string[]]> = [
    ['行尾的 <<', 'git commit -m "fix: tail marker" <<', ['fix: tail marker']],
    ['空的引号定界符', "git commit -m x <<''", ['x']],
    ['变量定界符', 'git commit -m x <<$X', ['x']],
    ['只有 <<-', 'git commit -m x <<-', ['x']],
    ['带空格的引号定界符', 'git commit -m x <<"E O F"', ['x']],
    ['herestring 的引号带转义', 'git commit -m x; read v <<< \\"$HOME/x\\"', ['x']],
    ['herestring 紧跟转义引号,再接 heredoc', 'git commit -F - <<\'EOF\'\nsubject\n\nbody\nEOF\nread v <<< \\"$b\\"', ['subject']],
    ['词中间的 <<', 'git commit -m x foo<<$bar', ['x']],
    // 真实样本的形态:codex rollout 里一条多行 exec 命令的结尾
    ['多行命令末尾的 herestring', 'for d in a b; do echo "$d"; done <<< "$cwd_list"\ngit commit -m "fix: fold"', ['fix: fold']],
  ];

  for (const [label, command, subjects] of notOpeners) {
    test(`${label}:及时返回,消息不多不少`, () => {
      const parsed = parseInChildProcess(command);
      expect(parsed.isCommit).toBe(true);
      expect(parsed.subjects).toEqual(subjects);
      expect(parsed.witnesses).toBe(subjects.length);
    });
  }

  test('codex exec 脚本里的同一段命令:取出的 cmd 能解析', () => {
    const script = 'const out = await tools.exec_command({ cmd: "git commit -m \\"x\\" && read v <<< \\"$branch\\"" });';
    const commands = execCommandsFromScript(script);
    expect(commands).toHaveLength(1);
    expect(parseInChildProcess(commands[0]!).subjects).toEqual(['x']);
  });
});

describe('合法 heredoc 的行为不变 (INV-4001 回归)', () => {
  test("-F - <<'EOF':subject 与 body 都取到", () => {
    expect(parseInChildProcess("git commit -q -F - <<'EOF'\nfix: 标题一行\n\n正文第一行\n正文第二行\nEOF")).toEqual({
      isCommit: true,
      subjects: ['fix: 标题一行'],
      bodies: ['正文第一行\n正文第二行'],
      witnesses: 1,
    });
  });

  test('<<-EOF 与紧贴写法 cat<<EOF 都认', () => {
    expect(parseInChildProcess('git commit -F - <<-EOF\n\ttabbed subject\nEOF').subjects).toEqual(['tabbed subject']);
    expect(parseInChildProcess('cat<<EOF >/dev/null\ngit commit -m x\nEOF').isCommit).toBe(false);
  });

  test('引号里的 heredoc 开头:-m "$(cat <<\'EOF\' …)" 取到正文', () => {
    expect(parseInChildProcess(`git commit -m "$(cat <<'EOF'\nquoted subject\nEOF\n)"`).subjects).toEqual(['quoted subject']);
  });

  test('<<< herestring(引号不带转义)照常', () => {
    expect(parseInChildProcess('git commit -m x <<< "t"').subjects).toEqual(['x']);
  });
});
