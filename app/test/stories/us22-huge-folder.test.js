// US-22 (#23) · One request for a huge folder (Should).
const test = require('node:test');
const assert = require('node:assert');

test('US-22 2,800 files are planned in batches of 400 or fewer and shown as one plan', async () => {
  const { batches } = require('../../backend/planner');
  const files = Array.from({ length: 2800 }, (_, i) => ({ path: `/d/f${i}.pdf` }));
  const b = batches(files, 400);
  assert.strictEqual(b.length, 7);
  assert.ok(b.every((x) => x.length <= 400));
});

test('US-22 a batch that still fails after 3 tries does not hide the other batches', async () => {
  const { mergeBatchPlans } = require('../../backend/planner');
  const merged = mergeBatchPlans([{ ok: true, actions: [{ id: '1' }] }, { ok: false, actions: [], error: 'x' }, { ok: true, actions: [{ id: '2' }] }]);
  assert.strictEqual(merged.actions.length, 2);
  assert.strictEqual(merged.questions.length, 1);
});

test('US-22 with Claude, a 1,300-file folder is sent in batches of 400 or fewer (the first starts alone, the rest once it answers), that together cover every file, and comes back as one plan', async () => {
  const path = require('path');
  const { tmp, write, sentPart } = require('./helpers');
  const { Engine } = require('../../backend/engine');
  const root = tmp();
  for (let i = 0; i < 1300; i++) write(path.join(root, `f${String(i).padStart(3, '0')}.pdf`), `file ${i}`);
  const seen = [];
  const client = { beta: { messages: { create: async (req) => {
    // Files are rows [id, relative path, bytes, date, duplicate group].
    const snapshot = sentPart(req);
    seen.push(snapshot.files.map((f) => f[1]));
    const first = snapshot.files[0][1];
    const plan = { summary: 's', questions: [], actions: [{ id: 'a1', op: 'mkdir', path: path.join(root, `Batch-${path.basename(first, '.pdf')}`), dest: '', keep: '', reason: 'a folder' }] };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] };
  } } } };
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(), llmClient: client });
  engine.profile.setZone(root, 'free');
  engine.scanFolder(root);
  const plan = await engine.plan('Organize everything');
  assert.strictEqual(seen.length, 4);
  assert.ok(seen.every((b) => b.length <= 400));
  assert.strictEqual(new Set(seen.flat()).size, 1300);
  assert.strictEqual(plan.actions.length, 4, 'one plan with each batch\'s action');
  assert.strictEqual(new Set(plan.actions.map((a) => a.id)).size, 4, 'action ids are unique across batches');
});
