import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { validateLibrary } from '../src/services/libraryModel.ts';
import { decodePayload, encodeDocument } from '../src/services/sync/codec.ts';
import { createDocument, normalizeContent, sameContent, sameLibraryContent, toWire } from '../src/services/sync/document.ts';
import { jsonEqual } from '../src/services/sync/json.ts';
import { isValidOrderKey } from '../src/services/sync/orderKey.ts';
import { projectLibrary, restoreContent } from '../src/services/sync/projection.ts';
import { MAX_DECODED_BYTES } from '../src/services/sync/types.ts';
import { parseRemoteDocument, SyncContentError, validateContent } from '../src/services/sync/validation.ts';

const at = '2026-11-24T08:00:00.000Z';
const now = Date.parse(at);
const tab = (id, url = `https://example.test/${id}`) => ({ id, title: `卡片 ${id} 🌊`, url });
const orders = (items) => Object.fromEntries(items.map(({ id, order }) => [id, order]));

function fixture() {
  return {
    schemaVersion: 1, revision: 17,
    spaces: [
      {
        id: 'S', name: '工作', collections: [
          { id: 'C1', name: '项目', groupColor: 'blue', tabs: [tab('T1', 'https://same.test/'), tab('T2'), tab('T3', 'https://same.test/'), tab('T4')] },
          { id: 'C2', name: '阅读', tabs: [tab('D1'), tab('D2')] },
        ],
      },
      { id: 'S2', name: '个人', collections: [{ id: 'empty', name: '空集合', tabs: [] }] },
    ],
    preferences: { saveDisposition: 'close', restoreMode: 'group' },
  };
}

function wireFixture() {
  return toWire(createDocument(projectLibrary(fixture(), null), 'dev-1', now));
}

function parse(wire) {
  const result = parseRemoteDocument(wire);
  assert.equal(result.kind, 'ok', JSON.stringify(result));
  return result.document;
}

test('JSON 结构比较忽略对象键顺序和 undefined 属性，保留数组顺序', () => {
  assert.ok(jsonEqual({ a: 1, nested: { x: [{ a: 2, b: 3 }], y: true }, missing: undefined },
    { nested: { y: true, x: [{ b: 3, a: 2, missing: undefined }] }, a: 1 }));
  assert.ok(jsonEqual({ a: undefined }, {}));
  assert.equal(jsonEqual({ values: [1, 2] }, { values: [2, 1] }), false);
  assert.equal(jsonEqual({ nested: { a: null } }, { nested: {} }), false);
  assert.equal(jsonEqual({ a: [{ x: 1 }] }, { a: [{ x: 2 }] }), false);
});

test('生成的信封', () => {
  const wire = wireFixture();
  assert.equal(wire.format, 'tab-cove-sync');
  assert.equal(wire.formatVersion, 1);
  assert.equal(wire.enc, 'none');
  assert.deepEqual(wire.writtenBy, { deviceId: 'dev-1', at });
});

test('同步范围', () => {
  const library = fixture();
  library.uiPreferences = { theme: 'dark' };
  library.preferences.theme = 'dark';
  library.spaces[0].collections[0].tabs[0].favicon = 'https://example.test/favicon.ico';
  const wire = toWire(createDocument(projectLibrary(library, null), 'dev-1', now));
  assert.deepEqual(wire, wireFixture());
  assert.deepEqual(Object.keys(wire.data).sort(), ['collections', 'preferences', 'spaces', 'tabs']);
  assert.equal(wire.data.collections[0].groupColor, 'blue');
  assert.equal(Object.hasOwn(wire.data.collections[1], 'groupColor'), false);
  assert.deepEqual(wire.data.preferences, { saveDisposition: 'close', restoreMode: 'group' });
});

test('线上已知字段优先于 extra 并整体重写写入者', () => {
  const document = parse(wireFixture());
  const expected = toWire(document);
  const { content } = document;
  content.envelopeExtra = { format: 'other', formatVersion: 2, enc: 'different', data: null, writtenBy: null };
  content.dataExtra = { spaces: null, collections: null, tabs: null, preferences: null };
  content.spaces[0].extra = { id: 'other', name: 'other', order: 'other' };
  for (const collection of content.collections) {
    collection.extra = { id: 'other', spaceId: 'other', name: 'other', groupColor: 'red', order: 'other' };
  }
  content.tabs[0].extra = { id: 'other', collectionId: 'other', title: 'other', url: 'other', order: 'other' };
  content.preferences.extra = { saveDisposition: 'ask', restoreMode: 'ask' };
  document.writtenBy = { ...document.writtenBy, hint: 'ignored' };
  assert.deepEqual(toWire(document), expected);
  assert.deepEqual(createDocument(content, 'dev-2', now + 1000).writtenBy, {
    deviceId: 'dev-2', at: '2026-11-24T08:00:01.000Z',
  });
});

test('投影保持顺序与归属', () => {
  const content = projectLibrary(fixture(), null);
  assert.deepEqual(content.collections.slice(0, 2).map(({ id, spaceId }) => [id, spaceId]), [['C1', 'S'], ['C2', 'S']]);
  const tabs = content.tabs.filter(tab => tab.collectionId === 'C1');
  assert.deepEqual(tabs.map(tab => tab.id), ['T1', 'T2', 'T3', 'T4']);
  assert.equal(tabs[0].url, tabs[2].url);
  assert.ok(tabs.every((tab, index) => index === 0 || tab.order > tabs[index - 1].order));
});

test('未改动的项沿用原键', () => {
  const input = fixture();
  const base = projectLibrary(input, null);
  const saved = structuredClone(base);
  input.spaces[0].collections[0].name = '只改名称';
  const first = projectLibrary(input, base);
  assert.deepEqual(orders(first.tabs), orders(base.tabs));
  assert.deepEqual(orders(first.collections), orders(base.collections));
  assert.deepEqual(orders(first.spaces), orders(base.spaces));
  assert.deepEqual(first, projectLibrary(input, base));
  assert.deepEqual(base, saved);
});

test('父级内移动只改被移动项的键', () => {
  const input = fixture();
  const base = projectLibrary(input, null);
  const tabs = input.spaces[0].collections[0].tabs;
  tabs.unshift(tabs.pop());
  const projected = projectLibrary(input, base);
  const original = orders(base.tabs);
  const { T4, ...retained } = orders(projected.tabs);
  assert.ok(T4 < original.T1);
  assert.deepEqual(retained, { T1: original.T1, T2: original.T2, T3: original.T3, D1: original.D1, D2: original.D2 });
});

test('移到另一父级的项获得新键', () => {
  const input = fixture();
  const base = projectLibrary(input, null);
  const [from, to] = input.spaces[0].collections;
  to.tabs.splice(1, 0, ...from.tabs.splice(1, 1));
  const projected = projectLibrary(input, base);
  const moved = projected.tabs.find(tab => tab.id === 'T2');
  const { T2, ...retained } = orders(projected.tabs);
  const { T2: oldKey, ...original } = orders(base.tabs);
  assert.equal(moved.collectionId, 'C2');
  assert.ok(original.D1 < T2 && T2 < original.D2 && T2 !== oldKey);
  assert.deepEqual(retained, original);
});

test('没有基线时生成全部新键', () => {
  const library = fixture();
  const content = projectLibrary(library, null);
  for (const item of [...content.spaces, ...content.collections, ...content.tabs]) assert.ok(isValidOrderKey(item.order));
  assert.deepEqual(restoreContent(content).spaces, library.spaces);
});

function insertInTie(tiedIds, hasRightBound = true) {
  const input = fixture();
  const collection = input.spaces[0].collections[0];
  const ids = ['X', ...tiedIds, ...(hasRightBound ? ['Y'] : [])];
  collection.tabs = ids.map(id => tab(id));
  const base = projectLibrary(input, null);
  const initialKeys = { X: 'a1', Y: 'a2', ...Object.fromEntries(tiedIds.map(id => [id, 'a1V'])) };
  for (const entity of base.tabs.filter(tab => tab.collectionId === 'C1')) entity.order = initialKeys[entity.id];
  assert.deepEqual(projectLibrary(input, base), base);
  collection.tabs.splice(2, 0, tab('Z'));

  const projected = projectLibrary(input, base);
  const siblings = projected.tabs.filter(tab => tab.collectionId === 'C1');
  assert.deepEqual(siblings.map(tab => tab.id), ['X', tiedIds[0], 'Z', ...tiedIds.slice(1), ...(hasRightBound ? ['Y'] : [])]);
  for (const id of ['X', tiedIds[0], ...(hasRightBound ? ['Y'] : [])]) assert.equal(orders(siblings)[id], initialKeys[id]);
  const rekeyed = siblings.filter(tab => tab.id === 'Z' || tiedIds.slice(1).includes(tab.id));
  for (const [index, tab] of rekeyed.entries()) {
    assert.ok(isValidOrderKey(tab.order) && tab.order > (rekeyed[index - 1]?.order ?? 'a1V'));
    if (hasRightBound) assert.ok(tab.order < 'a2');
  }
  assert.deepEqual(restoreContent(projected).spaces, input.spaces);
}

test('在两个同键项之间插入', () => insertInTie(['N1', 'N2']));
test('在三个同键项中间插入', () => insertInTie(['N1', 'N2', 'N3']));
test('在末尾的一组同键项中间插入', () => insertInTie(['N1', 'N2', 'N3'], false));

test('投影后再还原', () => {
  const library = fixture();
  const restored = { schemaVersion: 1, revision: library.revision, ...restoreContent(projectLibrary(library, null)) };
  validateLibrary(restored);
  assert.deepEqual(restored, library);
});

test('排序键相同按 id 排序', () => {
  const content = projectLibrary(fixture(), null);
  const [first, second] = content.tabs;
  first.id = 'k2';
  second.id = 'k1';
  second.order = first.order;
  assert.deepEqual(restoreContent(content).spaces[0].collections[0].tabs.slice(0, 2).map(tab => tab.id), ['k1', 'k2']);
  assert.equal(content.tabs[0].id, 'k2');
});

test('未知字段不进入资料库', () => {
  const library = fixture();
  const base = projectLibrary(library, null);
  base.tabs[0].extra = { note: 'x' };
  base.dataExtra = { tags: ['work'] };
  base.preferences.extra = { hint: true };
  assert.deepEqual(restoreContent(base), { spaces: library.spaces, preferences: library.preferences });
});

test('投影带上基线的未知字段', () => {
  const library = fixture();
  const base = projectLibrary(library, null);
  base.tabs[0].extra = { note: 'x' };
  base.spaces[0].extra = { health: 1 };
  base.collections[0].extra = { folder: 'x' };
  base.preferences.extra = { option: true };
  base.dataExtra = { tags: ['work'] };
  base.envelopeExtra = { hint: 'hint' };
  const [from, to] = library.spaces[0].collections;
  const card = from.tabs.shift();
  card.title = '新标题';
  to.tabs.push(card);
  const projected = projectLibrary(library, base);
  const moved = projected.tabs.find(tab => tab.id === card.id);
  assert.equal(moved.collectionId, to.id);
  assert.equal(moved.title, '新标题');
  assert.deepEqual(moved.extra, { note: 'x' });
  assert.deepEqual(projected.spaces[0].extra, base.spaces[0].extra);
  assert.deepEqual(projected.collections[0].extra, base.collections[0].extra);
  assert.deepEqual(projected.preferences.extra, base.preferences.extra);
  assert.deepEqual(projected.dataExtra, base.dataExtra);
  assert.deepEqual(projected.envelopeExtra, base.envelopeExtra);
});

test('新增实体不带未知字段', () => {
  const library = fixture();
  const base = projectLibrary(library, null);
  base.tabs[0].extra = { note: 'x' };
  library.spaces[0].collections[0].tabs.push({ ...tab('N'), note: 'local only' });
  const created = toWire(createDocument(projectLibrary(library, base), 'dev-1', now)).data.tabs.find(tab => tab.id === 'N');
  assert.deepEqual(Object.keys(created).sort(), ['collectionId', 'id', 'order', 'title', 'url']);
});

test('只有写入者不同', () => {
  const a = wireFixture();
  const b = { ...a, writtenBy: { deviceId: 'dev-2', at: '2026-11-24T08:02:00.000Z' } };
  assert.deepEqual(parse(a).content, parse(b).content);
  assert.ok(sameContent(parse(a).content, parse(b).content));
});

test('数组和键的顺序不同', () => {
  const original = projectLibrary(fixture(), null);
  original.tabs[0].extra = { info: { a: 'a', b: 'b' } };
  const shuffled = structuredClone(original);
  shuffled.tabs[0].extra = { info: { b: 'b', a: 'a' } };
  shuffled.tabs.reverse();
  shuffled.collections.reverse();
  shuffled.spaces.reverse();
  assert.ok(sameContent(original, shuffled));
  assert.deepEqual(normalizeContent(shuffled), original);
  assert.notDeepEqual(shuffled.tabs, original.tabs);
});

test('只差一个未知字段', () => {
  const a = projectLibrary(fixture(), null);
  a.tabs[0].extra.note = 'x';
  const b = structuredClone(a);
  b.tabs[0].extra.note = 'y';
  assert.equal(sameContent(a, b), false);
});

test('本机内容比较忽略 revision，保留子项顺序和行为偏好', () => {
  const library = fixture();
  const restored = restoreContent(projectLibrary(library, null));
  assert.ok(sameLibraryContent(restored, { ...library, revision: 55 }));
  assert.equal(sameLibraryContent(restored, { ...library, preferences: { ...library.preferences, restoreMode: 'tabs' } }), false);
  assert.equal(sameLibraryContent(restored, { ...library, spaces: library.spaces.toReversed() }), false);
});

test('单个集合的 5000 张卡片打乱后可在一秒内投影', () => {
  const library = fixture();
  const collection = library.spaces[0].collections[0];
  collection.tabs = Array.from({ length: 5000 }, (_, index) => tab(`large-${index}`));
  const base = projectLibrary(library, null);
  collection.tabs = collection.tabs.map((_, index, tabs) => tabs[(index * 1877) % tabs.length]);
  const start = performance.now();
  const projected = projectLibrary(library, base);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `5000 张卡片投影耗时 ${elapsed.toFixed(1)} ms`);
  assert.deepEqual(projected, projectLibrary(library, base));
  assert.deepEqual(restoreContent(projected).spaces, library.spaces);
});

test('版本更高', () => {
  assert.deepEqual(parseRemoteDocument({ format: 'tab-cove-sync', formatVersion: 2, data: '任意内容' }),
    { kind: 'unsupported', reason: 'format-version' });
});

test('未知的加密方式', () => {
  assert.deepEqual(parseRemoteDocument({ format: 'tab-cove-sync', formatVersion: 1, enc: 'aes-gcm', data: null }),
    { kind: 'unsupported', reason: 'encryption' });
});

test('format 不对时不看版本', () => {
  assert.deepEqual(parseRemoteDocument({ format: 'tab-cove-backup', formatVersion: 2 }), { kind: 'invalid', reason: 'invalid format' });
});

test('父级不存在', () => {
  const wire = wireFixture();
  wire.data.tabs[0].collectionId = 'missing';
  assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason: 'missing parent collection' });
  wire.data.collections[0].spaceId = 'missing';
  assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason: 'missing parent space' });
});

test('跨类别重复的 ID', () => {
  const wire = wireFixture();
  wire.data.tabs[0].id = wire.data.spaces[0].id;
  assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason: 'duplicate entity id' });
});

test('未知组颜色', () => {
  const wire = wireFixture();
  wire.data.collections[0].groupColor = 'teal';
  assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason: 'invalid groupColor' });
});

test('缺少 enc', () => {
  const wire = wireFixture();
  delete wire.enc;
  assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason: 'invalid enc' });
});

test('未知字段可以通过', () => {
  const wire = wireFixture();
  wire.hint = { states: [true, null, 2] };
  wire.data.tags = ['A', 'B'];
  wire.data.spaces[0].color = 'x';
  wire.data.collections[0].location = { home: true };
  wire.data.tabs[0] = { ...wire.data.tabs[0], ...JSON.parse('{"note":"x","__proto__":{"hint":true}}') };
  wire.data.preferences.displayMode = false;
  const parsed = parse(wire);
  assert.deepEqual(toWire(parsed), wire);
  validateContent(parsed.content);
});

test('已知字段类型和值完整校验', () => {
  for (const input of [null, [], 42, 'document']) {
    assert.deepEqual(parseRemoteDocument(input), { kind: 'invalid', reason: 'document must be an object' });
  }
  const cases = [
    [wire => { wire.formatVersion = 0; }, 'invalid formatVersion'],
    [wire => { wire.formatVersion = '2'; }, 'invalid formatVersion'],
    [wire => { wire.formatVersion = 1.5; }, 'invalid formatVersion'],
    [wire => { wire.enc = true; }, 'invalid enc'],
    [wire => { wire.writtenBy = []; }, 'invalid writtenBy'],
    [wire => { wire.writtenBy.at = 1; }, 'invalid writtenBy'],
    [wire => { delete wire.writtenBy.deviceId; }, 'invalid writtenBy'],
    [wire => { delete wire.data; }, 'data must be an object'],
    [wire => { wire.data.spaces = {}; }, 'data must contain three entity arrays'],
    [wire => { delete wire.data.collections; }, 'data must contain three entity arrays'],
    [wire => { wire.data.tabs = null; }, 'data must contain three entity arrays'],
    [wire => { wire.data.preferences = []; }, 'preferences must be an object'],
    [wire => { wire.data.spaces[0] = null; }, 'invalid space object'],
    [wire => { wire.data.spaces[0].id = ''; }, 'invalid space id'],
    [wire => { wire.data.tabs[1].id = wire.data.tabs[0].id; }, 'duplicate entity id'],
    [wire => { wire.data.spaces[0].name = ' '; }, 'invalid space name'],
    [wire => { wire.data.collections[0].name = 42; }, 'invalid collection name'],
    [wire => { wire.data.tabs[0].title = ' '; }, 'invalid tab title'],
    [wire => { wire.data.tabs[0].url = 'file:///path'; }, 'invalid tab URL'],
    [wire => { wire.data.tabs[0].url = ' https://example.test/'; }, 'invalid tab URL'],
    [wire => { wire.data.collections[0].groupColor = null; }, 'invalid groupColor'],
    [wire => { wire.data.tabs[0].order = 'a00'; }, 'invalid tab order key'],
    [wire => { wire.data.preferences.saveDisposition = 'discard'; }, 'invalid saveDisposition'],
    [wire => { wire.data.preferences.restoreMode = 'window'; }, 'invalid restoreMode'],
  ];
  for (const [mutate, reason] of cases) {
    const wire = wireFixture();
    mutate(wire);
    assert.deepEqual(parseRemoteDocument(wire), { kind: 'invalid', reason });
  }
  const content = projectLibrary(fixture(), null);
  content.tabs[0].url = 'bad';
  assert.throws(() => validateContent(content), SyncContentError);
});

test('编解码往返', async () => {
  const original = parse(wireFixture());
  const result = await decodePayload(await encodeDocument(original));
  assert.equal(result.kind, 'ok');
  assert.ok(sameContent(result.document.content, original.content));
  assert.deepEqual(result.document, original);
});

test('不是 gzip', async () => {
  assert.equal((await decodePayload(new TextEncoder().encode(JSON.stringify(wireFixture())))).kind, 'invalid');
});

test('解压后过大', async (t) => {
  const uncompressedBytes = MAX_DECODED_BYTES + 1024 * 1024;
  const bytes = gzipSync(Buffer.alloc(uncompressedBytes, 32));
  assert.ok(bytes.byteLength < 1024 * 1024);
  const read = t.mock.method(ReadableStreamDefaultReader.prototype, 'read');
  const cancel = t.mock.method(ReadableStreamDefaultReader.prototype, 'cancel');
  assert.deepEqual(await decodePayload(bytes), { kind: 'invalid', reason: 'decoded payload exceeds 64 MiB' });
  assert.equal(cancel.mock.callCount(), 1);
  const reader = cancel.mock.calls[0].this;
  const chunks = await Promise.all(read.mock.calls.filter(call => call.this === reader).map(call => call.result));
  assert.ok(chunks.every(chunk => !chunk.done));
  const readBytes = chunks.reduce((sum, { value }) => sum + value.byteLength, 0);
  assert.ok(readBytes > MAX_DECODED_BYTES && readBytes < uncompressedBytes);
});

test('截断的 gzip、非 UTF-8 内容和非 JSON 文本不合法', async () => {
  const wire = wireFixture();
  const gzip = await encodeDocument(parse(wire));
  assert.equal((await decodePayload(gzip.subarray(0, -8))).kind, 'invalid');
  wire.data.tabs[0].title = 'UTF8_MARKER';
  const [prefix, suffix] = JSON.stringify(wire).split('UTF8_MARKER');
  const invalidText = Buffer.concat([Buffer.from(prefix), Buffer.from([0xc3, 0x28]), Buffer.from(suffix)]);
  assert.equal((await decodePayload(gzipSync(invalidText))).kind, 'invalid');
  assert.equal((await decodePayload(gzipSync('{invalid JSON}'))).kind, 'invalid');
});
