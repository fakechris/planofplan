import { describe, expect, test } from 'bun:test';
import {
  commitMessagesFromCommand,
  execCommandsFromScript,
  isGitCommitCommand,
  messageWitnessesOfCommand,
} from '../src/commit-witness.ts';

/**
 * `<<` 不是 heredoc 开头时 shellSegments 必须能走完(INV-4001)。
 * 修复前这些调用全部死循环,用例靠 bun 的 5 秒超时才会失败——所以这里只断言
 * "能返回"和返回值,不做计时。
 */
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
  ];

  for (const [label, command, subjects] of notOpeners) {
    test(`${label}:及时返回,消息不多不少`, () => {
      expect(isGitCommitCommand(command)).toBe(true);
      const messages = commitMessagesFromCommand(command);
      expect(messages.map((message) => message.subject)).toEqual(subjects);
      expect(messageWitnessesOfCommand('s', command, 1_000).length).toBe(messages.length);
    });
  }

  test('codex exec 脚本里的同一段命令:取出的 cmd 能解析', () => {
    const script = 'const out = await tools.exec_command({ cmd: "git commit -m \\"x\\" && read v <<< \\"$branch\\"" });';
    const commands = execCommandsFromScript(script);
    expect(commands).toHaveLength(1);
    expect(commitMessagesFromCommand(commands[0]!).map((message) => message.subject)).toEqual(['x']);
  });
});

describe('合法 heredoc 的行为不变 (INV-4001 回归)', () => {
  test("-F - <<'EOF':subject 与 body 都取到", () => {
    expect(commitMessagesFromCommand("git commit -q -F - <<'EOF'\nfix: 标题一行\n\n正文第一行\n正文第二行\nEOF")).toEqual([
      { subject: 'fix: 标题一行', body: '正文第一行\n正文第二行' },
    ]);
  });

  test('<<-EOF 与紧贴写法 cat<<EOF 都认', () => {
    expect(commitMessagesFromCommand('git commit -F - <<-EOF\n\ttabbed subject\nEOF')).toEqual([{ subject: 'tabbed subject', body: '' }]);
    expect(isGitCommitCommand('cat<<EOF >/dev/null\ngit commit -m x\nEOF')).toBe(false);
  });

  test('引号里的 heredoc 开头:-m "$(cat <<\'EOF\' …)" 取到正文', () => {
    expect(commitMessagesFromCommand(`git commit -m "$(cat <<'EOF'\nquoted subject\nEOF\n)"`)).toEqual([
      { subject: 'quoted subject', body: '' },
    ]);
  });

  test('<<< herestring(引号不带转义)照常', () => {
    expect(commitMessagesFromCommand('git commit -m x <<< "t"')).toEqual([{ subject: 'x', body: '' }]);
  });
});
