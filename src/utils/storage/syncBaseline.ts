/** 在 IndexedDB 中原子保存一条基线及待确认推送；仅在引擎读写时打开数据库。 */
import type { SyncBaselineStore } from '../../services/sync/engine.ts';

const DB_NAME = 'tab-cove-sync';
const STORE_NAME = 'baseline';
const RECORD_KEY = 'current';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    let blocked = false;

    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) request.result.createObjectStore(STORE_NAME);
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error('The sync baseline database upgrade is blocked.'));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function withBaseline<T>(
  mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      transaction.onabort = transaction.onerror = () => {
        reject(transaction.error ?? new Error('The sync baseline transaction failed.'));
      };
      const request = use(transaction.objectStore(STORE_NAME));
      transaction.oncomplete = () => resolve(request.result);
    });
  } finally {
    database.close();
  }
}

/** 读取未校验的基线；保存和清除都在事务提交后返回，以便引擎安全地继续。 */
export const syncBaselineStorage: SyncBaselineStore = {
  load: () => withBaseline('readonly', store => store.get(RECORD_KEY)),
  async save(record) {
    await withBaseline('readwrite', store => store.put(record, RECORD_KEY));
  },
  async clear() {
    await withBaseline('readwrite', store => store.delete(RECORD_KEY));
  },
};
