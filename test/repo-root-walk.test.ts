import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { _clearRepoCache, _repoWalkStatCount, repoRootOf } from '../src/repos.ts';

// repoRootOf 从一个路径往上找最近的 git 仓库。此前结果按路径缓存:工具输出里成千上万条
// 不同的路径各自走满 16 层、每层一次 stat。INV-3624 接入 LumenBox 后一份 7MB 的 transcript
// 因此跑了约一百万次 stat(整个首轮回填 21 分钟)。现在按目录记住往上走的结果,每个目录
// 只 stat 一次。这里用旧算法原样作参照,证明答案逐位相同。

/** 旧算法(按路径缓存),原样照抄,作参照。 */
function referenceRootOf(path: string, cache: Map<string, string | undefined>): string | undefined {
  const cached = cache.get(path);
  if (cached !== undefined || cache.has(path)) return cached;
  let dir = path;
  for (let i = 0; i < 16 && dir.length > 1; i++) {
    try {
      const st = statSync(`${dir}/.git`);
      if (st.isDirectory() || st.isFile()) {
        const marker = `${dir}/.git`;
        let root = dir;
        try {
          if (statSync(marker).isFile()) {
            const match = readFileSync(marker, 'utf8').match(/gitdir:\s*(.+)/);
            if (match) {
              let gitDir = match[1]!.trim();
              if (gitDir.includes('$GIT_DIR')) gitDir = gitDir.replace(/\$GIT_DIR/g, dir);
              const stripped = gitDir.replace(/\/worktrees\/[^/]+$/, '');
              const parent = dirname(stripped);
              if (parent && parent !== '.' && existsSync(parent)) root = parent;
            }
          }
        } catch {
          /* keep dir as root */
        }
        cache.set(path, root);
        return root;
      }
    } catch {
      /* no marker here */
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  cache.set(path, undefined);
  return undefined;
}

const DEPTH = 26;

function chain(base: string, name: string): string[] {
  const dirs: string[] = [];
  let dir = join(base, name);
  for (let i = 1; i <= DEPTH; i++) {
    dir = join(dir, `d${i}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
  }
  return dirs;
}

/** 确定性洗牌(线性同余),让深层与浅层的出发顺序交错。 */
function shuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('repoRootOf 按目录记住往上走的结果 (INV-3624)', () => {
  test('答案与旧算法逐位相同:各层出发、有无标记、worktree 的 .git 文件、预算边界、不存在的路径', () => {
    const base = mkdtempSync(join(tmpdir(), 'planofplan-repo-walk-'));
    try {
      const plain = chain(base, 'plain');
      const late = chain(base, 'late'); // 标记在第 20 层:从浅处出发够得着,从深处出发不够
      mkdirSync(join(late[19], '.git'), { recursive: true });
      const worktree = chain(base, 'wt'); // 第 5 层是 .git 文件,指向主仓库的 worktree
      mkdirSync(join(base, 'wt-main', '.git', 'worktrees', 'w5'), { recursive: true });
      writeFileSync(join(worktree[4], '.git'), `gitdir: ${join(base, 'wt-main', '.git', 'worktrees', 'w5')}\n`);
      const two = chain(base, 'two'); // 两个标记:第 2 层与第 18 层,取最近的
      mkdirSync(join(two[1], '.git'), { recursive: true });
      mkdirSync(join(two[17], '.git'), { recursive: true });
      const dangling = chain(base, 'dangling'); // .git 文件指向不存在的地方:保留目录本身
      writeFileSync(join(dangling[9], '.git'), 'gitdir: /nonexistent/main/.git/worktrees/x\n');

      const starts: string[] = [];
      for (const dirs of [plain, late, worktree, two, dangling]) {
        starts.push(join(dirs[0], '..', 'shallow-file'));
        for (let depth = 1; depth <= DEPTH; depth++) starts.push(join(dirs[depth - 1], 'f.txt'));
      }
      // 文件系统根附近。
      starts.push('/planofplan-nonexistent-top', '/planofplan-nonexistent-top/a/b/c');
      // 已不存在的子目录:上面有仓库的、够不着的、悬空 .git 文件的;同一条经两次走,
      // 第二次从「已知不存在」的那一层接续。
      for (const dirs of [plain, late, worktree, two, dangling]) {
        starts.push(join(dirs[2], 'gone', 'a', 'b', 'c.txt'), join(dirs[2], 'gone', 'other', 'd.txt'), join(dirs[22], 'gone', 'e.txt'));
      }

      for (const order of [starts, [...starts].reverse(), shuffle(starts, 7), shuffle(starts, 11)]) {
        _clearRepoCache();
        expect(order.map((path) => repoRootOf(path))).toEqual(order.map((path) => referenceRootOf(path, new Map())));
      }
      // 几个具体期望,防止参照本身写错。往上是变浅:d20 的标记只对 d20 及更深的路径可见,
      // 且最多 15 层。
      expect(referenceRootOf(join(late[19], 'f'), new Map())).toBe(late[19]);
      expect(referenceRootOf(join(late[24], 'f'), new Map())).toBe(late[19]);
      expect(referenceRootOf(join(late[18], 'f'), new Map())).toBeUndefined();
      // d21 出发:第 5 层的标记在 17 层之外,够不着;d19 出发正好 15 层。
      expect(referenceRootOf(join(worktree[18], 'f'), new Map())).toBe(join(base, 'wt-main'));
      expect(referenceRootOf(join(worktree[19], 'f'), new Map())).toBeUndefined();
      expect(referenceRootOf(join(two[10], 'f'), new Map())).toBe(two[1]);
      expect(referenceRootOf(join(two[20], 'f'), new Map())).toBe(two[17]);
      expect(referenceRootOf(join(dangling[14], 'f'), new Map())).toBe(dangling[9]);
      expect(referenceRootOf(join(dangling[9], 'f'), new Map())).toBe(dangling[9]);
      expect(referenceRootOf(join(dangling[3], 'f'), new Map())).toBeUndefined();
      expect(referenceRootOf('/planofplan-nonexistent-top/a/b/c', new Map())).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('每个目录只 stat 一次:各有自己目录的路径按目录数计,同一条深链上的上千条路径只走一遍', () => {
    const base = mkdtempSync(join(tmpdir(), 'planofplan-repo-walk-'));
    try {
      const root = join(base, 'proj');
      mkdirSync(join(root, '.git'), { recursive: true });
      const uniqueLeaves: string[] = [];
      for (let i = 0; i < 200; i++) {
        const dir = join(root, 'a', 'b', 'c', `leaf-${i}`);
        mkdirSync(dir, { recursive: true });
        uniqueLeaves.push(join(dir, 'file.txt'), join(dir, 'nested', 'deeper', 'x.ts'));
      }
      // 旧算法:file.txt 每条 6 次 stat,x.ts 每条 8 次。
      const referenceStats = uniqueLeaves.reduce((sum, path) => sum + (path.includes('/nested/') ? 8 : 6), 0);
      _clearRepoCache();
      for (const path of uniqueLeaves) expect(repoRootOf(path)).toBe(root);
      const stats = _repoWalkStatCount();
      // 每个不同的目录各一次:proj、a、b、c,加上每个 leaf 下的 file.txt、leaf、x.ts、deeper、nested。
      expect(stats).toBe(4 + 200 * 5);
      expect(stats).toBeLessThan(referenceStats / 2);

      // 同一条不存在的深链上两千个文件:旧算法每条走满 16 次,共三万二千次。
      // 第一条把文件名与链上预算内的 15 层各 stat 一次,并记下这些目录不存在;
      // 之后同一棵树下的文件名直接从已知的那一层接续,一次 stat 也不再花。
      _clearRepoCache();
      const shared = Array.from({ length: 2_000 }, (_, i) => `/planofplan-absent-${base.slice(-6)}/${'x/'.repeat(20)}file-${i}.txt`);
      for (const path of shared) expect(repoRootOf(path)).toBeUndefined();
      expect(_repoWalkStatCount()).toBe(1 + 15);
      expect(_repoWalkStatCount()).toBeLessThan((2_000 * 16) / 10);
      expect(referenceRootOf(shared[0]!, new Map())).toBeUndefined();

      // 再问一遍:命中按路径的缓存,零 stat。
      const before = _repoWalkStatCount();
      for (const path of shared) repoRootOf(path);
      expect(_repoWalkStatCount()).toBe(before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('已知不存在的目录,其下的路径不再逐层 stat(macOS 上 /home 是 autofs,碰一下要等十几毫秒)', () => {
    _clearRepoCache();
    const absent = `/planofplan-absent-${process.pid}/a/b`;
    expect(repoRootOf(`${absent}/f.txt`)).toBeUndefined();
    const firstWalk = _repoWalkStatCount();
    // f.txt、b、a、absent 各一次。
    expect(firstWalk).toBe(4);
    // 同一棵不存在的树下更深的路径:下面各级都不存在,直接从已知的那一层接续,零 stat。
    expect(repoRootOf(`${absent}/c/d/e/g.txt`)).toBeUndefined();
    expect(repoRootOf(`${absent}/h`)).toBeUndefined();
    expect(_repoWalkStatCount()).toBe(firstWalk);
    expect(referenceRootOf(`${absent}/c/d/e/g.txt`, new Map())).toBeUndefined();
    // 存在但不在 git 仓库里的目录不算「不存在」:它下面新建的子目录照常各 stat 一次。
    const plain = mkdtempSync(join(tmpdir(), 'planofplan-repo-walk-'));
    try {
      _clearRepoCache();
      expect(repoRootOf(join(plain, 'f'))).toBeUndefined();
      const afterPlain = _repoWalkStatCount();
      expect(repoRootOf(join(plain, 'sub', 'g'))).toBeUndefined();
      expect(_repoWalkStatCount()).toBe(afterPlain + 2);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  test('缓存里记的是「往上有无标记」而不是路径本身:磁盘后来出现标记时,清缓存后能看到', () => {
    const base = mkdtempSync(join(tmpdir(), 'planofplan-repo-walk-'));
    try {
      const deep = join(base, 'x', 'y', 'z', 'w');
      mkdirSync(deep, { recursive: true });
      _clearRepoCache();
      expect(repoRootOf(join(deep, 'f'))).toBeUndefined();
      expect(repoRootOf(join(deep, 'g', 'h'))).toBeUndefined();
      mkdirSync(join(base, 'x', '.git'), { recursive: true });
      // 进程内的缓存不随磁盘变化(与此前一致)。
      expect(repoRootOf(join(deep, 'i'))).toBeUndefined();
      _clearRepoCache();
      expect(repoRootOf(join(deep, 'i'))).toBe(join(base, 'x'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
