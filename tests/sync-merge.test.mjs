import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, validateLibrary } from '../src/services/libraryModel.ts';
import { assessDeletions, countContent, exceedsDeletionThreshold } from '../src/services/sync/deletionGuard.ts';
import { createDocument, toWire } from '../src/services/sync/document.ts';
import { mergeContent, mergeKeepBoth } from '../src/services/sync/merge.ts';
import { projectLibrary, restoreContent } from '../src/services/sync/projection.ts';
import { SyncContentError, validateContent } from '../src/services/sync/validation.ts';

const tab = (id, title = id, url = `https://example.test/${id}`) => ({ id, title, url });
const collection = (id, name = id, tabs = [], groupColor) =>
  ({ id, name, tabs, ...(groupColor === undefined ? {} : { groupColor }) });
const space = (id, name = id, collections = []) => ({ id, name, collections });
const ids = items => items.map(item => item.id);
const byId = (items, id) => items.find(item => item.id === id);
const card = (content, id = 'T') => byId(content.tabs, id);
const group = (content, id = 'C') => byId(content.collections, id);
const cardsIn = (content, collectionId) => content.tabs.filter(tab => tab.collectionId === collectionId);
const groupsIn = (content, spaceId) => content.collections.filter(collection => collection.spaceId === spaceId);
const tabPosition = ({ collectionId, order }) => ({ collectionId, order });
const collectionPosition = ({ spaceId, order }) => ({ spaceId, order });

function library(spaces = [
  space('S', '个人', [
    collection('C', '工作', [tab('T1'), tab('T', '旧', 'https://example.test/a'), tab('T2')], 'blue'),
    collection('D', '待办', [tab('D1'), tab('D2')]),
    collection('E'),
  ]),
  space('S2', '共享', [collection('F', '其他', [tab('F1')], 'red'), collection('G')]),
]) {
  return { schemaVersion: 1, revision: 0, spaces, preferences: { saveDisposition: 'ask', restoreMode: 'ask' } };
}

function apply(document, commands, prefix) {
  let next = 0;
  return commands.reduce((current, command) => applyCommand(current, command, () => prefix + ++next), document);
}

function branches(localCommands = [], remoteCommands = [], original = library()) {
  const base = projectLibrary(original, null);
  const local = projectLibrary(apply(original, localCommands, 'L'), base);
  const remote = projectLibrary(apply(original, remoteCommands, 'R'), base);
  return { base, local, remote };
}

function changes(localCommands, remoteCommands, original) {
  const { base, local, remote } = branches(localCommands, remoteCommands, original);
  return { base, local, remote, merged: mergeContent(base, local, remote) };
}

function addTab(collectionId, title, beforeId) {
  return { type: 'tabs:save', target: { collectionId, beforeId }, tabs: [{ title, url: 'https://example.test/new' }] };
}

const renameGroup = (name, id = 'C') => ({ type: 'collection:rename', id, name });
const deleteGroup = (id = 'C') => ({ type: 'collection:delete', id });
const mergeGroups = { type: 'collection:merge', id: 'C', targetId: 'D' };

test('只有本机改了名称', () => {
  const { merged } = changes([renameGroup('项目')]);
  assert.equal(group(merged).name, '项目');
});

test('只有远端改了标题和 URL', () => {
  const { merged } = changes([], [{ type: 'tab:edit', id: 'T', title: '新', url: 'https://example.test/b' }]);
  assert.equal(card(merged).title, '新');
  assert.equal(card(merged).url, 'https://example.test/b');
});

test('只有一侧改了组颜色', () => {
  const { merged } = changes([{ type: 'collection:setGroupColor', id: 'C', groupColor: null }]);
  assert.equal(Object.hasOwn(group(merged), 'groupColor'), false);
});

test('只有一侧改了位置', () => {
  const { local, merged } = changes([{ type: 'tab:move', id: 'T', collectionId: 'D', beforeId: 'D2' }]);
  assert.equal(card(merged).collectionId, 'D');
  assert.deepEqual(tabPosition(card(merged)), tabPosition(card(local)));
});

test('只有一侧改了行为偏好', () => {
  const { merged } = changes([{ type: 'preferences', patch: { restoreMode: 'group' } }],
    [{ type: 'preferences', patch: { saveDisposition: 'close' } }]);
  assert.deepEqual(merged.preferences, { restoreMode: 'group', saveDisposition: 'close', extra: {} });
});

test('两侧改成同一个值', () => {
  const command = { type: 'space:rename', id: 'S', name: '家庭' };
  const { merged } = changes([command], [command]);
  assert.equal(byId(merged.spaces, 'S').name, '家庭');
});

test('两侧改成不同的值', () => {
  const { merged } = changes([renameGroup('项目')], [renameGroup('客户')]);
  assert.equal(group(merged).name, '客户');
  assert.ok(merged.collections.every(collection => collection.name !== '项目'));
});

test('同一实体的不同字段', () => {
  const { merged } = changes(
    [{ type: 'tab:edit', id: 'T', title: '本机标题', url: 'https://example.test/a' }],
    [{ type: 'tab:edit', id: 'T', title: '旧', url: 'https://example.test/b' }],
  );
  assert.equal(card(merged).title, '本机标题');
  assert.equal(card(merged).url, 'https://example.test/b');
});

test('跨容器移动与原容器内调序冲突', () => {
  const { remote, merged } = changes(
    [{ type: 'tab:move', id: 'T', collectionId: 'D', beforeId: 'D2' }],
    [{ type: 'tab:move', id: 'T', collectionId: 'C', beforeId: 'T1' }],
  );
  assert.equal(card(merged).collectionId, 'C');
  assert.deepEqual(tabPosition(card(merged)), tabPosition(card(remote)));
  assert.equal(cardsIn(merged, 'C')[0].id, 'T');
});

test('两侧都跨容器移动', () => {
  const { remote, merged } = changes(
    [{ type: 'tab:move', id: 'T', collectionId: 'D', beforeId: 'D2' }],
    [{ type: 'tab:move', id: 'T', collectionId: 'E' }],
  );
  assert.equal(card(merged).collectionId, 'E');
  assert.deepEqual(tabPosition(card(merged)), tabPosition(card(remote)));
});

test('集合的父级和排序键整体取值', () => {
  const { remote, merged } = changes(
    [{ type: 'collection:move', id: 'C', spaceId: 'S2', beforeId: 'F' }],
    [{ type: 'collection:move', id: 'C', spaceId: 'S' }],
  );
  assert.deepEqual(collectionPosition(group(merged)), collectionPosition(group(remote)));
  assert.deepEqual(ids(groupsIn(merged, 'S')), ['D', 'E', 'C']);
});

test('两侧各自新增', () => {
  const { local, remote, merged } = changes([addTab('C', '新增 N1')], [addTab('C', '新增 N2')]);
  assert.deepEqual(card(merged, 'L1'), card(local, 'L1'));
  assert.deepEqual(card(merged, 'R1'), card(remote, 'R1'));
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['T1', 'T', 'T2', 'L1', 'R1']);
});

test('两侧新增了同一 ID', () => {
  const original = library([space('S', '个人', [collection('C')])]);
  const base = projectLibrary(original, null);
  const imported = library([space('S', '个人', [collection('C', '工作', [tab('T', '原', 'https://example.test/a')])])]);
  const local = projectLibrary(apply(imported, [{ type: 'tab:edit', id: 'T', title: '本机', url: 'https://example.test/b' }], 'L'), base);
  const remote = projectLibrary(apply(imported, [{ type: 'tab:edit', id: 'T', title: '远端', url: 'https://example.test/a' }], 'R'), base);
  const merged = mergeContent(base, local, remote);
  assert.deepEqual(merged.tabs, remote.tabs);
  assert.equal(card(merged).title, '远端');
});

test('同 ID 新增时以远端缺省的可选字段为准', () => {
  const base = projectLibrary(library([space('S')]), null);
  const local = projectLibrary(library([space('S', 'S', [collection('C', '本机', [], 'blue')])]), base);
  const remote = projectLibrary(library([space('S', 'S', [collection('C', '远端')])]), base);
  group(local).extra.note = 'local';
  assert.deepEqual(mergeContent(base, local, remote).collections, remote.collections);
});

test('一侧删除、另一侧没动', () => {
  const { merged } = changes([{ type: 'tab:delete', id: 'T' }]);
  assert.equal(card(merged), undefined);
});

test('一侧删除、另一侧编辑', () => {
  const { merged } = changes(
    [{ type: 'tab:edit', id: 'T', title: '保留我', url: 'https://example.test/a' }],
    [{ type: 'tab:delete', id: 'T' }],
  );
  assert.equal(card(merged), undefined);
});

test('两侧都删除时删除实体', () => {
  const { merged } = changes([deleteGroup()], [deleteGroup()]);
  assert.equal(group(merged), undefined);
  assert.deepEqual(cardsIn(merged, 'C'), []);
});

test('一侧删除、另一侧移动', () => {
  const { base, merged } = changes([deleteGroup()], [{ type: 'collection:move', id: 'C', spaceId: 'S2' }]);
  assert.equal(group(merged), undefined);
  assert.ok(cardsIn(base, 'C').every(tab => !card(merged, tab.id)));
});

test('级联删除与移出', () => {
  const { base, merged } = changes([deleteGroup()], [{ type: 'tab:move', id: 'T', collectionId: 'D' }]);
  assert.equal(card(merged), undefined);
  assert.deepEqual(cardsIn(merged, 'D'), cardsIn(base, 'D'));
});

test('级联删除与合并集合', () => {
  const { base, merged } = changes([deleteGroup()], [mergeGroups]);
  assert.equal(group(merged), undefined);
  assert.deepEqual(cardsIn(merged, 'D'), cardsIn(base, 'D'));
  assert.ok(cardsIn(base, 'C').every(tab => !card(merged, tab.id)));
});

test('移出后删除与远端调序', () => {
  const { local, merged } = changes(
    [{ type: 'tab:move', id: 'T', collectionId: 'D', beforeId: 'D2' }, deleteGroup()],
    [
      { type: 'tab:move', id: 'T', collectionId: 'C', beforeId: 'T1' },
      { type: 'tab:edit', id: 'T', title: '远端编辑', url: 'https://example.test/a' },
    ],
  );
  assert.equal(group(merged), undefined);
  assert.deepEqual(tabPosition(card(merged)), tabPosition(card(local)));
  assert.equal(card(merged).title, '远端编辑');
});

test('合并集合与另一侧调序和新增', () => {
  const { local, remote, merged } = changes([mergeGroups], [
    { type: 'tab:move', id: 'T2', collectionId: 'C', beforeId: 'T1' },
    addTab('C', '新增 N'),
  ]);
  assert.deepEqual(group(merged), group(remote));
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['R1']);
  assert.deepEqual(cardsIn(merged, 'D'), cardsIn(local, 'D'));
  assert.deepEqual(ids(cardsIn(merged, 'D')), ['D1', 'D2', 'T1', 'T', 'T2']);
});

test('空间层级同理', () => {
  const { local, merged } = changes(
    [{ type: 'collection:move', id: 'C', spaceId: 'S2', beforeId: 'F' }, { type: 'space:delete', id: 'S' }],
    [{ type: 'collection:move', id: 'C', spaceId: 'S' }],
  );
  assert.equal(byId(merged.spaces, 'S'), undefined);
  assert.deepEqual(collectionPosition(group(merged)), collectionPosition(group(local)));
  assert.deepEqual(ids(groupsIn(merged, 'S2')), ['C', 'F', 'G']);
});

test('删除集合、另一侧新增卡片', () => {
  const { base, remote, merged } = changes([deleteGroup()], [
    renameGroup('已归档'),
    { type: 'collection:setGroupColor', id: 'C', groupColor: 'pink' },
    { type: 'collection:move', id: 'C', spaceId: 'S2', beforeId: 'G' },
    addTab('C', '新增 N'),
    { type: 'tab:edit', id: 'T1', title: '编辑原卡片', url: 'https://example.test/T1' },
  ]);
  assert.deepEqual(group(merged), group(remote));
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['R1']);
  assert.ok(cardsIn(base, 'C').every(tab => !card(merged, tab.id)));
});

test('删除集合、另一侧移入卡片', () => {
  const { local, merged } = changes([renameGroup('新用途'), { type: 'tab:move', id: 'D1', collectionId: 'C' }], [deleteGroup()]);
  assert.deepEqual(group(merged), group(local));
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['D1']);
});

test('删除空间、另一侧往其中的集合新增卡片', () => {
  const { base, local, merged } = changes([addTab('C', '新增 N')], [{ type: 'space:delete', id: 'S' }]);
  assert.deepEqual(byId(merged.spaces, 'S'), byId(local.spaces, 'S'));
  assert.deepEqual(groupsIn(merged, 'S'), [group(local)]);
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['L1']);
  assert.ok(cardsIn(base, 'C').every(tab => !card(merged, tab.id)));
});

test('删除空间、另一侧在其中新建集合', () => {
  const { remote, merged } = changes([{ type: 'space:delete', id: 'S' }], [
    { type: 'space:rename', id: 'S', name: '重新整理' },
    { type: 'collection:create', spaceId: 'S', name: '新集合' },
  ]);
  assert.deepEqual(byId(merged.spaces, 'S'), byId(remote.spaces, 'S'));
  assert.deepEqual(groupsIn(merged, 'S'), [group(remote, 'R1')]);
});

test('一侧合并集合、另一侧往被合并的集合新增', () => {
  const { local, remote, merged } = changes([mergeGroups], [addTab('C', '新增 N')]);
  assert.deepEqual(cardsIn(merged, 'D'), cardsIn(local, 'D'));
  assert.deepEqual(group(merged), group(remote));
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['R1']);
});

test('集合跨空间移动、另一侧改名', () => {
  const { local, merged } = changes([{ type: 'collection:move', id: 'C', spaceId: 'S2', beforeId: 'G' }], [renameGroup('归档')]);
  assert.deepEqual(collectionPosition(group(merged)), collectionPosition(group(local)));
  assert.equal(group(merged).spaceId, 'S2');
  assert.equal(group(merged).name, '归档');
});

test('卡片跨空间移动、另一侧删除了目标集合', () => {
  const { local, merged } = changes([{ type: 'tab:move', id: 'T', collectionId: 'F' }], [deleteGroup('F')]);
  assert.deepEqual(group(merged, 'F'), group(local, 'F'));
  assert.equal(group(merged, 'F').spaceId, 'S2');
  assert.deepEqual(cardsIn(merged, 'F'), [card(local)]);
});

test('集合跨空间移动、另一侧删除了原空间', () => {
  const { base, merged } = changes([{ type: 'collection:move', id: 'C', spaceId: 'S2' }], [{ type: 'space:delete', id: 'S' }]);
  assert.equal(group(merged), undefined);
  assert.ok(cardsIn(base, 'C').every(tab => !card(merged, tab.id)));
});

function insertions() {
  const source = library([space('S', '个人', [collection('C', '工作', [tab('X'), tab('Y')])])]);
  return branches([addTab('C', '新增 N1', 'Y')], [addTab('C', '新增 N2', 'Y')], source);
}

test('同一位置并发插入', () => {
  const { base, local, remote } = insertions();
  assert.equal(card(local, 'L1').order, card(remote, 'R1').order);
  const merged = mergeContent(base, local, remote);
  assert.deepEqual(ids(merged.tabs), ['X', 'L1', 'R1', 'Y']);
  assert.deepEqual(mergeContent(base, remote, local), merged);
});

test('之后在两张同键卡片之间插入', () => {
  const { base, local, remote } = insertions();
  const shared = mergeContent(base, local, remote);
  const edited = apply(
    { schemaVersion: 1, revision: 2, ...restoreContent(shared) },
    [addTab('C', '新增 Z', 'R1')], 'Z',
  );
  const second = mergeContent(shared, projectLibrary(edited, shared), shared);
  const first = mergeContent(shared, shared, second);
  assert.deepEqual(ids(first.tabs), ['X', 'L1', 'Z1', 'R1', 'Y']);
  assert.deepEqual(first, second);
  for (const id of ['X', 'L1', 'Y']) assert.equal(card(first, id).order, card(shared, id).order);
  assert.ok(card(first, 'R1').order > card(first, 'Z1').order);
});

test('合并结果删光了所有空间', () => {
  const original = library();
  const { merged } = changes([], original.spaces.map(({ id }) => ({ type: 'space:delete', id })), original);
  assert.deepEqual(merged.spaces, []);
  assert.deepEqual(merged.collections, []);
  assert.deepEqual(merged.tabs, []);
  const restored = { schemaVersion: 1, revision: 1, ...restoreContent(merged) };
  assert.deepEqual(restored.spaces, []);
  validateLibrary(restored);
});

test('新版字段经旧版合并后仍在', () => {
  const original = library();
  const base = projectLibrary(original, null);
  card(base).extra.note = 'x';
  const local = projectLibrary(apply(original,
    [{ type: 'tab:edit', id: 'T', title: '新标题', url: 'https://example.test/a' }], 'L'), base);
  const merged = mergeContent(base, local, base);
  assert.equal(card(merged).title, '新标题');
  assert.equal(card(merged).extra.note, 'x');
  assert.equal(byId(toWire(createDocument(merged, 'dev-1', 0)).data.tabs, 'T').note, 'x');
});

test('远端修改未知字段', () => {
  const base = projectLibrary(library(), null);
  card(base).extra.note = 'x';
  const remote = structuredClone(base);
  card(remote).extra.note = 'y';
  assert.equal(card(mergeContent(base, base, remote)).extra.note, 'y');
});

test('远端新增 data 顶层键', () => {
  const base = projectLibrary(library(), null);
  const remote = structuredClone(base);
  remote.dataExtra.tags = ['work'];
  const merged = mergeContent(base, base, remote);
  assert.deepEqual(merged.dataExtra, { tags: ['work'] });
  assert.equal(Object.hasOwn(restoreContent(merged), 'tags'), false);
});

test('未知字段在各层逐键合并，缺失和值都参与比较', () => {
  const base = projectLibrary(library(), null);
  base.envelopeExtra = { hint: { a: 1, b: 2 }, deleteMe: 'base' };
  base.dataExtra = { tags: ['base'] };
  base.preferences.extra = { use: 'base' };
  group(base).extra = { folder: true };
  byId(base.spaces, 'S').extra = { archived: true };
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.envelopeExtra.hint = { a: 2, b: 2 };
  remote.envelopeExtra.hint = { a: 1, b: 3 };
  delete local.envelopeExtra.deleteMe;
  remote.dataExtra.tags = ['remote'];
  local.preferences.extra.use = 'local';
  remote.preferences.extra.note = false;
  delete group(remote).extra.folder;
  byId(remote.spaces, 'S').extra.archived = false;
  card(remote).extra = JSON.parse('{"__proto__":"compatible","constructor":null}');

  const merged = mergeContent(base, local, remote);
  assert.deepEqual(merged.envelopeExtra, { hint: { a: 1, b: 3 } });
  assert.deepEqual(merged.dataExtra, { tags: ['remote'] });
  assert.deepEqual(merged.preferences.extra, { use: 'local', note: false });
  assert.deepEqual(group(merged).extra, {});
  assert.deepEqual(byId(merged.spaces, 'S').extra, { archived: false });
  assert.deepEqual(card(merged).extra, card(remote).extra);
});

test('ID 冲突导致校验失败', () => {
  const document = library();
  const base = projectLibrary(document, null);
  const local = projectLibrary(apply(document, [addTab('C', '同 ID 卡片')], 'shared'), base);
  const remote = projectLibrary(apply(document, [{ type: 'collection:create', spaceId: 'S', name: '同 ID 集合' }], 'shared'), base);
  validateContent(local);
  validateContent(remote);
  const before = structuredClone({ base, local, remote });
  assert.throws(() => mergeContent(base, local, remote), { name: SyncContentError.name, message: 'duplicate entity id' });
  assert.deepEqual({ base, local, remote }, before);
});

function keepBoth(localSpaces, remoteSpaces) {
  const merged = mergeKeepBoth(projectLibrary(library(localSpaces), null), projectLibrary(library(remoteSpaces), null));
  validateContent(merged);
  return merged;
}

test('同名空间配对', () => {
  const merged = keepBoth([space('LS', 'Personal', [collection('A', '同名集合'), collection('B')])],
    [space('RS', 'Personal', [collection('X', '同名集合')])]);
  assert.deepEqual(ids(merged.spaces), ['RS']);
  assert.equal(merged.spaces[0].name, 'Personal');
  assert.deepEqual(ids(groupsIn(merged, 'RS')), ['X', 'A', 'B']);
});

test('多个同名空间依次配对', () => {
  const merged = keepBoth([
    space('L1', '工作', [collection('L1-C')]),
    space('L2', '工作', [collection('L2-C')]),
  ], [space('R1', '工作', [collection('R1-C')])]);
  assert.deepEqual(ids(merged.spaces), ['R1', 'L2']);
  assert.deepEqual(ids(groupsIn(merged, 'R1')), ['R1-C', 'L1-C']);
  assert.deepEqual(ids(groupsIn(merged, 'L2')), ['L2-C']);
});

test('本机独有的空间排在云端之后', () => {
  const merged = keepBoth([space('LA', '读书'), space('LB', '旅行')], [space('RB', '工作'), space('RA', '生活')]);
  assert.deepEqual(merged.spaces.map(space => space.name), ['工作', '生活', '读书', '旅行']);
});

test('ID 相同的集合', () => {
  const merged = keepBoth(
    [space('S', 'S', [collection('C', '本机', [tab('T1'), tab('L1')])])],
    [space('S', 'S', [collection('C', '云端', [tab('T1'), tab('R1')])])],
  );
  assert.deepEqual(ids(merged.collections), ['C']);
  assert.equal(group(merged).name, '云端');
  assert.deepEqual(ids(cardsIn(merged, 'C')), ['T1', 'R1', 'L1']);
});

test('合并保留两边没有删除', () => {
  const merged = keepBoth([
    space('L', '共享', [collection('L-C', '相同集合名', [tab('LT1'), tab('LT2')])]),
    space('L2', '本机独有', [collection('L2-C', '剩余', [tab('LT3')])]),
  ], [
    space('R', '共享', [collection('R-C', '相同集合名', [tab('RT1')])]),
    space('R2', '云端独有', [collection('R2-C', '剩余', [tab('RT2')])]),
  ]);
  assert.deepEqual(ids(merged.spaces), ['R', 'R2', 'L2']);
  assert.deepEqual(ids(merged.collections), ['R-C', 'L-C', 'R2-C', 'L2-C']);
  assert.deepEqual(ids(merged.tabs), ['RT1', 'LT1', 'LT2', 'RT2', 'LT3']);
});

test('已共享 ID 的空间按 ID 合并，同名配对使用各自顺序', () => {
  const merged = keepBoth([
    space('S', '共同', [collection('S-L')]),
    space('L2', '共同', [collection('L2-C')]),
    space('L1', '共同', [collection('L1-C')]),
  ], [
    space('R2', '共同', [collection('R2-C')]),
    space('S', '云端改名', [collection('S-R')]),
    space('R1', '共同', [collection('R1-C')]),
  ]);
  assert.deepEqual(ids(merged.spaces), ['R2', 'S', 'R1']);
  assert.equal(byId(merged.spaces, 'S').name, '云端改名');
  assert.deepEqual(ids(groupsIn(merged, 'R2')), ['R2-C', 'L2-C']);
  assert.deepEqual(ids(groupsIn(merged, 'R1')), ['R1-C', 'L1-C']);
  assert.deepEqual(ids(groupsIn(merged, 'S')), ['S-R', 'S-L']);
});

const numberedCards = (prefix, count) => Array.from({ length: count }, (_, index) => tab(prefix + index));

test('流入删除达到比例阈值', () => {
  const original = library([space('S', 'S', [
    collection('C', 'C', numberedCards('delete', 60)),
    collection('D', 'D', numberedCards('keep', 40)),
  ])]);
  const changeset = changes([], [deleteGroup()], original);
  const stats = assessDeletions(changeset);
  assert.deepEqual(stats, { inbound: { count: 60, total: 100 }, outbound: { count: 0, total: 40 } });
  assert.equal(exceedsDeletionThreshold(stats.inbound), true);
});

test('流出删除达到数量阈值', () => {
  const original = library([
    space('S', 'S', [collection('C', 'C', numberedCards('delete', 200))]),
    space('S2', 'S2', [collection('D', 'D', numberedCards('keep', 800))]),
  ]);
  const stats = assessDeletions(changes([{ type: 'space:delete', id: 'S' }], [], original));
  assert.deepEqual(stats, { inbound: { count: 0, total: 800 }, outbound: { count: 200, total: 1000 } });
  assert.equal(exceedsDeletionThreshold(stats.outbound), true);
});

test('普通删除不打扰', () => {
  const original = library([space('S', 'S', [
    collection('C', 'C', numberedCards('delete', 20)),
    collection('D', 'D', numberedCards('keep', 80)),
  ])]);
  const { inbound, outbound } = assessDeletions(changes([deleteGroup()], [], original));
  assert.deepEqual(outbound, { count: 20, total: 100 });
  assert.equal(exceedsDeletionThreshold(inbound), false);
  assert.equal(exceedsDeletionThreshold(outbound), false);
});

test('删除保护阈值边界', () => {
  for (const [count, total, expected] of [
    [199, 1000, false], [200, 1000, true], [49, 60, false], [50, 100, true],
    [50, 101, false], [60, 100, true], [20, 100, false],
  ]) {
    assert.equal(exceedsDeletionThreshold({ count, total }), expected, `${count} / ${total}`);
  }
});

test('两侧同时删除各用自己的卡片总数', () => {
  const stats = assessDeletions(changes([deleteGroup('C')], [deleteGroup('D')]));
  assert.deepEqual(stats, { inbound: { count: 2, total: 3 }, outbound: { count: 3, total: 4 } });
});

test('只有空间时集合数为零', () => {
  assert.deepEqual(countContent(projectLibrary(library([space('S')]), null)), { spaces: 1, collections: 0, tabs: 0 });
});
