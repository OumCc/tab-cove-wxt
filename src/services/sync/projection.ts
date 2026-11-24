/** 本机资料库和同步内容之间的转换。归属和顺序由父级 ID 及排序键表示。 */
import type { LibraryDocument } from '../../types/core.ts';
import { normalizeContent } from './document.ts';
import { keysBetween } from './orderKey.ts';
import type { SyncCollection, SyncContent, SyncSpace, SyncTab } from './types.ts';

function byParent<T>(items: T[], parentId: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const parent = parentId(item);
    const group = groups.get(parent);
    if (group) group.push(item);
    else groups.set(parent, [item]);
  }
  return groups;
}

function anchorKeys(items: { id: string }[], base: { id: string; order: string }[]): (string | undefined)[] {
  const anchors = new Array<string | undefined>(items.length);
  const ranks = new Map(base.map((item, rank) => [item.id, rank]));
  const tailRanks: number[] = [];
  const tailIndices: number[] = [];
  const predecessors = new Array<number>(items.length);

  // ID 唯一，公共子序列等价于基线名次的递增子序列。二分定位每个长度的最小末尾名次。
  for (const [index, item] of items.entries()) {
    const rank = ranks.get(item.id);
    if (rank === undefined) continue;
    let low = 0;
    let high = tailRanks.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (tailRanks[mid]! < rank) low = mid + 1;
      else high = mid;
    }
    predecessors[index] = tailIndices[low - 1] ?? -1;
    tailRanks[low] = rank;
    tailIndices[low] = index;
  }

  for (let index = tailIndices.at(-1) ?? -1; index >= 0; index = predecessors[index]!) {
    anchors[index] = base[ranks.get(items[index]!.id)!]!.order;
  }
  return anchors;
}

function projectKeys(items: { id: string }[], base: { id: string; order: string }[]): string[] {
  if (base.length === 0) return keysBetween(null, null, items.length);
  const anchors = anchorKeys(items, base);
  const keys = new Array<string>(items.length);
  let left: string | null = null;
  let index = 0;
  while (index < items.length) {
    const anchor = anchors[index];
    if (anchor !== undefined) {
      keys[index++] = anchor;
      left = anchor;
      continue;
    }

    // Q-020：同键的右侧锚点和新项一起赋键，直到遇到更大的右界。
    let right = index + 1;
    while (right < items.length && (anchors[right] === undefined || anchors[right] === left)) right++;
    const gap = keysBetween(left, anchors[right] ?? null, right - index);
    for (const key of gap) keys[index++] = key;
  }
  return keys;
}

/** 展平本机资料库，沿用可保留的基线排序键和各层未知字段。 */
export function projectLibrary(library: LibraryDocument, base: SyncContent | null): SyncContent {
  const baseline = base && normalizeContent(base);
  const baseCollections = byParent(baseline?.collections ?? [], collection => collection.spaceId);
  const baseTabs = byParent(baseline?.tabs ?? [], tab => tab.collectionId);
  const spaceExtras = new Map(baseline?.spaces.map(space => [space.id, space.extra]));
  const collectionExtras = new Map(baseline?.collections.map(collection => [collection.id, collection.extra]));
  const tabExtras = new Map(baseline?.tabs.map(tab => [tab.id, tab.extra]));

  const spaces: SyncSpace[] = [];
  const collections: SyncCollection[] = [];
  const tabs: SyncTab[] = [];
  const spaceKeys = projectKeys(library.spaces, baseline?.spaces ?? []);
  for (const [spaceIndex, space] of library.spaces.entries()) {
    const spaceId = space.id;
    spaces.push({ id: spaceId, name: space.name, order: spaceKeys[spaceIndex]!, extra: spaceExtras.get(spaceId) ?? {} });

    const collectionKeys = projectKeys(space.collections, baseCollections.get(spaceId) ?? []);
    for (const [collectionIndex, collection] of space.collections.entries()) {
      const { id, name, groupColor } = collection;
      collections.push({
        id, spaceId, name, order: collectionKeys[collectionIndex]!, extra: collectionExtras.get(id) ?? {},
        ...(groupColor === undefined ? {} : { groupColor }),
      });

      const tabKeys = projectKeys(collection.tabs, baseTabs.get(id) ?? []);
      for (const [tabIndex, tab] of collection.tabs.entries()) {
        tabs.push({
          id: tab.id, collectionId: id, title: tab.title, url: tab.url,
          order: tabKeys[tabIndex]!, extra: tabExtras.get(tab.id) ?? {},
        });
      }
    }
  }

  const { saveDisposition, restoreMode } = library.preferences;
  return normalizeContent({
    spaces, collections, tabs,
    preferences: { saveDisposition, restoreMode, extra: baseline?.preferences.extra ?? {} },
    dataExtra: baseline?.dataExtra ?? {},
    envelopeExtra: baseline?.envelopeExtra ?? {},
  });
}

/** 从通过校验的内容还原本机资料库字段，供写回方组合 schemaVersion 和 revision。 */
export function restoreContent(content: SyncContent): Pick<LibraryDocument, 'spaces' | 'preferences'> {
  const normalized = normalizeContent(content);
  const collections = byParent(normalized.collections, collection => collection.spaceId);
  const tabs = byParent(normalized.tabs, tab => tab.collectionId);
  const { saveDisposition, restoreMode } = content.preferences;
  return {
    spaces: normalized.spaces.map(space => ({
      id: space.id,
      name: space.name,
      collections: (collections.get(space.id) ?? []).map(({ id, name, groupColor }) => ({
        id, name,
        ...(groupColor === undefined ? {} : { groupColor }),
        tabs: (tabs.get(id) ?? []).map(({ id, title, url }) => ({ id, title, url })),
      })),
    })),
    preferences: { saveDisposition, restoreMode },
  };
}
