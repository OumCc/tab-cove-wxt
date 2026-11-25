import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLibrary } from '../src/services/libraryModel.ts';
import { sameContent, sameLibraryContent } from '../src/services/sync/document.ts';
import { mergeContent } from '../src/services/sync/merge.ts';
import { projectLibrary, restoreContent } from '../src/services/sync/projection.ts';
import { library, mutate, randomWithSeed } from './fixtures/sync-convergence.mjs';

const seed = 0x20261124;
const randomGroups = 320;
const independentGroups = 100;

function syncOnce(current, remote) {
  const local = projectLibrary(current.document, current.base);
  const base = mergeContent(current.base, local, remote);
  const restored = restoreContent(base);
  const document = sameLibraryContent(restored, current.document) ? current.document
    : { schemaVersion: 1, revision: current.document.revision + 1, ...restored };
  validateLibrary(document);
  return { device: { document, base }, remote: sameContent(base, remote) ? remote : base };
}

function syncInOrder(firstDocument, secondDocument, base) {
  const first = syncOnce({ document: firstDocument, base }, base);
  const second = syncOnce({ document: secondDocument, base }, first.remote);
  const back = syncOnce(first.device, second.remote);
  for (const { document, base } of [back.device, second.device]) {
    validateLibrary(document);
    assert.deepEqual(base, back.remote);
    assert.deepEqual(projectLibrary(document, base), back.remote);
  }
  validateLibrary({ schemaVersion: 1, revision: 0, ...restoreContent(back.remote) });
  return back.remote;
}

test('随机并发修改收敛', () => {
  const random = randomWithSeed(seed);
  const seen = new Set();
  let orderConflicts = 0;
  for (let group = 0; group < randomGroups; group++) {
    try {
      const original = library();
      const base = projectLibrary(original, null);
      const a = mutate(original, random, 'A', seen);
      const b = mutate(original, random, 'B', seen);
      const firstA = syncInOrder(a, b, base);
      const firstB = syncInOrder(b, a, base);
      if (!sameContent(firstA, firstB)) orderConflicts++;
    } catch (cause) {
      throw new Error(`seed=0x${seed.toString(16)}, group=${group}`, { cause });
    }
  }
  assert.ok(orderConflicts > 0, '随机组必须包含远端胜出的字段冲突');
  for (const type of [
    'tabs:save', 'collection:create', 'tab:edit', 'tab:move', 'tab:move:cross-space', 'collection:move',
    'tab:delete', 'collection:delete', 'space:delete', 'collection:merge', 'preferences',
  ]) assert.ok(seen.has(type), `seed=0x${seed.toString(16)} 缺少操作 ${type}`);
});

test('无冲突时与顺序无关', () => {
  const independentSeed = seed + 1;
  const random = randomWithSeed(independentSeed);
  const seen = new Set();
  for (let group = 0; group < independentGroups; group++) {
    try {
      const original = library();
      const base = projectLibrary(original, null);
      // 两侧操作各自的空间，同时可以修改同一份行为偏好里的不同字段。
      const a = mutate(original, random, 'A', seen, true);
      const b = mutate(original, random, 'B', seen, true);
      assert.deepEqual(syncInOrder(a, b, base), syncInOrder(b, a, base));
    } catch (cause) {
      throw new Error(`seed=0x${independentSeed.toString(16)}, group=${group}`, { cause });
    }
  }
});
