/** 绑定 Chrome 存储、站点权限和唤醒事件，监听器在后台入口中同步注册。 */
import { browser } from 'wxt/browser';
import { nanoid } from 'nanoid';
import { AppError } from '../../../../services/libraryModel.ts';
import type { createLibraryRepository, LibraryCommitEvent } from '../../../../services/libraryRepository.ts';
import { createSyncEngine, type SyncRunOutcome } from '../../../../services/sync/engine.ts';
import { createTabCoveServerProvider } from '../../../../services/sync/providers/tabCoveServerProvider.ts';
import { parseSettingsRecord } from '../../../../services/sync/records.ts';
import { normalizeServerOrigin } from '../../../../services/sync/serverAddress.ts';
import { onMessage } from '../../../../types/messaging.ts';
import { syncSettingsStorage } from '../../../../utils/storage/index.ts';
import { syncBaselineStorage } from '../../../../utils/storage/syncBaseline.ts';
import { result } from '../result.ts';
import { createSyncScheduler } from './scheduler.ts';

function invalidRequest(): never {
  throw new AppError('INVALID_INPUT', 'The sync request is invalid.');
}

function hasVersion(version: unknown): boolean {
  return typeof version === 'string' && version.trim() !== '';
}

/** 注册同步消息与 Chrome 事件，返回给 repository 使用的提交通知。 */
export function registerSync(repo: ReturnType<typeof createLibraryRepository>) {
  let observeRun: (outcome: Promise<SyncRunOutcome>) => void = () => {};
  const engine = createSyncEngine({
    createProvider: (connection, deviceId) => createTabCoveServerProvider({
      origin: connection.serverOrigin,
      accessKey: connection.accessKey,
      clientVersion: browser.runtime.getManifest().version,
      deviceId,
    }),
    library: { read: () => repo.get({ readOnly: true }), applySynced: repo.applySynced },
    settings: syncSettingsStorage,
    baseline: syncBaselineStorage,
    clock: { now: Date.now },
    permissions: {
      contains: pattern => browser.permissions.contains({ origins: [pattern] }),
      async remove(pattern) { await browser.permissions.remove({ origins: [pattern] }); },
    },
    createId: nanoid,
    observeRun: outcome => observeRun(outcome),
  });
  const scheduler = createSyncScheduler({
    engine,
    alarms: {
      create: (name, info) => browser.alarms.create(name, info),
      clear: name => browser.alarms.clear(name),
    },
    timers: {
      set: (callback, delay) => setTimeout(callback, delay),
      clear: timer => clearTimeout(timer),
    },
    async isConnected() {
      const parsed = parseSettingsRecord(await syncSettingsStorage.load());
      return parsed.kind === 'valid' && parsed.record.connection !== undefined;
    },
  });
  observeRun = outcome => { void scheduler.observeRun(outcome).catch(() => undefined); };

  onMessage('sync:getStatus', () => result(() => engine.status()));
  onMessage('sync:connect', ({ data }) => result(async () => {
    const serverOrigin = typeof data?.serverOrigin === 'string' && normalizeServerOrigin(data.serverOrigin, {
      allowInsecureLocal: import.meta.env.MODE === 'development',
    });
    if (!serverOrigin) throw new AppError('INVALID_INPUT', 'Enter a valid server address and access key.');
    const connected = await engine.connect({ ...data, serverOrigin });
    if (connected.connected) void scheduler.connected(connected.status).catch(() => undefined);
    return connected;
  }));
  onMessage('sync:run', ({ data }) => result(async () => {
    if (data?.reason !== 'manual' && data?.reason !== 'workspace-visible') invalidRequest();
    return engine.run(data.reason);
  }));
  onMessage('sync:resolveFirstLink', ({ data }) => result(async () => {
    if ((data?.choice !== 'use-remote' && data?.choice !== 'use-local' && data?.choice !== 'merge')
      || !hasVersion(data.remoteVersion)) invalidRequest();
    return engine.resolveFirstLink(data);
  }));
  onMessage('sync:resolveDeletion', ({ data }) => result(async () => {
    if ((data?.decision !== 'continue' && data?.decision !== 'pause') || !hasVersion(data.remoteVersion)
      || !Number.isSafeInteger(data.localRevision) || data.localRevision < 0) invalidRequest();
    return engine.resolveDeletion(data);
  }));
  onMessage('sync:disconnect', () => result(async () => {
    try {
      return await engine.disconnect();
    } finally {
      await scheduler.disconnected();
    }
  }));

  browser.alarms.onAlarm.addListener(({ name }) => { void scheduler.onAlarm(name).catch(() => undefined); });
  browser.runtime.onStartup.addListener(() => { void scheduler.restart('startup').catch(() => undefined); });
  browser.runtime.onInstalled.addListener(({ reason }) => {
    void scheduler.restart(reason === 'update' ? 'extension-updated' : 'startup').catch(() => undefined);
  });

  return {
    notifyCommit(event: LibraryCommitEvent) {
      void scheduler.notifyCommit(event).catch(() => undefined);
    },
  };
}
