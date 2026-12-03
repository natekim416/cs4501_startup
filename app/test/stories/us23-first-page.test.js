// US-23 (#24) · Sort by the first page (opt-in, Could).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmp, write, makePdf, sentUser } = require('./helpers');

const onMac = { skip: process.platform !== 'darwin' && 'reads PDFs with macOS PDFKit' };
const moveOf = (plan, name) => plan.actions.find((a) => a.op === 'move' && path.basename(a.path) === name);

test('US-23 without opting in, only file names are used', () => {
  const { courseFor } = require('../../backend/first-page');
  assert.strictEqual(courseFor({ name: 'Lecture 7.pdf', firstPage: 'CS 2150 Program and Data Representation' }, { optIn: false }), null);
});

test('US-23 when opted in, the first page finds the course code and the reason says so', () => {
  const { courseFor } = require('../../backend/first-page');
  const r = courseFor({ name: 'Lecture 7.pdf', firstPage: 'CS 2150 Program and Data Representation' }, { optIn: true });
  assert.strictEqual(r.course, 'CS2150');
  assert.match(r.reason, /course code on page 1: CS 2150/);
});

test('US-23 no course code found means Unsorted or a question', () => {
  const { courseFor } = require('../../backend/first-page');
  assert.strictEqual(courseFor({ name: 'scan.pdf', firstPage: 'hello' }, { optIn: true }).course, 'Unsorted');
});

test('US-23 a term or date on page 1 ("Fall 2025", "May 2026") is not a course code', () => {
  const { courseFor } = require('../../backend/first-page');
  assert.strictEqual(courseFor({ name: 'Lecture 7.pdf', firstPage: 'Fall 2025\nCS 2150 Program and Data Representation' }, { optIn: true }).course, 'CS2150');
  assert.strictEqual(courseFor({ name: 'Syllabus.pdf', firstPage: 'Updated May 2026' }, { optIn: true }).course, 'Unsorted');
});

test('US-23 only the first page of a real PDF is read', onMac, () => {
  const { readFirstPages } = require('../../backend/first-page');
  const pdf = makePdf(path.join(tmp(), `Lecture 7 (it's "fine").pdf`), [['CS 2150 Program and Data Representation', 'Lecture 7'], ['CS 4774 Machine Learning']]);
  const [text] = readFirstPages([pdf]);
  assert.match(text, /CS 2150/);
  assert.doesNotMatch(text, /CS 4774/, 'page 2 was read');
});

test('US-23 a broken or missing PDF reads as no text, and the others still read', onMac, () => {
  const { readFirstPages } = require('../../backend/first-page');
  const root = tmp();
  const broken = write(path.join(root, 'broken.pdf'), 'not really a pdf');
  const good = makePdf(path.join(root, 'good.pdf'), ['APMA 3080 Linear Algebra']);
  const texts = readFirstPages([broken, path.join(root, 'missing.pdf'), good]);
  assert.deepStrictEqual(texts.slice(0, 2), ['', '']);
  assert.match(texts[2], /APMA 3080/);
});

test('US-23 the opt-in is per folder, needs a full path, and never covers a NEVER zone', () => {
  const { Profile } = require('../../backend/profile');
  const file = path.join(tmp(), 'profile.json');
  const profile = new Profile(file);
  const downloads = tmp();
  const other = tmp();
  assert.strictEqual(profile.readsFirstPage(path.join(downloads, 'a.pdf')), false, 'off until the student opts in');
  profile.setFirstPage(downloads, true);
  assert.strictEqual(profile.readsFirstPage(path.join(downloads, 'a.pdf')), true);
  assert.strictEqual(profile.readsFirstPage(path.join(other, 'a.pdf')), false);
  assert.strictEqual(new Profile(file).readsFirstPage(path.join(downloads, 'a.pdf')), true, 'saved');
  profile.setFirstPage(downloads, false);
  assert.strictEqual(profile.readsFirstPage(path.join(downloads, 'a.pdf')), false);
  assert.throws(() => profile.setFirstPage('Downloads', true), /full path/);
  profile.setZone(other, 'never');
  assert.throws(() => profile.setFirstPage(other, true), /NEVER/);
});

// A school folder with one lecture PDF whose name says nothing, one already named by class, and a non-PDF.
function schoolFolder() {
  const root = tmp();
  write(path.join(root, 'Lecture 7.pdf'), 'pdf');
  write(path.join(root, 'CS3140 hw2.pdf'), 'pdf');
  write(path.join(root, 'notes.txt'), 'CS 4414 notes');
  return root;
}

function engineFor(root, pages = {}) {
  const { Engine } = require('../../backend/engine');
  const read = [];
  const readPdfPages = (paths) => {
    read.push(...paths);
    return paths.map((p) => pages[path.basename(p)] || '');
  };
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(), readPdfPages });
  engine.profile.setZone(root, 'free');
  return { engine, read };
}

test('US-23 without opting in, no PDF is opened and a lecture with a useless name is not sorted by class', async () => {
  const root = schoolFolder();
  const { engine, read } = engineFor(root, { 'Lecture 7.pdf': 'CS 2150 Program and Data Representation' });
  engine.openFolder(root);
  const plan = await engine.plan('Sort my school files by class');
  assert.deepStrictEqual(read, []);
  const move = moveOf(plan, 'Lecture 7.pdf');
  assert.ok(!move || !/CS2150/.test(move.dest), 'sorted by a page it was not allowed to read');
});

test('US-23 when opted in, "Lecture 7.pdf" goes to its class and the reason says what page 1 showed', async () => {
  const root = schoolFolder();
  const { engine, read } = engineFor(root, { 'Lecture 7.pdf': 'CS 2150 Program and Data Representation' });
  engine.setFirstPage(root, true);
  const info = engine.openFolder(root);
  assert.strictEqual(info.firstPagesRead, 1);
  const plan = await engine.plan('Sort my school files by class');
  assert.deepStrictEqual(read.map((p) => path.basename(p)), ['Lecture 7.pdf'], 'only PDFs without a course in the name are read, once');
  const move = moveOf(plan, 'Lecture 7.pdf');
  assert.strictEqual(move.dest, path.join(root, 'School', 'CS2150'));
  assert.match(move.reason, /course code on page 1: CS 2150/);
  assert.strictEqual(moveOf(plan, 'CS3140 hw2.pdf').dest, path.join(root, 'School', 'CS3140'));
});

test('US-23 when opted in and page 1 has no course code, the PDF goes to School/Unsorted', async () => {
  const root = schoolFolder();
  const { engine } = engineFor(root, { 'Lecture 7.pdf': 'Welcome back! Slides start on the next page.' });
  engine.setFirstPage(root, true);
  engine.openFolder(root);
  const plan = await engine.plan('Sort my school files by class');
  const move = moveOf(plan, 'Lecture 7.pdf');
  assert.strictEqual(move.dest, path.join(root, 'School', 'Unsorted'));
  assert.match(move.reason, /no course code on page 1/);
});

test('US-23 opting in for one folder never opens PDFs in another', async () => {
  const downloads = schoolFolder();
  const desktop = schoolFolder();
  const { engine, read } = engineFor(desktop, { 'Lecture 7.pdf': 'CS 2150' });
  engine.setFirstPage(downloads, true);
  engine.openFolder(desktop);
  await engine.plan('Sort my school files by class');
  assert.deepStrictEqual(read, []);
});

test('US-23 turning it on says once what is read, and turning it off is quiet', () => {
  const root = tmp();
  const { engine } = engineFor(root);
  assert.match(engine.setFirstPage(root, true).notice, /only page 1/i);
  assert.strictEqual(engine.setFirstPage(root, false).notice, null);
  assert.strictEqual(engine.setFirstPage(root, true).notice, null, 'the notice is shown once');
});

test('US-23 Claude gets the course code from page 1, never the page text, and only after opting in', async () => {
  const { Engine } = require('../../backend/engine');
  const plans = [];
  const client = { beta: { messages: { create: async (req) => {
    plans.push(sentUser(req));
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ summary: 's', actions: [], questions: [] }) }] };
  } } } };
  const root = schoolFolder();
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp(), llmClient: client, readPdfPages: (paths) => paths.map(() => 'CS 2150 Program and Data Representation') });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  await engine.plan('Sort my school files by class');
  assert.doesNotMatch(plans[0], /first_page_course/, 'sent before opting in');
  engine.setFirstPage(root, true);
  await engine.plan('Sort my school files by class');
  // Files are rows; the course code from page 1 is the row's last cell.
  assert.match(plans[1], /,"CS 2150"\]/);
  assert.doesNotMatch(plans[1], /Program and Data Representation/, 'page text left the Mac');
});

test('US-23 end to end on a real PDF: opted in, the lecture lands in its class', onMac, async () => {
  const { Engine } = require('../../backend/engine');
  const root = tmp();
  makePdf(path.join(root, 'Lecture 7.pdf'), [['Fall 2025', 'CS 2150 Program and Data Representation'], ['CS 4774']]);
  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: tmp(), trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.setFirstPage(root, true);
  engine.openFolder(root);
  const plan = await engine.plan('Sort my school files by class');
  assert.strictEqual(moveOf(plan, 'Lecture 7.pdf').dest, path.join(root, 'School', 'CS2150'));
  assert.ok(fs.existsSync(path.join(root, 'Lecture 7.pdf')), 'nothing moves before approval');
});

// Written after the code (coverage showed the failure path untested), so it had no red run.
test('US-23 reading goes in batches of full paths, and a batch that fails or times out reads as no text', () => {
  const { readFirstPages } = require('../../backend/first-page');
  const calls = [];
  const paths = Array.from({ length: 150 }, (_, i) => `-n ${i}.pdf`);
  const texts = readFirstPages(paths, { run: (batch) => {
    calls.push(batch);
    if (calls.length === 1) throw new Error('osascript timed out');
    return batch.map(() => 'CS 2150');
  } });
  assert.deepStrictEqual(calls.map((b) => b.length), [100, 50]);
  assert.ok(calls.flat().every((p) => p.startsWith('/')), 'a path could be taken for an option');
  assert.deepStrictEqual([texts[0], texts[99], texts[100], texts.length], ['', '', 'CS 2150', 150]);
});
