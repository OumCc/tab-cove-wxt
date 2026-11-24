/** 同步引擎和页面共用的状态、持久化记录与消息载荷。 */
import type { SyncContent } from '../services/sync/types.ts';

/** 阶段决定界面下一步能执行的操作。成功显示为带 lastSuccessAt 的 idle。 */
export type SyncPhase = 'disconnected' | 'idle' | 'syncing' | 'awaiting-first-link' | 'awaiting-deletion' | 'paused'
  | 'needs-upgrade' | 'needs-reauthorization' | 'credentials-invalid' | 'account-disabled' | 'error';

/** 失败种类用于门控、重试和本地化展示。 */
export type SyncFailureKind = 'network' | 'server-error' | 'rate-limited' | 'retry-exhausted' | 'storage-failed'
  | 'unauthorized' | 'account-disabled' | 'client-outdated' | 'remote-unsupported' | 'permission-missing'
  | 'payload-too-large' | 'remote-invalid' | 'merge-invalid' | 'local-unavailable' | 'request-rejected' | 'unexpected-response';

/** 可展示的失败详情，不携带凭据、请求体或响应体。 */
export interface SyncFailure {
  kind: SyncFailureKind;
  status?: number;
  code?: string;
  requestId?: string;
  retryAfterSeconds?: number;
  at: string;
}

/** 首次关联时分别展示两侧的资料量。 */
export interface SyncCounts { spaces: number; collections: number; tabs: number }
/** 某一侧将删除的卡片数和原有的卡片总数。 */
export interface DeletionStat { count: number; total: number }

/** 删除确认绑定远端版本和本机 revision，任一变化后须重新计算。 */
export interface SyncDeletion {
  remoteVersion: string;
  localRevision: number;
  inbound: DeletionStat;
  outbound: DeletionStat;
}

/** 本机连接配置，仅供引擎与平台适配使用。 */
export interface SyncConnection {
  provider: 'tabcove-server';
  serverOrigin: string;
  accessKey: string;
  accountLabel: string;
  maxPayloadBytes: number;
  linkId: string;
  connectedAt: string;
}

/** 保存门控所需的时间及用户尚未处理的选择。 */
export interface PersistedSyncStatus {
  phase: SyncPhase;
  lastSuccessAt?: string;
  lastAttemptAt?: string;
  failure?: SyncFailure;
  failureCount?: number;
  retryAt?: string;
  firstLink?: { remoteVersion: string; local: SyncCounts; remote: SyncCounts };
  deletion?: SyncDeletion & { confirmed?: boolean };
}

/** 同步配置和状态一起更新，断开后仍保留设备标识。 */
export interface TabCoveSyncRecord {
  schema: 1;
  deviceId: string;
  connection?: SyncConnection;
  status: PersistedSyncStatus;
}

/** 页面状态不包含凭据、连接标识、失败次数或内部确认标记。 */
export interface SyncStatusView extends Omit<PersistedSyncStatus, 'failureCount' | 'deletion'> {
  connection?: Pick<SyncConnection, 'serverOrigin' | 'accountLabel' | 'connectedAt'>;
  deletion?: SyncDeletion;
}

interface PendingPush { content: SyncContent; localRevision: number }

/** 基线和待确认推送原子保存。首次推送确认前还没有已确认基线。 */
export type SyncBaselineRecord = { schema: 1; linkId: string } & (
  | { base: SyncContent; remoteVersion: string; localRevision: number; syncedAt: string; pending?: PendingPush }
  | { base: null; remoteVersion: null; localRevision: null; syncedAt: null; pending: PendingPush }
);

/** 连接请求包含规范化后的源和待验证的 key。 */
export interface SyncConnectRequest { serverOrigin: string; accessKey: string }
/** 验证并保存配置后返回，首次关联在队列内继续。 */
export type SyncConnectResult = { connected: true; status: SyncStatusView } | { connected: false; failure: SyncFailure };
/** 页面可触发手动同步或报告工作台可见。 */
export interface SyncRunRequest { reason: 'manual' | 'workspace-visible' }
/** 首次关联时，用户的选择只对所见的远端版本有效。 */
export interface SyncFirstLinkChoice { choice: 'use-remote' | 'use-local' | 'merge'; remoteVersion: string }
/** 继续或暂停之前，用提示中的版本和 revision 标识待确认的删除。 */
export interface SyncDeletionDecision { decision: 'continue' | 'pause'; remoteVersion: string; localRevision: number }
