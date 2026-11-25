/** 只使用独立的 local 键；旧版本的用户、团队及收藏键保持原值。 */
import { browser } from 'wxt/browser';
import type { SyncSettingsStore } from '../../services/sync/engine.ts';
import type { LibraryStorage } from '../../services/libraryRepository.ts';
/** 原生 storage.local 不包含 WXT 的区域前缀。 */
export const LIBRARY_KEY = 'tabCoveLibrary';
/** 同步连接与状态独立保存，不进入资料库或备份。 */
export const SYNC_KEY = 'tabCoveSync';
/** 仅由 background 的 repository 调用写入，读取不设置 fallback。 */
export const libraryStorage: LibraryStorage = {
  async get() { const result = await browser.storage.local.get(LIBRARY_KEY); return result[LIBRARY_KEY]; },
  async set(value) { await browser.storage.local.set({ [LIBRARY_KEY]: value }); },
};

/** 只由后台同步引擎读写，键缺失时不创建默认记录。 */
export const syncSettingsStorage: SyncSettingsStore = {
  async load() {
    const result = await browser.storage.local.get(SYNC_KEY);
    return result[SYNC_KEY];
  },
  save: record => browser.storage.local.set({ [SYNC_KEY]: record }),
};
