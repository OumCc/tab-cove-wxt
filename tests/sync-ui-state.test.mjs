/** 验证页面状态的响应顺序、读取失败和多页面刷新。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSyncState } from '../src/store/sync.ts';

test('older sync status responses and errors cannot replace a newer load', async () => {
  const slow = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const status = { phase: 'idle', lastSuccessAt: '2026-11-24T01:00:00.000Z' };
  const responses = [slow.promise, failed.promise, Promise.resolve(status)];
  const store = createSyncState({ getStatus: () => responses.shift() });

  const slowLoad = store.getState().load();
  const failedLoad = store.getState().load();
  await store.getState().load();
  slow.resolve({ phase: 'syncing' });
  failed.reject(Error('The connection was interrupted.'));
  await Promise.all([slowLoad, failedLoad]);

  assert.deepEqual(store.getState().status, status);
  assert.equal(store.getState().error, undefined);
});

test('failed sync status loads retain the known state and a successful reload clears the error', async () => {
  const status = { phase: 'paused' };
  const updated = { phase: 'idle' };
  let next = status;
  const store = createSyncState({ getStatus: async () => {
    if (next instanceof Error) throw next;
    return next;
  } });

  await store.getState().load();
  next = new Error('The connection was interrupted.');
  await store.getState().load();
  assert.equal(store.getState().status, status);
  assert.equal(store.getState().error, next.message);

  next = updated;
  await store.getState().load();
  assert.equal(store.getState().status, updated);
  assert.equal(store.getState().error, undefined);
});

test('two workspaces reload the same status after a sync settings change', async () => {
  let status = { phase: 'syncing' };
  const port = { getStatus: async () => status };
  const first = createSyncState(port);
  const second = createSyncState(port);
  const listeners = new Set([first.getState().load, second.getState().load]);
  await Promise.all(Array.from(listeners, load => load()));
  assert.equal(first.getState().status.phase, 'syncing');
  assert.equal(second.getState().status.phase, 'syncing');

  status = { phase: 'idle', lastSuccessAt: '2026-11-24T01:00:00.000Z' };
  await Promise.all(Array.from(listeners, load => load()));
  assert.equal(first.getState().status.lastSuccessAt, status.lastSuccessAt);
  assert.equal(second.getState().status.lastSuccessAt, status.lastSuccessAt);
});
