/** 同步文档 v1 的内核类型。线上未知字段独立保存，便于旧版投影和合并。 */
import type { GroupColor, Preferences } from '../../types/core.ts';

/** 一层对象的未知字段，值沿用解码得到的 JSON。 */
export type Extra = Record<string, unknown>;

export interface SyncSpace { id: string; name: string; order: string; extra: Extra }
export interface SyncCollection { id: string; spaceId: string; name: string; groupColor?: GroupColor; order: string; extra: Extra }
export interface SyncTab { id: string; collectionId: string; title: string; url: string; order: string; extra: Extra }
export interface SyncPreferences extends Preferences { extra: Extra }

/** 参与比较、合并与保存为基线的内容。实体数组按归属、排序键和 ID 规范排列。 */
export interface SyncContent {
  spaces: SyncSpace[];
  collections: SyncCollection[];
  tabs: SyncTab[];
  preferences: SyncPreferences;
  dataExtra: Extra;
  envelopeExtra: Extra;
}

export interface WrittenBy { deviceId: string; at: string }
export interface SyncDocument { content: SyncContent; writtenBy: WrittenBy }

/** 区分可消费的内容、需要升级的格式和无效文档。原因用于诊断。 */
export type RemoteParseResult =
  | { kind: 'ok'; document: SyncDocument }
  | { kind: 'unsupported'; reason: 'format-version' | 'encryption' }
  | { kind: 'invalid'; reason: string };

/** 用于区分同步文档与其他资料库格式的标识。 */
export const SYNC_FORMAT = 'tab-cove-sync';
/** 当前内核能解释的同步文档版本。 */
export const SYNC_FORMAT_VERSION = 1;
/** 当前版本支持的未加密文档标识。 */
export const SYNC_ENC_NONE = 'none';
/** 解压后允许读取的最大字节数。 */
export const MAX_DECODED_BYTES = 64 * 1024 * 1024;
