'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildDag, buildEdges, topoSort, findBarriers, inferSemanticEdges, isDocPath, pinErrors } = require('../src/build-dag');

/** Minimal task shape the DAG builder needs. */
const T = (n, writes = [], extra = {}) => ({
  n, title: `Task ${n}`, weight: extra.weight || 10, writes,
  consumesTasks: extra.consumes || [], producesForTasks: extra.produces || [],
  files: { modify: writes, create: [], test: [], delete: [] },
});

test('rule 1: two tasks writing the same path get a hard edge in plan order', () => {
  const { edges, conflicts } = buildEdges([T(1, ['src/a.js']), T(2, ['src/a.js'])]);
  assert.equal(edges.length, 1);
  assert.deepEqual({ from: edges[0].from, to: edges[0].to, kind: edges[0].kind }, { from: 1, to: 2, kind: 'write-write' });
  assert.match(edges[0].evidence, /both write `src\/a\.js`/);
  assert.deepEqual(conflicts, [{ path: 'src/a.js', tasks: [1, 2] }]);
});

test('rule 1: disjoint writes produce no edge', () => {
  const { edges } = buildEdges([T(1, ['src/a.js']), T(2, ['src/b.js'])]);
  assert.deepEqual(edges, []);
});

test('read-only sharing is not a conflict — only declared writes count', () => {
  // Both tasks consume src/utils/platforms.js but neither declares it.
  const a = T(1, ['src/a.js'], { consumes: [] });
  const b = T(2, ['src/b.js'], { consumes: [] });
  const { edges } = buildEdges([a, b]);
  assert.deepEqual(edges, [], 'shared reads must never serialize lanes');
});

test('rule 2: Consumes points backward, Produces points forward', () => {
  const tasks = [T(1, ['src/h.js'], { produces: [2] }), T(2, ['src/a.js'], { consumes: [1] })];
  const { edges } = buildEdges(tasks);
  assert.equal(edges.length, 1, 'the same edge stated from both ends is one edge');
  assert.deepEqual({ from: edges[0].from, to: edges[0].to }, { from: 1, to: 2 });
});

test('rule 0: completed tasks leave the graph, and their conflicts leave with them', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['src/a.js']), T(3, ['src/b.js'])];
  const { live, edges, conflicts } = buildEdges(tasks, { done: [1] });
  assert.deepEqual(live.map((t) => t.n), [2, 3]);
  assert.deepEqual(edges, [], 'T2 no longer conflicts with merged T1');
  assert.deepEqual(conflicts, []);
});

test('rule 4: an override drops a hard edge and can add one', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['src/a.js']), T(3, ['src/c.js'])];
  const { edges } = buildEdges(tasks, {
    overrides: { dropEdges: ['1->2'], addEdges: [{ from: 3, to: 1, reason: 'human says so' }] },
  });
  assert.equal(edges.length, 1);
  assert.deepEqual({ from: edges[0].from, to: edges[0].to, kind: edges[0].kind }, { from: 3, to: 1, kind: 'override' });
});

test('a hard write-write edge is not downgraded by a softer restatement', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['src/a.js'], { consumes: [1] })];
  const { edges } = buildEdges(tasks);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].kind, 'write-write', 'the stronger evidence survives');
});

test('topoSort reports a cycle instead of silently reordering', () => {
  const edges = [{ from: 1, to: 2 }, { from: 2, to: 1 }];
  const { order, cycle } = topoSort([1, 2], edges);
  assert.deepEqual(order, []);
  assert.deepEqual(cycle, [1, 2]);
});

test('isDocPath distinguishes docs from source', () => {
  assert.equal(isDocPath('docs/openapi/v1.yaml'), true);
  assert.equal(isDocPath('docs/external-api.md'), true);
  assert.equal(isDocPath('src/routes/a.js'), false);
  assert.equal(isDocPath('tests/a.test.js'), false);
});

test('inferSemanticEdges: a no-writes task gates on everything', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['src/b.js']), T(3, [])];
  const inferred = inferSemanticEdges(tasks);
  assert.deepEqual(inferred.map((e) => `${e.from}->${e.to}`).sort(), ['1->3', '2->3']);
});

test('inferSemanticEdges: a docs-only task gates on every code task', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['docs/api.md'])];
  const inferred = inferSemanticEdges(tasks);
  assert.deepEqual(inferred.map((e) => `${e.from}->${e.to}`), ['1->2']);
});

test('findBarriers peels in levels and returns execution order', () => {
  // 1,2 are code; 3 is docs (gates on 1,2); 4 is wrap-up (gates on all).
  const nums = [1, 2, 3, 4];
  const edges = [
    { from: 1, to: 3 }, { from: 2, to: 3 },
    { from: 1, to: 4 }, { from: 2, to: 4 }, { from: 3, to: 4 },
  ];
  assert.deepEqual(findBarriers(nums, edges), [3, 4], 'docs then wrap-up, in that order');
});

test('packLanes never exceeds maxLanes and keeps conflicting tasks in one lane', () => {
  const tasks = [
    T(1, ['src/a.js'], { weight: 100 }), T(2, ['src/b.js'], { weight: 100 }),
    T(3, ['src/c.js'], { weight: 100 }), T(4, ['src/a.js'], { weight: 100 }),
  ];
  const dag = buildDag(tasks, { maxLanes: 2 });
  assert.ok(dag.lanes.length <= 2, `expected <=2 lanes, got ${dag.lanes.length}`);

  const laneOf = new Map();
  dag.lanes.forEach((l) => l.tasks.forEach((n) => laneOf.set(n, l.id)));
  assert.equal(laneOf.get(1), laneOf.get(4), 'T1 and T4 both write src/a.js — same lane');
  const lane = dag.lanes.find((l) => l.id === laneOf.get(1));
  assert.ok(lane.tasks.indexOf(1) < lane.tasks.indexOf(4), 'and in dependency order');
});

test('packing to fewer lanes only removes parallelism — never creates a conflict', () => {
  const tasks = [
    T(1, ['src/a.js']), T(2, ['src/b.js']), T(3, ['src/c.js']),
    T(4, ['src/d.js']), T(5, ['src/e.js']),
  ];
  for (const maxLanes of [1, 2, 3, 5]) {
    const dag = buildDag(tasks, { maxLanes });
    assert.ok(dag.lanes.length <= maxLanes);
    const placed = dag.lanes.flatMap((l) => l.tasks).sort((a, b) => a - b);
    assert.deepEqual(placed, [1, 2, 3, 4, 5], `every task placed exactly once at maxLanes=${maxLanes}`);
  }
});

test('a barrier is never packed into a lane', () => {
  const tasks = [T(1, ['src/a.js']), T(2, ['src/b.js']), T(3, [])];
  const dag = buildDag(tasks, { maxLanes: 3 });
  assert.deepEqual(dag.barriers, [3]);
  assert.ok(!dag.lanes.flatMap((l) => l.tasks).includes(3));
});

// --- pin: the lane a human chose for a task --------------------------------

const lanesOf = (dag) => Object.fromEntries(dag.lanes.map((l) => [l.id, l.tasks]));

// Everything descends from T1 and T7 wraps up: without pins, one lane.
const FAN = [
  T(1, ['src/core.js']),
  T(2, ['src/b.js'], { consumes: [1] }), T(3, ['src/c.js'], { consumes: [1] }),
  T(4, ['src/d.js'], { consumes: [2] }), T(5, ['src/e.js'], { consumes: [3] }),
  T(6, ['src/f.js'], { consumes: [1] }),
  T(7, []),
];

test('pin: a plan that all descends from Task 1 splits into the lanes a human chose', () => {
  assert.deepEqual(lanesOf(buildDag(FAN, { maxLanes: 3 })), { A: [1, 2, 3, 4, 5, 6] }, 'premise: one lane without pins');

  const dag = buildDag(FAN, { maxLanes: 3, overrides: { pin: { 1: 'A', 2: 'A', 4: 'A', 3: 'b', 5: 'B', 6: 'C' } } });
  assert.deepEqual(lanesOf(dag), { A: [1, 2, 4], B: [3, 5], C: [6] }, 'a lowercase letter names the same lane');
  assert.deepEqual(dag.barriers, [7]);
  assert.deepEqual(dag.joins.map((j) => `${j.from}${j.fromLane}->${j.to}${j.toLane}`), ['1A->3B', '1A->6C']);
});

test('pin: more pinned lanes than maxLanes, listed by id', () => {
  const dag = buildDag(FAN, { maxLanes: 2, overrides: { pin: { 1: 'E', 2: 'D', 3: 'C', 4: 'B', 5: 'A', 6: 'E' } } });
  assert.equal(dag.maxLanes, 2, 'the process ceiling is untouched');
  assert.deepEqual(dag.lanes.map((l) => l.id), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(lanesOf(dag), { A: [5], B: [4], C: [3], D: [2], E: [1, 6] });
});

test('pin: a loose task follows its ancestors, or opens a lane no pin has taken', () => {
  const tasks = [
    T(1, ['src/a.js']), T(2, ['src/b.js']), T(3, ['src/c.js']),
    T(4, ['src/d.js'], { consumes: [3] }), T(5, ['src/e.js']),
  ];
  const pin = { 2: 'A', 3: 'C' };
  assert.deepEqual(lanesOf(buildDag(tasks, { maxLanes: 3, overrides: { pin } })), { A: [2, 5], B: [1], C: [3, 4] });
  // The pinned lanes already fill the ceiling: loose tasks open none.
  assert.deepEqual(lanesOf(buildDag(tasks, { maxLanes: 2, overrides: { pin } })), { A: [1, 2, 5], C: [3, 4] });
});

test('pin: a lane keeps the topological order, whatever the task numbers say', () => {
  const tasks = [
    T(1, ['src/a.js']), T(2, ['src/b.js'], { consumes: [5] }), T(3, ['src/c.js']),
    T(4, ['src/d.js'], { consumes: [2] }), T(5, ['src/e.js'], { consumes: [3] }),
  ];
  const dag = buildDag(tasks, { maxLanes: 2, overrides: { pin: { 4: 'B', 2: 'A', 5: 'A', 1: 'B', 3: 'B' } } });
  assert.deepEqual(dag.order, [1, 3, 5, 2, 4]);
  assert.deepEqual(lanesOf(dag), { A: [5, 2], B: [1, 3, 4] });
});

test('pin: barriers and finished tasks ignore it', () => {
  const pin = { 1: 'D', 2: 'A', 3: 'B', 4: 'A', 5: 'B', 6: 'C', 7: 'E' };
  const dag = buildDag(FAN, { maxLanes: 3, done: [1], overrides: { pin } });
  assert.deepEqual(lanesOf(dag), { A: [2, 4], B: [3, 5], C: [6] });
  assert.deepEqual(dag.barriers, [7]);
  assert.deepEqual(pinErrors(FAN, pin), []);
});

test('pinErrors: a value that is not a letter, and a task the plan does not have', () => {
  assert.deepEqual(pinErrors(FAN, { 1: 'a', 2: 'Z' }), []);
  assert.deepEqual(pinErrors(FAN), []);
  assert.deepEqual(pinErrors(FAN, { 1: 'AA', 2: 3, 3: '', 4: 'Ç', 5: null }), [
    'T1: "AA" — use one letter from A to Z',
    'T2: 3 — use one letter from A to Z',
    'T3: "" — use one letter from A to Z',
    'T4: "Ç" — use one letter from A to Z',
    'T5: null — use one letter from A to Z',
  ]);
  assert.deepEqual(pinErrors(FAN, { 99: 'A' }), ['T99: no such task in the plan']);
});

test('without pin the lanes are the ones the packer always made', () => {
  const tasks = [
    T(1, ['src/a.js']), T(2, ['src/b.js'], { weight: 30 }), T(3, ['src/c.js'], { consumes: [1, 2] }),
    T(4, ['src/d.js']), T(5, ['src/e.js'], { consumes: [4] }), T(6, []),
  ];
  const join = { from: 1, to: 3, fromLane: 'A', toLane: 'B', kind: 'interface' };
  const two = buildDag(tasks, { maxLanes: 2 });
  assert.deepEqual(two.lanes, [{ id: 'A', tasks: [1, 4, 5], weight: 30 }, { id: 'B', tasks: [2, 3], weight: 40 }]);
  assert.deepEqual([two.barriers, two.joins], [[6], [join]]);
  const three = buildDag(tasks, { maxLanes: 3 });
  assert.deepEqual(three.lanes, [
    { id: 'A', tasks: [1], weight: 10 }, { id: 'B', tasks: [2, 3], weight: 40 }, { id: 'C', tasks: [4, 5], weight: 20 },
  ]);
  assert.deepEqual([three.barriers, three.joins], [[6], [join]]);
  assert.deepEqual(buildDag(tasks, { maxLanes: 3, overrides: { pin: {} } }), three);
});
