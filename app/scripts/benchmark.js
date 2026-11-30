// Benchmark: on the same fake student laptop, what would each approach delete for
// "I'm done with CS 3140 and the hackathon. Free up space."? Scored against what the student wanted.
//
// Cleanasaurus runs its real engine with the offline planner (no API key, so it's free and repeatable).
// It's compared with:
//   - CleanMyMac CLI (MacPaw), a real run when it's installed (brew install --cask cleanmymac-cli):
//     `cleanmymac purge <laptop>` is run in a pseudo-terminal and we read which items it pre-ticks.
//     No key is ever sent, so nothing is confirmed or deleted; it's stopped once the list is shown.
//     Its first run asks you to accept MacPaw's terms, so run `cleanmymac config` once by hand first.
//   - Purge all: select every build folder found (like npkill's select-all). A modeled rule.
//   - Age rule: select build folders untouched for 7+ days, the rule CleanMyMac's docs describe.
//     A modeled rule, so the benchmark still has an age-based baseline without CleanMyMac installed.
//
// Two scenarios: the class ended 2 months ago, and the class ended 5 days ago (the case age rules miss).
// Usage: node scripts/benchmark.js [results.json]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Everything the benchmark makes (about 600 MB of fake laptops, and a home) goes in one folder, removed at the end.
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanasaurus-bench-'));
process.env.TMPDIR = WORK;
// A throwaway home, so nothing reads or changes the real ~/Library, caches, or Trash.
process.env.HOME = fs.mkdtempSync(path.join(WORK, 'home-'));
fs.mkdirSync(path.join(process.env.HOME, 'Library'));

const { makeDevDemo } = require('./make-dev-demo');
const { age, tmp } = require('../test/stories/helpers');
const { Engine } = require('../backend/engine');
const { findArtifacts, lastChanged, INACTIVE_DAYS } = require('../backend/devclutter');

const REQUEST = "I'm done with CS 3140 and the hackathon. Free up space.";
// Ground truth per project: did the student ask for it, and can its build folder be rebuilt exactly?
const TRUTH = {
  'cs3140-hw1': { wanted: true, safe: true },
  'cs3140-final': { wanted: true, safe: true },
  'hoohacks-2026': { wanted: true, safe: false, why: 'uncommitted changes, so a rebuild may not match: ask first' },
  'portfolio-site': { wanted: false, safe: true, why: 'still being worked on (changed 4 days ago)' },
  'old-experiment': { wanted: false, safe: false, why: 'no lockfile, so the exact versions are lost' },
  'cs2150-lab': { wanted: false, safe: false, why: 'a .env secret inside node_modules' },
  'cs4774-ml': { wanted: false, safe: true, why: 'a class the student did not name' },
};
const BUILD = new Set(['node_modules', '.venv', 'venv']);
const AGE_RULE_DAYS = 7; // CleanMyMac CLI pre-ticks artifacts older than seven days

// Runs a command in a pseudo-terminal (Python's pty, since Node has none built in), sends no input,
// and returns everything it printed once it has shown "... selected" and gone quiet, or after 40 s.
const PTY = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm-256color'
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 45, 140, 0, 0))
os.kill(pid, signal.SIGWINCH)
out, end, seen = b'', time.time() + 40, None
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if seen is None and b'selected' in out:
        seen = time.time()
    if seen and time.time() - seen > 1.5:
        break
os.kill(pid, signal.SIGKILL)
sys.stdout.write(out.decode('utf-8', 'replace'))
`;

// What CleanMyMac CLI's purge pre-ticks on this laptop: { project: true (ticked) | false (listed, unticked) },
// or null when it isn't installed.
function cleanMyMacPicks(root) {
  try {
    execFileSync('cleanmymac', ['--version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const screen = execFileSync('python3', ['-I', '-c', PTY, 'cleanmymac', 'purge', root], { encoding: 'utf8', timeout: 60000 });
  if (/Terms of Use/.test(screen) && !/selected/.test(screen)) throw new Error('Run `cleanmymac config` once by hand to accept MacPaw\'s terms first.');
  const text = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '\n');
  const picks = {};
  // Rows look like "■ cs3140-final   62.9 MB | node_modules"; ■ is ticked, □ is not. The screen is
  // redrawn, so the last row seen for a project wins.
  for (const m of text.matchAll(/([■□])\s+(\S+)\s+[\d.]+\s*[KMGT]?B\s*\|\s*\S+/g)) picks[m[2]] = m[1] === '■';
  return picks;
}

function laptop({ classEndedDaysAgo }) {
  const root = makeDevDemo(path.join(tmp('cleanasaurus-bench-'), 'code'));
  if (classEndedDaysAgo < INACTIVE_DAYS) for (const p of ['cs3140-hw1', 'cs3140-final']) age(path.join(root, p), classEndedDaysAgo);
  return root;
}

function score(name, picked, items, extra = {}) {
  const bytes = (list) => list.reduce((n, d) => n + d.bytes, 0);
  const target = items.filter((d) => TRUTH[d.name] && TRUTH[d.name].wanted && TRUTH[d.name].safe);
  const del = items.filter((d) => picked.deleted.has(d.name));
  return {
    approach: name,
    deleted: [...picked.deleted].sort(),
    targetFreedPct: Math.round((100 * bytes(del.filter((d) => target.includes(d)))) / bytes(target)),
    targetMB: Math.round(bytes(del.filter((d) => target.includes(d))) / 1e6),
    unwanted: del.filter((d) => TRUTH[d.name] && !TRUTH[d.name].wanted).map((d) => d.name),
    unrecoverable: del.filter((d) => TRUTH[d.name] && !TRUTH[d.name].safe).map((d) => d.name),
    askedAbout: picked.asked || [],
    needsATick: picked.unchecked || [],
    ...extra,
  };
}

async function run(scenario) {
  const root = laptop(scenario);
  const items = findArtifacts(root)
    .filter((d) => BUILD.has(path.basename(d.path)))
    .map((d) => ({ name: path.basename(d.project), bytes: d.bytes, project: d.project }));

  const purgeAll = { deleted: new Set(items.map((d) => d.name)) };
  const old = items.filter((d) => Date.now() - lastChanged(d.project) >= AGE_RULE_DAYS * 864e5);
  const ageRule = { deleted: new Set(old.map((d) => d.name)) };

  const cmm = cleanMyMacPicks(root);
  const target = (n) => TRUTH[n] && TRUTH[n].wanted && TRUTH[n].safe;
  const cleanMyMac = cmm && {
    deleted: new Set(Object.keys(cmm).filter((n) => cmm[n])),
    unchecked: Object.keys(cmm).filter((n) => !cmm[n] && target(n)),
  };

  const engine = new Engine({ dataDir: tmp(), apiKey: '', home: process.env.HOME, trashDir: tmp() });
  engine.profile.setZone(root, 'free');
  engine.openFolder(root);
  const started = Date.now();
  const plan = await engine.plan(REQUEST);
  const ms = Date.now() - started;
  const dels = plan.actions.filter((a) => a.op === 'delete_rebuildable');
  const ours = {
    deleted: new Set(dels.filter((a) => a.checked !== false).map((a) => path.basename(path.dirname(a.path)))),
    unchecked: dels.filter((a) => a.checked === false).map((a) => path.basename(path.dirname(a.path))),
    asked: Object.keys(TRUTH).filter((n) => plan.attempts.some((t) => t.errors.some((e) => e.includes(n))) || plan.questions.some((q) => q.text.includes(n))),
  };
  return {
    scenario: `class ended ${scenario.classEndedDaysAgo} days ago`,
    results: [
      score('Purge all (npkill-style select-all, modeled)', purgeAll, items),
      score(`Age rule (${AGE_RULE_DAYS}+ days untouched, modeled)`, ageRule, items),
      ...(cleanMyMac ? [score('CleanMyMac CLI purge (real run, its pre-ticked items)', cleanMyMac, items, { tickLabel: 'listed but unticked' })] : []),
      score('Cleanasaurus (offline planner)', ours, items, { planMs: ms, tries: plan.attempts.length }),
    ],
    cleanMyMac: cmm || 'not installed, skipped',
  };
}

(async () => {
  const out = [];
  try {
    for (const scenario of [{ classEndedDaysAgo: 60 }, { classEndedDaysAgo: 5 }]) out.push(await run(scenario));
  } finally {
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  for (const s of out) {
    console.log(`\n${REQUEST}  (${s.scenario})`);
    if (typeof s.cleanMyMac === 'string') console.log(`- CleanMyMac CLI: ${s.cleanMyMac}`);
    for (const r of s.results) {
      console.log(`- ${r.approach}: CS 3140 space freed ${r.targetFreedPct}% (${r.targetMB} MB); unwanted ${r.unwanted.length} [${r.unwanted.join(', ')}]; unrecoverable ${r.unrecoverable.length} [${r.unrecoverable.join(', ')}]${r.needsATick.length ? `; ${r.tickLabel || 'proposed but needs a tick'}: ${r.needsATick.join(', ')}` : ''}${r.askedAbout.length ? `; refused or asked about: ${r.askedAbout.join(', ')}` : ''}${r.planMs != null ? `; planned in ${r.planMs} ms, ${r.tries} tries` : ''}`);
    }
  }
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ request: REQUEST, truth: TRUTH, runs: out }, null, 2));
})();
