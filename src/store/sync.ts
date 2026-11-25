/** 页面只缓存后台返回的状态视图，不从存储事件读取同步配置。 */
import { create } from 'zustand';
import { getSyncStatus } from '../services/syncClient.ts';
import type { SyncStatusView } from '../types/sync.ts';

interface SyncState {
  status?: SyncStatusView;
  error?: string;
  load(): Promise<void>;
}

/** 创建独立的页面状态。忽略过时响应，刷新失败时保留最后一次读到的状态。 */
export function createSyncState({ getStatus }: { getStatus(): Promise<SyncStatusView> }) {
  let latestRequest = 0;
  return create<SyncState>(set => ({
    async load() {
      const request = ++latestRequest;
      try {
        const status = await getStatus();
        if (request === latestRequest) set({ status, error: undefined });
      } catch (error) {
        if (request === latestRequest) set({ error: error instanceof Error ? error.message : 'Something went wrong. Please retry.' });
      }
    },
  }));
}

/** 每个工作台页面分别刷新自己的同步状态。 */
export const useSync = createSyncState({ getStatus: getSyncStatus });
