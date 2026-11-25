/** 同步收敛测试共享的固定种子、初始资料与离线操作生成器。 */
import { applyCommand } from '../../src/services/libraryModel.ts';

export function randomWithSeed(initial) {
  let state = initial;
  return length => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 0x100000000 * length);
  };
}

export function library() {
  const spaces = ['A', 'B'].flatMap(side => [1, 2].map(spaceIndex => {
    const spaceId = `${side}-space-${spaceIndex}`;
    return {
      id: spaceId,
      name: spaceId,
      collections: [1, 2, 3].map(collectionIndex => {
        const id = `${spaceId}-collection-${collectionIndex}`;
        return {
          id,
          name: id,
          groupColor: 'blue',
          tabs: [1, 2, 3].map(tabIndex => ({
            id: `${id}-tab-${tabIndex}`,
            title: `卡片 ${tabIndex}`,
            url: `https://example.test/${tabIndex}`,
          })),
        };
      }),
    };
  }));
  return { schemaVersion: 1, revision: 0, spaces, preferences: { saveDisposition: 'ask', restoreMode: 'ask' } };
}

export function mutate(original, random, side, seen, separateSpaces = false) {
  let document = original;
  let next = 0;
  const id = () => `${side}-new-${++next}`;
  const sample = items => items[random(items.length)];
  const count = 1 + random(9);
  for (let i = 0; i < count; i++) {
    const spaces = separateSpaces ? document.spaces.filter(space => space.id.startsWith(side + '-')) : document.spaces;
    const collections = spaces.flatMap(space => space.collections.map(collection => ({ space, collection })));
    const tabs = collections.flatMap(parent => parent.collection.tabs.map(tab => ({ ...parent, tab })));
    const space = sample(spaces);
    const source = sample(collections);
    const entry = sample(tabs);
    const label = `${side}-${i}`;
    let command;
    switch (random(13)) {
      case 0:
        if (space) command = { type: 'collection:create', spaceId: space.id, name: label, groupColor: 'green' };
        break;
      case 1:
        if (source) command = {
          type: 'tabs:save',
          target: { collectionId: source.collection.id, beforeId: sample(source.collection.tabs)?.id },
          tabs: [{ title: label, url: 'https://example.test/new' }],
        };
        break;
      case 2:
        if (entry) command = random(2)
          ? { type: 'tab:edit', id: entry.tab.id, title: label, url: entry.tab.url }
          : { type: 'tab:edit', id: entry.tab.id, title: entry.tab.title, url: `https://example.test/${label}` };
        break;
      case 3:
        if (entry) command = {
          type: 'tab:move', id: entry.tab.id, collectionId: entry.collection.id,
          beforeId: sample(entry.collection.tabs.filter(tab => tab.id !== entry.tab.id))?.id,
        };
        break;
      case 4: {
        const target = entry && sample(collections.filter(candidate => candidate.space.id !== entry.space.id));
        if (target) {
          command = { type: 'tab:move', id: entry.tab.id, collectionId: target.collection.id, beforeId: target.collection.tabs[0]?.id };
          seen.add('tab:move:cross-space');
        }
        break;
      }
      case 5: {
        const target = source && sample(spaces.filter(space => source.space.id !== space.id));
        if (target) command = { type: 'collection:move', id: source.collection.id, spaceId: target.id, beforeId: target.collections[0]?.id };
        break;
      }
      case 6:
        if (entry) command = { type: 'tab:delete', id: entry.tab.id };
        break;
      case 7:
        if (source) command = { type: 'collection:delete', id: source.collection.id };
        break;
      case 8:
        if (space) command = { type: 'space:delete', id: space.id };
        break;
      case 9: {
        const target = source && sample(collections.filter(candidate => candidate.collection.id !== source.collection.id));
        if (target) command = { type: 'collection:merge', id: source.collection.id, targetId: target.collection.id };
        break;
      }
      case 10: {
        const save = separateSpaces ? side === 'A' : random(2) === 0;
        command = {
          type: 'preferences',
          patch: save ? { saveDisposition: sample(['keep', 'close']) } : { restoreMode: sample(['tabs', 'group']) },
        };
        break;
      }
      case 11:
        if (source) command = { type: 'collection:rename', id: source.collection.id, name: label };
        break;
      case 12:
        if (source) command = { type: 'collection:setGroupColor', id: source.collection.id, groupColor: sample(['red', 'pink', null]) };
        break;
    }
    command ??= { type: 'space:create', name: label };
    document = applyCommand(document, command, id);
    seen.add(command.type);
  }
  return document;
}
