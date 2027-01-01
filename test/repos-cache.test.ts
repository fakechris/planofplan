import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _clearRepoCache, _repoCacheSize, repoRefOf, repoRootOf, repoUrlOf } from '../src/repos.ts';

/**
 * git 根缓存有上界(INV-4002)。候选路径来自对日志文本的正则,正文里的 and/or、URL 片段、
 * base64 都会进来;以前永不淘汰,扫描内存随会话数线性增长。
 * 断言都用前后差值:同进程里别的用例也会往这个模块级缓存里写条目。
 */
describe('git 根缓存有上界 (INV-4002)', () => {
  test('超过真实路径长度上限的候选不入缓存,结果照常', () => {
    const long = `/${'a'.repeat(600)}`;
    const before = _repoCacheSize();
    expect(repoRootOf(long)).toBeUndefined();
    expect(_repoCacheSize()).toBe(before);
    // 短路径照常缓存:第二次不再碰文件系统(结果相同)
    expect(repoRootOf('/nonexistent-but-short')).toBeUndefined();
    expect(_repoCacheSize()).toBe(before + 1);
    expect(repoRootOf('/nonexistent-but-short')).toBeUndefined();
    expect(_repoCacheSize()).toBe(before + 1);
  }, 10_000);

  test('条目数达到上限后清空重建:两万多个不同候选之后,缓存不超过上限', () => {
    for (let i = 0; i < 20_050; i += 1) repoRootOf(`/nonexistent-${i}`);
    // 清空之后只剩清空后加入的那几十个;上限 2 万,远小于加入的总数
    expect(_repoCacheSize()).toBeLessThanOrEqual(1_000);
  }, 30_000);

  test('真实仓库:两次调用结果一致,origin 的 url 也缓存', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-repos-cache-'));
    try {
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:example/repo.git']);
      const inside = join(repo, 'a', 'b.ts');
      expect(repoRootOf(inside)).toBe(repo);
      expect(repoRootOf(inside)).toBe(repo);
      expect(repoRefOf(inside)).toEqual({ url: 'git@github.com:example/repo.git', root: repo, name: 'repo' });
      expect(repoUrlOf(repo)).toBe('git@github.com:example/repo.git');
      // 目录身份不变:没在 git 里的路径仍是 undefined
      expect(repoRootOf(join(dir, 'elsewhere', 'c.ts'))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('git worktree(.git 是文件):根目录解析到主仓库,两次调用一致,条目进缓存', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pop-repos-cache-'));
    try {
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const git = (args: string[]): string => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      git(['init', '-q', repo]);
      git(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
      const worktree = join(dir, 'wt');
      git(['-C', repo, 'worktree', 'add', '-q', '-b', 'side', worktree]);
      const inside = join(worktree, 'x.ts');
      // .git 文件里的 gitdir 是 git 解析过的规范路径(macOS 上 /var → /private/var)
      const canonical = realpathSync(repo);
      const before = _repoCacheSize();
      expect(repoRootOf(inside)).toBe(canonical);
      expect(repoRootOf(inside)).toBe(canonical);
      expect(_repoCacheSize()).toBe(before + 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
