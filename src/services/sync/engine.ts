/** 编排本机与云端的同步。所有外部读写经端口，待确认推送随基线持久化。 */
import type { LibraryDocument } from '../../types/core.ts';
import type {
  PersistedSyncStatus, SyncBaselineRecord, SyncConnectRequest, SyncConnectResult, SyncConnection, SyncCounts,
  SyncDeletionDecision, SyncFailure, SyncFailureKind, SyncFirstLinkChoice, SyncStatusView, TabCoveSyncRecord,
} from '../../types/sync.ts';
import { AppError } from '../libraryModel.ts';
import type { ApplySyncedResult, SyncedLibraryContent } from '../libraryRepository.ts';
import { decodePayload, encodeDocument } from './codec.ts';
import { assessDeletions, countContent, exceedsDeletionThreshold } from './deletionGuard.ts';
import { createDocument, sameContent, sameLibraryContent } from './document.ts';
import { jsonEqual } from './json.ts';
import { mergeContent, mergeKeepBoth } from './merge.ts';
import { projectLibrary, restoreContent } from './projection.ts';
import { SyncProviderError } from './providers/provider.ts';
import type { SyncProvider } from './providers/provider.ts';
import { parseBaselineRecord, parseSettingsRecord } from './records.ts';
import { hostPermissionPattern, normalizeServerOrigin } from './serverAddress.ts';
import { backoffDelayMs, canAutoRun, isRetryable, phaseForFailure } from './status.ts';
import type { SyncContent } from './types.ts';
import { SyncContentError, validateContent } from './validation.ts';

/** 读取当前资料库，或把已校验的同步内容按读取时的 revision 条件写回。 */
export interface LocalLibraryPort {
  /** 缺失时返回 revision 0 的初始资料库，读取本身不持久化。 */
  read(): Promise<LibraryDocument>;
  /** 复用本机命令与导入使用的串行写入边界。 */
  applySynced(next: SyncedLibraryContent, expectedRevision: number): Promise<ApplySyncedResult>;
}

/** 原子保存配置与展示状态，由引擎校验加载结果。 */
export interface SyncSettingsStore { load(): Promise<unknown>; save(record: TabCoveSyncRecord): Promise<void> }
/** 基线与 pending 一次提交，保存成功后才允许继续推送。 */
export interface SyncBaselineStore { load(): Promise<unknown>; save(record: SyncBaselineRecord): Promise<void>; clear(): Promise<void> }
/** 为状态、退避和写入者信息提供毫秒时间戳。 */
export interface Clock { now(): number }
/** 请求前检查站点授权，验证失败或断开后撤回。 */
export interface HostPermissionPort { contains(pattern: string): Promise<boolean>; remove(pattern: string): Promise<void> }

/** 引擎的所有外部依赖。createId 生成稳定的设备标识和各连接独立的标识。 */
export interface SyncEnginePorts {
  createProvider(connection: SyncConnection, deviceId: string): SyncProvider;
  library: LocalLibraryPort;
  settings: SyncSettingsStore;
  baseline: SyncBaselineStore;
  clock: Clock;
  permissions: HostPermissionPort;
  createId(): string;
  /** 供平台跟踪每个出队的同步，包括引擎内部的补跑。 */
  observeRun?(outcome: Promise<SyncRunOutcome>): void;
}

/** 区分手动操作、扩展升级和需要按状态门控的自动触发。 */
export type SyncTrigger = 'local-change' | 'alarm' | 'startup' | 'extension-updated' | 'workspace-visible' | 'manual';

/** 每台设备使用一个引擎实例。状态可在操作进行时读取，写操作依次执行。 */
export interface SyncEngine {
  /** 返回当前可展示状态，不发请求。 */
  status(): Promise<SyncStatusView>;
  /** 同步中再次调用会复用当前结果，并至多安排一次补跑。 */
  run(trigger: SyncTrigger): Promise<SyncStatusView>;
  /** 验证并保存连接，首次关联在返回后继续。 */
  connect(request: SyncConnectRequest): Promise<SyncConnectResult>;
  /** 仅对仍匹配的远端版本应用首次关联选择。 */
  resolveFirstLink(choice: SyncFirstLinkChoice): Promise<SyncStatusView>;
  /** 对提示中的版本和 revision 确认或暂停删除。 */
  resolveDeletion(decision: SyncDeletionDecision): Promise<SyncStatusView>;
  /** 当前操作完成后清除连接、基线及授权，保留本机资料库。 */
  disconnect(): Promise<SyncStatusView>;
}

/** 区分真正完成同步与门控跳过，后者保留本机改动的兜底调度。 */
export interface SyncRunOutcome { status: SyncStatusView; succeeded: boolean }

type ConfirmedBaseline = Extract<SyncBaselineRecord, { base: SyncContent }>;
type ConnectedSettings = TabCoveSyncRecord & { connection: SyncConnection };
type PassResult = 'retry' | 'recheck-first-link'
  | { phase: 'idle'; lastSuccessAt: string }
  | { phase: 'awaiting-first-link'; firstLink: NonNullable<PersistedSyncStatus['firstLink']> }
  | { phase: 'awaiting-deletion'; deletion: NonNullable<PersistedSyncStatus['deletion']> };

interface SyncChanges {
  localRevision: number;
  nextLocal?: SyncedLibraryContent;
  record?: SyncBaselineRecord;
  merged: SyncContent;
  remoteVersion: string | null;
  pushRemote: boolean;
}

class AttemptError extends Error {
  readonly kind: SyncFailureKind;

  constructor(kind: SyncFailureKind) {
    super(kind);
    this.kind = kind;
  }
}

function priority(trigger: SyncTrigger): number {
  if (trigger === 'manual') return 2;
  return trigger === 'extension-updated' ? 1 : 0;
}

function preferred(current: SyncTrigger | undefined, added: SyncTrigger): SyncTrigger {
  return current && priority(current) >= priority(added) ? current : added;
}

function viewCounts({ spaces, collections, tabs }: SyncCounts): SyncCounts {
  return { spaces, collections, tabs };
}

function viewFailure({ kind, at, status, code, requestId, retryAfterSeconds }: SyncFailure): SyncFailure {
  return {
    kind, at,
    ...(status !== undefined && { status }), ...(code !== undefined && { code }),
    ...(requestId !== undefined && { requestId }), ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  };
}

function statusView(status: PersistedSyncStatus, connection?: SyncConnection): SyncStatusView {
  const { phase, lastSuccessAt, lastAttemptAt, retryAt, failure, firstLink, deletion } = status;
  return {
    phase,
    ...(connection && { connection: {
      serverOrigin: connection.serverOrigin, accountLabel: connection.accountLabel, connectedAt: connection.connectedAt,
    } }),
    ...(lastSuccessAt && { lastSuccessAt }), ...(lastAttemptAt && { lastAttemptAt }), ...(retryAt && { retryAt }),
    ...(failure && { failure: viewFailure(failure) }),
    ...(firstLink && { firstLink: {
      remoteVersion: firstLink.remoteVersion, local: viewCounts(firstLink.local), remote: viewCounts(firstLink.remote),
    } }),
    ...(deletion && { deletion: {
      remoteVersion: deletion.remoteVersion, localRevision: deletion.localRevision,
      inbound: { count: deletion.inbound.count, total: deletion.inbound.total },
      outbound: { count: deletion.outbound.count, total: deletion.outbound.total },
    } }),
  };
}

function failureAt(error: unknown, at: string): SyncFailure {
  if (error instanceof SyncProviderError) return viewFailure({ ...error.failure, at });
  if (error instanceof AttemptError) return { kind: error.kind, at };
  if (error instanceof SyncContentError) return { kind: 'merge-invalid', at };
  if (error instanceof AppError && (error.code === 'INVALID_INPUT' || error.code === 'UNSUPPORTED_SCHEMA')) {
    return { kind: 'local-unavailable', at };
  }
  return { kind: 'storage-failed', at };
}

async function decodeRemote(payload: Uint8Array): Promise<SyncContent> {
  const parsed = await decodePayload(payload);
  if (parsed.kind !== 'ok') throw new AttemptError(parsed.kind === 'unsupported' ? 'remote-unsupported' : 'remote-invalid');
  return parsed.document.content;
}

/** 创建一个同步队列。端口故障以结构化状态返回，冲突最多在同一次触发内执行三轮。 */
export function createSyncEngine({ createProvider, library, settings, baseline, clock, permissions, createId, observeRun }: SyncEnginePorts): SyncEngine {
  let queue: Promise<unknown> = Promise.resolve();
  let active: Promise<SyncStatusView> | undefined;
  let scheduled: { trigger: SyncTrigger; result: Promise<SyncStatusView> } | undefined;
  let followUp: SyncTrigger | undefined;

  const time = () => new Date(clock.now()).toISOString();

  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation);
    queue = next.catch(() => undefined);
    return next;
  }

  async function saveStatus(record: TabCoveSyncRecord, status: PersistedSyncStatus): Promise<SyncStatusView> {
    if (!jsonEqual(status, record.status)) await settings.save({ ...record, status });
    return statusView(status, record.connection);
  }

  function failedStatus(previous: PersistedSyncStatus, error: unknown): PersistedSyncStatus {
    const now = clock.now();
    const failure = failureAt(error, new Date(now).toISOString());
    const phase = phaseForFailure(failure.kind);
    const next = { ...previous, phase, failure };
    delete next.retryAt;
    delete next.failureCount;
    if (isRetryable(failure.kind)) {
      next.failureCount = (previous.failureCount ?? 0) + 1;
      const delay = failure.kind === 'rate-limited'
        ? Math.max(30, failure.retryAfterSeconds ?? 60) * 1000
        : backoffDelayMs(next.failureCount);
      next.retryAt = new Date(now + delay).toISOString();
    }
    return next;
  }

  async function recordFailure(record: TabCoveSyncRecord | undefined, error: unknown): Promise<SyncStatusView> {
    const status = failedStatus(record?.status ?? { phase: 'idle' }, error);
    if (record?.connection) {
      try { return await saveStatus(record, status); } catch { /* 设置无法写入时仍返回本次失败。 */ }
    }
    return statusView(status, record?.connection);
  }

  async function saveBaseline(linkId: string, base: SyncContent, remoteVersion: string, localRevision: number): Promise<ConfirmedBaseline> {
    const record: ConfirmedBaseline = { schema: 1, linkId, base, remoteVersion, localRevision, syncedAt: time() };
    await baseline.save(record);
    return record;
  }

  async function commit(
    current: ConnectedSettings, provider: SyncProvider,
    { localRevision, nextLocal, record, merged, remoteVersion, pushRemote }: SyncChanges,
  ): Promise<PassResult> {
    const { linkId, maxPayloadBytes } = current.connection;
    const bytes = pushRemote ? await encodeDocument(createDocument(merged, current.deviceId, clock.now())) : undefined;
    if (bytes && bytes.byteLength > maxPayloadBytes) throw new AttemptError('payload-too-large');

    if (nextLocal) {
      const applied = await library.applySynced(nextLocal, localRevision);
      if (applied.status === 'conflict') return 'retry';
      localRevision = applied.revision;
    }

    let version = remoteVersion;
    if (bytes) {
      const pending = { content: merged, localRevision };
      await baseline.save(record ? { ...record, pending } : {
        schema: 1, linkId, base: null, remoteVersion: null, localRevision: null, syncedAt: null, pending,
      });
      const pushed = await provider.push(bytes, remoteVersion);
      if (!pushed.ok) {
        // 首次推送明确被拒后必须重新判断，不能把另一台设备上传的相同内容当成本次成功。
        if (!record?.base || pushed.remoteVersion === null) await baseline.clear();
        return record?.base ? 'retry' : 'recheck-first-link';
      }
      version = pushed.version;
    }

    if (version === null) throw new AttemptError('unexpected-response');
    const { syncedAt } = await saveBaseline(linkId, merged, version, localRevision);
    return { phase: 'idle', lastSuccessAt: syncedAt };
  }

  async function completeUnchanged({ pending, ...confirmed }: ConfirmedBaseline): Promise<PassResult> {
    // 304 证明这次没有拉到待确认的版本。只清理待确认记录，保留原基线时间。
    if (pending) await baseline.save(confirmed);
    return { phase: 'idle', lastSuccessAt: time() };
  }

  async function mergePass(
    current: ConnectedSettings, provider: SyncProvider, record: ConfirmedBaseline,
    local: LibraryDocument, remote: SyncContent, remoteVersion: string, remoteMatchesBase: boolean,
  ): Promise<PassResult> {
    if (remoteMatchesBase && local.revision === record.localRevision) return completeUnchanged(record);
    const projected = projectLibrary(local, record.base);
    if (remoteMatchesBase && sameContent(projected, record.base)) return completeUnchanged(record);

    const merged = mergeContent(record.base, projected, remote);
    const confirmation = current.status.deletion;
    if (!confirmation?.confirmed || confirmation.localRevision !== local.revision || confirmation.remoteVersion !== remoteVersion) {
      const deletions = assessDeletions({ local: projected, remote, merged });
      if (exceedsDeletionThreshold(deletions.inbound) || exceedsDeletionThreshold(deletions.outbound)) {
        return { phase: 'awaiting-deletion', deletion: { remoteVersion, localRevision: local.revision, ...deletions } };
      }
    }

    const restored = restoreContent(merged);
    return commit(current, provider, {
      localRevision: local.revision, record, merged, remoteVersion, pushRemote: !sameContent(merged, remote),
      nextLocal: sameLibraryContent(restored, local) ? undefined : restored,
    });
  }

  async function firstLinkPass(
    current: ConnectedSettings, provider: SyncProvider, record: SyncBaselineRecord | undefined, choice?: SyncFirstLinkChoice,
  ): Promise<PassResult> {
    const local = await library.read();
    const pulled = await provider.pull();
    if (pulled.status === 'not-modified') throw new AttemptError('unexpected-response');

    const projected = projectLibrary(local, null);
    if (pulled.status === 'absent') {
      validateContent(projected);
      // 未初始化的资料库每次读取都会生成新空间 ID，首次推送前固定本次读取的内容。
      const nextLocal = local.revision === 0 && projected.collections.length === 0 ? restoreContent(projected) : undefined;
      return commit(current, provider, { localRevision: local.revision, nextLocal, record, merged: projected, remoteVersion: null, pushRemote: true });
    }

    const remoteVersion = pulled.version;
    const remote = await decodeRemote(pulled.payload);
    if (record?.pending && sameContent(remote, record.pending.content)) {
      const { content, localRevision } = record.pending;
      const promoted = await saveBaseline(current.connection.linkId, content, remoteVersion, localRevision);
      return mergePass(current, provider, promoted, local, remote, remoteVersion, true);
    }

    const localCounts = countContent(projected);
    const remoteCounts = countContent(remote);
    const selection = choice?.remoteVersion === remoteVersion ? choice.choice : undefined;
    if (localCounts.collections === 0 || selection === 'use-remote') {
      return commit(current, provider, {
        localRevision: local.revision, nextLocal: restoreContent(remote), record, merged: remote, remoteVersion, pushRemote: false,
      });
    }
    if (remoteCounts.collections === 0 || selection === 'use-local') {
      validateContent(projected);
      return commit(current, provider, { localRevision: local.revision, record, merged: projected, remoteVersion, pushRemote: true });
    }
    if (selection === 'merge') {
      const merged = mergeKeepBoth(projected, remote);
      return commit(current, provider, {
        localRevision: local.revision, nextLocal: restoreContent(merged), record, merged, remoteVersion, pushRemote: true,
      });
    }
    return { phase: 'awaiting-first-link', firstLink: { remoteVersion, local: localCounts, remote: remoteCounts } };
  }

  async function pass(current: ConnectedSettings, provider: SyncProvider, choice?: SyncFirstLinkChoice): Promise<PassResult> {
    const parsed = parseBaselineRecord(await baseline.load());
    const record = parsed.kind === 'valid' && parsed.record.linkId === current.connection.linkId ? parsed.record : undefined;
    if (!record?.base) return firstLinkPass(current, provider, record, choice);

    const local = await library.read();
    const pulled = await provider.pull(record.remoteVersion);
    if (pulled.status === 'absent') {
      await baseline.clear();
      return firstLinkPass(current, provider, undefined);
    }
    if (pulled.status === 'not-modified') {
      return mergePass(current, provider, record, local, record.base, pulled.version, true);
    }

    const remote = await decodeRemote(pulled.payload);
    if (record.pending && sameContent(remote, record.pending.content)) {
      const { content, localRevision } = record.pending;
      const promoted = await saveBaseline(record.linkId, content, pulled.version, localRevision);
      return mergePass(current, provider, promoted, local, remote, pulled.version, true);
    }
    return mergePass(current, provider, record, local, remote, pulled.version, false);
  }

  async function attempt(trigger: SyncTrigger, resolution?: SyncFirstLinkChoice | SyncDeletionDecision): Promise<SyncRunOutcome> {
    let current: ConnectedSettings | undefined;
    try {
      const parsed = parseSettingsRecord(await settings.load());
      if (parsed.kind !== 'valid' || !parsed.record.connection) {
        return { status: { phase: 'disconnected' }, succeeded: false };
      }
      const { connection } = parsed.record;
      current = { ...parsed.record, connection };
      const before = current.status;
      const now = clock.now();
      const gating = before.phase === 'syncing' ? { ...before, phase: 'idle' as const } : before;
      if (!canAutoRun(gating, trigger, now)) return { status: statusView(before, connection), succeeded: false };
      if (trigger === 'workspace-visible' && before.lastAttemptAt && now - Date.parse(before.lastAttemptAt) < 15_000) {
        return { status: statusView(before, connection), succeeded: false };
      }

      let deletion = before.deletion;
      if (resolution && 'decision' in resolution && before.phase === 'awaiting-deletion'
        && deletion?.remoteVersion === resolution.remoteVersion && deletion.localRevision === resolution.localRevision) {
        if (resolution.decision === 'pause') {
          return { status: await saveStatus(current, { ...before, phase: 'paused' }), succeeded: false };
        }
        if (resolution.decision === 'continue') deletion = { ...deletion, confirmed: true };
      }
      if (!await permissions.contains(hostPermissionPattern(connection.serverOrigin))) throw new AttemptError('permission-missing');

      const lastAttemptAt = new Date(now).toISOString();
      const syncing: PersistedSyncStatus = { ...before, phase: 'syncing', lastAttemptAt, ...(deletion && { deletion }) };
      await saveStatus(current, syncing);
      current = { ...current, status: syncing };
      const provider = createProvider(connection, current.deviceId);
      let choice = resolution && 'choice' in resolution && before.phase === 'awaiting-first-link' ? resolution : undefined;
      for (let round = 0; round < 3; round++) {
        const result = await pass(current, provider, choice);
        if (result === 'recheck-first-link') choice = undefined;
        if (typeof result !== 'string') {
          const { lastSuccessAt } = before;
          const status = await saveStatus(current, { ...(lastSuccessAt && { lastSuccessAt }), ...result, lastAttemptAt });
          return { status, succeeded: result.phase === 'idle' };
        }
      }
      throw new AttemptError('retry-exhausted');
    } catch (error) {
      return { status: await recordFailure(current, error), succeeded: false };
    }
  }

  async function runQueued(trigger: SyncTrigger, resolution?: SyncFirstLinkChoice | SyncDeletionDecision): Promise<SyncStatusView> {
    const result = attempt(trigger, resolution);
    active = result.then(({ status }) => status);
    try {
      try { observeRun?.(result); } catch { /* 调度故障不改变本次同步结果。 */ }
      return await active;
    } finally {
      active = undefined;
      const next = followUp;
      followUp = undefined;
      // 补跑排在已经等待的用户操作之后，断开完成后门控自然跳过它。
      if (next) {
        if (scheduled) scheduled.trigger = preferred(scheduled.trigger, next);
        else void run(next);
      }
    }
  }

  function run(trigger: SyncTrigger): Promise<SyncStatusView> {
    if (active || scheduled) {
      followUp = preferred(followUp, trigger);
      return active ?? scheduled!.result;
    }
    const result = serial(() => {
      const next = scheduled!.trigger;
      scheduled = undefined;
      return runQueued(next);
    });
    scheduled = { trigger, result };
    return result;
  }

  return {
    async status() {
      try {
        const parsed = parseSettingsRecord(await settings.load());
        return parsed.kind === 'valid' ? statusView(parsed.record.status, parsed.record.connection) : { phase: 'disconnected' };
      } catch (error) {
        return recordFailure(undefined, error);
      }
    },
    run,
    connect: request => serial(async () => {
      const parsed = parseSettingsRecord(await settings.load());
      if (parsed.kind === 'valid' && parsed.record.connection) {
        throw new AppError('INVALID_INPUT', 'Disconnect sync before connecting again.');
      }
      // 是否允许开发地址由申请权限的调用方决定，端口只接收规范化后的主机模式。
      const serverOrigin = typeof request?.serverOrigin === 'string'
        && normalizeServerOrigin(request.serverOrigin, { allowInsecureLocal: true });
      const accessKey = typeof request?.accessKey === 'string' && request.accessKey.trim();
      if (!serverOrigin || !accessKey) throw new AppError('INVALID_INPUT', 'Enter a valid server address and access key.');
      const pattern = hostPermissionPattern(serverOrigin);
      if (!await permissions.contains(pattern)) return { connected: false, failure: { kind: 'permission-missing', at: time() } };

      const deviceId = (parsed.kind === 'valid' ? parsed.record.deviceId : parsed.deviceId) ?? createId();
      const temporary: SyncConnection = {
        provider: 'tabcove-server', serverOrigin, accessKey, accountLabel: '', maxPayloadBytes: 0, linkId: '', connectedAt: time(),
      };
      let record: ConnectedSettings;
      try {
        const verified = await createProvider(temporary, deviceId).verify();
        record = {
          schema: 1, deviceId, status: { phase: 'syncing' },
          connection: { ...temporary, ...verified, linkId: createId(), connectedAt: time() },
        };
        await settings.save(record);
      } catch (error) {
        await permissions.remove(pattern);
        return { connected: false, failure: failureAt(error, time()) };
      }
      try { await baseline.clear(); } catch (error) {
        return { connected: true, status: await recordFailure(record, error) };
      }
      void run('manual');
      return { connected: true, status: statusView(record.status, record.connection) };
    }),
    resolveFirstLink: choice => serial(() => runQueued('manual', choice)),
    resolveDeletion: decision => serial(() => runQueued('manual', decision)),
    disconnect: () => serial(async () => {
      const parsed = parseSettingsRecord(await settings.load());
      const status: SyncStatusView = { phase: 'disconnected' };
      if (parsed.kind !== 'valid' || !parsed.record.connection) return status;
      const { schema, deviceId, connection } = parsed.record;
      await settings.save({ schema, deviceId, status });
      try { await baseline.clear(); } finally { await permissions.remove(hostPermissionPattern(connection.serverOrigin)); }
      return status;
    }),
  };
}
