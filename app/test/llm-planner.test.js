// The Claude path. These use a fake Anthropic client, so they run offline and are deterministic,
// but they exercise the real prompt, schema, retry loop, and validator.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tmp, makeJsProject, sentSystem, sentUser, sentPart } = require('./stories/helpers');
const { makePlan, PLAN_SCHEMA } = require('../backend/planner');
const { Engine } = require('../backend/engine');

// A stand-in for the Anthropic SDK: returns the queued plans in order and records every request.
function fakeClient(plans) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        create: async (req) => {
          requests.push(req);
          const next = plans.shift();
          if (next && next.stop_reason) return { stop_reason: next.stop_reason, content: [] };
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: typeof next === 'string' ? next : JSON.stringify(next) }] };
        },
      },
    },
  };
}

function devFolder() {
  const root = tmp();
  const done = makeJsProject(root, 'cs3140-hw1');
  const dirty = makeJsProject(root, 'hoohacks-2026', { dirty: true });
  const engine = new Engine({ dataDir: tmp(), apiKey: '', llmClient: null });
  return { root, done, dirty, engine };
}

const del = (id, p, project) => ({ id, op: 'delete_rebuildable', path: p, dest: '', keep: '', reason: `${project}: old dependencies` });

test('LLM-1 the request sent to Claude lists rebuildable items and allows delete_rebuildable in the schema', async () => {
  const { root, engine } = devFolder();
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const client = fakeClient([{ summary: 's', actions: [], questions: [] }]);
  await makePlan({ request: "I'm done with CS 3140", scan: engine.snapshot, dev: engine.dev, findings: [], profile: engine.profile, client });
  const body = sentUser(client.requests[0]);
  assert.match(body, /rebuildable_items/);
  assert.match(body, /cs3140-hw1/);
  assert.ok(PLAN_SCHEMA.properties.actions.items.properties.op.enum.includes('delete_rebuildable'));
  assert.match(sentSystem(client.requests[0]), /delete_rebuildable/);
});

test('LLM-2 Claude proposes an unprovable deletion, the validator rejects it, the reason goes back, and the corrected plan passes', async () => {
  const { root, done, dirty } = devFolder();
  const bad = { summary: 'free space', questions: [], actions: [del('a1', path.join(done, 'node_modules'), 'cs3140-hw1'), del('a2', path.join(dirty, 'node_modules'), 'hoohacks-2026')] };
  const fixed = { summary: 'free space', questions: [], actions: [del('a1', path.join(done, 'node_modules'), 'cs3140-hw1')] };
  const client = fakeClient([bad, fixed]);
  const engine = new Engine({ dataDir: tmp(), apiKey: '', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan("I'm done with CS 3140 and the hackathon");
  assert.strictEqual(plan.mode, 'llm');
  assert.deepStrictEqual(plan.attempts.map((a) => a.ok), [false, true]);
  assert.match(plan.attempts[0].errors.join(' '), /hoohacks-2026 has uncommitted changes/);
  const retryPrompt = sentUser(client.requests[1]);
  assert.match(retryPrompt, /FAILED validation/);
  assert.match(retryPrompt, /uncommitted changes/);
  assert.deepStrictEqual(plan.actions.map((a) => a.id), ['a1']);
});

test('LLM-3 if Claude never fixes it, only the safe part is shown and the user is asked', async () => {
  const { root, done, dirty } = devFolder();
  const bad = () => ({ summary: 's', questions: [], actions: [del('a1', path.join(done, 'node_modules'), 'cs3140-hw1'), del('a2', path.join(dirty, 'node_modules'), 'hoohacks-2026')] });
  const client = fakeClient([bad(), bad(), bad()]);
  const engine = new Engine({ dataDir: tmp(), apiKey: '', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('Free up space');
  assert.strictEqual(client.requests.length, 3);
  assert.deepStrictEqual(plan.actions.map((a) => a.id), ['a1']);
  assert.match(plan.questions[0].text, /couldn't make every step safe after 3 tries/);
});

test('LLM-4 Claude output that is not valid JSON becomes a validator error, not a crash', async () => {
  const { root, done } = devFolder();
  const client = fakeClient(['not json at all', { summary: 's', questions: [], actions: [del('a1', path.join(done, 'node_modules'), 'cs3140-hw1')] }]);
  const engine = new Engine({ dataDir: tmp(), apiKey: '', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('Free up space');
  assert.deepStrictEqual(plan.attempts.map((a) => a.ok), [false, true]);
  assert.match(plan.attempts[0].errors[0], /JSON object/);
});

test('LLM-5 a refusal from the model is reported, not silently treated as an empty plan', async () => {
  const { root } = devFolder();
  const client = fakeClient([{ stop_reason: 'refusal' }]);
  const engine = new Engine({ dataDir: tmp(), apiKey: '', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await assert.rejects(engine.plan('Free up space'), /declined/);
});

test('LLM-6 only file names and metadata are sent to Claude, never file contents', async () => {
  const { root, done, engine } = devFolder();
  fs.writeFileSync(path.join(done, 'secret-notes.txt'), 'MY SSN IS 123-45-6789');
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const client = fakeClient([{ summary: 's', actions: [], questions: [] }]);
  await makePlan({ request: 'x', scan: engine.snapshot, dev: engine.dev, findings: [], profile: engine.profile, client });
  const body = sentUser(client.requests[0]);
  assert.match(body, /secret-notes\.txt/);
  assert.doesNotMatch(body, /123-45-6789/);
});

test('LLM-7 Claude is told each project\'s course, how long since it changed, and whether it has uncommitted work', async () => {
  const root = tmp();
  makeJsProject(root, 'cs3140-hw1');
  makeJsProject(root, 'hoohacks-2026', { dirty: true, ageDays: 3 });
  const engine = new Engine({ dataDir: tmp(), apiKey: '' });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const client = fakeClient([{ summary: 's', actions: [], questions: [] }]);
  await makePlan({ request: 'x', scan: engine.snapshot, dev: engine.dev, findings: [], profile: engine.profile, client });
  const sent = sentPart(client.requests[0]);
  const hw = sent.rebuildable_items.find((i) => i.project === 'cs3140-hw1');
  assert.strictEqual(hw.course, 'CS 3140');
  assert.ok(hw.last_changed_days >= 59, String(hw.last_changed_days));
  assert.strictEqual(hw.uncommitted, false);
  const hack = sent.projects.find((p) => p.name === 'hoohacks-2026');
  assert.strictEqual(hack.uncommitted, true);
});

test('LLM-ANSWER an answer is applied from if_chosen without asking Claude again, and still checked', async () => {
  const root = tmp();
  for (const n of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, n), n);
  const notes = path.join(root, 'Notes');
  const plan = {
    summary: 's',
    actions: [{ id: 'm1', op: 'mkdir', path: notes, dest: '', keep: '', reason: 'folder' }, { id: 'a1', op: 'move', path: path.join(root, 'a.txt'), dest: notes, keep: '', reason: 'note' }],
    questions: [{ text: 'Move b.txt too?', memo: 'b.txt', options: ['Yes', 'No'], if_chosen: [
      { option: 'Yes', actions: [{ id: 'b1', op: 'move', path: path.join(root, 'b.txt'), dest: notes, keep: '', reason: 'note' }] },
      { option: 'No', actions: [] },
    ] }],
  };
  const client = fakeClient([plan]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await engine.plan('organize');
  const next = await engine.answer('Move b.txt too?', 'Yes');
  assert.strictEqual(client.requests.length, 1, 'the answer must not call Claude again');
  assert.deepStrictEqual(next.actions.map((a) => a.id), ['m1', 'a1', 'b1']);
  assert.strictEqual(next.questions.length, 0);
  assert.ok(engine.profile.data.preferences.includes('b.txt: Yes'));
});

test('LLM-ANSWER-UNSAFE an if_chosen action that fails the checker falls back to asking Claude', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  const outside = path.join(tmp(), 'elsewhere');
  const plan = { summary: 's', actions: [], questions: [{ text: 'Move it?', memo: 'a.txt', options: ['Yes'], if_chosen: [
    { option: 'Yes', actions: [{ id: 'x1', op: 'move', path: path.join(root, 'a.txt'), dest: outside, keep: '', reason: 'away' }] },
  ] }] };
  const client = fakeClient([plan, { summary: 'redo', actions: [], questions: [] }]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await engine.plan('organize');
  const next = await engine.answer('Move it?', 'Yes');
  assert.strictEqual(client.requests.length, 2, 'an unsafe preset is never used; Claude plans again');
  assert.ok(!next.actions.some((a) => a.id === 'x1'));
});

test('LLM-NAMES a macOS screenshot name (narrow no-break space before PM) still matches when Claude writes a plain space', async () => {
  const root = tmp();
  const real = path.join(root, 'Screenshot 2026-10-09 at 7.54.49 PM.png');
  fs.writeFileSync(real, 'png');
  const notes = path.join(root, 'Screenshots');
  const typed = path.join(root, 'Screenshot 2026-10-09 at 7.54.49 PM.png');
  const client = fakeClient([{ summary: 's', questions: [], actions: [
    { id: 'm1', op: 'mkdir', path: notes, dest: '', keep: '', reason: 'folder' },
    { id: 'a1', op: 'move', path: typed, dest: notes, keep: '', reason: 'screenshot' },
  ] }]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('organize');
  assert.strictEqual(client.requests.length, 1, 'passes on the first try');
  assert.strictEqual(plan.actions.find((a) => a.id === 'a1').path, real);
  const run = engine.execute(plan.planId, plan.actions.map((a) => a.id));
  assert.ok(run.ok);
  assert.ok(fs.existsSync(path.join(notes, path.basename(real))));
});

test('PERF-2 the checker reuses scan hashes, but execute re-reads both files before trashing a duplicate', () => {
  const { validate } = require('../backend/validator');
  const { scan } = require('../backend/scanner');
  const { Profile } = require('../backend/profile');
  const root = tmp();
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(a, 'same bytes');
  fs.writeFileSync(b, 'same bytes');
  const profile = new Profile(path.join(tmp(), 'p.json'));
  profile.setZone(root, 'free');
  const snapshot = scan(root);
  // The kept copy changes after the scan, with the same size and modified time, so only a fresh read notices.
  const st = fs.statSync(a);
  fs.writeFileSync(a, 'diff bytes');
  fs.utimesSync(a, st.atime, st.mtime);
  const plan = { actions: [{ id: 't1', op: 'trash_duplicate', path: b, keep: a, dest: '', reason: 'dup' }] };
  assert.ok(validate(plan, { scan: snapshot, findings: [], profile }).ok, 'planning trusts the scan');
  assert.ok(!validate(plan, { scan: snapshot, findings: [], profile, freshHash: true }).ok, 'execute re-reads and refuses');
});

test('PERF-3 a second plan or answer within 5 minutes starts no Docker or xcrun process and reuses the cache list', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  const calls = { docker: 0, xcrun: 0 };
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(),
    dockerRun: () => { calls.docker++; throw new Error('no docker'); },
    xcodeRun: () => { calls.xcrun++; return ''; } });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const first = { ...calls };
  const caches = engine.caches;
  await engine.plan('organize');
  await engine.plan('organize again');
  assert.deepStrictEqual(calls, first, 'no new Docker or xcrun calls');
  assert.strictEqual(engine.caches, caches, 'package caches were not walked again');
  // After 5 minutes the inventory is refreshed.
  engine.inventoryAt -= 5 * 60 * 1000 + 1;
  await engine.plan('organize');
  assert.ok(calls.docker > first.docker, 'refreshed after 5 minutes');
});

test('PERF-4 ids and relative paths from Claude become absolute before checking; ".." is left for the checker to refuse', () => {
  const { expandRefs } = require('../backend/planner');
  const root = '/r';
  const scan = { root, files: [{ path: '/r/a.pdf' }, { path: '/r/b.pdf' }], dirs: [], duplicates: [] };
  const plan = { actions: [
    { id: '1', op: 'mkdir', path: 'School/CS2150', dest: '', keep: '' },
    { id: '2', op: 'move', path: 'f0', dest: 'School/CS2150', keep: '' },
    { id: '3', op: 'trash_duplicate', path: 'f1', dest: '', keep: 'f0' },
    { id: '4', op: 'move', path: 'f1', dest: '../outside', keep: '' },
    { id: '5', op: 'remove_docker', path: 'docker:build-cache', dest: '', keep: '' },
    { id: '6', op: 'delete_from_trash', path: '/Users/x/.Trash/old.mov', dest: '', keep: '' },
  ], questions: [{ text: 'q', options: ['Yes'], if_chosen: [{ option: 'Yes', actions: [{ id: '7', op: 'move', path: 'f1', dest: 'Old', keep: '' }] }] }] };
  expandRefs(plan, { scan });
  const [mk, mv, dup, out, dock, tr] = plan.actions;
  assert.strictEqual(mk.path, '/r/School/CS2150');
  assert.deepStrictEqual([mv.path, mv.dest], ['/r/a.pdf', '/r/School/CS2150']);
  assert.deepStrictEqual([dup.path, dup.keep], ['/r/b.pdf', '/r/a.pdf']);
  assert.strictEqual(out.dest, '../outside', 'left as written, so the checker rejects it');
  assert.strictEqual(dock.path, 'docker:build-cache');
  assert.strictEqual(tr.path, '/Users/x/.Trash/old.mov');
  assert.deepStrictEqual([plan.questions[0].if_chosen[0].actions[0].path, plan.questions[0].if_chosen[0].actions[0].dest], ['/r/b.pdf', '/r/Old']);
});

test('PERF-4 a duplicate group is never split across parts', () => {
  const { batches } = require('../backend/planner');
  const files = Array.from({ length: 10 }, (_, i) => ({ path: `/r/f${i}` }));
  const parts = batches(files, 4, [{ files: ['/r/f3', '/r/f4', '/r/f9'] }]);
  const partOf = (p) => parts.findIndex((b) => b.some((f) => f.path === p));
  assert.strictEqual(partOf('/r/f3'), partOf('/r/f9'));
  assert.strictEqual(partOf('/r/f4'), partOf('/r/f9'));
  assert.strictEqual(new Set(parts.flat().map((f) => f.path)).size, 10, 'every file once');
});

test('PERF-4 the cached prefix (system prompt and folder context) is byte-identical across parts, and part 1 goes first', async () => {
  const root = tmp();
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  const order = [];
  const client = { requests: [], beta: { messages: { create: async (req) => {
    client.requests.push(req);
    order.push('start');
    await new Promise((r) => setTimeout(r, 5));
    order.push('end');
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ summary: 's', actions: [], questions: [] }) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await engine.plan('organize');
  assert.ok(client.requests.length >= 3);
  const prefix = (r) => JSON.stringify([r.system, r.messages[0].content[0]]);
  assert.ok(client.requests.every((r) => prefix(r) === prefix(client.requests[0])));
  assert.ok(client.requests[0].system[0].cache_control && client.requests[0].messages[0].content[0].cache_control);
  assert.deepStrictEqual(order.slice(0, 2), ['start', 'end'], 'part 1 finishes before the others start');
});

test('PERF-5 one part timing out keeps the other parts, and the timed-out request is aborted', async () => {
  const { sentPart } = require('./stories/helpers');
  const root = tmp();
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  let call = 0;
  let hungSignal = null;
  const client = { beta: { messages: { create: async (req, options) => {
    call += 1;
    if (call === 2) {
      hungSignal = options.signal;
      return new Promise(() => {}); // never answers
    }
    const first = sentPart(req).files[0][1];
    const plan = { summary: 's', questions: [], actions: [{ id: 'a1', op: 'mkdir', path: `Part-${first}`, dest: '', keep: '', reason: 'folder' }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp(), planTimeoutMs: 200 });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('organize');
  assert.strictEqual(plan.actions.length, 2, 'the two parts that answered are kept');
  assert.ok(plan.questions.some((q) => /part 2/.test(q.text)), 'the lost part becomes a question');
  assert.ok(hungSignal && hungSignal.aborted, 'the timed-out request was aborted');
});

test('PERF-6 ClamAV runs once per scan over a file list, not once per file, and its hits become findings', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const files = Array.from({ length: 30 }, (_, i) => {
    const p = path.join(root, `doc${i}.txt`);
    fs.writeFileSync(p, `file ${i}`);
    const st = fs.statSync(p);
    return { path: p, size: st.size, modified: st.mtime.toISOString(), isBundle: false };
  });
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === '--version') {
      if (cmd === 'clamdscan') throw new Error('not installed');
      return 'ClamAV 1.4';
    }
    const list = args.find((a) => a.startsWith('--file-list=')).slice('--file-list='.length);
    assert.strictEqual(fs.readFileSync(list, 'utf8').trim().split('\n').length, 30);
    const err = new Error('found');
    err.status = 1;
    err.stdout = `${files[7].path}: Win.Test.Fake-1 FOUND\n`;
    throw err;
  };
  const res = scanFiles(files, { exec });
  const scans = calls.filter((c) => c[1] !== '--version');
  assert.strictEqual(scans.length, 1, 'one ClamAV run for 30 files');
  assert.strictEqual(scans[0][0], 'clamscan', 'falls back to clamscan when clamdscan is missing');
  assert.strictEqual(res.engine, 'ClamAV + built-in checks');
  assert.deepStrictEqual(res.findings.map((f) => path.basename(f.path)), ['doc7.txt']);
  assert.match(res.findings[0].evidence.join(' '), /ClamAV: Win\.Test\.Fake-1/);
});

// ---- Review follow-ups: tests that fail if a safety mechanism behind the speed work is removed ----

const stubPlans = (...plans) => ({ requests: [], beta: { messages: { create: async function (req) {
  this.requests = this.requests || [];
  const next = plans.shift() || { summary: 's', actions: [], questions: [] };
  if (next instanceof Error) throw next;
  return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(next) }] };
} } } });

test('REVIEW-6a execute() re-reads both files: a kept copy changed after the plan (same size and time) is refused', async () => {
  const root = tmp();
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(a, 'same bytes');
  fs.writeFileSync(b, 'same bytes');
  const client = stubPlans({ summary: 's', questions: [], actions: [{ id: 't1', op: 'trash_duplicate', path: b, keep: a, dest: '', reason: 'dup' }] });
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const plan = await engine.plan('remove duplicates');
  assert.deepStrictEqual(plan.actions.map((x) => x.id), ['t1']);
  const st = fs.statSync(a);
  fs.writeFileSync(a, 'diff bytes');
  fs.utimesSync(a, st.atime, st.mtime);
  const run = engine.execute(plan.planId, ['t1']);
  assert.strictEqual(run.ok, false, 'not duplicates any more');
  assert.ok(fs.existsSync(b), 'nothing was trashed');
});

test('REVIEW-6b a folder that becomes a git project after the plan is NEVER at execute', async () => {
  const { git } = require('./stories/helpers');
  const root = tmp();
  const proj = path.join(root, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'notes.txt'), 'n');
  const client = stubPlans({ summary: 's', questions: [], actions: [
    { id: 'm1', op: 'mkdir', path: 'Notes', dest: '', keep: '', reason: 'folder' },
    { id: 'a1', op: 'move', path: path.join(proj, 'notes.txt'), dest: 'Notes', keep: '', reason: 'note' },
  ] });
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const plan = await engine.plan('organize');
  assert.ok(plan.actions.some((x) => x.id === 'a1'), 'planned while proj was a plain folder');
  git(proj, 'init');
  const run = engine.execute(plan.planId, plan.actions.map((x) => x.id));
  assert.strictEqual(run.ok, false);
  assert.ok(fs.existsSync(path.join(proj, 'notes.txt')), 'nothing moved out of the new project');
});

test('REVIEW-5 a dotfiles git repo in ~ never makes the rest of ~ a code project, even after ~ itself was checked', () => {
  const { Profile } = require('../backend/profile');
  const home = os.homedir(); // the throwaway home from test/setup.js
  fs.mkdirSync(path.join(home, '.git'), { recursive: true });
  try {
    const profile = new Profile(path.join(tmp(), 'p.json'));
    profile.setZone(path.join(home, 'Downloads'), 'free');
    profile.zoneFor(home); // caches the answer for ~ itself
    assert.strictEqual(profile.zoneFor(path.join(home, 'Downloads', 'stuff', 'a.pdf')), 'free');
  } finally {
    fs.rmSync(path.join(home, '.git'), { recursive: true, force: true });
  }
});

test('REVIEW-1 a ClamAV run that errors on one file still reports the others, and is not remembered as clean', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const files = ['ok.txt', 'evil.txt', 'gone.txt'].map((n) => {
    const p = path.join(root, n);
    fs.writeFileSync(p, n);
    const st = fs.statSync(p);
    return { path: p, size: st.size, modified: st.mtime.toISOString(), isBundle: false };
  });
  let runs = 0;
  const exec = (cmd, args) => {
    if (args[0] === '--version') {
      if (cmd === 'clamdscan') throw new Error('missing');
      return 'ClamAV';
    }
    runs += 1;
    const err = new Error('errors');
    err.status = 2;
    err.stdout = `${files[1].path}: Win.Trojan.Fake-1 FOUND\n`;
    throw err;
  };
  const first = scanFiles(files, { exec });
  assert.deepStrictEqual(first.findings.map((f) => path.basename(f.path)), ['evil.txt']);
  assert.match(first.engine, /could not be read/);
  scanFiles(files, { exec });
  assert.strictEqual(runs, 2, 'files from a failed run are scanned again next time');
});

test('REVIEW-2 a file name with a newline is scanned on its own, not split across the list file', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const names = ['plain.pdf', 'invoice.pdf\n.exe'];
  const files = names.map((n) => {
    const p = path.join(root, n);
    fs.writeFileSync(p, 'x');
    const st = fs.statSync(p);
    return { path: p, size: st.size, modified: st.mtime.toISOString(), isBundle: false };
  });
  const calls = [];
  const exec = (cmd, args) => {
    if (args[0] === '--version') {
      if (cmd === 'clamdscan') throw new Error('missing');
      return 'ClamAV';
    }
    calls.push(args);
    const list = args.find((a) => a.startsWith('--file-list='));
    if (list) assert.deepStrictEqual(fs.readFileSync(list.slice(12), 'utf8').trim().split('\n'), [files[0].path]);
    return '';
  };
  const res = scanFiles(files, { exec });
  assert.strictEqual(calls.length, 2);
  assert.ok(calls.some((a) => a.at(-1) === files[1].path), 'the odd name went as its own argument');
  assert.strictEqual(res.engine, 'ClamAV + built-in checks');
});

test('REVIEW-3 if Claude can\'t be reached for part 1 of a big folder, the real error shows and no other part starts', async () => {
  const root = tmp();
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  let calls = 0;
  const client = { beta: { messages: { create: async () => {
    calls += 1;
    throw Object.assign(new Error('invalid x-api-key'), { status: 401 });
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await assert.rejects(engine.plan('organize'), /didn't accept the API key/);
  assert.strictEqual(calls, 1);
});

test('REVIEW-9 a folder named like a file id stays a folder name', () => {
  const { expandRefs } = require('../backend/planner');
  const scan = { root: '/r', files: [{ path: '/r/a.pdf' }], dirs: [], duplicates: [] };
  const plan = { actions: [
    { id: '1', op: 'mkdir', path: 'f0', dest: '', keep: '' },
    { id: '2', op: 'move', path: 'f0', dest: 'f0', keep: '' },
  ], questions: [] };
  expandRefs(plan, { scan });
  assert.strictEqual(plan.actions[0].path, '/r/f0');
  assert.deepStrictEqual([plan.actions[1].path, plan.actions[1].dest], ['/r/a.pdf', '/r/f0']);
});

test('REVIEW-6c a small duplicate\'s hash (head hash reused) equals the full-file hash', () => {
  const { scan, hashFile } = require('../backend/scanner');
  const root = tmp();
  const body = 'z'.repeat(65536); // exactly 64 KB: the head hash is the whole file
  fs.writeFileSync(path.join(root, 'a.bin'), body);
  fs.writeFileSync(path.join(root, 'b.bin'), body);
  const s = scan(root);
  assert.strictEqual(s.duplicates.length, 1);
  assert.strictEqual(s.duplicates[0].sha256, hashFile(path.join(root, 'a.bin')));
});

test('REVIEW-6d plan() reuses a scan from under 30 s ago only while the folder is unchanged; naming Xcode asks Xcode again', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  let xcrun = 0;
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(), dockerRun: () => { throw new Error('no docker'); }, xcodeRun: () => { xcrun += 1; return ''; } });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const scanned = engine.snapshot;
  await engine.plan('organize');
  assert.strictEqual(engine.snapshot, scanned, 'reused');
  fs.writeFileSync(path.join(root, 'new.txt'), 'n');
  fs.utimesSync(root, new Date(), new Date(Date.now() + 2000));
  await engine.plan('organize');
  assert.notStrictEqual(engine.snapshot, scanned, 'rescanned after the folder changed');
  assert.ok(engine.snapshot.files.some((f) => f.name === 'new.txt'));
  const before = xcrun;
  await engine.plan('clean up Xcode');
  assert.ok(xcrun > before, 'a request naming Xcode looks it up again');
});

// Fake clamdscan/clamscan as real shell scripts, run through the real execFileSync (so output is a Buffer,
// exactly as with ClamAV itself). Each script's body is given per test.
function fakeClam(scripts) {
  const { execFileSync } = require('child_process');
  const bin = tmp();
  for (const [name, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const ran = [];
  const exec = (cmd, args, opts) => {
    if (!scripts[cmd]) throw Object.assign(new Error('not installed'), { status: 127 });
    if (args[0] !== '--version') ran.push(cmd);
    return execFileSync(path.join(bin, cmd), args, opts);
  };
  return { exec, ran };
}
const fileInfo = (p) => {
  const st = fs.statSync(p);
  return { path: p, size: st.size, modified: st.mtime.toISOString(), isBundle: false };
};

test('REVIEW-N1 clamdscan with no daemon (exit 2, nothing on stdout) falls back to clamscan, which finds the hit', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const evil = path.join(root, 'evil.txt');
  fs.writeFileSync(evil, 'x');
  const { exec, ran } = fakeClam({
    clamdscan: '[ "$1" = "--version" ] && exit 0\necho "ERROR: Could not connect to clamd" >&2\nexit 2',
    clamscan: `[ "$1" = "--version" ] && exit 0\necho "${evil}: Win.Test.Fake-1 FOUND"\nexit 1`,
  });
  const res = scanFiles([fileInfo(evil)], { exec });
  assert.deepStrictEqual(ran, ['clamdscan', 'clamscan']);
  assert.strictEqual(res.findings.length, 1);
  assert.strictEqual(res.engine, 'ClamAV + built-in checks');
});

test('REVIEW-N2 a hit on a file whose name contains a newline is reported (the output line is split, the hit is not lost)', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const odd = path.join(root, 'invoice.pdf\nx.bin');
  fs.writeFileSync(odd, 'x');
  const { exec } = fakeClam({
    clamscan: '[ "$1" = "--version" ] && exit 0\nfor last; do :; done\nprintf "%s: Win.Test.Fake-1 FOUND\\n" "$last"\nexit 1',
  });
  const res = scanFiles([fileInfo(odd)], { exec });
  assert.strictEqual(res.findings.length, 1, 'the infected odd-named file is reported');
  assert.match(res.findings[0].evidence.join(' '), /Win\.Test\.Fake-1/);
});

test('REVIEW-N3 after a run where ClamAV names one unreadable file, only that file is scanned again next time', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const files = ['a.txt', 'b.txt', 'locked.txt'].map((n) => {
    const p = path.join(root, n);
    fs.writeFileSync(p, n);
    return fileInfo(p);
  });
  const locked = files[2].path;
  const { exec } = fakeClam({
    clamscan: `[ "$1" = "--version" ] && exit 0\nfor a; do case "$a" in --file-list=*) cp "\${a#--file-list=}" "${root}/last-list";; esac; done\necho "${locked}: Access denied. ERROR"\nexit 2`,
  });
  const first = scanFiles(files, { exec });
  assert.match(first.engine, /could not be read/);
  scanFiles(files, { exec });
  assert.deepStrictEqual(fs.readFileSync(path.join(root, 'last-list'), 'utf8').trim().split('\n'), [locked]);
});

test('REVIEW-F1 a broken ClamAV caches nothing as checked, even with an odd-named file; once fixed, every file is scanned', () => {
  const { scanFiles } = require('../backend/malware');
  const root = tmp();
  const evil = path.join(root, 'evil.txt');
  fs.writeFileSync(evil, 'x');
  const odd = path.join(root, 'odd\nname.txt');
  fs.writeFileSync(odd, 'y');
  const files = [fileInfo(evil), fileInfo(odd)];
  const broken = fakeClam({ clamscan: '[ "$1" = "--version" ] && exit 0\necho "LibClamAV Error: no signatures" >&2\nexit 2' });
  const first = scanFiles(files, { exec: broken.exec });
  assert.strictEqual(first.findings.length, 0);
  assert.match(first.engine, /could not be read/);
  const fixed = fakeClam({ clamscan: `[ "$1" = "--version" ] && exit 0\ncase "$*" in *--file-list=*) echo "${evil}: Win.Test.Fake-1 FOUND"; exit 1;; esac\nexit 0` });
  const second = scanFiles(files, { exec: fixed.exec });
  assert.deepStrictEqual(second.findings.map((f) => path.basename(f.path)), ['evil.txt'], 'evil.txt was scanned again and found');
});

// ---- Efficiency round 2: grouped moves, early start, stop at the 500-step cap ----

test('EFF-1 grouped moves become one ordinary move per file before checking, and run like any plan', async () => {
  const root = tmp();
  for (const n of ['a.png', 'b.png', 'c.pdf']) fs.writeFileSync(path.join(root, n), n);
  const client = { beta: { messages: { create: async (req) => {
    const rows = sentPart(req).files;
    const id = (name) => rows.find((r) => r[1] === name)[0];
    const plan = { summary: 's', questions: [], actions: [{ id: 'm1', op: 'mkdir', path: 'Images', dest: '', keep: '', reason: 'folder' }],
      moves: [{ files: [id('a.png'), id('b.png')], dest: 'Images', reason: 'pictures' }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const plan = await engine.plan('organize');
  const moves = plan.actions.filter((a) => a.op === 'move');
  assert.deepStrictEqual(moves.map((a) => [path.basename(a.path), a.dest, a.reason]), [['a.png', path.join(root, 'Images'), 'pictures'], ['b.png', path.join(root, 'Images'), 'pictures']]);
  assert.ok(moves.every((a) => /^mv-f\d+$/.test(a.id)), 'ids name the file');
  const run = engine.execute(plan.planId, plan.actions.map((a) => a.id));
  assert.ok(run.ok);
  assert.ok(fs.existsSync(path.join(root, 'Images', 'a.png')) && fs.existsSync(path.join(root, 'c.pdf')));
});

test('EFF-1 a grouped move to an unsafe destination is still refused by the checker', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.png'), 'a');
  const plan = { summary: 's', questions: [], actions: [], moves: [{ files: ['f0'], dest: '../outside', reason: 'away' }] };
  const client = fakeClient([plan, plan, plan]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const res = await engine.plan('organize');
  assert.strictEqual(res.actions.length, 0);
  assert.match(res.attempts[0].errors.join(' '), /\.\./);
  assert.ok(fs.existsSync(path.join(root, 'a.png')));
});

test('EFF-1 grouped moves inside an answer option are applied instantly too', async () => {
  const root = tmp();
  for (const n of ['a.pdf', 'b.pdf']) fs.writeFileSync(path.join(root, n), n);
  const plan = { summary: 's', moves: [], actions: [{ id: 'm1', op: 'mkdir', path: 'Old', dest: '', keep: '', reason: 'folder' }],
    questions: [{ text: 'Move both?', memo: 'pdfs', options: ['Yes', 'No'], if_chosen: [{ option: 'Yes', actions: [], moves: [{ files: ['f0', 'f1'], dest: 'Old', reason: 'old' }] }, { option: 'No', actions: [], moves: [] }] }] };
  const client = fakeClient([plan]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  await engine.plan('organize');
  const next = await engine.answer('Move both?', 'Yes');
  assert.strictEqual(client.requests.length, 1, 'no second call');
  assert.strictEqual(next.actions.filter((a) => a.op === 'move').length, 2);
});

test('EFF-3 the other parts start once part 1 starts answering, not after it finishes', async () => {
  const { EventEmitter } = require('events');
  const root = tmp();
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  const log = [];
  let n = 0;
  const empty = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ summary: 's', actions: [], moves: [], questions: [] }) }] };
  const client = { beta: { messages: { stream: () => {
    const me = ++n;
    const s = new EventEmitter();
    log.push(`start ${me}`);
    setTimeout(() => s.emit('streamEvent', { type: 'message_start' }), 5);
    s.finalMessage = () => new Promise((r) => setTimeout(() => { log.push(`end ${me}`); r(empty); }, me === 1 ? 80 : 5));
    return s;
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  await engine.plan('organize');
  assert.strictEqual(log[0], 'start 1');
  assert.ok(log.indexOf('start 2') < log.indexOf('end 1'), log.join(', '));
});

test('EFF-4 parts past the 500-step cap (beyond those already running) are not sent to Claude, and the plan says to ask again', async () => {
  const root = tmp();
  for (let i = 0; i < 4100; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  let calls = 0;
  const client = { beta: { messages: { create: async (req) => {
    calls += 1;
    const ids = sentPart(req).files.map((r) => r[0]);
    const plan = { summary: 's', questions: [], actions: [{ id: 'm1', op: 'mkdir', path: `P${calls}`, dest: '', keep: '', reason: 'folder' }], moves: [{ files: ids, dest: `P${calls}`, reason: 'sort' }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp(), maxParallelParts: 8 });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('organize');
  assert.ok(calls < 10, `${calls} of 10 parts were sent`);
  assert.strictEqual(plan.actions.length, 500);
  assert.ok(plan.questions.some((q) => /ask again for the rest/.test(q.text)));
});

test('REVIEW-R2-1 grouped moves that ungroup to more than 500 steps keep the first 500 instead of failing the whole plan', async () => {
  const root = tmp();
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(3, '0')}.txt`), `x${i}`);
  let calls = 0;
  const client = { beta: { messages: { create: async (req) => {
    calls += 1;
    const ids = sentPart(req).files.map((r) => r[0]);
    const folders = Array.from({ length: 150 }, (_, k) => `F${k}`);
    const plan = { summary: 's', questions: [],
      actions: folders.map((f, k) => ({ id: `d${k}`, op: 'mkdir', path: f, dest: '', keep: '', reason: 'folder' })),
      moves: folders.map((f, k) => ({ files: ids.filter((_, j) => j % 150 === k), dest: f, reason: 'sort' })) };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('sort into 150 folders');
  assert.strictEqual(calls, 1, 'passes on the first try');
  // The first 500 steps, minus new folders whose files were all cut (they'd be created empty).
  assert.ok(plan.actions.length <= 500 && plan.actions.length > 400, String(plan.actions.length));
  const fed = new Set(plan.actions.filter((a) => a.op === 'move').map((a) => a.dest));
  assert.ok(plan.actions.filter((a) => a.op === 'mkdir').every((a) => fed.has(a.path)), 'no folder is left without files');
  assert.ok(plan.questions.some((q) => /ask again for the rest/.test(q.text)));
  assert.ok(!plan.questions.some((q) => /couldn't make a safe plan/.test(q.text)));
});

test('REVIEW-R2-2 an answer that moves a file the plan already moves replaces that move, and runs as chosen', async () => {
  const root = tmp();
  for (const n of ['resume-2023.pdf', 'resume-2026.pdf']) fs.writeFileSync(path.join(root, n), n);
  const plan = { summary: 's',
    actions: [{ id: 'a1', op: 'mkdir', path: 'Resumes', dest: '', keep: '', reason: 'folder' }],
    moves: [{ files: ['f0', 'f1'], dest: 'Resumes', reason: 'resumes' }],
    questions: [{ text: 'Archive the 2023 resume instead?', memo: 'old resume', options: ['Yes, archive it', 'No'], if_chosen: [
      { option: 'Yes, archive it', actions: [{ id: 'q1', op: 'mkdir', path: 'Archive', dest: '', keep: '', reason: 'folder' }], moves: [{ files: ['f0'], dest: 'Archive', reason: 'old' }] },
      { option: 'No', actions: [], moves: [] }] }] };
  const client = fakeClient([plan]);
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const first = await engine.plan('organize');
  const old = first.actions.find((a) => a.op === 'move' && a.path.endsWith('resume-2023.pdf')).path;
  const next = await engine.answer('Archive the 2023 resume instead?', 'Yes, archive it');
  assert.strictEqual(client.requests.length, 1);
  const movesOfOld = next.actions.filter((a) => a.op === 'move' && a.path === old);
  assert.deepStrictEqual(movesOfOld.map((a) => path.basename(a.dest)), ['Archive'], 'one move, to Archive');
  assert.doesNotMatch(next.summary, /Added 1 step/);
  const run = engine.execute(next.planId, next.actions.map((a) => a.id));
  assert.ok(run.ok);
  assert.ok(fs.existsSync(path.join(root, 'Archive', 'resume-2023.pdf')));
  assert.ok(fs.existsSync(path.join(root, 'Resumes', 'resume-2026.pdf')));
});

test('REVIEW-R2-nit cutting at 500 steps, or an answer moving files elsewhere, leaves no empty new folder; a folder asked for on its own stays', async () => {
  const root = tmp();
  for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(3, '0')}.txt`), `x${i}`);
  const client = { beta: { messages: { create: async (req) => {
    const ids = sentPart(req).files.map((r) => r[0]);
    const folders = Array.from({ length: 150 }, (_, k) => `F${k}`);
    const plan = { summary: 's', questions: [],
      actions: [...folders.map((f, k) => ({ id: `d${k}`, op: 'mkdir', path: f, dest: '', keep: '', reason: 'folder' })), { id: 'e', op: 'mkdir', path: 'Empty On Purpose', dest: '', keep: '', reason: 'asked for' }],
      moves: folders.map((f, k) => ({ files: ids.filter((_, j) => j % 150 === k), dest: f, reason: 'sort' })) };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('sort');
  const run = engine.execute(plan.planId, plan.actions.map((a) => a.id));
  assert.ok(run.ok);
  const made = fs.readdirSync(root).filter((n) => fs.statSync(path.join(root, n)).isDirectory());
  const empty = made.filter((n) => fs.readdirSync(path.join(root, n)).length === 0);
  assert.deepStrictEqual(empty, ['Empty On Purpose']);
});

test('DOCKER docker without buildx (builder du fails) still opens the folder, and offers images but no build cache', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  const dockerRun = (cmd, args) => {
    const a = args.join(' ');
    if (a.startsWith('info')) return '{}';
    if (a.startsWith('image ls')) return '{"ID":"img2","Repository":"node","Tag":"18","Size":"1.1GB"}';
    if (a.startsWith('ps')) return '';
    if (a.startsWith('builder du')) throw Object.assign(new Error('docker: unknown command: docker builder du'), { status: 1 });
    return '';
  };
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(), dockerRun, xcodeRun: () => '' });
  engine.profile.setZone(root, 'free');
  assert.doesNotThrow(() => engine.openFolder(root));
  assert.deepStrictEqual(engine.docker.map((d) => d.type), ['docker-image']);
});

test('DOCKER if containers can\'t be listed, no image is offered (any might be in use)', () => {
  const { dockerItems } = require('../backend/ecosystems/docker');
  const run = (cmd, args) => {
    const a = args.join(' ');
    if (a.startsWith('info')) return '{}';
    if (a.startsWith('image ls')) return '{"ID":"img2","Repository":"node","Tag":"18","Size":"1.1GB"}';
    if (a.startsWith('ps')) throw new Error('permission denied');
    return '';
  };
  assert.deepStrictEqual(dockerItems({ run }).items, []);
});

test('QUESTIONS the same question from several parts (same memo and options) becomes one, and answering it applies every part', async () => {
  const root = tmp();
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(root, `n${String(i).padStart(4, '0')}.txt`), `x${i}`);
  let calls = 0;
  const client = { beta: { messages: { create: async (req) => {
    calls += 1;
    const first = sentPart(req).files[0][0];
    const plan = { summary: 's', actions: [], moves: [], questions: [{ text: `Remove duplicates in part ${calls}?`, memo: 'Duplicates', options: ['Remove the extra copies', 'Leave them alone'],
      if_chosen: [{ option: 'Remove the extra copies', actions: [{ id: 'k1', op: 'mkdir', path: `Done-${first}`, dest: '', keep: '', reason: 'r' }], moves: [] }, { option: 'Leave them alone', actions: [], moves: [] }] }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('organize');
  assert.strictEqual(calls, 3);
  const dup = plan.questions.filter((q) => q.memo === 'Duplicates');
  assert.strictEqual(dup.length, 1, 'one question, not one per part');
  const next = await engine.answer(dup[0].text, 'Remove the extra copies');
  assert.strictEqual(calls, 3, 'no new call');
  assert.strictEqual(next.actions.filter((a) => a.op === 'mkdir').length, 3, 'every part\'s choice applied');
});

test('QUESTIONS failed parts are reported in one line, not one bubble each', () => {
  const { mergeBatchPlans } = require('../backend/planner');
  const merged = mergeBatchPlans([{ ok: true, actions: [], questions: [] }, { ok: false, actions: [] }, { ok: false, actions: [] }]);
  assert.deepStrictEqual(merged.questions.map((q) => q.text), ["I couldn't make a safe plan for parts 2, 3 of this folder, so I left them out. The rest is ready."]);
});

test('REVIEW-R3-1 a merged answer whose parts each create the same folder applies instantly, once, and the files land there', async () => {
  const root = tmp();
  for (let i = 0; i < 900; i++) fs.writeFileSync(path.join(root, `d${String(i).padStart(3, '0')}.txt`), `x${i}`);
  let calls = 0;
  const client = { beta: { messages: { create: async (req) => {
    calls += 1;
    const first = sentPart(req).files[0][0];
    const plan = { summary: 's', actions: [], moves: [], questions: [{ text: `Archive old draft ${first}?`, memo: 'Old drafts', options: ['Archive them', 'Leave them'],
      if_chosen: [{ option: 'Archive them', actions: [{ id: 'q1', op: 'mkdir', path: 'Archive', dest: '', keep: '', reason: 'r' }], moves: [{ files: [first], dest: 'Archive', reason: 'old' }] }, { option: 'Leave them', actions: [], moves: [] }] }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: 'test', llmClient: client, home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('organize');
  const q = plan.questions.filter((x) => x.memo === 'Old drafts');
  assert.strictEqual(q.length, 1);
  assert.match(q[0].text, /also covers the same question in 2 other parts/);
  const next = await engine.answer(q[0].text, 'Archive them');
  assert.strictEqual(calls, 3, 'answered without asking Claude again');
  assert.strictEqual(next.actions.filter((a) => a.op === 'mkdir').length, 1);
  const run = engine.execute(next.planId, next.actions.map((a) => a.id));
  assert.ok(run.ok);
  assert.strictEqual(fs.readdirSync(path.join(root, 'Archive')).length, 3);
});

test('REVIEW-R3-3 a duplicate inside a project folder starts unchecked; one in a plain folder does not', () => {
  const { validate } = require('../backend/validator');
  const { scan } = require('../backend/scanner');
  const { Profile } = require('../backend/profile');
  const root = tmp();
  const proj = path.join(root, 'tool');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'Makefile'), 'all:');
  for (const p of [path.join(proj, 'config.json'), path.join(proj, 'config copy.json'), path.join(root, 'a.txt'), path.join(root, 'a copy.txt')]) fs.writeFileSync(p, p.includes('config') ? '{}' : 'same');
  const profile = new Profile(path.join(tmp(), 'p.json'));
  profile.setZone(root, 'free');
  const plan = { actions: [
    { id: 'p', op: 'trash_duplicate', path: path.join(proj, 'config copy.json'), keep: path.join(proj, 'config.json'), dest: '', reason: 'dup' },
    { id: 'q', op: 'trash_duplicate', path: path.join(root, 'a copy.txt'), keep: path.join(root, 'a.txt'), dest: '', reason: 'dup' },
  ] };
  const check = validate(plan, { scan: scan(root), findings: [], profile });
  assert.ok(check.ok);
  assert.deepStrictEqual(check.needsApproval, ['p']);
});
