/** 校验远端信封和同步内容，共享字段与父级约束。 */
import type { GroupColor } from '../../types/core.ts';
import { GROUP_COLORS, validUrl, validateLibrary } from '../libraryModel.ts';
import { normalizeContent } from './document.ts';
import { isValidOrderKey } from './orderKey.ts';
import { restoreContent } from './projection.ts';
import { SYNC_ENC_NONE, SYNC_FORMAT, SYNC_FORMAT_VERSION } from './types.ts';
import type { RemoteParseResult, SyncCollection, SyncContent, SyncPreferences, SyncSpace, SyncTab } from './types.ts';

type ContentFields = {
  spaces: Omit<SyncSpace, 'extra'>[];
  collections: Omit<SyncCollection, 'extra'>[];
  tabs: Omit<SyncTab, 'extra'>[];
  preferences: Omit<SyncPreferences, 'extra'>;
};

/** 合并结果的字段、唯一性或父级引用校验失败。 */
export class SyncContentError extends Error {
  override name = 'SyncContentError';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkIdentity(item: unknown, label: string, ids: Set<string>): asserts item is Record<string, unknown> & { id: string } {
  if (!isRecord(item)) throw new SyncContentError(`invalid ${label} object`);
  if (typeof item.id !== 'string' || item.id.length === 0) throw new SyncContentError(`invalid ${label} id`);
  if (!isValidOrderKey(item.order)) throw new SyncContentError(`invalid ${label} order key`);
  if (ids.has(item.id)) throw new SyncContentError('duplicate entity id');
  ids.add(item.id);
}

function checkContentFields(value: unknown): asserts value is ContentFields & Record<string, unknown> {
  if (!isRecord(value)) throw new SyncContentError('data must be an object');
  const { spaces, collections, tabs, preferences } = value;
  if (!Array.isArray(spaces) || !Array.isArray(collections) || !Array.isArray(tabs)) {
    throw new SyncContentError('data must contain three entity arrays');
  }
  if (!isRecord(preferences)) throw new SyncContentError('preferences must be an object');
  if (preferences.saveDisposition !== 'ask' && preferences.saveDisposition !== 'keep' && preferences.saveDisposition !== 'close') {
    throw new SyncContentError('invalid saveDisposition');
  }
  if (preferences.restoreMode !== 'ask' && preferences.restoreMode !== 'tabs' && preferences.restoreMode !== 'group') {
    throw new SyncContentError('invalid restoreMode');
  }

  const ids = new Set<string>();
  const spaceIds = new Set<string>();
  const collectionIds = new Set<string>();
  for (const space of spaces) {
    checkIdentity(space, 'space', ids);
    if (!isNonBlank(space.name)) throw new SyncContentError('invalid space name');
    spaceIds.add(space.id);
  }
  for (const collection of collections) {
    checkIdentity(collection, 'collection', ids);
    if (!isNonBlank(collection.name)) throw new SyncContentError('invalid collection name');
    if (Object.hasOwn(collection, 'groupColor') && !GROUP_COLORS.includes(collection.groupColor as GroupColor)) {
      throw new SyncContentError('invalid groupColor');
    }
    if (typeof collection.spaceId !== 'string' || !spaceIds.has(collection.spaceId)) {
      throw new SyncContentError('missing parent space');
    }
    collectionIds.add(collection.id);
  }
  for (const tab of tabs) {
    checkIdentity(tab, 'tab', ids);
    if (!isNonBlank(tab.title)) throw new SyncContentError('invalid tab title');
    if (!validUrl(tab.url)) throw new SyncContentError('invalid tab URL');
    if (typeof tab.collectionId !== 'string' || !collectionIds.has(tab.collectionId)) {
      throw new SyncContentError('missing parent collection');
    }
  }
}

/** 检查解码后的远端信封，区分需要升级与文档不合法，保留兼容的未知字段。 */
export function parseRemoteDocument(value: unknown): RemoteParseResult {
  if (!isRecord(value)) return { kind: 'invalid', reason: 'document must be an object' };
  const { format, formatVersion, enc, writtenBy, data, ...envelopeExtra } = value;
  if (format !== SYNC_FORMAT) return { kind: 'invalid', reason: 'invalid format' };
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) {
    return { kind: 'invalid', reason: 'invalid formatVersion' };
  }
  if (formatVersion > SYNC_FORMAT_VERSION) return { kind: 'unsupported', reason: 'format-version' };
  if (typeof enc !== 'string') return { kind: 'invalid', reason: 'invalid enc' };
  if (enc !== SYNC_ENC_NONE) return { kind: 'unsupported', reason: 'encryption' };
  if (!isRecord(writtenBy) || typeof writtenBy.deviceId !== 'string' || typeof writtenBy.at !== 'string') {
    return { kind: 'invalid', reason: 'invalid writtenBy' };
  }

  try {
    checkContentFields(data);
  } catch (error) {
    if (error instanceof SyncContentError) return { kind: 'invalid', reason: error.message };
    throw error;
  }
  const { spaces, collections, tabs, preferences, ...dataExtra } = data;
  const { saveDisposition, restoreMode, ...extra } = preferences;
  const content = normalizeContent({
    spaces: spaces.map(({ id, name, order, ...extra }) => ({ id, name, order, extra })),
    collections: collections.map(({ id, spaceId, name, groupColor, order, ...extra }) => ({
      id, spaceId, name, order, extra, ...(groupColor === undefined ? {} : { groupColor }),
    })),
    tabs: tabs.map(({ id, collectionId, title, url, order, ...extra }) => ({ id, collectionId, title, url, order, extra })),
    preferences: { saveDisposition, restoreMode, extra },
    dataExtra,
    envelopeExtra,
  });
  return { kind: 'ok', document: { content, writtenBy: { deviceId: writtenBy.deviceId, at: writtenBy.at } } };
}

/** 写回和推送前校验合并内容，失败时抛出 SyncContentError。 */
export function validateContent(content: SyncContent): void {
  checkContentFields(content);
  try {
    validateLibrary({ schemaVersion: 1, revision: 0, ...restoreContent(content) });
  } catch {
    throw new SyncContentError('invalid restored library');
  }
}
