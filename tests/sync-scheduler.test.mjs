/** 用可控时钟与 alarms 验证本机改动和持久化触发的调度。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSyncScheduler } from '../src/entrypoints/background/modules/sync/scheduler.ts';

const soon = 'tab-cove-sync-soon';
const periodic = 'tab-cove-sync-periodic';
const retry = 'tab-cove-sync-retry';
const connection = { serverOrigin: 'https://sync.example.test', accountLabel: 'Desktop' };

function setup(connected = true, existingAlarms = new Map()) {
  let now = 0;
  let timerId = 0;
  const timers = new Map();
  const created = [];
  const cleared = [];
  const runs = [];
  const reported = [];
  let outcome = { status: { phase: 'idle', connection }, succeeded: true };
  const scheduler = createSyncScheduler({
    engine: {
      async run(trigger) {
        runs.push(trigger);
        reported.push(scheduler.observeRun(Promise.resolve(outcome)));
        return outcome.status;
      },
    },
    alarms: {
      async create(name, info) { created.push([name, info]); existingAlarms.set(name, info); },
      async clear(name) { cleared.push(name); return existingAlarms.delete(name); },
    },
    timers: {
      set(callback, delay) { timers.set(++timerId, { callback, at: now + delay }); return timerId; },
      clear(id) { timers.delete(id); },
    },
    async isConnected() { return connected; },
  });
  return {
    scheduler, timers, created, cleared, runs, existingAlarms,
    report(value) { outcome = value; },
    async flush() { await Promise.all(reported.splice(0)); },
    disconnect() { connected = false; return scheduler.disconnected(); },
    advance(ms) {
      now += ms;
      for (const [id, { callback, at }] of timers) {
        if (at <= now) { timers.delete(id); callback(); }
      }
    },
  };
}

test('five command commits in two seconds debounce once and each replaces the 30-second fallback', async () => {
  const env = setup();
  for (let i = 0; i < 5; i++) {
    await env.scheduler.notifyCommit({ source: 'command', revision: i + 1 });
    if (i < 4) env.advance(500);
  }
  assert.deepEqual(env.created, Array.from({ length: 5 }, () => [soon, { delayInMinutes: 0.5 }]));
  assert.equal(env.timers.size, 1);
  env.advance(2_999);
  assert.deepEqual(env.runs, []);
  env.advance(1);
  await env.flush();
  assert.deepEqual(env.runs, ['local-change']);
  assert.deepEqual(env.cleared, [soon, retry]);
});

test('sync writes, initialization and disconnected edits never schedule alarms or timers', async () => {
  const env = setup();
  await env.scheduler.notifyCommit({ source: 'sync', revision: 1 });
  await env.scheduler.notifyCommit({ source: 'initialize', revision: 2 });
  assert.equal(env.timers.size, 0);
  assert.deepEqual(env.created, []);

  const offline = setup(false);
  await offline.scheduler.notifyCommit({ source: 'command', revision: 1 });
  await offline.scheduler.notifyCommit({ source: 'import', revision: 2 });
  await offline.scheduler.restart('startup');
  assert.equal(offline.timers.size, 0);
  assert.deepEqual(offline.created, []);
  assert.deepEqual(offline.runs, []);
});

test('import schedules a durable fallback and a replacement worker handles sync alarms', async () => {
  const env = setup();
  await env.scheduler.notifyCommit({ source: 'import', revision: 11 });
  assert.deepEqual(env.existingAlarms.get(soon), { delayInMinutes: 0.5 });
  const replacement = setup(true, env.existingAlarms);
  await replacement.scheduler.onAlarm('other-alarm');
  for (const name of [soon, periodic, retry]) await replacement.scheduler.onAlarm(name);
  await replacement.flush();
  assert.deepEqual(replacement.runs, ['alarm', 'alarm', 'alarm']);
  assert.equal(replacement.timers.size, 0);
  assert.equal(replacement.existingAlarms.has(soon), false);
});

test('retryAt schedules a retry and disconnect removes all alarms and the debounce', async () => {
  const env = setup();
  const when = Date.parse('2026-11-24T09:00:30Z');
  await env.scheduler.connected({ phase: 'syncing', connection });
  assert.deepEqual(env.existingAlarms.get(periodic), { periodInMinutes: 5 });
  const status = { phase: 'error', connection, retryAt: new Date(when).toISOString() };
  env.report({ status, succeeded: false });
  await env.scheduler.onAlarm(periodic);
  await env.flush();
  assert.deepEqual(env.existingAlarms.get(retry), { when });
  await env.scheduler.notifyCommit({ source: 'command', revision: 1 });
  assert.equal(env.timers.size, 1);
  assert.equal(env.existingAlarms.size, 3);
  await env.disconnect();
  env.advance(3_000);
  assert.deepEqual(env.cleared, [soon, periodic, retry]);
  assert.equal(env.existingAlarms.size, 0);
  assert.equal(env.timers.size, 0);
  assert.deepEqual(env.runs, ['alarm']);
});

test('startup and install/update on connected workers recreate the periodic alarm and run with the right trigger', async () => {
  const env = setup();
  await env.scheduler.restart('startup');
  await env.scheduler.restart('startup');
  await env.scheduler.restart('extension-updated');
  await env.flush();
  assert.deepEqual(env.created, Array.from({ length: 3 }, () => [periodic, { periodInMinutes: 5 }]));
  assert.deepEqual(env.runs, ['startup', 'startup', 'extension-updated']);
});

test('an in-flight success cannot clear the fallback for a newer commit, and skipped runs retain it', async () => {
  const env = setup();
  const status = { phase: 'idle', connection };
  const pending = Promise.withResolvers();
  const observed = env.scheduler.observeRun(pending.promise);
  await env.scheduler.notifyCommit({ source: 'command', revision: 2 });
  pending.resolve({ status, succeeded: true });
  await observed;
  assert.deepEqual(env.cleared, [retry]);
  await env.scheduler.observeRun(Promise.resolve({ status, succeeded: false }));
  assert.equal(env.existingAlarms.has(soon), true);
  await env.scheduler.observeRun(Promise.resolve({ status, succeeded: true }));
  assert.equal(env.existingAlarms.has(soon), false);
  assert.deepEqual(env.cleared, [retry, soon, retry]);
});
