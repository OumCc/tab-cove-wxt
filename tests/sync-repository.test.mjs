/** 条件写回复用资料库队列，通知覆盖每种已提交写入。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeBackup } from '../src/services/libraryBackup.ts';
import { createLibraryRepository } from '../src/services/libraryRepository.ts';

const content = { spaces: [], preferences: { saveDisposition: 'keep', restoreMode: 'group' } };
const current = { schemaVersion: 1, revision: 4, ...content };
const uiPreferences = { themeId: 'graphite', colorMode: 'system', language: 'system', sidebarCollapsed: false, collectionView: 'card' };

function repository(initial, onCommit) {
  let value = structuredClone(initial);
  let nextId = 0;
  const writes = [];
  const storage = {
    async get() { return structuredClone(value); },
    async set(next) { writes.push(next); value = structuredClone(next); },
  };
  const repo = createLibraryRepository(storage, () => `local-${++nextId}`, 'Personal', { onCommit });
  return { repo, writes, storage, value: () => structuredClone(value) };
}

test('revision 匹配才写回并递增，过期写回返回当前 revision', async () => {
  const { repo, writes, value } = repository(current);
  assert.deepEqual(await repo.applySynced(content, 3), { status: 'conflict', revision: 4 });
  assert.equal(writes.length, 0);
  assert.deepEqual(await repo.applySynced(content, 4), { status: 'applied', revision: 5 });
  assert.deepEqual(value(), { ...current, revision: 5 });
  assert.equal(writes.length, 1);
});

test('存储项缺失时 revision 0 可以直接写入 revision 1', async () => {
  const { repo, writes, value } = repository(undefined);
  assert.deepEqual(await repo.applySynced(content, 1), { status: 'conflict', revision: 0 });
  assert.equal(writes.length, 0);
  assert.deepEqual(await repo.applySynced(content, 0), { status: 'applied', revision: 1 });
  assert.equal(writes.length, 1);
  assert.deepEqual(value(), { schemaVersion: 1, revision: 1, ...content });
});

test('读取、校验或写入失败保留资料库，不发提交通知', async () => {
  const events = [];
  const commit = event => events.push(event);
  for (const [value, code] of [[null, 'INVALID_INPUT'], [{ ...current, spaces: null }, 'INVALID_INPUT'],
    [{ ...current, schemaVersion: 2 }, 'UNSUPPORTED_SCHEMA']]) {
    const { repo, writes } = repository(value, commit);
    await assert.rejects(repo.applySynced(content, 4), { code });
    assert.equal(writes.length, 0);
  }
  const { repo, storage, writes, value } = repository(current, commit);
  const read = storage.get;
  storage.get = async () => { throw Error('read denied'); };
  await assert.rejects(repo.applySynced(content, 4), { code: 'STORAGE_READ_FAILED' });
  storage.get = read;
  await assert.rejects(repo.applySynced({ ...content, spaces: null }, 4), { code: 'INVALID_INPUT' });
  assert.equal(writes.length, 0);
  storage.set = async () => { throw Error('quota'); };
  await assert.rejects(repo.applySynced(content, 4), { code: 'STORAGE_WRITE_FAILED' });
  assert.deepEqual(value(), current);

  const limit = repository({ ...current, revision: Number.MAX_SAFE_INTEGER }, commit);
  await assert.rejects(limit.repo.applySynced(content, Number.MAX_SAFE_INTEGER), { code: 'INVALID_INPUT' });
  assert.equal(limit.writes.length, 0);
  assert.deepEqual(events, []);
});

test('命令、导入、同步和初始化仅在写成功后通知，回调抛错不回退', async () => {
  const events = [];
  const { repo, value } = repository(undefined, event => {
    events.push({ ...event, storedRevision: value().revision });
    throw Error('observer failed');
  });
  await repo.get({ readOnly: true });
  assert.equal(events.length, 0);
  await repo.get();
  await repo.mutate({ type: 'space:create', name: '用户新建' });
  await repo.importBackup({ mode: 'replace', text: serializeBackup(current, uiPreferences, '2026-11-24T08:00:00.000Z'), expectedRevision: 1 });
  assert.deepEqual(await repo.applySynced(content, 2), { status: 'applied', revision: 3 });
  assert.deepEqual(events, [
    { source: 'initialize', revision: 0, storedRevision: 0 }, { source: 'command', revision: 1, storedRevision: 1 },
    { source: 'import', revision: 2, storedRevision: 2 }, { source: 'sync', revision: 3, storedRevision: 3 },
  ]);
});

test('页面命令排在同步写回前时，旧 revision 无法覆盖刚新增的卡片', async () => {
  const initial = { ...current, spaces: [{ id: 's', name: '工作', collections: [{ id: 'c', name: '项目', tabs: [] }] }] };
  const { repo, writes, value } = repository(initial);
  const command = repo.mutate({ type: 'tabs:save', target: { collectionId: 'c' }, tabs: [{ title: '用户新增', url: 'https://example.test' }] });
  const sync = repo.applySynced(content, initial.revision);
  await command;
  assert.deepEqual(await sync, { status: 'conflict', revision: 5 });
  assert.equal(writes.length, 1);
  assert.equal(value().spaces[0].collections[0].tabs[0].title, '用户新增');
});
