/** 预览专用适配器，所有窗口和数据都是隔离 fixture，不能操作真实 Chrome。 */
import { createLibraryRepository } from '../../src/services/libraryRepository.ts';
import { countLibrary } from '../../src/services/libraryBackup.ts';
import { AppError } from '../../src/services/libraryModel.ts';
import { hostPermissionPattern } from '../../src/services/sync/serverAddress.ts';
import { canAutoRun, isRetryable, phaseForFailure } from '../../src/services/sync/status.ts';
import { operate, previewSave, type BrowserPort } from '../../src/entrypoints/background/modules/tabOperations/service.ts';
import type { BrowserOperation, BrowserSnapshot, LiveTab, TabSource } from '../../src/types/browser.ts';
import type { LibraryCommand } from '../../src/types/core.ts';
import type { ImportBackupRequest } from '../../src/types/backup.ts';
import type { SyncConnectRequest, SyncConnectResult, SyncDeletionDecision, SyncFailure, SyncFirstLinkChoice, SyncRunRequest, SyncStatusView } from '../../src/types/sync.ts';

const query = new URLSearchParams(location.search);
const listeners = new Set<() => void>();
const storageListeners = new Set<(changes: object, area: string) => void>();
let seq = 0;
const fixture = { schemaVersion: 1, revision: 0, preferences: { saveDisposition: 'ask', restoreMode: 'ask' }, spaces: [
  { id: 'work', name: 'Work', collections: [
    { id: 'week', name: 'This week', tabs: [
      { id: 't1', title: 'Pull request #482', url: 'https://github.com/example/project/pull/482' },
      { id: 't2', title: 'Cycle 14 board', url: 'https://linear.app/example' },
      { id: 't3', title: 'Onboarding flow — Figma', url: 'https://figma.com/design/example' },
      { id: 't4', title: 'Launch checklist', url: 'https://example.com/launch' },
      { id: 't5', title: 'Design review notes', url: 'https://example.com/design' },
      { id: 't6', title: 'Weekly metrics', url: 'https://example.com/metrics' },
    ] },
    { id: 'engineering', name: 'Engineering', tabs: [
      { id: 't7', title: 'Web docs: Drag and Drop', url: 'https://developer.mozilla.org/en-US/docs/Web/API/HTML_Drag_and_Drop_API' },
      { id: 't8', title: 'Infra runbook', url: 'https://example.com/runbook' },
      { id: 't9', title: 'Package: fast-json-patch', url: 'https://npmjs.com/package/fast-json-patch' },
    ] },
  ] },
  { id: 'reading', name: 'Reading', collections: [{ id: 'later', name: 'Read later', tabs: [] }] },
  { id: 'design', name: 'Design', collections: [] },
] };
const emptyLibrary = query.get('library') === 'empty';
const libraryKey = emptyLibrary ? 'tab-cove-preview-empty' : 'tab-cove-preview';
let value = JSON.parse(localStorage.getItem(libraryKey) || JSON.stringify(emptyLibrary ? { ...fixture, spaces: [] } : fixture));
const repo = createLibraryRepository({ get: async () => structuredClone(value), set: async v => { localStorage.setItem(libraryKey, JSON.stringify(v)); value = structuredClone(v); storageListeners.forEach(fn => fn({ tabCoveLibrary: {} }, 'local')); } }, () => crypto.randomUUID());

const demoConnection = {
  serverOrigin: 'https://203.0.113.10', accountLabel: 'Preview account',
  connectedAt: new Date(Date.now() - 3_600_000).toISOString(),
};
const demoFailures: Record<string, Omit<SyncFailure, 'at'>> = {
  'needs-upgrade': { kind: 'client-outdated', status: 403, code: 'CLIENT_OUTDATED', requestId: 'preview-upgrade' },
  'needs-reauthorization': { kind: 'permission-missing' },
  'credentials-invalid': { kind: 'unauthorized', status: 401, code: 'UNAUTHORIZED', requestId: 'preview-credentials' },
  'account-disabled': { kind: 'account-disabled', status: 403, code: 'ACCOUNT_DISABLED', requestId: 'preview-account' },
  'error-network': { kind: 'network' },
  'error-server': { kind: 'server-error', status: 503, code: 'SERVICE_UNAVAILABLE', requestId: 'preview-server' },
  'error-rate-limited': { kind: 'rate-limited', status: 429, code: 'RATE_LIMITED', requestId: 'preview-rate-limit', retryAfterSeconds: 45 },
  'error-payload-too-large': { kind: 'payload-too-large', status: 413, code: 'PAYLOAD_TOO_LARGE', requestId: 'preview-payload' },
  'error-remote-invalid': { kind: 'remote-invalid' },
  'error-merge-invalid': { kind: 'merge-invalid' },
  'error-local-unavailable': { kind: 'local-unavailable' },
  'error-retry-exhausted': { kind: 'retry-exhausted' },
  'error-storage-failed': { kind: 'storage-failed' },
  'error-request-rejected': { kind: 'request-rejected', status: 400, code: 'BAD_REQUEST', requestId: 'preview-request' },
  'error-unexpected-response': { kind: 'unexpected-response', status: 200, requestId: 'preview-response' },
};

function initialSyncStatus(name: string): SyncStatusView {
  const connected = { connection: demoConnection, lastSuccessAt: new Date(Date.now() - 60_000).toISOString() };
  if (name === 'idle' || name === 'syncing') return { ...connected, phase: name };
  if (name === 'awaiting-first-link') return {
    connection: demoConnection, phase: name, firstLink: {
      remoteVersion: '"2"', local: countLibrary(value), remote: { spaces: 2, collections: 4, tabs: 18 },
    },
  };
  if (name === 'awaiting-deletion' || name === 'paused') return {
    ...connected, phase: name, deletion: {
      remoteVersion: '"2"', localRevision: value.revision, inbound: { count: 60, total: 100 }, outbound: { count: 200, total: 1000 },
    },
  };
  if (Object.hasOwn(demoFailures, name)) {
    const failure = { ...demoFailures[name]!, at: new Date().toISOString() };
    const retryAt = isRetryable(failure.kind) ? new Date(Date.now() + (failure.retryAfterSeconds ?? 30) * 1000).toISOString() : undefined;
    return { ...connected, phase: phaseForFailure(failure.kind), failure, retryAt };
  }
  return { phase: 'disconnected' };
}

let syncStatus = initialSyncStatus(query.get('sync') ?? 'disconnected');
const grantedOrigins = new Set<string>();
if (syncStatus.connection && syncStatus.phase !== 'needs-reauthorization') grantedOrigins.add(hostPermissionPattern(syncStatus.connection.serverOrigin));

function setSyncStatus(next: SyncStatusView) {
  syncStatus = next;
  storageListeners.forEach(fn => fn({ tabCoveSync: {} }, 'local'));
  return syncStatus;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function syncOnce(connection = syncStatus.connection) {
  if (!connection) return syncStatus;
  const { lastSuccessAt } = syncStatus;
  if (!grantedOrigins.has(hostPermissionPattern(connection.serverOrigin))) {
    return setSyncStatus({ connection, lastSuccessAt, phase: 'needs-reauthorization', failure: { kind: 'permission-missing', at: new Date().toISOString() } });
  }
  const running = setSyncStatus({ connection, lastSuccessAt, phase: 'syncing' });
  await wait(1100);
  if (syncStatus === running) setSyncStatus({ connection, phase: 'idle', lastSuccessAt: new Date().toISOString() });
  return syncStatus;
}

async function connect({ serverOrigin, accessKey }: SyncConnectRequest): Promise<SyncConnectResult> {
  if (syncStatus.connection) throw new AppError('INVALID_INPUT', 'Disconnect sync before connecting again.');
  const pattern = hostPermissionPattern(serverOrigin);
  if (!grantedOrigins.has(pattern)) return { connected: false, failure: { kind: 'permission-missing', at: new Date().toISOString() } };
  await wait(1500);
  if (accessKey === 'preview-invalid-key') {
    grantedOrigins.delete(pattern);
    return { connected: false, failure: { ...demoFailures['credentials-invalid']!, at: new Date().toISOString() } };
  }
  void syncOnce({ ...demoConnection, serverOrigin, connectedAt: new Date().toISOString() });
  return { connected: true, status: syncStatus };
}

function syncMessage(type: string, data: unknown) {
  switch (type) {
    case 'sync:getStatus': return syncStatus;
    case 'sync:connect': return connect(data as SyncConnectRequest);
    case 'sync:run': {
      const { reason } = data as SyncRunRequest;
      // 可见性变化只刷新展示，方便切换标签检测预置状态。
      return reason === 'manual' && syncStatus.phase !== 'syncing' && canAutoRun(syncStatus, reason, Date.now()) ? syncOnce() : syncStatus;
    }
    case 'sync:resolveFirstLink': {
      const { remoteVersion } = data as SyncFirstLinkChoice;
      return syncStatus.phase === 'awaiting-first-link' && syncStatus.firstLink?.remoteVersion === remoteVersion ? syncOnce() : syncStatus;
    }
    case 'sync:resolveDeletion': {
      const { decision, remoteVersion, localRevision } = data as SyncDeletionDecision;
      const pending = syncStatus.deletion;
      if (syncStatus.phase !== 'awaiting-deletion' || pending?.remoteVersion !== remoteVersion || pending.localRevision !== localRevision) return syncStatus;
      return decision === 'pause' ? setSyncStatus({ ...syncStatus, phase: 'paused' }) : syncOnce();
    }
    case 'sync:disconnect':
      if (syncStatus.connection) grantedOrigins.delete(hostPermissionPattern(syncStatus.connection.serverOrigin));
      return setSyncStatus({ phase: 'disconnected' });
    default: throw new AppError('INVALID_INPUT', 'The sync request is invalid.');
  }
}
let tabs: LiveTab[] = [
  ['Figma – Onboarding v3', 'https://figma.com/design/example'], ['Pull request #482', 'https://github.com/example/project/pull/482'], ['Hacker News', 'https://news.ycombinator.com/'], ['Calendar – This week', 'https://calendar.google.com/'], ['Weekly metrics – Dashboard', 'https://example.com/metrics'],
].map(([title, url], index) => ({ id: index + 1, windowId: 1, index, title: title!, url: url!, groupId: index < 2 ? 10 : -1, pinned: false, active: index === 0 }));
let groups = [{ id: 10, windowId: 1, title: 'In progress', color: 'blue' as const, collapsed: false }];
let nextTab = 20;
const port: BrowserPort = {
  getTabs: async id => structuredClone(tabs.filter(t => t.windowId === id)), getTab: async id => structuredClone(tabs.find(t => t.id === id)), getGroup: async id => { const group = groups.find(g => g.id === id); if (!group) throw Error('Group not found'); return group; },
  getGroups: async windowId => structuredClone(groups.filter(group => group.windowId === windowId)),
  focus: async id => { tabs.forEach(t => { t.active = t.id === id; }); }, close: async id => { tabs = tabs.filter(t => t.id !== id); },
  move: async (id, target) => { const tab = tabs.find(t => t.id === id)!; tabs = tabs.filter(t => t.id !== id); tab.windowId = target.windowId; tab.groupId = target.groupId ?? -1; const index = tabs.findIndex(t => t.id === target.beforeTabId); tabs.splice(index < 0 ? tabs.length : index, 0, tab); tabs.forEach((t, i) => { t.index = i; }); },
  editGroup: async (id, patch) => { Object.assign(groups.find(g => g.id === id)!, patch); }, ungroup: async id => { tabs.forEach(t => { if (t.groupId === id) t.groupId = -1; }); groups = groups.filter(g => g.id !== id); },
  ungroupTabs: async ids => { tabs.forEach(t => { if (ids.includes(t.id)) t.groupId = -1; }); },
  create: async (url, target) => { const id = ++nextTab; tabs.push({ id, windowId: target.windowId, index: tabs.length, title: new URL(url).hostname, url, groupId: -1, active: false, pinned: false }); return id; },
  group: async (ids, windowId, groupId) => { const id = groupId ?? ++nextTab; if (!groups.some(g => g.id === id)) groups.push({ id, windowId, title: '', color: 'blue', collapsed: false }); tabs.forEach(t => { if (ids.includes(t.id)) t.groupId = id; }); return id; },
};
/** 提供隔离的窗口、存储事件和权限。网站图标沿用页面的首字母回退。 */
export const browser = {
  windows: { getCurrent: async () => ({ id: 1 }) },
  storage: {
    onChanged: {
      addListener: (fn: (c: object, a: string) => void) => storageListeners.add(fn),
      removeListener: (fn: (c: object, a: string) => void) => storageListeners.delete(fn),
    },
    local: { get: async () => ({ tabCoveLibrary: value }) },
  },
  permissions: {
    async request({ origins = [] }: { origins?: string[] }) {
      if (query.get('permission') === 'deny') return false;
      origins.forEach(origin => grantedOrigins.add(origin));
      return true;
    },
    async contains({ origins = [] }: { origins?: string[] }) {
      return origins.every(origin => grantedOrigins.has(origin));
    },
    async remove({ origins = [] }: { origins?: string[] }) {
      return origins.map(origin => grantedOrigins.delete(origin)).some(Boolean);
    },
  },
};
/** 预览发送器复用实际领域命令与会话编排，替代的仅为基础设施端口。 */
export async function sendMessage(type: string, data?: unknown) {
  try {
    let result: unknown;
    if (type.startsWith('sync:')) result = await syncMessage(type, data);
    if (type === 'library:get') result = await repo.get(data as Parameters<typeof repo.get>[0]);
    if (type === 'library:mutate') result = await repo.mutate(data as LibraryCommand);
    if (type === 'library:import') result = await repo.importBackup(data as ImportBackupRequest);
    if (type === 'browser:getSnapshot') result = { epoch: 'preview', sequence: ++seq, groupsAvailable: true, windows: [{ id: 1, focused: true, tabs: structuredClone(tabs), groups: structuredClone(groups) }] } satisfies BrowserSnapshot;
    if (type === 'browser:previewSave') result = await previewSave(port, data as TabSource);
    if (type === 'browser:operate') { result = await operate(port, repo, data as BrowserOperation); listeners.forEach(fn => fn()); }
    return { ok: true, value: result };
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : 'Preview failed', code: error instanceof AppError ? error.code : 'BROWSER_OPERATION_FAILED' }; }
}
/** 预览事件订阅与卸载。 */
export function onMessage(_type: string, listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
