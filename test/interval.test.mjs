import test from 'node:test';
import assert from 'node:assert/strict';
import { covers, intersect, subtract, subtractMany } from '../src/interval.mjs';

test('区间交并差（左闭右开，null 为开放端）', () => {
  assert.deepEqual(intersect([36000, 54000], [39000, 42000]), [39000, 42000]);
  assert.equal(intersect([1, 2], [2, 3]), null);
  assert.deepEqual(intersect([50000, null], [0, 83000]), [50000, 83000]);
  assert.ok(covers([11000, 50000], [40000, 41800]));
  assert.ok(!covers([11000, 50000], [59000, 59800]));
  assert.deepEqual(subtract([36000, 54000], [39000, 42000]), [[36000, 39000], [42000, 54000]]);
  assert.deepEqual(subtractMany([36000, 54000], [[39000, 42000]]), [[36000, 39000], [42000, 54000]]);
});
