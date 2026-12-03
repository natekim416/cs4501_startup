// Builders for the story tests: fake dev projects with real git history, lockfiles, and old mtimes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DAY = 24 * 60 * 60 * 1000;

function tmp(prefix = 'cleanasaurus-story-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// Sets every mtime under dir (dir included) to `days` ago, so the project looks inactive.
function age(dir, days) {
  const when = new Date(Date.now() - days * DAY);
  const visit = (p) => {
    const stat = fs.lstatSync(p);
    if (stat.isDirectory()) for (const e of fs.readdirSync(p)) if (e !== '.git') visit(path.join(p, e));
    fs.utimesSync(p, when, when);
  };
  visit(dir);
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], {
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).toString();
}

function gitCommitAll(dir) {
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init', '--allow-empty');
}

const LOCKFILES = { npm: 'package-lock.json', yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml' };

// A JavaScript project with node_modules. Options cover every rebuild-proof condition.
function makeJsProject(root, name, { lock = 'npm', ageDays = 60, repo = true, ignored = true, dirty = false, tracked = false, secret = false, kb = 64 } = {}) {
  const dir = path.join(root, name);
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  write(path.join(dir, 'index.js'), 'console.log("hi")\n');
  if (lock) write(path.join(dir, LOCKFILES[lock]), `lock for ${name}\n`);
  write(path.join(dir, 'node_modules', 'left-pad', 'index.js'), 'x'.repeat(kb * 1024));
  if (secret) write(path.join(dir, 'node_modules', '.env'), 'API_KEY=secret\n');
  if (repo) {
    if (ignored) write(path.join(dir, '.gitignore'), 'node_modules/\n');
    gitCommitAll(dir);
    if (tracked) {
      git(dir, 'add', '-f', 'node_modules/left-pad/index.js');
      git(dir, 'commit', '-q', '-m', 'oops, committed a dependency');
    }
    if (dirty) write(path.join(dir, 'index.js'), 'console.log("uncommitted")\n');
  }
  age(dir, ageDays);
  return dir;
}

const PY_RECIPES = { requirements: 'requirements.txt', uv: 'uv.lock', poetry: 'poetry.lock' };

// A Python project with a .venv virtual environment.
function makePyProject(root, name, { recipe = 'requirements', ageDays = 60, repo = false, venvName = '.venv' } = {}) {
  const dir = path.join(root, name);
  write(path.join(dir, 'main.py'), 'print("hi")\n');
  if (recipe) write(path.join(dir, PY_RECIPES[recipe]), 'numpy==2.1.0\n');
  write(path.join(dir, venvName, 'pyvenv.cfg'), 'home = /usr/bin\n');
  write(path.join(dir, venvName, 'lib', 'python3.12', 'site-packages', 'numpy', '__init__.py'), 'x'.repeat(32 * 1024));
  if (repo) {
    write(path.join(dir, '.gitignore'), `${venvName}/\n`);
    gitCommitAll(dir);
  }
  age(dir, ageDays);
  return dir;
}

// US-23: a real PDF with one page per entry, each page a line or a list of lines of text.
function makePdf(file, pages) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  pages.forEach((lines, i) => {
    const text = [].concat(lines).map((l) => `(${l.replace(/[\\()]/g, (c) => `\\${c}`)}) Tj T*`).join(' ');
    const stream = `BT /F1 18 Tf 72 720 Td 22 TL ${text} ET`;
    objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objs[5 + i * 2] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let k = 1; k < objs.length; k++) {
    offsets[k] = Buffer.byteLength(out);
    out += `${k} 0 obj\n${objs[k]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return write(file, out);
}

// The request to Claude is content blocks (cached system prompt, cached folder context, then this part).
// These read it back as text, or the part's JSON, the way Claude sees it.
const textOf = (c) => (typeof c === 'string' ? c : (c || []).map((b) => b.text || '').join('\n'));
const sentSystem = (req) => textOf(req.system);
// Every turn's text (a retry adds Claude's last plan and then the checker's errors).
const sentUser = (req) => req.messages.map((m) => textOf(m.content)).join('\n');
const sentPart = (req) => JSON.parse(textOf(req.messages[0].content).split('(file names and metadata only):\n')[1].split('\n\n')[0]);

module.exports = { DAY, tmp, write, age, git, gitCommitAll, makeJsProject, makePyProject, makePdf, LOCKFILES, sentSystem, sentUser, sentPart };
