// 每日家务(INV-1329 起):过期配额快照清理 + FTS 死段合并。
// 原先在 daemon 主线程上跑(启动后 3s + 每 6h):批量 DELETE 与 FTS optimize 在
// 1GB+ 的库上是秒级写,期间事件循环整个被按住;写锁再被扫描子进程占着时还要先在
// busy handler 里同步等锁(INV-2076,本机实测 daemon 重启后 API 停摆 10 分钟)。
// 现在 daemon 把它交给 `planofplan db maintain` 子进程(与扫描子进程同一条单飞队列),
// 这里是不依赖进程形态的纯函数,CLI 与测试直接调用。
import { snapshotRetentionDays, type Store } from './db.ts';

export interface HousekeepingResult {
  retentionDays: number;
  pruned: number;
  /** FTS optimize 是否真的执行了(库忙 / 索引未建时为 false,下轮再试)。 */
  optimized: boolean;
}

export function runHousekeeping(store: Store, now = Date.now()): HousekeepingResult {
  const retentionDays = snapshotRetentionDays();
  const pruned = store.pruneSnapshotsBefore(now - retentionDays * 86_400_000);
  const optimized = store.optimizeSearchIndex();
  return { retentionDays, pruned, optimized };
}
