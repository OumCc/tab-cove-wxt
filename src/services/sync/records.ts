/** 校验端口读出的设置和基线，损坏记录不参与同步。 */
import type {
  DeletionStat, PersistedSyncStatus, SyncBaselineRecord, SyncConnection, SyncCounts, SyncFailure, SyncPhase,
  TabCoveSyncRecord,
} from '../../types/sync.ts';
import { normalizeServerOrigin } from './serverAddress.ts';
import { isSyncFailureKind } from './status.ts';
import type { SyncContent } from './types.ts';
import { validateContent } from './validation.ts';

const phases = new Set<unknown>([
  'disconnected', 'idle', 'syncing', 'awaiting-first-link', 'awaiting-deletion', 'paused',
  'needs-upgrade', 'needs-reauthorization', 'credentials-invalid', 'account-disabled', 'error',
] satisfies SyncPhase[]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function optional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

function isConnection(value: unknown): value is SyncConnection {
  return isRecord(value) && value.provider === 'tabcove-server'
    && typeof value.serverOrigin === 'string'
    && normalizeServerOrigin(value.serverOrigin, { allowInsecureLocal: true }) === value.serverOrigin
    && nonEmpty(value.accessKey) && typeof value.accountLabel === 'string'
    && nonNegativeInteger(value.maxPayloadBytes) && value.maxPayloadBytes > 0
    && nonEmpty(value.linkId) && timestamp(value.connectedAt);
}

function isFailure(value: unknown): value is SyncFailure {
  return isRecord(value) && isSyncFailureKind(value.kind) && timestamp(value.at)
    && optional(value.status, nonNegativeInteger) && optional(value.retryAfterSeconds, nonNegativeInteger)
    && optional(value.code, code => typeof code === 'string') && optional(value.requestId, id => typeof id === 'string');
}

function isCounts(value: unknown): value is SyncCounts {
  return isRecord(value) && nonNegativeInteger(value.spaces) && nonNegativeInteger(value.collections) && nonNegativeInteger(value.tabs);
}

function isDeletionStat(value: unknown): value is DeletionStat {
  return isRecord(value) && nonNegativeInteger(value.count) && nonNegativeInteger(value.total) && value.count <= value.total;
}

function isStatus(value: unknown): value is PersistedSyncStatus {
  return isRecord(value) && phases.has(value.phase)
    && optional(value.lastSuccessAt, timestamp) && optional(value.lastAttemptAt, timestamp)
    && optional(value.retryAt, timestamp) && optional(value.failure, isFailure) && optional(value.failureCount, nonNegativeInteger)
    && optional(value.firstLink, entry => isRecord(entry) && nonEmpty(entry.remoteVersion) && isCounts(entry.local) && isCounts(entry.remote))
    && optional(value.deletion, entry => isRecord(entry) && nonEmpty(entry.remoteVersion) && nonNegativeInteger(entry.localRevision)
      && isDeletionStat(entry.inbound) && isDeletionStat(entry.outbound) && optional(entry.confirmed, flag => typeof flag === 'boolean'));
}

/** 无法识别的设置按未连接处理，仅恢复符合设备标识协议的 deviceId。 */
export function parseSettingsRecord(value: unknown):
  { kind: 'valid'; record: TabCoveSyncRecord } | { kind: 'invalid'; deviceId?: string } {
  if (!isRecord(value)) return { kind: 'invalid' };
  const { schema, deviceId, connection, status } = value;
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) return { kind: 'invalid' };
  if (schema !== 1 || !isStatus(status)) return { kind: 'invalid', deviceId };
  if (status.phase === 'disconnected' && connection === undefined) {
    return { kind: 'valid', record: { schema, deviceId, status } };
  }
  if (status.phase !== 'disconnected' && isConnection(connection)) {
    return { kind: 'valid', record: { schema, deviceId, connection, status } };
  }
  return { kind: 'invalid', deviceId };
}

function isContent(value: unknown): value is SyncContent {
  try {
    const content = value as SyncContent;
    validateContent(content);
    return isRecord(content.dataExtra) && isRecord(content.envelopeExtra) && isRecord(content.preferences.extra)
      && [content.spaces, content.collections, content.tabs].every(entities => entities.every(entity => isRecord(entity.extra)));
  } catch {
    return false;
  }
}

function isPendingPush(value: unknown): value is NonNullable<SyncBaselineRecord['pending']> {
  return isRecord(value) && isContent(value.content) && nonNegativeInteger(value.localRevision);
}

/** 只接受完整的已确认基线或首次推送暂存记录；无效时应走首次关联。 */
export function parseBaselineRecord(value: unknown): { kind: 'valid'; record: SyncBaselineRecord } | { kind: 'invalid' } {
  if (!isRecord(value) || value.schema !== 1 || !nonEmpty(value.linkId)) return { kind: 'invalid' };
  const { schema, linkId, base, remoteVersion, localRevision, syncedAt, pending } = value;
  if (pending !== undefined && !isPendingPush(pending)) return { kind: 'invalid' };
  if (base === null && remoteVersion === null && localRevision === null && syncedAt === null && pending) {
    return { kind: 'valid', record: { schema, linkId, base, remoteVersion, localRevision, syncedAt, pending } };
  }
  if (isContent(base) && nonEmpty(remoteVersion) && nonNegativeInteger(localRevision) && timestamp(syncedAt)) {
    return { kind: 'valid', record: { schema, linkId, base, remoteVersion, localRevision, syncedAt, ...(pending && { pending }) } };
  }
  return { kind: 'invalid' };
}
