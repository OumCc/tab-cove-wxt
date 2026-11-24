/** 经真实 repository 和内存端口运行两台模拟设备，记录每轮写入与请求顺序。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { serializeBackup } from '../src/services/libraryBackup.ts';
import { validateLibrary } from '../src/services/libraryModel.ts';
import { createLibraryRepository } from '../src/services/libraryRepository.ts';
import { decodePayload, encodeDocument } from '../src/services/sync/codec.ts';
import { createDocument, toWire } from '../src/services/sync/document.ts';
import { createSyncEngine } from '../src/services/sync/engine.ts';
import { projectLibrary, restoreContent } from '../src/services/sync/projection.ts';
import { createMemoryProvider } from '../src/services/sync/providers/memoryProvider.ts';
import { SyncProviderError } from '../src/services/sync/providers/provider.ts';
import { library, mutate, randomWithSeed } from './fixtures/sync-convergence.mjs';

const start = Date.parse('2026-11-24T08:00:00.000Z');
const serverOrigin = 'https://sync.example.test:443';
const permissionPattern = 'https://sync.example.test/*';
const accessKey = 'opaque-test-key';
const initialPrefs = { saveDisposition: 'ask', restoreMode: 'ask' };
const uiPreferences = { themeId: 'graphite', colorMode: 'system', language: 'system', sidebarCollapsed: false, collectionView: 'card' };

function libraryWithCollections(sizes = [3], prefix = '') {
  return {
    schemaVersion: 1, revision: 4, preferences: { ...initialPrefs },
    spaces: sizes.map((size, index) => ({
      id: `${prefix}s${index}`, name: index === 0 ? 'Personal' : `空间 ${index}`,
      collections: [{
        id: `${prefix}c${index}`, name: `集合 ${index}`, groupColor: 'blue',
        tabs: Array.from({ length: size }, (_, i) => ({
          id: `${prefix}t${index}-${i}`, title: `卡片 ${i}`, url: `https://example.test/${i}`,
        })),
      }],
    })),
  };
}

function empty(name = 'Personal') {
  const result = libraryWithCollections([]);
  result.spaces = [{ id: `empty-${name}`, name, collections: [] }];
  return result;
}

function deferred() { return Promise.withResolvers(); }

function createWorld(options = {}) {
  let now = start;
  const time = () => new Date(now).toISOString();
  const memory = createMemoryProvider({ now: () => now, ...options });
  const trace = [];

  function device(id, initial, connected = true) {
    const linkId = `${id}-link`;
    let document = structuredClone(initial);
    let serialId = 0;
    const dev = {
      id, linkId, factories: [], settingsWrites: 0, granted: true, activeGets: 0, maxActiveGets: 0,
      settings: connected ? {
        schema: 1, deviceId: id,
        connection: {
          provider: 'tabcove-server', serverOrigin: 'https://sync.example.test', accessKey, accountLabel: 'Account',
          maxPayloadBytes: options.maxPayloadBytes ?? 12 * 1024 * 1024, linkId, connectedAt: time(),
        },
        status: { phase: 'idle' },
      } : undefined,
      note(event, ...data) { trace.push([id, event, ...data]); },
      snapshot() { return structuredClone(document); },
      events(event) { return trace.filter(([owner, type]) => owner === id && (event === undefined || type === event)).map(entry => entry.slice(1)); },
      requests() { return dev.events().filter(([event]) => ['GET', 'PUT', 'VERIFY'].includes(event)); },
      restart() { dev.engine = createSyncEngine(dev.ports); },
    };
    const createId = () => `${id}-generated-${++serialId}`;
    dev.repo = createLibraryRepository({
      async get() { await dev.beforeRead?.(); return structuredClone(document); },
      async set(next) { await dev.beforeWrite?.(); document = structuredClone(next); },
    }, createId, 'Personal', { onCommit({ source, revision }) { dev.note(`library:${source}`, revision); } });
    dev.ports = {
      createProvider(connection, deviceId) {
        dev.factories.push({ connection, deviceId });
        return {
          kind: memory.kind, capabilities: memory.capabilities,
          async verify() { dev.note('VERIFY'); return memory.verify(); },
          async pull(version) {
            dev.note('GET', version);
            dev.activeGets++;
            dev.maxActiveGets = Math.max(dev.activeGets, dev.maxActiveGets);
            try { await dev.beforePull?.(); return await memory.pull(version); } finally { dev.activeGets--; }
          },
          async push(payload, expected) { dev.note('PUT', expected); await dev.beforePush?.(); return memory.push(payload, expected); },
        };
      },
      library: {
        read: () => dev.repo.get({ readOnly: true }),
        async applySynced(next, expected) {
          await dev.beforeApply?.();
          const result = await dev.repo.applySynced(next, expected);
          if (result.status === 'conflict') dev.note('library:conflict', result.revision);
          return result;
        },
      },
      settings: {
        async load() { return structuredClone(dev.settings); },
        async save(record) { dev.settingsWrites++; dev.settings = structuredClone(record); },
      },
      baseline: {
        async load() { return structuredClone(dev.baseline); },
        async save(record) {
          await dev.beforeBaselineSave?.(record);
          dev.note(record.pending ? 'baseline:pending' : 'baseline:confirmed', record.remoteVersion, record.pending?.localRevision ?? record.localRevision);
          dev.baseline = structuredClone(record);
        },
        async clear() { dev.note('baseline:clear'); dev.baseline = undefined; },
      },
      clock: { now: () => now },
      permissions: {
        async contains(pattern) { dev.note('permission:contains', pattern); return dev.granted; },
        async remove(pattern) { dev.note('permission:remove', pattern); dev.granted = false; },
      },
      createId,
    };
    dev.restart();
    return dev;
  }

  return {
    memory, trace, time, device,
    advance(ms) { now += ms; },
    payload: content => encodeDocument(createDocument(content, 'test-cloud', now)),
    async replaceCloud(document) { return memory.replaceRemote(await this.payload(projectLibrary(document, null))); },
    async cloud() {
      const pulled = await memory.pull();
      assert.equal(pulled.status, 'ok');
      const parsed = await decodePayload(pulled.payload);
      assert.equal(parsed.kind, 'ok');
      return { version: pulled.version, content: parsed.document.content };
    },
  };
}

async function linked(initial = libraryWithCollections(), options) {
  const world = createWorld(options);
  const base = projectLibrary(initial, null);
  const version = world.memory.replaceRemote(await world.payload(base));
  const devices = ['A', 'B'].map(id => {
    const dev = world.device(id, initial);
    dev.baseline = { schema: 1, linkId: dev.linkId, base, remoteVersion: version, localRevision: initial.revision, syncedAt: world.time() };
    return dev;
  });
  return { ...world, a: devices[0], b: devices[1] };
}

async function waitForStatus(device, phase) {
  for (let turn = 0; turn < 1_000; turn++) {
    const status = await device.engine.status();
    if (status.phase === phase) return status;
    await setTimeout(1);
  }
  assert.fail(`状态没有变为 ${phase}`);
}

async function add(device, title, collectionId = 'c0') {
  return device.repo.mutate({ type: 'tabs:save', target: { collectionId }, tabs: [{ title, url: 'https://example.test/new' }] });
}

async function edit(device, title) {
  return device.repo.mutate({ type: 'tab:edit', id: 't0-0', title, url: 'https://example.test/0' });
}

function assertLocal(device, expected) {
  const document = device.snapshot();
  validateLibrary(document);
  assert.deepEqual({ spaces: document.spaces, preferences: document.preferences }, expected);
}

async function assertConverged(world, ...devices) {
  const { version, content } = await world.cloud();
  for (const dev of devices) {
    assertLocal(dev, restoreContent(content));
    assert.equal(dev.baseline.remoteVersion, version);
    assert.deepEqual(dev.baseline.base, content);
    assert.equal(dev.baseline.pending, undefined);
  }
  return content;
}

const confirmedPart = ({ pending: _pending, ...record }) => record;
const tabTitles = content => content.tabs.map(tab => tab.title);

test('内存 provider 模拟 ETag、条件创建、故障和原始载荷', async () => {
  const provider = createMemoryProvider({ maxPayloadBytes: 10 });
  const bytes = new Uint8Array([3, 6, 9]);
  assert.deepEqual(await provider.pull(), { status: 'absent' });
  assert.deepEqual(await provider.push(bytes, '"1"'), { ok: false, reason: 'conflict', remoteVersion: null });
  assert.deepEqual(await provider.push(bytes, null), { ok: true, version: '"1"' });
  assert.deepEqual(await provider.pull('"1"'), { status: 'not-modified', version: '"1"' });
  for (const expected of [null, '"0"']) {
    assert.deepEqual(await provider.push(bytes, expected), { ok: false, reason: 'conflict', remoteVersion: '"1"' });
  }
  bytes[0] = 99;
  const pulled = await provider.pull();
  assert.deepEqual(pulled.payload, new Uint8Array([3, 6, 9]));
  pulled.payload[1] = 99;
  assert.deepEqual((await provider.pull()).payload, new Uint8Array([3, 6, 9]));
  provider.failNext('pull', { kind: 'rate-limited', status: 429, retryAfterSeconds: 45 });
  await assert.rejects(provider.pull(), error => error instanceof SyncProviderError && error.failure.retryAfterSeconds === 45);
  provider.failNext('verify', { kind: 'request-rejected', status: 418 });
  await assert.rejects(provider.verify(), error => error.failure.status === 418);
  provider.failNext('pull', { kind: 'network' });
  await assert.rejects(provider.pull(), error => error.failure.kind === 'network');
  provider.loseNextPushResponse();
  await assert.rejects(provider.push(bytes, '"1"'), error => error.failure.kind === 'network');
  assert.deepEqual(await provider.pull(), { status: 'ok', payload: bytes, version: '"2"' });
  assert.equal(provider.replaceRemote(new Uint8Array([255])), '"3"');
  assert.deepEqual((await provider.pull()).payload, new Uint8Array([255]));
});

test('未连接或设置损坏时不装配 provider，不写设置', async () => {
  const world = createWorld();
  const a = world.device('A', undefined, false);
  for (const value of [undefined, { schema: 2, deviceId: 'A' }]) {
    a.settings = value;
    for (const trigger of ['startup', 'local-change', 'alarm', 'workspace-visible', 'extension-updated', 'manual']) {
      assert.deepEqual(await a.engine.run(trigger), { phase: 'disconnected' });
    }
    assert.deepEqual(await a.engine.status(), { phase: 'disconnected' });
  }
  assert.deepEqual(a.factories, []);
  assert.deepEqual(world.trace, []);
  assert.equal(a.settingsWrites, 0);
});

test('304 且本机未改时只条件拉取，基线不重写', async () => {
  const world = await linked();
  const { a } = world;
  const baseline = structuredClone(a.baseline);
  const local = a.snapshot();
  world.advance(1000);
  const result = await a.engine.run('alarm');
  assert.equal(result.phase, 'idle');
  assert.equal(result.lastSuccessAt, world.time());
  assert.deepEqual(a.events(), [['permission:contains', permissionPattern], ['GET', '"1"']]);
  assert.deepEqual(a.snapshot(), local);
  assert.deepEqual(a.baseline, baseline);
  await a.repo.mutate({ type: 'preferences', patch: {} });
  world.trace.length = 0;
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.deepEqual(a.events(), [['permission:contains', permissionPattern], ['GET', '"1"']]);
  assert.deepEqual(a.baseline, baseline);
});

test('完整一轮按拉取、写回、暂存、推送、确认基线的顺序执行', async () => {
  const world = await linked();
  const { a, b } = world;
  await edit(a, '甲改标题');
  await add(b, '乙新增');
  assert.equal((await b.engine.run('manual')).phase, 'idle');
  world.trace.length = 0;
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.deepEqual(a.events(), [
    ['permission:contains', permissionPattern], ['GET', '"1"'], ['library:sync', 6],
    ['baseline:pending', '"1"', 6], ['PUT', '"2"'], ['baseline:confirmed', '"3"', 6],
  ]);
  await b.engine.run('manual');
  const content = await assertConverged(world, a, b);
  assert.deepEqual(tabTitles(content), ['甲改标题', '卡片 1', '卡片 2', '乙新增']);
  assert.equal(a.baseline.syncedAt, world.time());
});

test('只有远端或本机变化时各自只写需要的一侧', async () => {
  const world = await linked();
  const { a, b } = world;
  await edit(b, '乙编辑');
  const bRevision = b.snapshot().revision;
  await b.engine.run('manual');
  assert.deepEqual(b.requests(), [['GET', '"1"'], ['PUT', '"1"']]);
  assert.equal(b.snapshot().revision, bRevision);
  await a.engine.run('manual');
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  assert.equal(a.events('library:sync').length, 1);
  await assertConverged(world, a, b);
});

test('写回遇到本机 revision 冲突，重读并保留两台设备新增', async () => {
  const world = await linked();
  const { a, b } = world;
  await add(b, '乙新增');
  await b.engine.run('manual');
  a.beforeApply = async () => { a.beforeApply = undefined; await add(a, '写回前本机新增'); };
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.deepEqual(a.requests(), [['GET', '"1"'], ['GET', '"1"'], ['PUT', '"2"']]);
  assert.deepEqual(a.events('library:conflict'), [['library:conflict', 5]]);
  assert.deepEqual(a.events('library:sync'), [['library:sync', 6]]);
  await b.engine.run('manual');
  const titles = tabTitles(await assertConverged(world, a, b));
  assert.ok(titles.includes('乙新增') && titles.includes('写回前本机新增'));
});

test('412 后重新拉取并合并，三轮连续冲突可重试', async () => {
  const world = await linked();
  const { a, b } = world;
  await edit(a, '甲编辑');
  await add(b, '乙抢先写入');
  a.beforePush = async () => { a.beforePush = undefined; await b.engine.run('manual'); };
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.deepEqual(a.requests(), [['GET', '"1"'], ['PUT', '"1"'], ['GET', '"1"'], ['PUT', '"2"']]);
  await b.engine.run('manual');
  assert.deepEqual(tabTitles(await assertConverged(world, a, b)), ['甲编辑', '卡片 1', '卡片 2', '乙抢先写入']);

  await edit(a, '甲新编辑');
  world.trace.length = 0;
  const { payload } = await world.memory.pull();
  a.beforePush = () => world.memory.replaceRemote(payload);
  const result = await a.engine.run('manual');
  assert.equal(result.phase, 'error');
  assert.equal(result.failure.kind, 'retry-exhausted');
  assert.equal(a.settings.status.failureCount, 1);
  assert.equal(Date.parse(result.retryAt) - Date.parse(world.time()), 30_000);
  assert.equal(a.events('GET').length, 3);
  assert.equal(a.events('PUT').length, 3);
  a.beforePush = undefined;
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  await b.engine.run('manual');
  assert.ok(tabTitles(await assertConverged(world, a, b)).includes('甲新编辑'));
});

test('晚到的触发共享当前结果并只补跑一次，请求不重叠', async () => {
  const world = await linked();
  const { a } = world;
  const entered = deferred();
  const release = deferred();
  a.beforePull = async () => { a.beforePull = undefined; entered.resolve(); await release.promise; };
  const first = a.engine.run('alarm');
  await entered.promise;
  const joining = ['local-change', 'alarm', 'manual'].map(trigger => a.engine.run(trigger));
  assert.equal((await a.engine.status()).phase, 'syncing');
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  release.resolve();
  const results = await Promise.all([first, ...joining]);
  for (const result of results) assert.deepEqual(result, results[0]);
  const status = await waitForStatus(a, 'idle');
  assert.ok(status.lastSuccessAt);
  await setImmediate();
  assert.deepEqual(a.requests(), [['GET', '"1"'], ['GET', '"1"']]);
  assert.equal(a.maxActiveGets, 1);
});

test('自动补跑与手动触发合并后仍可从阻止自动触发的状态恢复', async () => {
  const world = await linked();
  const { a } = world;
  const entered = deferred();
  const release = deferred();
  a.beforePull = async () => { a.beforePull = undefined; entered.resolve(); await release.promise; };
  world.memory.failNext('pull', { kind: 'unauthorized', status: 401 });
  const first = a.engine.run('alarm');
  await entered.promise;
  const auto = a.engine.run('local-change');
  const manual = a.engine.run('manual');
  release.resolve();
  for (const result of await Promise.all([first, auto, manual])) assert.equal(result.phase, 'credentials-invalid');
  await waitForStatus(a, 'idle');
  assert.deepEqual(a.requests(), [['GET', '"1"'], ['GET', '"1"']]);
});

test('同步中断开排在当前轮之后，已登记的补跑也不再请求', async () => {
  const world = await linked();
  const { a } = world;
  const entered = deferred();
  const release = deferred();
  a.beforePull = async () => { entered.resolve(); await release.promise; };
  const run = a.engine.run('alarm');
  await entered.promise;
  const disconnected = a.engine.disconnect();
  const joining = a.engine.run('manual');
  assert.equal((await a.engine.status()).phase, 'syncing');
  release.resolve();
  assert.equal((await run).phase, 'idle');
  assert.equal((await joining).phase, 'idle');
  assert.deepEqual(await disconnected, { phase: 'disconnected' });
  assert.deepEqual(await a.engine.run('alarm'), { phase: 'disconnected' });
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  assert.deepEqual(a.events('permission:remove'), [['permission:remove', permissionPattern]]);
});

test('自动触发门控、遗留 syncing 状态、重新授权与 15 秒节流', async () => {
  const world = await linked();
  const { a } = world;
  const blocked = ['awaiting-first-link', 'awaiting-deletion', 'paused', 'needs-upgrade', 'needs-reauthorization',
    'credentials-invalid', 'account-disabled', 'error'];
  for (const phase of blocked) {
    a.settings.status = phase === 'error' ? { phase, failure: { kind: 'remote-invalid', at: world.time() } } : { phase };
    const calls = a.requests().length;
    assert.equal((await a.engine.run('alarm')).phase, phase);
    assert.equal(a.requests().length, calls);
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.equal(a.requests().length, calls + 1);
  }
  a.settings.status = { phase: 'syncing' };
  a.restart();
  assert.equal((await a.engine.run('startup')).phase, 'idle');
  const calls = a.requests().length;
  await a.engine.run('workspace-visible');
  world.advance(14_999);
  await a.engine.run('workspace-visible');
  assert.equal(a.requests().length, calls);
  world.advance(1);
  await a.engine.run('workspace-visible');
  assert.equal(a.requests().length, calls + 1);
  a.granted = false;
  assert.equal((await a.engine.run('alarm')).phase, 'needs-reauthorization');
  assert.equal(a.requests().length, calls + 1);
  a.granted = true;
  assert.equal((await a.engine.run('manual')).phase, 'idle');
});

test('推送响应丢失后提升 pending，重启后不重复推送', async () => {
  const world = await linked();
  const { a, b } = world;
  await add(a, '甲离线新增');
  await b.repo.mutate({ type: 'tab:move', id: 't0-1', collectionId: 'c0', beforeId: 't0-0' });
  await add(b, '乙新增');
  await b.engine.run('manual');
  world.memory.loseNextPushResponse();
  const failure = await a.engine.run('manual');
  assert.equal(failure.failure.kind, 'network');
  assert.equal(a.baseline.remoteVersion, '"1"');
  assert.deepEqual(a.baseline.pending.content, (await world.cloud()).content);
  const committedLocal = a.snapshot();
  world.trace.length = 0;
  a.restart();
  assert.equal((await a.engine.run('alarm')).phase, 'idle');
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  assert.deepEqual(a.snapshot(), committedLocal);
  assert.deepEqual(a.events('baseline:confirmed'), [['baseline:confirmed', '"3"', committedLocal.revision]]);
  await b.engine.run('manual');
  const titles = tabTitles(await assertConverged(world, a, b));
  assert.ok(titles.includes('甲离线新增') && titles.includes('乙新增'));
});

test('响应丢失后发生的新本机编辑，以确认过的 pending 为基线继续同步', async () => {
  const world = await linked();
  const { a, b } = world;
  await add(b, '乙的内容');
  await b.engine.run('manual');
  await edit(a, '甲先编辑');
  world.memory.loseNextPushResponse();
  assert.equal((await a.engine.run('manual')).failure.kind, 'network');
  await edit(a, '甲再次编辑');
  a.restart();
  world.trace.length = 0;
  assert.equal((await a.engine.run('alarm')).phase, 'idle');
  assert.deepEqual(a.requests(), [['GET', '"1"'], ['PUT', '"3"']]);
  await b.engine.run('manual');
  assert.deepEqual(tabTitles(await assertConverged(world, a, b)), ['甲再次编辑', '卡片 1', '卡片 2', '乙的内容']);
});

test('写回后、推送或基线保存前中断，重启从已提交的位置恢复', async () => {
  for (const stopAfter of ['writeback', 'push']) {
    const world = await linked();
    const { a, b } = world;
    await add(a, '甲本机修改');
    await add(b, '乙远端修改');
    await b.engine.run('manual');
    a.beforeBaselineSave = record => {
      if ((stopAfter === 'writeback') === Boolean(record.pending)) throw Error('中断');
    };
    const result = await a.engine.run('manual');
    assert.equal(result.failure.kind, 'storage-failed');
    assert.equal(a.events('library:sync').length, 1);
    assert.equal(a.events('PUT').length, stopAfter === 'push' ? 1 : 0);
    a.beforeBaselineSave = undefined;
    a.restart();
    assert.equal((await a.engine.run('alarm')).phase, 'idle');
    assert.equal(a.events('PUT').length, 1);
    await b.engine.run('manual');
    const titles = tabTitles(await assertConverged(world, a, b));
    assert.ok(titles.includes('甲本机修改') && titles.includes('乙远端修改'), stopAfter);
  }
});

test('拉取中断保持三处资料原样，下次触发恢复', async () => {
  const world = await linked();
  const { a } = world;
  await edit(a, '断网期间编辑');
  const local = a.snapshot();
  const base = structuredClone(a.baseline);
  const cloud = await world.cloud();
  world.memory.failNext('pull', { kind: 'network' });
  const result = await a.engine.run('manual');
  assert.equal(result.failure.kind, 'network');
  assert.deepEqual(a.snapshot(), local);
  assert.deepEqual(await world.cloud(), cloud);
  assert.deepEqual(a.baseline, base);
  a.restart();
  assert.equal((await a.engine.run('alarm')).phase, 'idle');
  assert.ok(tabTitles(await assertConverged(world, a)).includes('断网期间编辑'));
});

function deletionDecision(status, decision = 'continue') {
  const { remoteVersion, localRevision } = status.deletion;
  return { decision, remoteVersion, localRevision };
}

async function publishDeletion(device, command) {
  await device.repo.mutate(command);
  const status = await device.engine.run('manual');
  assert.equal(status.phase, 'awaiting-deletion');
  assert.equal((await device.engine.resolveDeletion(deletionDecision(status))).phase, 'idle');
}

test('流入删除达到比例阈值时暂停，提示重启可恢复并在确认后写回', async () => {
  const world = await linked(libraryWithCollections([60, 40]));
  const { a, b } = world;
  const local = a.snapshot();
  await publishDeletion(b, { type: 'space:delete', id: 's0' });
  const cloud = await world.cloud();
  const status = await a.engine.run('manual');
  assert.equal(status.phase, 'awaiting-deletion');
  assert.deepEqual(status.deletion.inbound, { count: 60, total: 100 });
  assert.deepEqual(status.deletion.outbound, { count: 0, total: 40 });
  assert.deepEqual(a.snapshot(), local);
  assert.deepEqual(await world.cloud(), cloud);
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  a.restart();
  assert.deepEqual(await a.engine.status(), status);
  assert.deepEqual(await a.engine.run('alarm'), status);
  assert.deepEqual(a.requests(), [['GET', '"1"']]);
  assert.equal((await a.engine.resolveDeletion(deletionDecision(status))).phase, 'idle');
  assert.equal(a.events('library:sync').length, 1);
  assert.deepEqual(a.events('PUT'), []);
  await assertConverged(world, a, b);
});

test('流出删除计入整个空间，200 张触发而普通 20 张直接同步', async () => {
  const world = await linked(libraryWithCollections([200, 800]));
  const { a, b } = world;
  await a.repo.mutate({ type: 'space:delete', id: 's0' });
  const local = a.snapshot();
  const status = await a.engine.run('manual');
  assert.equal(status.phase, 'awaiting-deletion');
  assert.deepEqual(status.deletion.outbound, { count: 200, total: 1000 });
  assert.equal((await world.cloud()).content.tabs.length, 1000);
  assert.deepEqual(a.snapshot(), local);
  assert.equal(a.events('PUT').length, 0);
  assert.equal((await a.engine.resolveDeletion(deletionDecision(status))).phase, 'idle');
  assert.equal((await world.cloud()).content.tabs.length, 800);
  assert.equal(a.events('library:sync').length, 0);
  const inbound = await b.engine.run('manual');
  assert.equal(inbound.phase, 'awaiting-deletion');
  await b.engine.resolveDeletion(deletionDecision(inbound));
  await assertConverged(world, a, b);

  const small = await linked(libraryWithCollections([20, 80]));
  await small.a.repo.mutate({ type: 'collection:delete', id: 'c0' });
  assert.equal((await small.a.engine.run('manual')).phase, 'idle');
  assert.equal((await small.b.engine.run('manual')).phase, 'idle');
  assert.equal((await assertConverged(small, small.a, small.b)).tabs.length, 80);
});

test('删除确认遇到新远端版本或本机 revision 时重新计算', async () => {
  const world = await linked(libraryWithCollections([60, 40]));
  const { a, b } = world;
  await publishDeletion(b, { type: 'collection:delete', id: 'c0' });
  const before = await a.engine.run('manual');
  await add(b, '乙的新版本', 'c1');
  await b.engine.run('manual');
  const refreshed = await a.engine.resolveDeletion(deletionDecision(before));
  assert.equal(refreshed.phase, 'awaiting-deletion');
  assert.notEqual(refreshed.deletion.remoteVersion, before.deletion.remoteVersion);
  await a.repo.mutate({ type: 'space:rename', id: 's1', name: '甲的修改' });
  const newLocal = await a.engine.resolveDeletion(deletionDecision(refreshed));
  assert.equal(newLocal.phase, 'awaiting-deletion');
  assert.notEqual(newLocal.deletion.localRevision, refreshed.deletion.localRevision);
  assert.deepEqual(a.events('PUT'), []);
  assert.deepEqual(a.events('library:sync'), []);
  assert.equal((await a.engine.resolveDeletion(deletionDecision(newLocal))).phase, 'idle');
  await b.engine.run('manual');
  const content = await assertConverged(world, a, b);
  assert.ok(tabTitles(content).includes('乙的新版本'));
  assert.equal(content.spaces.find(space => space.id === 's1').name, '甲的修改');
});

test('暂不同步时两侧不写入，定时触发停住，云端回滚后手动恢复', async () => {
  const world = await linked(libraryWithCollections([60, 40]));
  const { a, b } = world;
  const original = await world.cloud();
  await publishDeletion(b, { type: 'space:delete', id: 's0' });
  const waiting = await a.engine.run('manual');
  const local = a.snapshot();
  const cloud = await world.cloud();
  world.trace.length = 0;
  const paused = await a.engine.resolveDeletion(deletionDecision(waiting, 'pause'));
  assert.equal(paused.phase, 'paused');
  assert.deepEqual(paused.deletion, waiting.deletion);
  assert.deepEqual(await a.engine.run('alarm'), paused);
  assert.deepEqual(a.events(), []);
  assert.deepEqual(a.snapshot(), local);
  assert.deepEqual(await world.cloud(), cloud);
  world.memory.replaceRemote(await world.payload(original.content));
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.equal(a.events('PUT').length, 0);
  assert.deepEqual(a.snapshot(), local);
});

test('首次关联识别空库及自动创建的 Personal，按云端是否存在决定读写', async () => {
  for (const [local, cloud, pushes] of [
    [undefined, libraryWithCollections(), 0], [libraryWithCollections(), undefined, 1],
    [libraryWithCollections(), empty('云端空空间'), 1],
    [empty(), empty('云端空空间'), 0], [empty(), undefined, 1], [undefined, undefined, 1],
  ]) {
    const world = createWorld();
    const a = world.device('A', local);
    const version = cloud ? await world.replaceCloud(cloud) : null;
    if (local === undefined && cloud) {
      const initialized = await a.repo.get();
      assert.deepEqual(initialized.spaces.map(space => space.name), ['Personal']);
      assert.equal(initialized.spaces[0].collections.length, 0);
    }
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.deepEqual(a.requests(), [['GET', undefined], ...(pushes ? [['PUT', version]] : [])]);
    if (!pushes) assertLocal(a, restoreContent(projectLibrary(cloud, null)));
    await assertConverged(world, a);
    const revision = a.snapshot().revision;
    const persisted = await a.repo.get();
    assert.equal(persisted.revision, revision);
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.equal(a.events('PUT').length, pushes);
    await assertConverged(world, a);
  }
});

test('两边都有数据时显示数量，三种选择都绕过删除保护', async () => {
  for (const choice of ['use-remote', 'use-local', 'merge']) {
    const world = createWorld();
    const local = libraryWithCollections([1000], 'local-');
    const remote = libraryWithCollections([4], 'cloud-');
    const a = world.device('A', local);
    const version = await world.replaceCloud(remote);
    const status = await a.engine.run('manual');
    assert.equal(status.phase, 'awaiting-first-link');
    assert.deepEqual(status.firstLink, {
      remoteVersion: version, local: { spaces: 1, collections: 1, tabs: 1000 }, remote: { spaces: 1, collections: 1, tabs: 4 },
    });
    assert.deepEqual(a.snapshot(), local);
    assert.equal(a.baseline, undefined);
    assert.deepEqual(a.requests(), [['GET', undefined]]);
    assert.equal((await a.engine.resolveFirstLink({ choice, remoteVersion: status.firstLink.remoteVersion })).phase, 'idle');
    const content = await assertConverged(world, a);
    assert.equal(a.events('PUT').length, choice === 'use-remote' ? 0 : 1);
    assert.equal(a.events('library:sync').length, choice === 'use-local' ? 0 : 1);
    if (choice === 'use-remote') assertLocal(a, restoreContent(projectLibrary(remote, null)));
    if (choice === 'use-local') assertLocal(a, restoreContent(projectLibrary(local, null)));
    if (choice === 'merge') {
      assert.deepEqual(content.spaces.map(space => space.id), ['cloud-s0']);
      assert.deepEqual(content.collections.map(collection => collection.id), ['cloud-c0', 'local-c0']);
      assert.equal(content.tabs.length, 1004);
    }
  }
});

test('首次推送被另一台设备抢先创建，412 后重新询问', async () => {
  const world = createWorld();
  const a = world.device('A', libraryWithCollections([3], 'a-'));
  const b = world.device('B', libraryWithCollections([4], 'b-'));
  a.beforePush = async () => { a.beforePush = undefined; assert.equal((await b.engine.run('manual')).phase, 'idle'); };
  const waiting = await a.engine.run('manual');
  assert.equal(waiting.phase, 'awaiting-first-link');
  assert.deepEqual(a.requests(), [['GET', undefined], ['PUT', null], ['GET', undefined]]);
  assert.deepEqual(b.requests(), [['GET', undefined], ['PUT', null]]);
  assert.deepEqual(waiting.firstLink.remote, { spaces: 1, collections: 1, tabs: 4 });
  assertLocal(b, restoreContent((await world.cloud()).content));
  assert.equal(a.events('library:sync').length, 0);
});

test('首次创建收到明确 412 时，即使两侧内容相同也重新询问', async () => {
  const world = createWorld();
  const original = libraryWithCollections();
  const a = world.device('A', original);
  const b = world.device('B', original);
  a.beforePush = async () => { a.beforePush = undefined; assert.equal((await b.engine.run('manual')).phase, 'idle'); };
  const waiting = await a.engine.run('manual');
  assert.equal(waiting.phase, 'awaiting-first-link');
  assert.equal(a.baseline, undefined);
  assert.deepEqual(a.requests(), [['GET', undefined], ['PUT', null], ['GET', undefined]]);
  assert.equal((await world.cloud()).version, waiting.firstLink.remoteVersion);
});

test('首次关联选择期间云端更新，拉取版本或推送 412 均要求再选择', async () => {
  const world = createWorld();
  const a = world.device('A', libraryWithCollections([3], 'a-'));
  await world.replaceCloud(libraryWithCollections([4], 'b-'));
  const waiting = await a.engine.run('manual');
  const oldLocal = a.snapshot();
  await world.replaceCloud(libraryWithCollections([5], 'b-'));
  const updated = await a.engine.resolveFirstLink({ choice: 'use-remote', remoteVersion: waiting.firstLink.remoteVersion });
  assert.equal(updated.phase, 'awaiting-first-link');
  assert.notEqual(updated.firstLink.remoteVersion, waiting.firstLink.remoteVersion);
  assert.equal(updated.firstLink.remote.tabs, 5);
  a.beforePush = async () => { a.beforePush = undefined; await world.replaceCloud(libraryWithCollections([6], 'b-')); };
  const conflicted = await a.engine.resolveFirstLink({ choice: 'use-local', remoteVersion: updated.firstLink.remoteVersion });
  assert.equal(conflicted.phase, 'awaiting-first-link');
  assert.equal(conflicted.firstLink.remote.tabs, 6);
  assert.deepEqual(a.events('PUT'), [['PUT', updated.firstLink.remoteVersion]]);
  assert.deepEqual(a.snapshot(), oldLocal);
  assert.equal((await world.cloud()).content.tabs.length, 6);
});

test('首次推送响应丢失后恢复，直接提升基线且不再询问', async () => {
  const world = createWorld();
  const a = world.device('A', libraryWithCollections());
  world.memory.loseNextPushResponse();
  assert.equal((await a.engine.run('manual')).failure.kind, 'network');
  assert.equal(a.baseline.base, null);
  assert.ok(a.baseline.pending);
  a.restart();
  assert.equal((await a.engine.run('alarm')).phase, 'idle');
  assert.deepEqual(a.requests(), [['GET', undefined], ['PUT', null], ['GET', undefined]]);
  await assertConverged(world, a);
});

test('基线记录损坏或 linkId 错配回到首次关联，保护两侧数据', async () => {
  for (const cause of ['bad-content', 'wrong-link']) {
    const world = await linked();
    const { a } = world;
    if (cause === 'bad-content') a.baseline.base = { tabs: [] };
    else a.baseline.linkId = 'previous-connection';
    await add(a, '本地新增');
    const saved = a.snapshot();
    const before = await world.cloud();
    const state = await a.engine.run('manual');
    assert.equal(state.phase, 'awaiting-first-link');
    assert.deepEqual(a.requests(), [['GET', undefined]]);
    assert.deepEqual(a.snapshot(), saved);
    assert.deepEqual(await world.cloud(), before);
  }
});

test('已有基线时云端 404 或 412 无版本，丢弃基线后条件创建', async () => {
  for (const cause of ['pull', 'push']) {
    const world = await linked();
    const { a } = world;
    await add(a, '清空云端期间新增');
    const local = a.snapshot();
    if (cause === 'pull') world.memory.replaceRemote(null);
    else a.beforePush = () => { a.beforePush = undefined; world.memory.replaceRemote(null); };
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.deepEqual(a.requests(), [
      ['GET', '"1"'], ...(cause === 'push' ? [['PUT', '"1"']] : []), ['GET', undefined], ['PUT', null],
    ]);
    assert.equal(a.events('baseline:clear').length, 1);
    assert.deepEqual(a.snapshot(), local);
    await assertConverged(world, a);
  }
});

test('本机预检超限和合并校验失败均不写本机、云端或基线', async () => {
  for (const kind of ['payload-too-large', 'merge-invalid']) {
    const world = await linked();
    const { a, b } = world;
    await add(a, '甲新增');
    if (kind === 'merge-invalid') {
      const collision = b.snapshot();
      collision.spaces[0].collections.push({ id: 'A-generated-1', name: '乙新增集合', tabs: [] });
      await importLibrary(b, collision);
    } else {
      a.settings.connection.maxPayloadBytes = 1;
      await add(b, '乙新增');
    }
    assert.equal((await b.engine.run('manual')).phase, 'idle');
    const local = a.snapshot();
    const cloud = await world.cloud();
    const base = structuredClone(a.baseline);
    world.trace.length = 0;
    const result = await a.engine.run('manual');
    assert.equal(result.failure.kind, kind);
    assert.equal(result.retryAt, undefined);
    assert.deepEqual(a.events(), [['permission:contains', permissionPattern], ['GET', '"1"']]);
    assert.deepEqual(a.snapshot(), local);
    assert.deepEqual(await world.cloud(), cloud);
    assert.deepEqual(a.baseline, base);
  }
});

test('304 后预检失败保留原基线记录，成功时清理已无效的 pending', async () => {
  const world = await linked();
  const { a } = world;
  await edit(a, '待同步标题');
  world.memory.failNext('push', { kind: 'server-error', status: 503 });
  assert.equal((await a.engine.run('manual')).failure.kind, 'server-error');
  const baseline = structuredClone(a.baseline);
  a.settings.connection.maxPayloadBytes = 1;
  world.trace.length = 0;
  assert.equal((await a.engine.run('manual')).failure.kind, 'payload-too-large');
  assert.deepEqual(a.events(), [['permission:contains', permissionPattern], ['GET', '"1"']]);
  assert.deepEqual(a.baseline, baseline);
  await edit(a, '卡片 0');
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.deepEqual(a.baseline, confirmedPart(baseline));
  assert.deepEqual(a.events('PUT'), []);
});

test('PUT 被 413 或 CLIENT_OUTDATED 拒绝时保留已写回本机，已确认基线不推进', async () => {
  for (const [failure, phase] of [
    [{ kind: 'payload-too-large', status: 413, code: 'PAYLOAD_TOO_LARGE' }, 'error'],
    [{ kind: 'client-outdated', status: 403, code: 'CLIENT_OUTDATED' }, 'needs-upgrade'],
  ]) {
    const world = await linked();
    const { a, b } = world;
    await edit(a, '甲改标题');
    await add(b, '乙新增');
    await b.engine.run('manual');
    const cloud = await world.cloud();
    const baseline = structuredClone(a.baseline);
    world.memory.failNext('push', failure);
    const result = await a.engine.run('manual');
    assert.equal(result.phase, phase);
    assert.deepEqual(result.failure, { ...failure, at: world.time() });
    assert.deepEqual(a.requests(), [['GET', '"1"'], ['PUT', '"2"']]);
    assert.deepEqual(a.events('library:sync'), [['library:sync', a.snapshot().revision]]);
    assert.ok(a.baseline.pending);
    assertLocal(a, restoreContent(a.baseline.pending.content));
    assert.deepEqual(tabTitles(a.baseline.pending.content), ['甲改标题', '卡片 1', '卡片 2', '乙新增']);
    assert.deepEqual(confirmedPart(a.baseline), baseline);
    assert.deepEqual(await world.cloud(), cloud);
    assert.equal((await a.engine.run('alarm')).phase, phase);
    assert.equal(a.requests().length, 2);
  }
});

test('远端格式需要升级或载荷无效时停止写入，扩展更新重新检查', async () => {
  for (const mode of ['version', 'encryption', 'missing-enc', 'not-gzip']) {
    const world = await linked();
    const { a } = world;
    const before = structuredClone(a.baseline);
    const unsupported = mode === 'version' || mode === 'encryption';
    const wire = toWire(createDocument(before.base, 'cloud', start));
    if (mode === 'version') wire.formatVersion = 2;
    if (mode === 'encryption') wire.enc = 'aes-gcm';
    if (mode === 'missing-enc') delete wire.enc;
    const bytes = mode === 'not-gzip' ? new Uint8Array([17]) : gzipSync(JSON.stringify(wire));
    const version = world.memory.replaceRemote(bytes);
    const local = a.snapshot();
    const state = await a.engine.run('manual');
    assert.equal(state.phase, unsupported ? 'needs-upgrade' : 'error');
    assert.equal(state.failure.kind, unsupported ? 'remote-unsupported' : 'remote-invalid');
    assert.deepEqual(a.events(), [['permission:contains', permissionPattern], ['GET', '"1"']]);
    assert.equal((await world.memory.pull()).version, version);
    assert.deepEqual(a.snapshot(), local);
    assert.deepEqual(a.baseline, before);
    await a.engine.run('alarm');
    assert.equal(a.requests().length, 1);
    world.memory.replaceRemote(await world.payload(before.base));
    assert.equal((await a.engine.run('extension-updated')).phase, 'idle');
    assert.equal(a.requests().length, 2);
    await assertConverged(world, a);
  }
});

test('401、账号停用、客户端过低和其他协议错误停止自动请求', async () => {
  const world = await linked();
  const { a } = world;
  const failures = [
    [{ kind: 'unauthorized', status: 401, code: 'UNAUTHORIZED' }, 'credentials-invalid'],
    [{ kind: 'account-disabled', status: 403, code: 'ACCOUNT_DISABLED' }, 'account-disabled'],
    [{ kind: 'client-outdated', status: 403, code: 'CLIENT_OUTDATED' }, 'needs-upgrade'],
    [{ kind: 'request-rejected', status: 415 }, 'error'],
    [{ kind: 'unexpected-response', status: 200 }, 'error'],
  ];
  for (const [failure, phase] of failures) {
    world.trace.length = 0;
    world.memory.failNext('pull', { ...failure, requestId: 'request-test' });
    const error = await a.engine.run('manual');
    assert.equal(error.phase, phase);
    assert.deepEqual(error.failure, { ...failure, requestId: 'request-test', at: world.time() });
    assert.equal(error.retryAt, undefined);
    assert.deepEqual(await a.engine.run('alarm'), error);
    assert.deepEqual(a.requests(), [['GET', '"1"']]);
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.equal(a.requests().length, 2);
  }
});

test('断网和 503 保留本机编辑及请求 ID，恢复触发后清除退避', async () => {
  const world = await linked();
  const { a, b } = world;
  await edit(a, '甲离线编辑');
  world.memory.failNext('pull', { kind: 'network' });
  const offline = await a.engine.run('manual');
  assert.equal(offline.failure.kind, 'network');
  assert.equal(Date.parse(offline.retryAt) - Date.parse(world.time()), 30_000);
  await add(b, '乙新增');
  await b.engine.run('manual');
  const failure = { kind: 'server-error', status: 503, code: 'SERVICE_UNAVAILABLE', requestId: 'put-503' };
  world.advance(30_000);
  world.memory.failNext('push', failure);
  const failed = await a.engine.run('alarm');
  assert.deepEqual(failed.failure, { ...failure, at: world.time() });
  assert.equal(Date.parse(failed.retryAt) - Date.parse(world.time()), 60_000);
  assert.equal(a.settings.status.failureCount, 2);
  assertLocal(a, restoreContent(a.baseline.pending.content));
  assert.equal(a.baseline.remoteVersion, '"1"');
  world.advance(60_000);
  const recovered = await a.engine.run('alarm');
  assert.equal(recovered.phase, 'idle');
  assert.equal(recovered.failure, undefined);
  assert.equal(recovered.retryAt, undefined);
  assert.equal(a.settings.status.failureCount, undefined);
  await b.engine.run('manual');
  assert.deepEqual(tabTitles(await assertConverged(world, a, b)), ['甲离线编辑', '卡片 1', '卡片 2', '乙新增']);
});

test('429 的 retry-after 到期前任何触发都不发请求，缺失默认 60 秒', async () => {
  const world = await linked();
  const { a } = world;
  for (const [retryAfterSeconds, wait] of [[45, 45_000], [undefined, 60_000], [1, 30_000]]) {
    const failed = { kind: 'rate-limited', status: 429, code: 'RATE_LIMITED', retryAfterSeconds };
    world.memory.failNext('pull', failed);
    const rateLimited = await a.engine.run('manual');
    assert.equal(rateLimited.failure.kind, 'rate-limited');
    assert.equal(Date.parse(rateLimited.retryAt) - Date.parse(world.time()), wait);
    const length = a.requests().length;
    world.advance(wait - 1);
    for (const trigger of ['alarm', 'local-change', 'startup', 'workspace-visible', 'extension-updated', 'manual']) {
      assert.deepEqual(await a.engine.run(trigger), rateLimited);
    }
    assert.equal(a.requests().length, length);
    world.advance(1);
    assert.equal((await a.engine.run('manual')).phase, 'idle');
    assert.equal(a.requests().length, length + 1);
  }
});

test('本机读写与同步状态存储异常可重试，损坏资料库不参与合并', async () => {
  const world = await linked();
  const { a, b } = world;
  a.beforeRead = () => { throw Error('read denied'); };
  assert.equal((await a.engine.run('manual')).failure.kind, 'storage-failed');
  assert.equal(a.requests().length, 0);
  a.beforeRead = undefined;
  await add(b, '需要写回的远端修改');
  await b.engine.run('manual');
  a.beforeWrite = () => { throw Error('quota'); };
  const refused = await a.engine.run('manual');
  assert.equal(refused.failure.kind, 'storage-failed');
  assert.equal(a.events('PUT').length, 0);
  a.beforeWrite = undefined;
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  const broken = world.device('C', { schemaVersion: 2 });
  assert.equal((await broken.engine.run('manual')).failure.kind, 'local-unavailable');
  assert.equal(broken.requests().length, 0);
  a.ports.settings.load = async () => { throw Error('settings unavailable'); };
  assert.equal((await a.engine.run('manual')).failure.kind, 'storage-failed');
});

test('连接权限缺失时不发请求，验证失败撤权且不保存配置', async () => {
  const world = createWorld();
  const a = world.device('A', undefined, false);
  const request = { serverOrigin, accessKey };
  a.granted = false;
  const denied = await a.engine.connect(request);
  assert.equal(denied.connected, false);
  assert.equal(denied.failure.kind, 'permission-missing');
  assert.equal(a.requests().length, 0);
  for (const failure of [{ kind: 'unauthorized', status: 401 }, { kind: 'network' }]) {
    a.granted = true;
    world.memory.failNext('verify', failure);
    const result = await a.engine.connect(request);
    assert.equal(result.connected, false);
    assert.deepEqual(result.failure, { ...failure, at: world.time() });
    assert.equal(a.granted, false);
    assert.equal(a.settings, undefined);
    assert.equal(a.settingsWrites, 0);
  }
  assert.deepEqual(a.requests(), [['VERIFY'], ['VERIFY']]);
  assert.deepEqual(a.events('permission:remove'), [['permission:remove', permissionPattern], ['permission:remove', permissionPattern]]);
});

test('连接先验证并保存，状态不含凭据，断开重连沿用设备 ID 并重新关联', async () => {
  const world = createWorld({ accountLabel: '已验证设备' });
  const a = world.device('A', libraryWithCollections(), false);
  const entered = deferred();
  const release = deferred();
  a.beforePull = async () => { a.beforePull = undefined; entered.resolve(); await release.promise; };
  const request = { serverOrigin: ` ${serverOrigin}/ `, accessKey: ` ${accessKey}\n` };
  const result = await a.engine.connect(request);
  assert.equal(result.connected, true);
  assert.equal(result.status.phase, 'syncing');
  assert.deepEqual(result.status.connection, { serverOrigin: 'https://sync.example.test', accountLabel: '已验证设备', connectedAt: world.time() });
  assert.equal(a.settings.connection.accessKey, accessKey);
  const deviceId = a.settings.deviceId;
  assert.ok(deviceId);
  assert.equal(a.factories[0].deviceId, deviceId);
  assert.ok(!JSON.stringify(result).includes(accessKey));
  await entered.promise;
  assert.equal((await a.engine.status()).phase, 'syncing');
  release.resolve();
  await waitForStatus(a, 'idle');
  assert.equal(a.factories[1].deviceId, deviceId);
  const payload = await decodePayload((await world.memory.pull()).payload);
  assert.equal(payload.document.writtenBy.deviceId, deviceId);
  await assert.rejects(a.engine.connect(request), { code: 'INVALID_INPUT' });
  const local = a.snapshot();
  const cloud = await world.cloud();
  const firstLinkId = a.settings.connection.linkId;
  assert.deepEqual(await a.engine.disconnect(), { phase: 'disconnected' });
  assert.deepEqual(a.settings, { schema: 1, deviceId, status: { phase: 'disconnected' } });
  assert.equal(a.baseline, undefined);
  assert.equal(a.granted, false);
  const factoryCalls = a.factories.length;
  assert.deepEqual(await a.engine.run('alarm'), { phase: 'disconnected' });
  assert.equal(a.factories.length, factoryCalls);
  assert.deepEqual(a.snapshot(), local);
  assert.deepEqual(await world.cloud(), cloud);
  a.granted = true;
  assert.equal((await a.engine.connect(request)).connected, true);
  await waitForStatus(a, 'awaiting-first-link');
  assert.equal(a.settings.deviceId, deviceId);
  assert.notEqual(a.settings.connection.linkId, firstLinkId);
  assert.equal(a.factories.at(-1).deviceId, deviceId);
  assert.deepEqual(a.requests().at(-1), ['GET', undefined]);
});

function importLibrary(device, source, mode = 'replace') {
  return device.repo.importBackup({
    mode, text: serializeBackup(source, uiPreferences, new Date(start).toISOString()), expectedRevision: device.snapshot().revision,
  });
}

test('追加与替换备份都经 repository，按 ID 同步到另一台设备', async () => {
  const world = await linked(libraryWithCollections([5]));
  const { a, b } = world;
  const original = a.snapshot();
  const appended = await importLibrary(a, libraryWithCollections([2, 3]), 'append');
  assert.equal(appended.spaces.length, 3);
  assert.notEqual(appended.spaces[1].id, original.spaces[0].id);
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.equal((await b.engine.run('manual')).phase, 'idle');
  assert.equal((await assertConverged(world, a, b)).tabs.length, 10);
  const replacement = a.snapshot();
  replacement.spaces[0].collections[0].tabs.splice(0, 3);
  replacement.spaces[0].collections[0].name = '备份中的集合名';
  await importLibrary(a, replacement);
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.equal((await b.engine.run('manual')).phase, 'idle');
  const content = await assertConverged(world, a, b);
  assert.equal(content.tabs.length, 7);
  assertLocal(b, { spaces: replacement.spaces, preferences: replacement.preferences });
});

test('替换为旧备份时计算流出删除并等待确认', async () => {
  const world = await linked(libraryWithCollections([300]));
  const { a } = world;
  const oldBackup = a.snapshot();
  oldBackup.spaces[0].collections[0].tabs.splice(100);
  await importLibrary(a, oldBackup);
  const cloud = await world.cloud();
  const result = await a.engine.run('manual');
  assert.equal(result.phase, 'awaiting-deletion');
  assert.deepEqual(result.deletion.outbound, { count: 200, total: 300 });
  assert.deepEqual(await world.cloud(), cloud);
  assert.deepEqual(a.events('PUT'), []);
  assert.deepEqual(a.events('library:sync'), []);
});

test('远端未知字段随合并推送和基线保留，本机资料库只写已知字段', async () => {
  const world = await linked();
  const { a, b } = world;
  const updated = structuredClone(a.baseline.base);
  updated.tabs[0].extra.note = '新版字段';
  updated.dataExtra.tags = ['例子'];
  updated.envelopeExtra.client = { generation: 2 };
  world.memory.replaceRemote(await world.payload(updated));
  await edit(a, '甲的本机修改');
  assert.equal((await a.engine.run('manual')).phase, 'idle');
  assert.equal((await b.engine.run('manual')).phase, 'idle');
  const content = await assertConverged(world, a, b);
  assert.equal(content.tabs[0].extra.note, '新版字段');
  assert.deepEqual(content.dataExtra.tags, ['例子']);
  assert.deepEqual(content.envelopeExtra.client, { generation: 2 });
  assert.equal(a.snapshot().spaces[0].collections[0].tabs[0].note, undefined);
});

test('双设备交替离线编辑多轮后与云端一致，再同步不推送', async () => {
  const world = await linked();
  const { a, b } = world;
  await add(a, '甲第一轮离线新增');
  await add(b, '乙第一轮离线新增');
  for (const dev of [a, b, a]) assert.equal((await dev.engine.run('manual')).phase, 'idle');
  await b.repo.mutate({ type: 'tab:move', id: 't0-2', collectionId: 'c0', beforeId: 't0-0' });
  await edit(a, '甲第二轮离线改名');
  for (const dev of [b, a, b]) assert.equal((await dev.engine.run('manual')).phase, 'idle');
  const content = await assertConverged(world, a, b);
  assert.deepEqual(tabTitles(content), ['卡片 2', '甲第二轮离线改名', '卡片 1', '甲第一轮离线新增', '乙第一轮离线新增']);
  world.trace.length = 0;
  await a.engine.run('manual');
  await b.engine.run('manual');
  assert.equal(a.events('PUT').length + b.events('PUT').length, 0);
});

test('固定种子 100 组双设备多轮随机离线会话全部收敛', async () => {
  const seed = 0x20261126;
  const random = randomWithSeed(seed);
  const seen = new Set();
  for (let group = 0; group < 100; group++) {
    const world = await linked(library());
    const { a, b } = world;
    for (let round = 0; round < 3; round++) {
      try {
        for (const dev of [a, b]) {
          const next = mutate(dev.snapshot(), random, `${dev.id}-${group}-${round}`, seen);
          await importLibrary(dev, next);
        }
        const [first, second] = (round + group) % 2 === 0 ? [a, b] : [b, a];
        for (const target of [first, second, first]) assert.equal((await target.engine.run('manual')).phase, 'idle');
        await assertConverged(world, a, b);
        world.trace.length = 0;
        for (const target of [a, b]) assert.equal((await target.engine.run('manual')).phase, 'idle');
        assert.equal(a.events('PUT').length + b.events('PUT').length, 0);
      } catch (cause) {
        throw new Error(`seed=0x${seed.toString(16)}, group=${group}, round=${round}`, { cause });
      }
    }
  }
  for (const type of ['tab:move:cross-space', 'collection:merge', 'space:delete', 'tab:edit', 'tabs:save', 'preferences']) {
    assert.ok(seen.has(type), `未覆盖操作 ${type}`);
  }
});
