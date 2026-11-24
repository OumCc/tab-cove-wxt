import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidOrderKey, keyBetween, keysBetween } from '../src/services/sync/orderKey.ts';

const reserved = 'A' + '0'.repeat(26);
const firstInteger = 'A' + '0'.repeat(25) + '1';
const lastInteger = 'z'.repeat(27);

test('参考输出', () => {
  assert.equal(keyBetween(null, null), 'a0');
  assert.equal(keyBetween('a0', null), 'a1');
  assert.equal(keyBetween('a0', 'a1'), 'a0V');
  assert.equal(keyBetween(null, 'a0'), 'Zz');
  assert.deepEqual(keysBetween('a0', 'a1', 2), ['a0G', 'a0V']);
  assert.deepEqual(keysBetween(null, 'a0', 2), ['Zy', 'Zz']);
  assert.deepEqual(keysBetween('a1', null, 2), ['a2', 'a3']);
});

test('同一位置连续插入', () => {
  const keys = [];
  let right = 'a1';
  for (let i = 0; i < 1000; i++) {
    const key = keyBetween('a0', right);
    assert.ok(isValidOrderKey(key) && 'a0' < key && key < right);
    keys.push(key);
    right = key;
  }
  assert.equal(new Set(keys).size, 1000);
  assert.deepEqual(keys.toReversed(), keys.toSorted());
});

test('不合法的键', () => {
  for (const key of ['', 'a00', 'a0-', 'a0\n', 'b0', 'B0', 'a', '0a', reserved, null, 42]) {
    assert.equal(isValidOrderKey(key), false, JSON.stringify(key));
  }
  for (const key of ['a0', 'a01', 'Z0', 'b00', 'Y00', reserved + '01', firstInteger, lastInteger]) {
    assert.equal(isValidOrderKey(key), true, key);
  }
});

test('在最小的非保留整数键左侧插入', () => {
  const key = keyBetween(null, firstInteger);
  assert.equal(key, reserved + 'V');
  assert.ok(key < firstInteger && isValidOrderKey(key));
  assert.deepEqual(keysBetween(null, firstInteger, 2), [reserved + 'G', reserved + 'V']);
});

test('跨过整数头边界时保持参考输出', () => {
  for (const [left, right] of [['Yzz', 'Z0'], ['Zz', 'a0'], ['az', 'b00'], ['bzZ', 'bza']]) {
    assert.equal(keyBetween(left, null), right);
    assert.equal(keyBetween(null, right), left);
  }
  assert.equal(keyBetween('a0', 'a02'), 'a01');
  assert.equal(keyBetween('a0z', 'a1'), 'a0zV');
  assert.equal(keyBetween(lastInteger, null), lastInteger + 'V');
});

test('任意严格递增的有效键可作边界', () => {
  const sample = [
    reserved + '01', reserved + '1', firstInteger, 'Y01', 'Z0', 'Zz',
    'a0', 'a001', 'a01', 'a0z', 'a0z01', 'a1', 'az', 'b00', lastInteger, lastInteger + 'z',
  ];
  for (const [index, left] of sample.entries()) {
    assert.ok(isValidOrderKey(left));
    for (const right of [...sample.slice(index + 1), null]) {
      const key = keyBetween(left, right);
      assert.ok(isValidOrderKey(key) && left < key && (right === null || key < right), `${left} < ${key} < ${right}`);
    }
    const key = keyBetween(null, left);
    assert.ok(isValidOrderKey(key) && key < left);
  }
});

test('批量在开区间生成 1 到 50 个严格递增的键', () => {
  for (const [left, right] of [['a0', 'a1'], ['a01', 'a01001'], ['Zz', 'a0'], [null, firstInteger], [lastInteger, null]]) {
    for (let count = 1; count <= 50; count++) {
      const keys = keysBetween(left, right, count);
      assert.equal(keys.length, count);
      let previous = left;
      for (const key of keys) {
        assert.ok(isValidOrderKey(key) && (previous === null || previous < key) && (right === null || key < right));
        previous = key;
      }
    }
  }
  assert.deepEqual(keysBetween('a0', 'a1', 0), []);
});

test('非法边界和计数抛出 RangeError', () => {
  for (const [left, right] of [['a0', 'a0'], ['a1', 'a0'], ['', 'a0'], ['a0', 'a00'], [null, reserved]]) {
    assert.throws(() => keyBetween(left, right), RangeError);
    assert.throws(() => keysBetween(left, right, 2), RangeError);
  }
  for (const count of [-1, 1.5, Infinity]) assert.throws(() => keysBetween(null, null, count), RangeError);
});

test('合法长键可继续取中点', () => {
  const left = 'a0' + 'z'.repeat(12_000);
  const right = 'a0' + '0'.repeat(12_000) + '1';
  assert.equal(keyBetween(left, 'a1'), left + 'V');
  assert.equal(keyBetween('a0', right), 'a0' + '0'.repeat(12_001) + 'V');
});
