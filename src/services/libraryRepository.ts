/** 后台唯一写入边界；每次命令重读最新文档，失败不会阻塞后续队列。 */
import { AppError, applyCommand, emptyLibrary, validateLibrary } from './libraryModel.ts';
import { applyImport, parseBackup } from './libraryBackup.ts';
import type { ImportBackupRequest } from '../types/backup.ts';
import type { LibraryCommand, LibraryDocument } from '../types/core.ts';

/** 异步存储端口；写入成功才发布下一版资料库。 */
export interface LibraryStorage { get(): Promise<unknown>; set(value: LibraryDocument): Promise<void> }

/** 区分用户修改、导入、同步写回和首次初始化，供后台选择触发时机。 */
export type LibraryCommitSource = 'command' | 'import' | 'sync' | 'initialize';
/** 写入成功后的通知，revision 对应这次写入的文档。 */
export interface LibraryCommitEvent { source: LibraryCommitSource; revision: number }
/** 回调在串行队列中随提交发出，异常不改变写入结果。 */
export interface LibraryRepositoryOptions { onCommit?(event: LibraryCommitEvent): void }
/** 同步只写回资料内容，由 repository 维护本机的版本和 revision。 */
export type SyncedLibraryContent = Pick<LibraryDocument, 'spaces' | 'preferences'>;
/** 返回成功写入后的 revision，或冲突时发现的当前 revision。 */
export type ApplySyncedResult = { status: 'applied'; revision: number } | { status: 'conflict'; revision: number };

/** 建立串行资料库接口；undefined 表示未初始化，null 或其他坏值均保留并报错。 */
export function createLibraryRepository(
  storage: LibraryStorage, id: () => string, initialSpaceName = 'Personal', options: LibraryRepositoryOptions = {},
) {
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run); queue = next.catch(() => undefined); return next;
  }
  async function write(
    value: LibraryDocument, source: LibraryCommitSource, errorMessage = 'Could not save locally. Your open tabs have not been closed.',
  ) {
    try { await storage.set(value); } catch { throw new AppError('STORAGE_WRITE_FAILED', errorMessage); }
    try { options.onCommit?.({ source, revision: value.revision }); } catch { /* 通知失败不回退已完成的提交。 */ }
  }
  async function read(initialize = true): Promise<LibraryDocument> {
    let value: unknown;
    try { value = await storage.get(); } catch { throw new AppError('STORAGE_READ_FAILED', 'Could not read your local library. Please retry.'); }
    if (value === undefined) { const initial = emptyLibrary(id, initialSpaceName); if (initialize) await write(initial, 'initialize'); return initial; }
    validateLibrary(value); return value;
  }
  return {
    get: (options?: { readOnly?: boolean }) => serial(() => read(!options?.readOnly)),
    mutate: (command: LibraryCommand) => serial(async () => {
      const next = applyCommand(await read(), command, id);
      await write(next, 'command');
      return next;
    }),
    importBackup: (request: ImportBackupRequest) => serial(async () => {
      if (!request || typeof request.text !== 'string' || (request.mode !== 'append' && request.mode !== 'replace')
        || (request.mode === 'replace' && (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0))) {
        throw new AppError('INVALID_INPUT', 'The import request is invalid. Choose the backup file again.');
      }
      const backup = parseBackup(request.text);
      const current = await read(false);
      if (request.mode === 'replace' && current.revision !== request.expectedRevision) {
        throw new AppError('IMPORT_CONFLICT', 'The library changed after this preview. Refresh the preview and confirm again.');
      }
      const next = applyImport(current, backup.library, request.mode, id);
      await write(next, 'import', 'Could not save the imported library. Check available storage and try again.');
      return next;
    }),
    /** 在同一写入队列内按 revision 条件替换资料内容。冲突时由引擎重读合并。 */
    applySynced: (next: SyncedLibraryContent, expectedRevision: number): Promise<ApplySyncedResult> => serial(async () => {
      const current = await read(false);
      if (current.revision !== expectedRevision) return { status: 'conflict', revision: current.revision };
      const revision = expectedRevision + 1;
      if (!Number.isSafeInteger(revision)) throw new AppError('INVALID_INPUT', 'The local library revision limit was reached.');
      const value: LibraryDocument = { schemaVersion: 1, revision, spaces: next.spaces, preferences: next.preferences };
      validateLibrary(value);
      await write(value, 'sync');
      return { status: 'applied', revision };
    }),
  };
}
