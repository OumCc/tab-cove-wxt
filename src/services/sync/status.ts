/** 各阶段的触发规则及失败退避，可在引擎与调度器之间复用。 */
import type { PersistedSyncStatus, SyncFailureKind, SyncPhase } from '../../types/sync.ts';
import type { SyncTrigger } from './engine.ts';

const failurePhases = {
  network: 'error', 'server-error': 'error', 'rate-limited': 'error', 'retry-exhausted': 'error', 'storage-failed': 'error',
  unauthorized: 'credentials-invalid', 'account-disabled': 'account-disabled',
  'client-outdated': 'needs-upgrade', 'remote-unsupported': 'needs-upgrade', 'permission-missing': 'needs-reauthorization',
  'payload-too-large': 'error', 'remote-invalid': 'error', 'merge-invalid': 'error', 'local-unavailable': 'error',
  'request-rejected': 'error', 'unexpected-response': 'error',
} satisfies Record<SyncFailureKind, SyncPhase>;

/** 判断持久化的失败种类是否由当前版本识别。 */
export function isSyncFailureKind(value: unknown): value is SyncFailureKind {
  return typeof value === 'string' && Object.hasOwn(failurePhases, value);
}

/** 返回与失败种类对应的可展示阶段。 */
export function phaseForFailure(kind: SyncFailureKind): SyncPhase {
  return failurePhases[kind];
}

/** 判断失败是否由自动调度重试。 */
export function isRetryable(kind: SyncFailureKind): boolean {
  return kind === 'network' || kind === 'server-error' || kind === 'rate-limited'
    || kind === 'retry-exhausted' || kind === 'storage-failed';
}

/** 从第一次失败的 30 秒起倍增，每次最多等待 5 分钟。 */
export function backoffDelayMs(failureCount: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, failureCount - 1), 300_000);
}

/** 判断触发能否执行或请求补跑。429 在限流窗口内阻止所有触发。 */
export function canAutoRun(status: PersistedSyncStatus, trigger: SyncTrigger, nowMs: number): boolean {
  if (status.phase === 'disconnected') return false;
  if (status.failure?.kind === 'rate-limited' && status.retryAt && nowMs < Date.parse(status.retryAt)) return false;
  if (trigger === 'manual' || trigger === 'extension-updated') return true;
  return status.phase === 'idle' || status.phase === 'syncing'
    || (status.phase === 'error' && status.failure !== undefined && isRetryable(status.failure.kind));
}
