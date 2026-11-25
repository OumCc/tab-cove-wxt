/** 同步内容的规范顺序、线上格式和比较规则。 */
import type { LibraryDocument } from '../../types/core.ts';
import { jsonEqual } from './json.ts';
import { SYNC_ENC_NONE, SYNC_FORMAT, SYNC_FORMAT_VERSION } from './types.ts';
import type { SyncContent, SyncDocument } from './types.ts';

interface OrderedEntity { id: string; order: string }

function compareOrder(a: OrderedEntity, b: OrderedEntity): number {
  if (a.order !== b.order) return a.order < b.order ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** 按父级的规范位置、排序键和 ID 排列实体数组，保留输入对象和数组。 */
export function normalizeContent(content: SyncContent): SyncContent {
  const spaces = content.spaces.toSorted(compareOrder);
  const spaceRanks = new Map(spaces.map((space, rank) => [space.id, rank]));
  const collections = content.collections.toSorted((a, b) =>
    (spaceRanks.get(a.spaceId) ?? -1) - (spaceRanks.get(b.spaceId) ?? -1) || compareOrder(a, b));
  const collectionRanks = new Map(collections.map((collection, rank) => [collection.id, rank]));
  const tabs = content.tabs.toSorted((a, b) =>
    (collectionRanks.get(a.collectionId) ?? -1) - (collectionRanks.get(b.collectionId) ?? -1) || compareOrder(a, b));
  return { ...content, spaces, collections, tabs };
}

/** 组装待编码的 JSON 对象。已知字段以当前内容为准，保留各层的未知字段。 */
export function toWire({ content, writtenBy }: SyncDocument) {
  const { spaces, collections, tabs, preferences, dataExtra, envelopeExtra } = content;
  return {
    ...envelopeExtra,
    format: SYNC_FORMAT,
    formatVersion: SYNC_FORMAT_VERSION,
    enc: SYNC_ENC_NONE,
    data: {
      ...dataExtra,
      spaces: spaces.map(({ id, name, order, extra }) => ({ ...extra, id, name, order })),
      collections: collections.map(({ id, spaceId, name, groupColor, order, extra }) => {
        const collection = { ...extra, id, spaceId, name, groupColor, order };
        if (groupColor === undefined) delete collection.groupColor;
        return collection;
      }),
      tabs: tabs.map(({ id, collectionId, title, url, order, extra }) =>
        ({ ...extra, id, collectionId, title, url, order })),
      preferences: {
        ...preferences.extra,
        saveDisposition: preferences.saveDisposition,
        restoreMode: preferences.restoreMode,
      },
    },
    writtenBy: { deviceId: writtenBy.deviceId, at: writtenBy.at },
  };
}

/** 推送前用当前设备和传入的时间生成完整写入者信息。 */
export function createDocument(content: SyncContent, deviceId: string, nowMs: number): SyncDocument {
  return { content, writtenBy: { deviceId, at: new Date(nowMs).toISOString() } };
}

function sameEntities<T extends OrderedEntity>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(b.map(item => [item.id, item]));
  return a.every(item => jsonEqual(item, byId.get(item.id)));
}

/** 比较解码后的同步内容，按 ID 对应实体，并比较已知字段和未知字段。 */
export function sameContent(a: SyncContent, b: SyncContent): boolean {
  if (a === b) return true;
  return sameEntities(a.spaces, b.spaces)
    && sameEntities(a.collections, b.collections)
    && sameEntities(a.tabs, b.tabs)
    && jsonEqual(a.preferences, b.preferences)
    && jsonEqual(a.dataExtra, b.dataExtra)
    && jsonEqual(a.envelopeExtra, b.envelopeExtra);
}

/** 比较本机可写回的内容与当前资料库，忽略 schemaVersion 和 revision。 */
export function sameLibraryContent(restored: Pick<LibraryDocument, 'spaces' | 'preferences'>, library: LibraryDocument): boolean {
  return jsonEqual(restored.spaces, library.spaces) && jsonEqual(restored.preferences, library.preferences);
}
