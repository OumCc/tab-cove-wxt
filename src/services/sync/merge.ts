/** 同步内容的三方合并与首次关联。位置作为一个字段，容器按归属自下而上复活。 */
import { normalizeContent } from './document.ts';
import { jsonEqual } from './json.ts';
import { keysBetween } from './orderKey.ts';
import type { Extra, SyncCollection, SyncContent, SyncSpace, SyncTab } from './types.ts';
import { validateContent } from './validation.ts';

interface Entity { id: string; order: string }

function pick<T>(base: T | undefined, local: T, remote: T): T {
  if (jsonEqual(local, remote) || jsonEqual(base, remote)) return local;
  return remote;
}

function ownValue(fields: Extra | undefined, key: string): unknown {
  return fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function mergeExtra(base: Extra | undefined, local: Extra, remote: Extra): Extra {
  const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(local), ...Object.keys(remote)]);
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    const value = pick(ownValue(base, key), ownValue(local, key), ownValue(remote, key));
    if (value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function mergeSpace(base: SyncSpace, local: SyncSpace, remote: SyncSpace): SyncSpace {
  return {
    id: base.id,
    name: pick(base.name, local.name, remote.name),
    order: pick(base.order, local.order, remote.order),
    extra: mergeExtra(base.extra, local.extra, remote.extra),
  };
}

function mergeCollection(base: SyncCollection, local: SyncCollection, remote: SyncCollection): SyncCollection {
  const [spaceId, order] = pick([base.spaceId, base.order], [local.spaceId, local.order], [remote.spaceId, remote.order]);
  const groupColor = pick(base.groupColor, local.groupColor, remote.groupColor);
  return {
    id: base.id, spaceId, order,
    name: pick(base.name, local.name, remote.name),
    ...(groupColor === undefined ? {} : { groupColor }),
    extra: mergeExtra(base.extra, local.extra, remote.extra),
  };
}

function mergeTab(base: SyncTab, local: SyncTab, remote: SyncTab): SyncTab {
  const [collectionId, order] = pick(
    [base.collectionId, base.order], [local.collectionId, local.order], [remote.collectionId, remote.order],
  );
  return {
    id: base.id, collectionId, order,
    title: pick(base.title, local.title, remote.title),
    url: pick(base.url, local.url, remote.url),
    extra: mergeExtra(base.extra, local.extra, remote.extra),
  };
}

function byId<T extends Entity>(items: T[]): Map<string, T> {
  return new Map(items.map(item => [item.id, item]));
}

interface EntityMaps<T extends Entity> {
  base: Map<string, T>;
  local: Map<string, T>;
  remote: Map<string, T>;
  merged: Map<string, T>;
}

function mergeEntities<T extends Entity>(
  baseItems: T[], localItems: T[], remoteItems: T[], mergeFields: (base: T, local: T, remote: T) => T,
): EntityMaps<T> {
  const base = byId(baseItems);
  const local = byId(localItems);
  const remote = byId(remoteItems);
  const merged = new Map<string, T>();
  for (const id of new Set([...local.keys(), ...remote.keys()])) {
    const ancestor = base.get(id);
    const left = local.get(id);
    const right = remote.get(id);
    if (!ancestor) {
      // 同 ID 新增的不同字段都取远端值，远端缺省的可选字段也按缺省保留。
      merged.set(id, (right ?? left)!);
    } else if (left && right) {
      merged.set(id, mergeFields(ancestor, left, right));
    }
  }
  return { base, local, remote, merged };
}

function deletedContainers<T extends Entity>({ base, local, remote }: EntityMaps<T>) {
  const deleted = new Map<string, { side: 'local' | 'remote'; survivor: T }>();
  for (const id of base.keys()) {
    const left = local.get(id);
    const right = remote.get(id);
    if (left && !right) deleted.set(id, { side: 'remote', survivor: left });
    else if (right && !left) deleted.set(id, { side: 'local', survivor: right });
  }
  return deleted;
}

function merge(base: SyncContent | null, local: SyncContent, remote: SyncContent): SyncContent {
  const spaces = mergeEntities(base?.spaces ?? [], local.spaces, remote.spaces, mergeSpace);
  const collections = mergeEntities(base?.collections ?? [], local.collections, remote.collections, mergeCollection);
  const tabs = mergeEntities(base?.tabs ?? [], local.tabs, remote.tabs, mergeTab);
  const deletedSpaces = deletedContainers(spaces);
  const deletedCollections = deletedContainers(collections);

  // Q-001：比较结果若把原有子项留在待删除的父级，先沿用删除方移出子项的位置。
  for (const collection of collections.merged.values()) {
    const deletion = deletedSpaces.get(collection.spaceId);
    if (deletion && collections.base.get(collection.id)?.spaceId === collection.spaceId) {
      const { spaceId, order } = collections[deletion.side].get(collection.id)!;
      collections.merged.set(collection.id, { ...collection, spaceId, order });
    }
  }
  for (const tab of tabs.merged.values()) {
    const deletion = deletedCollections.get(tab.collectionId);
    if (deletion && tabs.base.get(tab.id)?.collectionId === tab.collectionId) {
      const { collectionId, order } = tabs[deletion.side].get(tab.id)!;
      tabs.merged.set(tab.id, { ...tab, collectionId, order });
    }
  }

  // 从卡片往上补齐被删除的容器，包含刚因卡片复活的集合所引用的空间。
  for (const tab of tabs.merged.values()) {
    const deletion = deletedCollections.get(tab.collectionId);
    if (deletion) collections.merged.set(tab.collectionId, deletion.survivor);
  }
  for (const collection of collections.merged.values()) {
    const deletion = deletedSpaces.get(collection.spaceId);
    if (deletion) spaces.merged.set(collection.spaceId, deletion.survivor);
  }

  return {
    spaces: [...spaces.merged.values()],
    collections: [...collections.merged.values()],
    tabs: [...tabs.merged.values()],
    preferences: {
      saveDisposition: pick(base?.preferences.saveDisposition, local.preferences.saveDisposition, remote.preferences.saveDisposition),
      restoreMode: pick(base?.preferences.restoreMode, local.preferences.restoreMode, remote.preferences.restoreMode),
      extra: mergeExtra(base?.preferences.extra, local.preferences.extra, remote.preferences.extra),
    },
    dataExtra: mergeExtra(base?.dataExtra, local.dataExtra, remote.dataExtra),
    envelopeExtra: mergeExtra(base?.envelopeExtra, local.envelopeExtra, remote.envelopeExtra),
  };
}

function checkedContent(content: SyncContent): SyncContent {
  const normalized = normalizeContent(content);
  validateContent(normalized);
  return normalized;
}

/** 以共同基线合并本机和远端。字段冲突取远端，合并结果不合法时抛出 SyncContentError。 */
export function mergeContent(base: SyncContent, local: SyncContent, remote: SyncContent): SyncContent {
  return checkedContent(merge(base, local, remote));
}

function pairSpaces(local: SyncSpace[], remote: SyncSpace[]): Map<string, string> {
  const localIds = new Set(local.map(space => space.id));
  const remoteIds = new Set(remote.map(space => space.id));
  const available = new Map<string, string[]>();
  for (const space of remote.toReversed()) {
    if (localIds.has(space.id)) continue;
    const ids = available.get(space.name);
    if (ids) ids.push(space.id);
    else available.set(space.name, [space.id]);
  }

  const pairedTo = new Map<string, string>();
  for (const space of local) {
    if (remoteIds.has(space.id)) continue;
    const match = available.get(space.name)?.pop();
    if (match !== undefined) pairedTo.set(space.id, match);
  }
  return pairedTo;
}

function appendLocalItems<T extends Entity>(merged: T[], local: T[], remote: T[], parentId: (item: T) => string): T[] {
  const remoteIds = new Set(remote.map(item => item.id));
  const lastRemoteKey = new Map(remote.map(item => [parentId(item), item.order]));
  const appended = new Map<string, string[]>();
  for (const item of local) {
    const parent = parentId(item);
    if (remoteIds.has(item.id) || !lastRemoteKey.has(parent)) continue;
    const ids = appended.get(parent);
    if (ids) ids.push(item.id);
    else appended.set(parent, [item.id]);
  }

  const orders = new Map<string, string>();
  for (const [parent, ids] of appended) {
    const keys = keysBetween(lastRemoteKey.get(parent)!, null, ids.length);
    for (const [index, id] of ids.entries()) orders.set(id, keys[index]!);
  }
  return merged.map(item => {
    const order = orders.get(item.id);
    return order === undefined ? item : { ...item, order };
  });
}

/** 首次关联时配对同名空间并合并两边，本机独有内容保持相对顺序排在云端之后。 */
export function mergeKeepBoth(local: SyncContent, remote: SyncContent): SyncContent {
  const orderedLocal = normalizeContent(local);
  const orderedRemote = normalizeContent(remote);
  const pairedTo = pairSpaces(orderedLocal.spaces, orderedRemote.spaces);
  const rewrittenLocal = {
    ...orderedLocal,
    spaces: orderedLocal.spaces.filter(space => !pairedTo.has(space.id)),
    collections: orderedLocal.collections.map(collection => {
      const spaceId = pairedTo.get(collection.spaceId);
      return spaceId === undefined ? collection : { ...collection, spaceId };
    }),
  };
  const merged = merge(null, rewrittenLocal, orderedRemote);
  return checkedContent({
    ...merged,
    spaces: appendLocalItems(merged.spaces, rewrittenLocal.spaces, orderedRemote.spaces, () => ''),
    collections: appendLocalItems(merged.collections, rewrittenLocal.collections, orderedRemote.collections, item => item.spaceId),
    tabs: appendLocalItems(merged.tabs, rewrittenLocal.tabs, orderedRemote.tabs, item => item.collectionId),
  });
}
