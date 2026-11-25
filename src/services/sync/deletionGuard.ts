/** 删除保护统计，以卡片 ID 判断删除，并分别使用本机、远端的原始总数。 */
import type { SyncContent } from './types.ts';

interface DeletionCount { count: number; total: number }

/** 返回内容中的空间、集合和卡片数。首次关联依据集合数判断是否为空。 */
export function countContent({ spaces, collections, tabs }: SyncContent) {
  return { spaces: spaces.length, collections: collections.length, tabs: tabs.length };
}

/** 统计合并相对本机的流入删除与相对远端的流出删除，含级联移除的卡片。 */
export function assessDeletions({ local, remote, merged }: { local: SyncContent; remote: SyncContent; merged: SyncContent }) {
  const survivors = new Set(merged.tabs.map(tab => tab.id));
  const countMissing = ({ tabs }: SyncContent): DeletionCount => {
    let count = 0;
    for (const tab of tabs) if (!survivors.has(tab.id)) count++;
    return { count, total: tabs.length };
  };
  return { inbound: countMissing(local), outbound: countMissing(remote) };
}

/** 删除至少 200 张，或至少 50 张且占一半以上时触发保护。 */
export function exceedsDeletionThreshold({ count, total }: DeletionCount): boolean {
  return count >= 200 || (count >= 50 && count * 2 >= total);
}
