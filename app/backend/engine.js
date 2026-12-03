// Ties the pieces together: scan -> malware check -> plan -> validate -> retry -> ask the user.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scan } = require('./scanner');
const { findArtifacts, lastChanged, labelPath, toolCaches, exportCondaEnv, rebuildProof, INACTIVE_DAYS } = require('./devclutter');
const { listTrash } = require('./trash');
const { xcodeItems, xcrunFor, isDerivedData } = require('./ecosystems/xcode');
const { dockerItems, dockerFor, reportDockerFreed } = require('./ecosystems/docker');
const { mlItems } = require('./ecosystems/ml');
const { matchProjects, matchProtect, courseCodes } = require('./intent');
const { summarize } = require('./summary');
const { rebuild } = require('./rebuild');
const { breakdown } = require('./breakdown');
const { scanFiles } = require('./malware');
const { validate } = require('./validator');
const { makePlan, batches, mergeBatchPlans, localModeNotice, MAX_FILES_IN_PROMPT, expandRefs, fileRefs, makeClient } = require('./planner');
const { sweepOffer, lastSemesterEnd } = require('./semester');
const { Executor } = require('./executor');
const { Profile, protectName, clearRepoCache } = require('./profile');
const { courseFor, courseInName, readFirstPages, firstPageNotice } = require('./first-page');
const { UsageLog } = require('./usage-log');

const MAX_ATTEMPTS = 3;
// Speed: the Mac-wide inventory (package caches, Xcode, Docker, models, the Trash) is reused for 5 minutes,
// and a plan right after opening a folder reuses that scan if the folder hasn't changed.
const INVENTORY_TTL_MS = 5 * 60 * 1000;
const RESCAN_SKIP_MS = 30 * 1000;
// Parts planned at the same time. A 5,000-file folder is 13 parts; with 8 at a time it waited through two
// rounds of Claude calls. The SDK retries once if the API says it's busy.
const MAX_PARALLEL_PARTS = 16;
const OPS = ['mkdir', 'move', 'rename', 'trash_duplicate', 'quarantine', 'delete_rebuildable', 'clear_cache', 'remove_simulator', 'remove_docker', 'delete_from_trash'];
const ESTIMATE_GAP = 0.1;

// "a", "a and b", "a, b and c"
const listWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

// Free space on the disk that holds p, measured by the OS.
function diskFreeBytes(p) {
  const s = fs.statfsSync(p);
  return s.bavail * s.bsize;
}

// Decimal units, matching macOS and the UI.
function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function countOps(actions) {
  return Object.fromEntries(OPS.map((op) => [`ops_${op}`, actions.filter((a) => a.op === op).length]));
}

// Red-team F13: a model that never answers can't leave the app stuck on "Planning...".
// Runs start(signal) with a time limit. On timeout the signal is aborted, so the HTTP request really stops.
function withTimeout(start, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Claude didn't answer within ${Math.round(ms / 1000)} seconds. Try again, or ask for something smaller.`));
    }, ms);
  });
  return Promise.race([start(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

const MAX_ACTIONS_PER_PLAN = 500;
// US-23: at most this many PDFs are opened per scan.
const MAX_FIRST_PAGES = 400;

class Engine {
  constructor({ dataDir = path.join(os.homedir(), '.cleanasaurus'), apiKey = process.env.ANTHROPIC_API_KEY, diskFree = diskFreeBytes, llmClient = null, home = os.homedir(), condaRun, trashDir = null, xcodeRun = null , planTimeoutMs = 150000, dockerRun = null, readPdfPages = readFirstPages, maxParallelParts = MAX_PARALLEL_PARTS } = {}) {
    this.planTimeoutMs = planTimeoutMs;
    this.maxParallelParts = maxParallelParts;
    // US-23: reads page 1 of PDFs in opted-in folders. Tests pass a fake. Results are kept per file, so a
    // rescan doesn't reopen a PDF that hasn't changed.
    this.readPdfPages = readPdfPages;
    this.firstPages = new Map();
    this.llmClient = llmClient;
    this.dataDir = dataDir;
    this.home = home;
    this.condaRun = condaRun;
    // US-08: runs `xcrun simctl` to list and remove simulators. Tests pass a fake.
    this.xcodeRun = xcodeRun || xcrunFor(home);
    this.dockerRun = dockerRun || dockerFor(home);
    this.docker = [];
    this.dockerMessage = null;
    this.ml = [];
    this.xcode = [];
    this.caches = [];
    this.condaExports = {};
    this.diskFree = diskFree;
    this.profile = new Profile(path.join(dataDir, 'profile.json'));
    this.trashDir = trashDir;
    this.trashItems = [];
    this.executor = new Executor(dataDir, { trashDir, xcrun: this.xcodeRun, dockerRun: this.dockerRun });
    this.binName = trashDir ? 'the Trash' : 'the Dino Bin';
    this.usage = new UsageLog(path.join(dataDir, 'usage-log.jsonl'), this.profile);
    this.practiceFolders = new Set();
    this.apiKey = apiKey;
    this.folder = null;
    this.snapshot = null;
    this.dev = [];
    this.findings = [];
    this.lastPlan = null;
    this.planCount = 0;
  }

  get mode() {
    // A profile we couldn't read may have had local mode on, so fail closed: nothing leaves the Mac (round 3 F7).
    if (this.profile.data.localMode || this.profile.corrupt) return 'local';
    return this.apiKey || this.llmClient ? 'llm' : 'demo';
  }

  // US-20: local mode keeps even file names on this Mac. Returns the one-time notice, or null after that.
  setLocalMode(on) {
    const first = on && !this.profile.data.localModeExplained;
    this.profile.data.localMode = Boolean(on);
    if (first) this.profile.data.localModeExplained = true;
    this.profile.save();
    if (!first) return null;
    // U18: with no key, nothing was leaving the Mac anyway.
    return this.apiKey || this.llmClient ? localModeNotice() : "You're already offline (no API key), so nothing leaves your laptop. Local mode keeps it that way.";
  }

  // US-23: turn page-1 reading on or off for a folder. Returns the one-time notice, or null after that.
  setFirstPage(folder, on) {
    this.profile.setFirstPage(folder, on === true);
    this.lastScan = null; // page 1 is read during the scan, so the next plan scans again
    const first = on === true && !this.profile.data.firstPageExplained;
    if (first) {
      this.profile.data.firstPageExplained = true;
      this.profile.save();
    }
    return { notice: first ? firstPageNotice() : null };
  }

  // US-23: for PDFs whose names don't say the class, in folders the student opted in, read page 1 and keep
  // only the course it names (file.firstPage). Returns how many PDFs have a page-1 result.
  readFirstPagesFor(files) {
    const want = files
      .filter((f) => f.ext === '.pdf' && !f.isBundle && !courseInName(f.name) && this.profile.readsFirstPage(f.path))
      .slice(0, MAX_FIRST_PAGES);
    const stamp = (f) => `${f.size}:${f.modified}`;
    const fresh = want.filter((f) => !this.firstPages.has(f.path) || this.firstPages.get(f.path).stamp !== stamp(f));
    if (fresh.length) {
      const texts = this.readPdfPages(fresh.map((f) => f.path));
      fresh.forEach((f, i) => {
        const { course, reason } = courseFor({ name: f.name, firstPage: (texts && texts[i]) || '' }, { optIn: true });
        this.firstPages.set(f.path, { stamp: stamp(f), course, reason });
      });
    }
    for (const f of want) {
      const { course, reason } = this.firstPages.get(f.path);
      f.firstPage = { course, reason };
    }
    return want.length;
  }

  // US-17: once per semester, after it ends, offer a sweep of class projects already quiet before the end.
  sweepOffer() {
    const end = this.profile.data.semesterEnd || lastSemesterEnd();
    if (this.profile.data.sweepOfferedFor === end) return null;
    const projects = [...new Set(this.dev.filter((d) => d.label === 'rebuildable' && d.project !== this.folder).map((d) => d.project))]
      .map((p) => ({ name: path.basename(p), lastChanged: lastChanged(p) }));
    const offer = sweepOffer({ semesterEnd: end, projects });
    if (!offer.offered) return null;
    // Accepting plans exactly these projects; the request text is never re-read for names (round 3 F8).
    this.pendingSweep = { request: offer.request, projects: offer.projects };
    this.profile.data.sweepOfferedFor = end;
    this.profile.save();
    return offer;
  }

  // Practice runs (the guided demo, --demo-folder) aren't real use, so they stay out of the usage log.
  track(event, fields) {
    if (!this.practiceFolders.has(this.folder)) this.usage.record(event, { mode: this.mode, ...fields });
  }

  // The user picked or rescanned a folder. plan() also rescans, so only this counts as a scan in the log.
  openFolder(folder) {
    // The page picks a folder; it must be a full path to a real folder (red-team round 2 note).
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Pick a folder with its full path.');
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`${folder} isn't a folder I can open.`);
    const info = this.scanFolder(folder);
    this.track('scan', {
      files: info.fileCount,
      bytes: info.totalBytes,
      duplicateGroups: info.duplicateGroups,
      duplicateBytes: info.duplicateBytes,
      flagged: info.findings.length,
      zone: info.zone,
    });
    return { ...info, sweep: this.sweepOffer() };
  }

  // Package caches, Xcode, Docker, models and the Trash: asked again only when missing or over 5 minutes old.
  refreshInventory() {
    if (this.inventoryAt && Date.now() - this.inventoryAt <= INVENTORY_TTL_MS) return;
    this.caches = toolCaches(this.home);
    this.xcode = this.findXcode();
    const docker = this.findDocker();
    this.docker = docker.items;
    this.dockerMessage = docker.message;
    this.ml = this.findMl();
    this.trashItems = listTrash(this.trashDir);
    this.inventoryAt = Date.now();
  }

  refreshNamed(request) {
    const r = String(request).toLowerCase();
    if (/xcode|simulator|deriveddata/.test(r)) this.xcode = this.findXcode();
    if (/docker/.test(r)) {
      const docker = this.findDocker();
      this.docker = docker.items;
      this.dockerMessage = docker.message;
    }
    if (/model|hugging ?face|\bml\b/.test(r)) this.ml = this.findMl();
    if (/cache/.test(r)) this.caches = toolCaches(this.home);
    if (/trash|bin\b/.test(r)) this.trashItems = listTrash(this.trashDir);
  }

  // The folder itself is always rescanned (cheap: unchanged files keep their hashes). The Mac-wide inventory
  // is refreshed only when it's missing, older than 5 minutes, or something ran since.
  scanFolder(folder) {
    clearRepoCache(); // git projects may have appeared or gone since the last scan
    this.folder = folder;
    this.snapshot = scan(folder);
    this.lastScan = { folder, at: Date.now(), mtime: folderMtime(folder) };
    this.projectMemo = new Map(); // course, age and git state per project, for this scan
    const firstPagesRead = this.readFirstPagesFor(this.snapshot.files);
    this.dev = findArtifacts(folder);
    this.refreshInventory();
    this.exportCondaEnvs();
    const malware = scanFiles(this.snapshot.files);
    this.unknownApps = malware.findings.filter((f) => f.quarantine === false);
    this.findings = malware.findings.filter((f) => f.quarantine !== false);
    const rebuildable = this.dev.filter((d) => d.label === 'rebuildable');
    return {
      rebuildableCount: rebuildable.length,
      rebuildableBytes: rebuildable.reduce((s, d) => s + d.bytes, 0),
      folder,
      fileCount: this.snapshot.files.length,
      totalBytes: this.snapshot.totalBytes,
      duplicateGroups: this.snapshot.duplicates.length,
      duplicateBytes: this.snapshot.duplicates.reduce((s, g) => s + g.size * (g.files.length - 1), 0),
      malwareEngine: malware.engine,
      findings: this.findings,
      unknownApps: this.unknownApps.map((f) => ({ name: f.name, label: f.label })),
      zone: this.profile.zoneFor(folder),
      zoneReason: this.profile.zoneInfo(folder).reason,
      firstPagesRead,
    };
  }

  // US-07: an inactive conda environment with no environment.yml is exported first, so the export can be
  // its rebuild recipe. Skipped quietly if conda isn't installed.
  exportCondaEnvs() {
    for (const d of this.dev) {
      if (d.type !== 'conda-env' || d.label === 'rebuildable') continue;
      if (Date.now() - lastChanged(d.project) < INACTIVE_DAYS * 864e5) continue;
      try {
        const recipe = this.condaExports[d.path] ? null : exportCondaEnv(d.path, { dataDir: this.dataDir, ...(this.condaRun && { run: this.condaRun }) });
        if (recipe) this.condaExports[d.path] = recipe.lockfile;
      } catch {
        continue;
      }
      const label = labelPath(d.path, { condaExports: this.condaExports });
      Object.assign(d, { label: label.label, reason: label.reason, rebuild: label.rebuild || null });
    }
  }

  // Plans, validates, and feeds errors back to the planner until the plan passes or attempts run out.
  // preset: a plan already made (an answer applied to the last plan). It is checked like any other plan;
  // only if it fails does Claude get asked again.
  async plan(request, onAttempt = () => {}, { preset = null } = {}) {
    if (!this.folder) throw new Error('Pick a folder first.');
    const started = Date.now();
    this.lastPlan = null;
    if (this.profile.zoneFor(this.folder) === 'never') {
      this.track('plan', { refused: true, zone: 'never' });
      return this.emptyResult(`This folder is in a NEVER zone (${this.profile.zoneInfo(this.folder).reason}), so I won't touch anything in it.`);
    }
    // Opening the folder just scanned it; scan again only if that was over 30 s ago or the folder changed.
    const recent = this.lastScan && this.lastScan.folder === this.folder && Date.now() - this.lastScan.at < RESCAN_SKIP_MS && this.lastScan.mtime === folderMtime(this.folder);
    const inventoryBefore = this.inventoryAt;
    if (!recent) this.scanFolder(this.folder);
    else this.refreshInventory();
    // A request that names one of these asks about it now, so it is looked up fresh (not from the 5-minute
    // inventory). Answers re-plan with the original request through the preset path, which skips this.
    if (!preset && this.inventoryAt === inventoryBefore) this.refreshNamed(request);
    // US-01: "where did my space go?" is a question, not a cleanup. Measure and answer; change nothing.
    if (/where.*(space|storage)|what.*taking.*(space|room)|breakdown|why.*(full|no (space|room))/i.test(request)) return this.answerBreakdown();
    // Projects the request names. Only these may skip the 30-day rule, and plain code decides it, not the LLM.
    // The scanned folder itself isn't a project (a VM bundle at the top level would otherwise make it one).
    const projectNames = [...new Set(this.dev.filter((d) => d.project !== this.folder).map((d) => path.basename(d.project)))];
    // US-04: "always keep …" is saved before anything is planned. If that's all the request says, stop
    // there; if it also asks for a cleanup, plan the rest with the new protection already in place.
    const protect = matchProtect(request, this.protectableNames());
    let saved = null;
    if (protect) {
      if (!protect.names.length) return this.askWhatToProtect();
      saved = this.protect(protect.names);
      if (!protect.cleanup) return this.emptyResult(saved.summary, { memoryChanged: true });
      request = protect.rest;
    }
    // Protected folders are left out before planning (the validator also rejects them) and listed in the reply.
    const dev = this.dev.filter((d) => !this.profile.protectedBy(d.path, this.folder));
    const protectedNames = this.protectedHere();
    if (this.pendingSweep && request === this.pendingSweep.request) this.pendingProjects = this.pendingSweep.projects;
    this.pendingSweep = null;
    const intent = this.pendingProjects ? { matched: this.pendingProjects, kept: [], ambiguous: null, isIntent: true } : matchProjects(request, projectNames);
    // U5: a class folder above the project counts too (~/school/CS3140/hw3 is CS 3140).
    // Only a parent folder whose own name is the class code counts, and a project named exactly is never widened (RN1).
    const exactName = intent.matched.some((n) => new RegExp(`(^|[^\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`, 'i').test(request));
    if (!this.pendingProjects && !exactName && (intent.codes || []).length) {
      for (const d of this.dev) {
        const name = path.basename(d.project);
        const parents = path.relative(this.folder, path.dirname(d.project)).split(path.sep);
        const inClass = parents.some((seg) => courseCodes(seg).some((c) => intent.codes.includes(c)));
        if (inClass && !intent.matched.includes(name) && !(intent.kept || []).includes(name)) intent.matched.push(name);
      }
      if (intent.matched.length) intent.ambiguous = null;
    }
    this.pendingProjects = null;
    // US-10: a model the request names by name may go even if it was used recently.
    const lower = request.toLowerCase();
    const namedModels = this.ml.filter((x) => [x.model, x.model.split('/').pop()].some((n) => n.length >= 4 && new RegExp(`(^|[^\\w-])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(lower))).map((x) => x.model);
    // A named model is offered for this plan only; the cached inventory stays as found.
    const ml = namedModels.length ? this.findMl(namedModels) : this.ml;
    const ctx = { scan: this.snapshot, dev, caches: this.caches, findings: this.findings, profile: this.profile, named: intent.matched, intent, home: this.home, condaExports: this.condaExports, trashDir: this.trashDir, trashItems: this.trashItems, xcode: this.xcode, docker: this.docker, dockerMessage: this.dockerMessage, ml, refs: fileRefs(this.snapshot), projectMemo: this.projectMemo };
    let { plan, check, attempts } = { plan: null, check: null, attempts: [] };
    // An answer applied to the last plan (preset) is checked as it is, for a folder of any size; only if it
    // fails is Claude asked again. (It used to be honored only for single-part folders, so on a big folder
    // every answer re-planned the whole folder.)
    const presetCheck = preset && validate(preset, ctx);
    if (presetCheck && presetCheck.ok) {
      const attempt = { attempt: 1, ok: true, errors: [], applied: true };
      onAttempt(attempt);
      ({ plan, check, attempts } = { plan: preset, check: presetCheck, attempts: [attempt] });
    } else if (this.mode === 'llm' && this.snapshot.files.length > MAX_FILES_IN_PROMPT) {
      // US-22: a big folder goes to Claude in batches; each batch is planned and checked on its own, then
      // the merged plan is checked once more against the whole folder below.
      const groups = batches(this.snapshot.files, MAX_FILES_IN_PROMPT, this.snapshot.duplicates);
      // Speed: part 1 goes first so it writes the API cache for the shared context. The other parts start as
      // soon as part 1's answer begins (the cache is written by then), up to 16 at a time, rather than after
      // part 1 finishes. Results keep their part order.
      const results = new Array(groups.length);
      let nextPart = 1;
      // A part that fails (a timeout, an API error) is kept as a failed part, so the parts that worked, and
      // were paid for, still make the plan; mergeBatchPlans turns the failure into a question.
      const planPart = async (n, group, onStarted) => {
        try {
          await planOnePart(n, group, onStarted);
        } catch (err) {
          attempts.push({ attempt: 'error', ok: false, errors: [err.message], batch: n + 1 });
          onAttempt(attempts.at(-1));
          results[n] = { ok: false, actions: [], questions: [], error: err.message, thrown: err };
        }
      };
      const planOnePart = async (n, group, onStarted) => {
        const inBatch = new Set(group.map((f) => f.path));
        const scanPart = { ...this.snapshot, files: group, duplicates: this.snapshot.duplicates.filter((g) => g.files.every((f) => inBatch.has(f))) };
        // Mac-wide items (build folders, caches, Docker, models, Xcode, the Trash) go to the first batch only,
        // so each is planned once (round 3 F2).
        const part = n === 0 ? { ...ctx, scan: scanPart, onStarted } : { ...ctx, scan: scanPart, dev: [], caches: [], trashItems: [], xcode: [], docker: [], ml: [] };
        const r = await this.attemptPlan(request, part, onAttempt);
        attempts.push(...r.attempts.map((a) => ({ ...a, batch: n + 1 })));
        const prefix = (a) => ({ ...a, id: `b${n + 1}-${a.id}` });
        const actions = (Array.isArray(r.plan.actions) ? r.plan.actions : []).filter((a) => a && typeof a === 'object').map(prefix);
        // Answers apply instantly (if_chosen), so their actions get the same part prefix to keep ids unique.
        const questions = (Array.isArray(r.plan.questions) ? r.plan.questions : []).filter((q) => q && typeof q === 'object')
          .map((q) => (Array.isArray(q.if_chosen) ? { ...q, if_chosen: q.if_chosen.map((c) => (c && Array.isArray(c.actions) ? { ...c, actions: c.actions.filter((a) => a && typeof a === 'object').map(prefix) } : c)) } : q));
        results[n] = { ok: r.check.ok, actions, questions, truncated: Boolean(r.plan.truncatedFrom), error: r.check.ok ? null : r.check.errors[0] && r.check.errors[0].message };
      };
      // One plan holds at most 500 steps, so once the parts that finished already have that many, the rest
      // aren't sent to Claude at all (they'd be thrown away); the user approves and asks again for the rest.
      // Only parts that passed count: a failed part's actions are thrown away (review round 2 #3).
      const planned = () => results.reduce((sum, r) => sum + (r && r.ok ? r.actions.length : 0), 0);
      let skipped = 0;
      const worker = async () => {
        while (nextPart < groups.length) {
          const n = nextPart++;
          if (planned() >= MAX_ACTIONS_PER_PLAN) {
            results[n] = { ok: true, actions: [], questions: [], skipped: true };
            skipped += 1;
            continue;
          }
          await planPart(n, groups[n]);
        }
      };
      let release;
      const othersMayStart = new Promise((resolve) => (release = resolve));
      const first = planPart(0, groups[0], release).finally(release);
      await othersMayStart;
      // Part 1 couldn't reach Claude at all (bad key, no network, no credit): it fails before any answer
      // starts, so say that, as a single folder would, instead of starting the other parts (review #3).
      if (results[0] && results[0].thrown) throw results[0].thrown;
      await Promise.allSettled([first, ...Array.from({ length: Math.min(this.maxParallelParts, groups.length - 1) }, worker)]);
      if (results.every((r) => r.thrown || r.skipped)) throw results[0].thrown || new Error('Nothing was planned.');
      const merged = mergeBatchPlans(results);
      if ((skipped || results.some((r) => r.truncated)) && merged.actions.length <= MAX_ACTIONS_PER_PLAN) {
        merged.questions.push({ text: `This folder needs more changes than fit in one plan, so this plan has the first ${merged.actions.length}. Approve it, then ask again for the rest.`, options: ['OK'], info: true });
      }
      // One plan is capped at 500 actions; keep the first 500 and say so, rather than drop it all (round 3 F3).
      if (merged.actions.length > MAX_ACTIONS_PER_PLAN) {
        merged.actions = merged.actions.slice(0, MAX_ACTIONS_PER_PLAN);
        merged.questions.push({ text: `This folder needs more than ${MAX_ACTIONS_PER_PLAN} changes, so this plan has the first ${MAX_ACTIONS_PER_PLAN}. Approve it, then ask again for the rest.`, options: ['OK'], info: true });
      }
      // A big folder's reply is short bullets by kind of step, like a single plan's (each part's own summary would repeat).
      const WORDS = { mkdir: 'new folders', move: 'files to move', rename: 'files to rename', trash_duplicate: 'duplicate copies to the Trash', quarantine: 'risky files to quarantine', delete_rebuildable: 'build folders to delete (rebuildable)', clear_cache: 'caches to clear', delete_from_trash: 'Trash items to delete for good', remove_simulator: 'simulators to remove', remove_docker: 'Docker items to remove' };
      const counts = merged.actions.reduce((m, a) => m.set(a.op, (m.get(a.op) || 0) + 1), new Map());
      const bullets = [...counts].map(([op, n]) => `- ${n} ${WORDS[op] || op}`);
      plan = { summary: bullets.length ? `Plan (${groups.length} parts, checked together):\n${bullets.join('\n')}` : `I looked at this folder in ${groups.length} parts and found nothing safe to change.`, actions: merged.actions, questions: merged.questions };
      check = validate(plan, ctx);
    } else {
      ({ plan, check, attempts } = await this.attemptPlan(request, ctx, onAttempt));
    }

    const tooMany = plan.truncatedFrom ? [{ text: `This folder needs more than ${MAX_ACTIONS_PER_PLAN} changes, so this plan has the first ${MAX_ACTIONS_PER_PLAN}. Approve it, then ask again for the rest.`, options: ['OK'], info: true }] : [];
    const questions = Array.isArray(plan.questions)
      ? plan.questions.filter((q) => q && typeof q.text === 'string' && Array.isArray(q.options)).map((q) => ({ text: q.text, options: q.options.filter((o) => typeof o === 'string'), ...(typeof q.memo === 'string' ? { memo: q.memo } : {}), ...(q.info === true ? { info: true } : {}) }))
      : [];
    questions.push(...tooMany);
    if (!check.ok) {
      // Still failing after the retries: keep only the actions that pass on their own, and ask.
      const bad = new Set(check.errors.map((e) => e.action).filter(Boolean));
      const actions = Array.isArray(plan.actions) ? plan.actions.filter((a) => a && typeof a === 'object' && !bad.has(a.id)) : [];
      plan = { ...plan, actions };
      check = validate(plan, ctx);
      if (!check.ok) plan = { ...plan, actions: [] };
      questions.unshift(
        plan.actions.length
          ? {
              text: `I couldn't make every step safe after ${MAX_ATTEMPTS} tries, so I left out ${bad.size || 'some'} action(s). The safe part is in the plan above.`,
              options: ['Run only the safe part', 'Cancel'],
            }
          : {
              text: `I couldn't make a safe plan after ${MAX_ATTEMPTS} tries, so I'm not proposing anything. Check the Safety Log for why, then try rewording your request.`,
              options: ['OK'],
            },
      );
    }
    for (const s of check.strange) questions.push({ text: s.text, options: ['Yes, go ahead', 'No, leave it'], action: s.action });

    // Nothing safe to do: say why (the checker's reasons, or why a named project has nothing rebuildable),
    // so the user isn't left with an empty reply and nothing to approve.
    if (!(plan.actions || []).length && !questions.length) {
      const why = [...new Set(attempts.flatMap((a) => a.errors))];
      for (const name of intent.matched) {
        const items = this.dev.filter((d) => path.basename(d.project) === name);
        if (!items.some((d) => d.label === 'rebuildable')) why.push(...items.map((d) => `${name}: ${d.reason}`));
      }
      if (why.length) plan = { ...plan, summary: `I couldn't find anything safe to change, so there's nothing to approve:\n- ${why.join('\n- ')}` };
    }

    // A project the user named but touched recently is allowed, and shown unchecked so they decide.
    for (const a of plan.actions || []) {
      // US-30: permanent deletes start unchecked; the user opts in and confirms.
      if (a.op === 'delete_from_trash') Object.assign(a, { checked: false, note: 'Permanent: this deletes it from the Trash for good and cannot be undone.' });
      // Xcode's own build data has its own 30-day rule (US-08); its parent folder isn't a project.
      if (a.op !== 'delete_rebuildable' || this.xcode.some((x) => x.path === a.path) || ml.some((x) => x.path === a.path)) continue;
      const days = Math.floor((Date.now() - lastChanged(path.dirname(a.path))) / 864e5);
      if (days < INACTIVE_DAYS) Object.assign(a, { checked: false, note: `${path.basename(path.dirname(a.path))} is still active (changed ${days} day${days === 1 ? '' : 's'} ago). Check it only if you're sure.` });
    }

    const planId = ++this.planCount;
    this.lastPlan = { id: planId, request, plan, check, named: ctx.named, namedModels };
    this.track('plan', {
      zone: this.profile.zoneFor(this.folder),
      tries: attempts.length,
      passed: attempts.at(-1).ok,
      validatorErrors: attempts.reduce((n, a) => n + a.errors.length, 0),
      actions: (plan.actions || []).length,
      needsApproval: check.needsApproval.length,
      questions: questions.length,
      bytesToBin: check.bytesFreed,
      ms: Date.now() - started,
      ...countOps(plan.actions || []),
    });
    const sizes = new Map([...this.snapshot.files.map((f) => [f.path, f.size]), ...this.dev.map((d) => [d.path, d.bytes]), ...this.xcode.map((x) => [x.path, x.bytes]), ...this.docker.map((d) => [d.path, d.bytes]), ...ml.map((x) => [x.path, x.bytes]), ...this.trashItems.map((t) => [t.path, t.bytes])]);
    const dayAgo = Date.now() - 864e5;
    const recentlyOpened = (plan.actions || []).map((a) => a.path).filter((p) => {
      try {
        const st = fs.statSync(p);
        return Math.max(st.atimeMs, st.mtimeMs) > dayAgo && st.isFile();
      } catch {
        return false;
      }
    });
    const oneLine = summarize({ folder: this.folder, actions: (plan.actions || []).map((a) => ({ ...a, bytes: sizes.get(a.path) })) }, { recentlyOpened });
    const leftOut = protectedNames.length ? `Protected in DINO MEMORY, so I left out ${listWords(protectedNames)}.` : null;
    // U4: a project the student named that the plan leaves out is explained here, with the checker's reason.
    const planned = new Set((plan.actions || []).map((a) => a.project || path.basename(path.dirname(a.path))));
    const skipped = (intent.matched || []).filter((name) => !planned.has(name)).map((name) => {
      const err = attempts.flatMap((a) => a.errors).find((e) => e.includes(name));
      return `I left ${name} alone: ${err ? err.replace(/^Rebuild proof failed: /, '').replace(`${name} `, 'it ') : "I couldn't prove its build folders can be rebuilt."}`;
    });
    // U1: a size target gets a straight answer.
    const target = request.match(/(\d+(?:\.\d+)?)\s*gb/i);
    const offered = (plan.actions || []).reduce((n, a) => n + (sizes.get(a.path) || 0), 0);
    const goal = target && (plan.actions || []).length ? `I can safely free about ${formatBytes(offered)} of the ${target[1]} GB you asked for.` : null;
    // U8: a folder with no zone starts everything unchecked; say why and what to do.
    const noZone = check.needsApproval.length && /no zone set/.test(this.profile.zoneInfo(this.folder).reason)
      ? 'This folder has no zone yet, so every change here starts unchecked (ASK FIRST). Check the ones you want, or set this folder to FREE on the right.' : null;
    return {
      mode: this.mode,
      planId,
      oneLine,
      summary: [saved && saved.summary, plan.summary, ...skipped, goal, leftOut, noZone].filter(Boolean).join('\n'),
      // Each action carries its size, so the card can total what's checked (U8).
      actions: (plan.actions || []).map((a) => ({ ...a, bytes: sizes.get(a.path) || 0 })),
      questions,
      attempts,
      bytesFreed: check.bytesFreed,
      needsApproval: check.needsApproval,
      warnings: check.warnings,
      protected: protectedNames,
      memoryChanged: Boolean(saved),
    };
  }

  // Plans, validates, and feeds the errors back until the plan passes or the tries run out.
  async attemptPlan(request, ctx, onAttempt = () => {}) {
    const attempts = [];
    let previous = null;
    let plan;
    let check;
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const made = await withTimeout((signal) => makePlan({ request, ...ctx, previous, signal, apiKey: this.apiKey, client: this.claudeClient(), local: this.mode === 'local' }), this.planTimeoutMs);
      // Red-team F11: whatever comes back, the rest of the app only ever sees a plan-shaped object.
      const raw = made.plan && typeof made.plan === 'object' ? made.plan : { summary: '', actions: null, questions: [] };
      // Claude's ids and relative paths become absolute paths before anything checks the plan.
      plan = expandRefs(structuredClone(raw), ctx);
      // Grouped moves only become single steps here, after Claude answered, so Claude can't keep a plan under
      // the checker's 500 steps itself. Keep the first 500 (folders and other steps come before the ungrouped
      // moves, so nothing kept depends on what's cut) and tell the user to ask again (review round 2 #1).
      if (Array.isArray(plan.actions) && plan.actions.length > MAX_ACTIONS_PER_PLAN) {
        plan.truncatedFrom = plan.actions.length;
        plan.actions = dropOrphanFolders(plan.actions, plan.actions.slice(0, MAX_ACTIONS_PER_PLAN));
      }
      this.matchRealNames(plan, ctx);
      check = validate(plan, ctx);
      const attempt = { attempt: i, ok: check.ok, errors: check.errors.map((e) => e.message) };
      attempts.push(attempt);
      onAttempt(attempt);
      if (check.ok) break;
      previous = { plan: raw, errors: check.errors };
    }
    return { plan, check, attempts };
  }

  // One Anthropic client for this engine, made on first use (not one per call).
  claudeClient() {
    if (this.llmClient) return this.llmClient;
    if (!this.apiKey || this.mode === 'local') return undefined;
    if (!this.client || this.clientKey !== this.apiKey) {
      this.client = makeClient(this.apiKey);
      this.clientKey = this.apiKey;
    }
    return this.client;
  }

  // macOS names screenshots and recordings with a narrow no-break space before AM/PM ("7.54.49\u202fPM.png"),
  // and Claude writes it back as a plain space, so the checker saw a file that "does not exist". A path that
  // doesn't exist is matched to the one scanned path that differs only in spaces or Unicode form; anything
  // else is left as written, for the checker to judge as before.
  matchRealNames(plan, ctx) {
    const norm = (p) => String(p).normalize('NFC').replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, ' ');
    const known = [
      ...ctx.scan.files.map((f) => f.path),
      ...(ctx.scan.dirs || []).map((d) => path.join(ctx.scan.root, d)),
      ...(ctx.trashItems || []).map((t) => t.path),
      ...(ctx.dev || []).map((d) => d.path),
    ];
    const byNorm = new Map();
    for (const k of known) {
      const n = norm(k);
      byNorm.set(n, byNorm.has(n) && byNorm.get(n) !== k ? null : k);
    }
    const fix = (p) => {
      if (typeof p !== 'string' || !p || fs.existsSync(p)) return p;
      const real = byNorm.get(norm(p));
      return real || p;
    };
    const fixAction = (a) => {
      if (!a || typeof a !== 'object') return;
      a.path = fix(a.path);
      a.keep = fix(a.keep);
    };
    for (const a of Array.isArray(plan.actions) ? plan.actions : []) fixAction(a);
    for (const q of Array.isArray(plan.questions) ? plan.questions : []) {
      for (const c of (q && Array.isArray(q.if_chosen) ? q.if_chosen : [])) for (const a of (c && Array.isArray(c.actions) ? c.actions : [])) fixAction(a);
    }
  }

  // US-08: Xcode build data and simulators unused long enough to offer. Run again at approval, so a
  // project rebuilt or a simulator booted since the plan was made is refused.
  findXcode() {
    return xcodeItems({ home: this.home, run: this.xcodeRun });
  }

  // Counts per action type for the usage log (round 3 F12).
  countOpsFor(actions) {
    return countOps(actions);
  }

  // US-16: about how much a cleanup could free, from the last scan, for the storage-watch notification.
  // U2: only build folders that pass the rebuild proof count, the same ones a plan would offer.
  estimateFreeable() {
    const rebuildable = this.dev.filter((d) => d.label === 'rebuildable' && rebuildProof(d.path, { home: this.home, condaExports: this.condaExports }).ok).reduce((n, d) => n + d.bytes, 0);
    const offered = this.ml.filter((x) => x.offered);
    return [rebuildable, ...this.xcode.map((x) => x.bytes), ...this.docker.map((d) => d.bytes), ...offered.map((x) => x.bytes)].reduce((n, b) => n + (b || 0), 0);
  }

  // US-10: models in the Hugging Face download cache. A model used in the last 30 days is offered only if named.
  findMl(named = []) {
    return mlItems({ home: this.home, named });
  }

  // US-09: Docker images no container uses, and the build cache. Re-checked at approval, like Xcode.
  // Whatever Docker does, scanning a folder must still work: a failure means no Docker items.
  findDocker() {
    try {
      return dockerItems({ run: this.dockerRun });
    } catch {
      return { available: false, message: "I couldn't read Docker's state, so I left Docker out.", items: [], volumes: [] };
    }
  }

  // A reply with nothing to approve.
  emptyResult(summary, extra = {}) {
    return { mode: this.mode, planId: null, summary, actions: [], questions: [], attempts: [], bytesFreed: 0, needsApproval: [], warnings: [], protected: [], ...extra };
  }

  // US-04: saves folders to always keep. Every name is checked before any is saved.
  protect(names) {
    const list = [...new Set((Array.isArray(names) ? names : [names]).map(protectName))];
    if (!list.length) throw new Error('Pick at least one project to keep.');
    for (const name of list) this.profile.protect(name);
    const them = list.length === 1 ? 'it' : 'them';
    return { saved: list, summary: `Got it. I'll always keep ${listWords(list)}. Every plan from now on leaves ${them} out, until you remove ${them} under DINO MEMORY.` };
  }

  // US-04: "keep anything on my resume" names no folder, so ask which ones instead of guessing.
  askWhatToProtect() {
    const options = this.protectableNames();
    if (!options.length) return this.emptyResult("I didn't find any projects or folders here to keep.");
    return this.emptyResult(null, { questions: [{ text: "Which projects should I always keep? I can't tell from your message, so check them and press SAVE.", options, pick: 'protect' }] });
  }

  // Folders a request can protect by name: code projects, plus the top-level folders of the scan.
  protectableNames() {
    const projects = this.dev.filter((d) => d.project !== this.folder).map((d) => path.basename(d.project));
    const top = this.snapshot.dirs.filter((d) => !d.includes(path.sep) && !d.startsWith('.'));
    return [...new Set([...projects, ...top])].sort();
  }

  // Folders in this scan that a saved protection names, for "I left out …".
  protectedHere() {
    const dirs = [this.folder, ...this.dev.map((d) => d.project), ...this.snapshot.dirs.map((d) => path.join(this.folder, d))];
    return [...new Set(dirs.map((d) => path.basename(d)).filter((name) => this.profile.protectedPattern(name)))].sort();
  }

  // Saves the answer to the profile so the same question isn't asked twice, then re-plans.
  async answer(question, choice, onAttempt) {
    this.track('question_answered');
    // Picking a project from "Which projects do you mean?" names exactly that project; re-parsing the
    // combined text would let a course code widen it to the project's siblings.
    if (/which projects/i.test(question)) {
      this.pendingProjects = [choice];
      const request = this.lastPlan ? this.lastPlan.request : '';
      return this.plan(`${request} (User picked ${choice})`, onAttempt);
    }
    // DINO MEMORY shows the AI's short topic label, not the whole question, and a new answer on the same
    // topic replaces the old one. Offline questions have no memo, so they keep their (short) question text,
    // which the offline planner matches on.
    const asked = this.lastPlan && (this.lastPlan.plan.questions || []).find((q) => q.text === question);
    const memo = asked && typeof asked.memo === 'string' && asked.memo.trim() ? asked.memo.trim().slice(0, 40) : '';
    if (memo) for (const old of this.profile.data.preferences.filter((p) => p.startsWith(`${memo}: `))) this.profile.forget(old);
    this.profile.remember(`${memo || question.replace(/\?$/, '')}: ${choice}`);
    const request = this.lastPlan ? this.lastPlan.request : '';
    // Claude already said what each option adds, so apply the choice to the current plan instead of
    // re-planning from scratch. The result goes through the same checks; a failure falls back to re-planning.
    const chosen = asked && Array.isArray(asked.if_chosen) && asked.if_chosen.find((c) => c && c.option === choice && Array.isArray(c.actions));
    if (chosen) {
      const prev = this.lastPlan.plan;
      const current = (prev.actions || []).filter((a) => a && typeof a === 'object').map(({ checked, note, ...a }) => a);
      // The chosen option wins for any file it acts on: the plan's own step on that file (or with the same id)
      // is replaced, not kept with the choice dropped (review round 2 #2: both used to be "mv-f0").
      const added = chosen.actions.filter((a) => a && typeof a === 'object');
      const addedIds = new Set(added.map((a) => a.id));
      const addedFiles = new Set(added.filter((a) => a.op !== 'mkdir').map((a) => a.path));
      const kept = current.filter((a) => !addedIds.has(a.id) && (a.op === 'mkdir' || !addedFiles.has(a.path)));
      // A folder the plan already creates isn't created twice (the checker would refuse the whole answer).
      const making = new Set(kept.filter((a) => a.op === 'mkdir').map((a) => path.resolve(a.path)));
      for (let i = added.length - 1; i >= 0; i--) if (added[i].op === 'mkdir' && making.has(path.resolve(added[i].path))) added.splice(i, 1);
      const replaced = current.length - kept.length;
      const steps = (n) => `${n} step${n === 1 ? '' : 's'}`;
      const preset = {
        summary: !added.length ? `Got it: ${choice}. The plan stays the same.`
          : replaced ? `Got it: ${choice}. Updated the plan (${steps(added.length)} from your choice, replacing ${steps(replaced)}).`
            : `Got it: ${choice}. Added ${steps(added.length)} to the plan.`,
        actions: dropOrphanFolders([...current, ...added], [...kept, ...added]),
        questions: (prev.questions || []).filter((q) => q !== asked),
      };
      return this.plan(request, onAttempt, { preset });
    }
    return this.plan(`${request} (User answered "${question}" with "${choice}")`, onAttempt);
  }

  execute(planId, actionIds, { confirmPermanent = false } = {}) {
    // Only a list of exact ids: a string would match ids by substring (red-team note).
    if (!Array.isArray(actionIds) || !actionIds.every((x) => typeof x === 'string')) return { ok: false, errors: ['Pick actions from the plan.'] };
    // Only the newest plan can run: older cards may point at files that have since changed.
    if (!this.lastPlan || this.lastPlan.id !== planId) {
      return { ok: false, errors: ['This plan is out of date. Ask me again and approve the newest plan.'] };
    }
    const all = this.lastPlan.plan.actions;
    const picked = all.filter((a) => actionIds.includes(a.id));
    // A new folder exists to hold files. If none of the files headed into it were checked (moves in an
    // ASK zone start unchecked), skip it instead of leaving an empty folder behind.
    const into = (a) => (a.op === 'move' ? path.resolve(a.dest) : a.op === 'rename' ? path.dirname(path.resolve(a.dest)) : null);
    const filesInto = (dir, list) => list.some((a) => into(a) && (into(a) === dir || into(a).startsWith(dir + path.sep)));
    const chosen = picked.filter((a) => a.op !== 'mkdir' || !filesInto(path.resolve(a.path), all) || filesInto(path.resolve(a.path), picked));
    const skippedFolders = picked.length - chosen.length;
    const uncheckedMoves = all.filter((a) => (a.op === 'move' || a.op === 'rename') && !actionIds.includes(a.id)).length;
    // US-30: nothing is permanently deleted unless the user confirmed it in a separate step.
    if (chosen.some((a) => a.op === 'delete_from_trash') && !confirmPermanent) {
      return { ok: false, errors: ['Permanently deleting from the Trash needs your confirmation first.'] };
    }
    // Re-check the exact subset the user approved, since unchecking a mkdir can break a later move.
    // Fresh git answers too: a folder that became a code project since the plan is NEVER again.
    clearRepoCache();
    // Docker, Xcode and the model cache are asked again only when an approved step touches them (they are
    // re-checked at approval so something used since the plan is refused).
    const deletes = chosen.filter((a) => a.op === 'delete_rebuildable');
    const needsXcode = chosen.some((a) => a.op === 'remove_simulator') || deletes.some((a) => isDerivedData(path.resolve(a.path), this.home));
    const xcodeNow = needsXcode ? this.findXcode() : [];
    const dockerNow = chosen.some((a) => a.op === 'remove_docker') ? this.findDocker().items : [];
    const mlNow = deletes.length ? this.findMl(this.lastPlan.namedModels) : [];
    const check = validate({ actions: chosen }, { scan: scan(this.folder), freshHash: true, findings: this.findings, profile: this.profile, home: this.home, condaExports: this.condaExports, named: this.lastPlan.named, trashDir: this.trashDir, xcode: xcodeNow, docker: dockerNow, ml: mlNow });
    if (!check.ok) {
      this.track('run_blocked', { errors: check.errors.length });
      return { ok: false, errors: check.errors.map((e) => e.message) };
    }
    // Rebuildable folders carry the recipe the validator proved, so the executor can log how to rebuild them.
    const toRun = chosen.map((a) => (check.recipes[a.id] ? { ...a, recipe: check.recipes[a.id] } : a));
    const freeBefore = this.diskFree(this.folder);
    const run = this.executor.run(toRun);
    const measuredFreed = Math.max(0, this.diskFree(this.folder) - freeBefore);
    const ran = run.results.filter((r) => r.ok).length;
    this.track('run', {
      proposed: this.lastPlan.plan.actions.length,
      approved: chosen.length,
      ran,
      failed: chosen.length - ran,
      steps: run.steps,
      bytesToBin: check.bytesFreed,
      measuredFreed,
      ...countOps(chosen),
    });
    this.lastPlan = null;
    // Something changed on disk: the next plan rescans everything.
    this.inventoryAt = 0;
    this.lastScan = null;
    // Only what actually ran counts toward what was freed (round 3 F5).
    const okIds = new Set(run.results.filter((r) => r.ok).map((r) => r.id));
    const report = this.freedReport(chosen.filter((a) => okIds.has(a.id)), check.bytesFreed, measuredFreed);
    if (uncheckedMoves && skippedFolders) {
      const zone = this.profile.zoneFor(this.folder) === 'ask' ? " They're marked ASK FIRST because this folder is an ASK zone." : '';
      const moved = `${uncheckedMoves} move${uncheckedMoves === 1 ? '' : 's'} weren't checked, so those files stayed put and I didn't create their ${skippedFolders === 1 ? 'folder' : `${skippedFolders} folders`}.${zone} Check them and approve again to move them.`;
      report.freedNote = [report.freedNote, moved].filter(Boolean).join(' ');
    }
    return { ok: true, ...run, ...report };
  }

  // US-12: FREED is the measured change on disk. Binned files free space only when the bin is emptied,
  // and a big gap between the estimate and the measurement is shown rather than hidden.
  freedReport(actions, estimatedFreed, measuredFreed) {
    const sizes = new Map(this.snapshot.files.map((f) => [f.path, f.size]));
    const binned = actions.filter((a) => a.op === 'trash_duplicate').reduce((n, a) => n + (sizes.get(a.path) || 0), 0);
    const deletedEstimate = Math.max(0, estimatedFreed - binned);
    const showBoth = deletedEstimate > 0 && Math.abs(measuredFreed - deletedEstimate) / deletedEstimate > ESTIMATE_GAP;
    const notes = [];
    const insideDocker = actions.filter((a) => a.op === 'remove_docker').reduce((n, a) => n + ((this.docker.find((d) => d.path === a.path) || {}).bytes || 0), 0);
    const docker = reportDockerFreed({ insideDocker, diskChange: measuredFreed });
    // U9: when Docker explains the gap, that one sentence is enough.
    if (docker.showBoth) notes.push(docker.text);
    else if (showBoth) notes.push(`Measured ${formatBytes(measuredFreed)} freed on disk (estimated ${formatBytes(deletedEstimate)}).`);
    if (binned) notes.push(`${formatBytes(binned)} moved to ${this.binName} frees up when you empty it.`);
    return { bytesFreed: measuredFreed, measuredFreed, estimatedFreed, binnedBytes: binned, showBoth, freedNote: notes.join(' ') };
  }

  answerBreakdown() {
    const b = breakdown(this.folder, { home: this.home, docker: this.docker });
    const names = { javascript: 'JavaScript packages', python: 'Python environments', xcode: 'Xcode build data', docker: 'Docker (unused)', ml: 'ML model caches' };
    const types = Object.entries(b.byType).map(([k, v]) => `${names[k]}: ${formatBytes(v)}`).join('\n');
    const top = b.topProjects.map((p, i) => `${i + 1}. ${path.basename(p.path)}: ${formatBytes(p.bytes)}`).join('\n');
    const blocked = b.unreadable.map((u) => `${u.path}: ${u.howToFix}`).join('\n');
    const summary = `Here's where your space went. Nothing has changed yet.\n${types}\nLargest folders:\n${top}${blocked ? `\nI couldn't read:\n${blocked}` : ''}\nSay "free up space" and I'll plan the part I can safely get back.`;
    this.track('breakdown', { projects: b.topProjects.length, unreadable: b.unreadable.length });
    return { mode: this.mode, planId: null, summary, breakdown: b, actions: [], questions: [], attempts: [], bytesFreed: 0, needsApproval: [], warnings: [] };
  }

  // US-15: rebuild something we deleted, from the recipe the proof saved. Logged as a count, never a path.
  // The page names a deleted folder's recipe; the command that runs always comes from our own record (F1).
  rebuild(request, { run } = {}) {
    this.inventoryAt = 0; // a rebuilt folder is back: look again next time
    this.lastScan = null;
    const recorded = this.executor.recordedRecipe(request);
    if (!recorded) return { ok: false, message: 'I can only rebuild a folder I deleted myself, using the command I saved when I deleted it.' };
    // US-21: rebuilds are logged by category (never the path), so the pivot test can see they work.
    const category = /^(npm|yarn|pnpm)\b/.test(recorded.command) ? 'javascript' : /^(python3?|pip|uv|poetry|conda)\b/.test(recorded.command) ? 'python' : 'other';
    return rebuild(recorded, { ...(run && { run }), record: ({ event, ok, ms }) => this.track(event, { ok, ms, category }) });
  }

  undoAction(batchId, actionId) {
    this.inventoryAt = 0; // files came back or were rebuilt: look again next time
    this.lastScan = null;
    const result = this.executor.undoAction(batchId, actionId);
    this.track('undo_one', { undone: result.undone });
    return result;
  }

  undo() {
    this.inventoryAt = 0; // files came back or were rebuilt: look again next time
    this.lastScan = null;
    const result = this.executor.undoLast();
    this.track('undo', { undone: result.undone, needsRebuild: result.needsRebuild.length });
    return result;
  }
}

// A new folder whose every move or rename was cut (the 500-step cap) or replaced (an answer) would be created
// empty, so it's dropped. A folder that never had any file going into it was asked for on its own and stays.
function dropOrphanFolders(before, after) {
  const into = (a) => (a && (a.op === 'move' ? a.dest : a.op === 'rename' && typeof a.dest === 'string' ? path.dirname(a.dest) : null));
  const fed = (list, dir) => list.some((a) => {
    const d = into(a);
    return typeof d === 'string' && typeof dir === 'string' && (path.resolve(d) === path.resolve(dir) || path.resolve(d).startsWith(path.resolve(dir) + path.sep));
  });
  return after.filter((a) => !(a && a.op === 'mkdir') || !fed(before, a.path) || fed(after, a.path));
}

function folderMtime(folder) {
  try {
    return fs.statSync(folder).mtimeMs;
  } catch {
    return null;
  }
}

module.exports = { Engine };
