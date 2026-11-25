/** 管理本机防抖与持久化 alarms；触发能否发出请求由引擎决定。 */
import type { LibraryCommitEvent } from '../../../../services/libraryRepository.ts';
import type { SyncEngine, SyncRunOutcome } from '../../../../services/sync/engine.ts';
import type { SyncStatusView } from '../../../../types/sync.ts';

const SOON = 'tab-cove-sync-soon';
const PERIODIC = 'tab-cove-sync-periodic';
const RETRY = 'tab-cove-sync-retry';

type AlarmTime = { delayInMinutes: number } | { periodInMinutes: number } | { when: number };

interface SchedulerPorts<Timer> {
  engine: Pick<SyncEngine, 'run'>;
  alarms: {
    create(name: string, info: AlarmTime): void | Promise<void>;
    clear(name: string): Promise<boolean>;
  };
  timers: { set(callback: () => void, delay: number): Timer; clear(timer: Timer): void };
  isConnected(): Promise<boolean>;
}

/** 只为已连接的设备调度同步。串行更新 alarms，耗时的同步由引擎单独排队。 */
export function createSyncScheduler<Timer>({ engine, alarms, timers, isConnected }: SchedulerPorts<Timer>) {
  let debounce: Timer | undefined;
  let latestCommit = 0;
  let alarmQueue: Promise<unknown> = Promise.resolve();

  function updateAlarms<T>(operation: () => Promise<T>): Promise<T> {
    const next = alarmQueue.then(operation);
    alarmQueue = next.catch(() => undefined);
    return next;
  }

  function clearDebounce() {
    if (debounce !== undefined) timers.clear(debounce);
    debounce = undefined;
  }

  async function scheduleRetry(status: SyncStatusView) {
    if (status.retryAt) await alarms.create(RETRY, { when: Date.parse(status.retryAt) });
  }

  return {
    /** 只处理已写入的本机命令与导入；一并设置跨 service worker 的兜底。 */
    async notifyCommit(event: LibraryCommitEvent) {
      if (event.source !== 'command' && event.source !== 'import') return;
      latestCommit += 1;
      await updateAlarms(async () => {
        if (!await isConnected()) return;
        clearDebounce();
        debounce = timers.set(() => {
          debounce = undefined;
          void engine.run('local-change').catch(() => undefined);
        }, 3_000);
        await alarms.create(SOON, { delayInMinutes: 0.5 });
      });
    },

    /** 每个实际出队的同步都在此报告结果，包括首次关联和引擎内部补跑。 */
    async observeRun(outcome: Promise<SyncRunOutcome>) {
      const commitAtStart = latestCommit;
      const { status, succeeded } = await outcome;
      if (!status.connection || (!succeeded && !status.retryAt)) return;
      await updateAlarms(async () => {
        if (!await isConnected()) return;
        if (succeeded) {
          // 本次同步仍在运行时的下一次本机修改需要保留自己的兜底。
          if (commitAtStart === latestCommit) await alarms.clear(SOON);
          await alarms.clear(RETRY);
        } else {
          await scheduleRetry(status);
        }
      });
    },

    /** 连接保存后建立定时同步；首次关联由引擎继续。 */
    connected(status: SyncStatusView) {
      return updateAlarms(async () => {
        if (!await isConnected()) return;
        await alarms.create(PERIODIC, { periodInMinutes: 5 });
        await scheduleRetry(status);
      });
    },

    /** 配置已移除时清除同步触发，包括尚未执行的内存防抖。 */
    disconnected() {
      return updateAlarms(async () => {
        if (await isConnected()) return;
        clearDebounce();
        await Promise.all([SOON, PERIODIC, RETRY].map(name => alarms.clear(name)));
      });
    },

    /** 启动或安装时从持久化连接恢复定时同步，并立即触发一次。 */
    async restart(trigger: 'startup' | 'extension-updated') {
      const connected = await updateAlarms(async () => {
        if (!await isConnected()) return false;
        await alarms.create(PERIODIC, { periodInMinutes: 5 });
        return true;
      });
      if (connected) await engine.run(trigger);
    },

    /** 仅转发属于同步的 alarm。 */
    async onAlarm(name: string) {
      if (name === SOON || name === PERIODIC || name === RETRY) await engine.run('alarm');
    },
  };
}
