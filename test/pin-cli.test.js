'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const state = require('../src/state');

const PLO = path.join(__dirname, '..', 'bin', 'plo.js');

// Built as an array of lines so its headings never start a line in this file.
const PLAN = ['# Pin plan', '', ...[1, 2, 3, 4].flatMap((n) => [
  `### Task ${n}: Part ${n}`, '', '**Files:**', `- Create: \`src/p${n}.js\``, '',
  ...(n > 1 ? ['**Interfaces:**', '- Consumes: `core()` (Task 1).', ''] : []),
  '- [ ] step', '',
])].join('\n');

const plo = (argv) => spawnSync(process.execPath, [PLO, ...argv], { encoding: 'utf8' });

/** A repo with the plan and its `.plan-lanes-plan.json` holding `pin`. */
function makeRepo(t, pin) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plo-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const planPath = path.join(root, 'plan.md');
  fs.writeFileSync(planPath, PLAN);
  fs.writeFileSync(path.join(root, '.plan-lanes-plan.json'), JSON.stringify({ pin }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'pin@test.local');
  git('config', 'user.name', 'Pin');
  git('add', '-A');
  git('commit', '-q', '-m', 'plan');
  return planPath;
}

test('analyze and init honour the pin, past --max-lanes', (t) => {
  const planPath = makeRepo(t, { 1: 'A', 2: 'a', 3: 'B', 4: 'C' });

  const a = plo(['analyze', '--plan', planPath, '--max-lanes', '2']);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /LANES \(3\)/);
  assert.match(a.stdout, /Lane A .*T1 → T2/);

  const i = plo(['init', '--plan', planPath, '--max-lanes', '2']);
  assert.equal(i.status, 0, i.stderr);
  const st = state.load(planPath);
  assert.deepEqual(st.lanes.map((l) => [l.id, l.tasks]), [['A', [1, 2]], ['B', [3]], ['C', [4]]]);
  assert.equal(st.maxLanes, 2);
});

test('analyze and init refuse an invalid pin, name every one, and write no state', (t) => {
  const planPath = makeRepo(t, { 2: 'AA', 99: 'B' });
  for (const cmd of ['analyze', 'init']) {
    const r = plo([cmd, '--plan', planPath]);
    assert.equal(r.status, 3, cmd);
    assert.equal(r.stdout, '', cmd);
    assert.match(r.stderr, /plo: invalid pin in .*\.plan-lanes-plan\.json — T2: "AA" — use one letter from A to Z/);
    assert.match(r.stderr, /plo: invalid pin in .*\.plan-lanes-plan\.json — T99: no such task in the plan/);
  }
  assert.equal(fs.existsSync(state.statePathFor(planPath)), false);
});

test('a pin on a finished task is ignored in silence', (t) => {
  const planPath = makeRepo(t, { 1: 'D', 2: 'A', 3: 'B' });
  const r = plo(['analyze', '--plan', planPath, '--done', '1', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout).lanes.map((l) => [l.id, l.tasks]), [['A', [2]], ['B', [3]], ['C', [4]]]);
});
