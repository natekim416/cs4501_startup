// Turns a plain-English request into a structured action plan.
// With an Anthropic API key it asks Claude; without one it falls back to an offline
// rule-based planner so the app can still be demoed (shown as DEMO MODE in the UI).
const path = require('path');
const { projectInfo } = require('./devclutter');
const { courseCodes } = require('./intent');

const MODEL = 'claude-opus-5-5';
// Files per part. Moves come back grouped, so a part this size stays well under the 16k-token answer cap;
// 400 leaves room under the checker's 500 steps for folders and other steps (anything over is cut to 500).
const MAX_FILES_IN_PROMPT = 400;

const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'actions', 'moves', 'questions'],
  properties: {
    summary: { type: 'string' },
    // Grouped moves: one entry per destination folder (far fewer tokens than one action per file). The app
    // turns each into ordinary move actions before anything checks the plan.
    moves: { type: 'array', items: null },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'op', 'path', 'dest', 'keep', 'reason'],
        properties: {
          id: { type: 'string' },
          op: { type: 'string', enum: ['mkdir', 'move', 'rename', 'trash_duplicate', 'quarantine', 'delete_rebuildable', 'clear_cache', 'delete_from_trash', 'remove_simulator', 'remove_docker'] },
          path: { type: 'string' },
          dest: { type: 'string' },
          keep: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'options', 'memo', 'if_chosen'],
        properties: {
          text: { type: 'string' },
          memo: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          if_chosen: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['option', 'actions', 'moves'], properties: { option: { type: 'string' }, actions: { type: 'array', items: null }, moves: { type: 'array', items: null } } } },
        },
      },
    },
  },
};
// An answer is applied without asking Claude again, so each option carries the exact actions it adds.
PLAN_SCHEMA.properties.questions.items.properties.if_chosen.items.properties.actions.items = PLAN_SCHEMA.properties.actions.items;
const MOVE_GROUP = {
  type: 'object',
  additionalProperties: false,
  required: ['files', 'dest', 'reason'],
  properties: { files: { type: 'array', items: { type: 'string' } }, dest: { type: 'string' }, reason: { type: 'string' } },
};
PLAN_SCHEMA.properties.moves.items = MOVE_GROUP;
PLAN_SCHEMA.properties.questions.items.properties.if_chosen.items.properties.moves.items = MOVE_GROUP;

const SYSTEM = `You are Cleanasaurus, a careful file-organizing assistant that runs on the user's own computer.
You turn the user's request into a plan of file actions. You never touch files yourself: a validator checks your plan, then the user approves it.

How to name things (use "" for fields an op does not use):
- A file in the folder being cleaned: its id from the files list, e.g. "f12", in "path" and "keep".
- A folder inside the folder being cleaned: its path relative to that folder, e.g. "School/CS2150", in "path" for mkdir and in "dest" for move. For rename, "dest" is the new path relative to the folder.
- Anything else (rebuildable_items, package_caches, trash_items, ml_models, docker_items, xcode_items): the exact path or id given.
- files rows are [id, path relative to the folder, bytes, modified date, duplicate group (0 = none), first_page_course (only when present)]. duplicate_groups list file ids.

Moving files: put moves in "moves", one entry per destination folder: {"files": [file ids], "dest": relative folder, "reason": one short reason for the group}. Create the folder with a mkdir action. Use a "move" action only for a file that needs its own reason. The same goes for "if_chosen" entries.

Actions:
- mkdir: create folder "path".
- move: move file "path" into existing folder "dest" (create it with an earlier mkdir if needed). Prefer "moves" groups.
- rename: rename file "path" to the full new path "dest".
- trash_duplicate: remove "path" because it is byte-identical to "keep". Only use for files listed in the same duplicate group.
- quarantine: isolate "path". Only for files listed in malware_findings.
- clear_cache: empty the package-manager cache folder "path". Only for paths listed in package_caches, and only if the user asks about caches or wants as much space as possible.
- delete_from_trash: permanently delete "path", an item already in the user's Trash. Only for paths listed in trash_items, and only when the user asks to empty the Trash or permanently delete trashed files. It can't be undone; the user must confirm it separately.
- delete_rebuildable: permanently delete the folder "path" because it can be rebuilt. Only for items listed in rebuildable_items, or Xcode DerivedData folders listed in xcode_items. The validator re-checks the rebuild proof (gitignored, lockfile present, no secrets, project unchanged for 30 days, no uncommitted work) and rejects anything it can't prove.
- delete_rebuildable also covers a downloaded ML model folder listed in ml_models (it re-downloads when loaded). Only if the user asks about models, Hugging Face, ML caches, or wants as much space as possible.
- remove_docker: remove the Docker image or build cache "path" (an id like docker-image:abc123 or docker:build-cache). Only for items listed in docker_items, and only if the user asks about Docker, or wants as much space as possible. Never volumes.
- remove_simulator: remove the simulator runtime "path" (an id like simulator:com.apple.CoreSimulator.SimRuntime.iOS-16-0) and its devices. Only for simulator runtimes listed in xcode_items, and only if the user asks about Xcode or simulators, or wants as much space as possible.

Rules:
- Every action needs a short, plain-English "reason" of at most 10 words.
- Write "summary" as short bullet points, never a paragraph. First line: "Frees about <size>:". Then one "- " bullet per kind of thing removed, at most 10 words each, size first (e.g. "- 775 MB: npm cache (re-downloads when needed)"). If anything is left alone or worth checking, add a line "Left alone:" or "Check yourself:" followed by the same kind of short bullets. Put each bullet on its own line. No full sentences of explanation; the plan card shows the details.
- Only put new folders and moved files inside the allowed destination roots.
- Never act on files in "never" zones. Files in "ask" zones are allowed but the user will be asked.
- ~/Library is a never zone. The only exceptions are the exact paths in xcode_items; never anything else there, and never Xcode Archives.
- Follow the user's saved preferences.
- Never propose any action inside a folder listed in protected_projects (names, or patterns like capstone-*). The user asked to always keep them, and the validator will reject it.
- Don't propose deleting anything in a project with uncommitted: true or last_changed_days under 30 unless the user named that project; the validator will reject it anyway.
- If the user says which classes or projects they're done with, delete only artifacts from those projects (use the "projects" list; course codes like "CS 3140" match folder names like cs3140-hw1). Put the project name at the start of each reason. If you can't tell which projects they mean, ask with the candidate projects as options instead of guessing.
- A file with first_page_course is a PDF whose first page the app read on this Mac because the user opted in: it's the course code printed there, and "none" means page 1 had no course code. When sorting school files, treat it like a course code in the file name (move the file to School/CS2150 for "CS 2150") and start the reason with "course code on page 1: CS 2150". Put a "none" file in School/Unsorted, or ask.
- Exact duplicates (same duplicate group) in ordinary folders are not a question: add trash_duplicate for each extra copy, keeping the copy in the better place (the user can uncheck it, and it goes to the Trash). Ask only when a copy is inside a project or app folder where removing it could break something, and then ask once for all of them, with memo "Duplicates" and the options "Remove the extra copies" and "Leave them alone".
- If something is ambiguous or unusual (files that look like versions of each other, a request that could mean two things), do not guess: add a question with 2-4 short options and leave those files alone. Give each question a "memo": a 2-5 word topic label for DINO MEMORY, e.g. "Trash cleanup" or "Resume versions"; reuse the same memo when asking about the same topic again. Also give "if_chosen": one entry per option with the exact actions to add if the user picks it (an empty list if that option adds nothing). These actions follow every rule above, are not also in "actions", and have ids unique across the whole plan. The user's answer is applied from this list without asking you again.
- If you receive validator errors, fix exactly those problems and return the full corrected plan.`;

// Course code, age, and uncommitted work for a project, so Claude can match "done with CS 3140"
// and avoid proposing work in progress. The validator still checks all of it independently.
// memo: the engine's per-scan map, so git and the last-change walk run once per project, not per part and try.
function describeProject(project, memo = null) {
  if (memo && memo.has(project)) return memo.get(project);
  const info = projectInfo(project);
  const code = courseCodes(path.basename(project))[0];
  const out = { course: code ? `${code.replace(/\d+$/, '').toUpperCase()} ${code.match(/\d+$/)[0]}` : null, last_changed_days: info.lastChangedDays, uncommitted: info.uncommitted };
  if (memo) memo.set(project, out);
  return out;
}

// Short ids for the folder's files ("f0", "f1", ...), from the whole scan so every part uses the same ones.
function fileRefs(scan) {
  const idOf = new Map();
  const pathOf = new Map();
  scan.files.forEach((f, i) => {
    idOf.set(f.path, `f${i}`);
    pathOf.set(`f${i}`, f.path);
  });
  return { idOf, pathOf };
}

// The part of the request that is the same for every part and every retry: it's cached by the API.
function folderContext(scan, profile) {
  return {
    folder: scan.root,
    existing_subfolders: [...scan.dirs].sort(),
    zones: profile.data.zones,
    allowed_destination_roots: profile.data.targetPlan.destRoots.length ? profile.data.targetPlan.destRoots : [scan.root],
    target_plan_notes: profile.data.targetPlan.notes,
    saved_preferences: profile.data.preferences,
    protected_projects: profile.data.protected || [],
  };
}

// This part's files as compact rows, plus the items outside the folder (absolute paths or ids).
function summarizeScan(scan, findings, profile, dev = [], caches = [], trashItems = [], xcode = [], docker = [], ml = [], refs = fileRefs(scan), projectMemo = null) {
  const dupIndex = new Map();
  scan.duplicates.forEach((g, i) => g.files.forEach((f) => dupIndex.set(f, i + 1)));
  const ref = (p) => refs.idOf.get(p) || p;
  // A part keeps whole duplicate groups, so it can run a little over MAX_FILES_IN_PROMPT; this is the hard cap.
  const shown = scan.files.slice(0, MAX_FILES_IN_PROMPT * 2);
  const files = shown.map((f) => {
    const row = [ref(f.path), f.rel || path.relative(scan.root, f.path), f.size, f.modified.slice(0, 10), dupIndex.get(f.path) || 0];
    // US-23: only the course code page 1 gave, never the page's text, and only for opted-in folders.
    if (f.firstPage) row.push(f.firstPage.course === 'Unsorted' ? 'none' : f.firstPage.course.replace(/^([A-Z]+)(\d+)$/, '$1 $2'));
    return row;
  });
  return {
    files,
    files_omitted: Math.max(0, scan.files.length - shown.length),
    duplicate_groups: scan.duplicates.map((g, i) => ({ group: i + 1, files: g.files.map(ref) })),
    malware_findings: findings.map((f) => ({ path: ref(f.path), evidence: f.evidence })),
    rebuildable_items: dev.filter((d) => d.label === 'rebuildable').map((d) => ({ path: d.path, project: path.basename(d.project), bytes: d.bytes, how: d.reason, ...describeProject(d.project, projectMemo) })),
    projects: [...new Set(dev.map((d) => d.project))].map((p) => ({ name: path.basename(p), ...describeProject(p, projectMemo) })),
    package_caches: caches.map((c) => ({ path: c.path, bytes: c.bytes, how: c.reason })),
    trash_items: trashItems.slice(0, 400).map((t) => ({ path: t.path, bytes: t.bytes })),
    ml_models: ml.filter((x) => x.offered).map((x) => ({ path: x.path, model: x.model, bytes: x.bytes, last_used_days: x.days, how: x.reason })),
    docker_items: docker.map((d) => ({ path: d.path, name: d.name, bytes: d.bytes, how: d.reason })),
    xcode_items: xcode.map((x) => ({ path: x.path, kind: x.type === 'simulator' ? 'simulator runtime' : 'Xcode DerivedData', bytes: x.bytes, how: x.reason })),
  };
}

// The request: cached system prompt, cached folder context, then this part. Exported so tests read it the
// same way Claude does.
function buildRequest({ request, scan, dev, caches, trashItems = [], xcode = [], docker = [], ml = [], findings, profile, previous, refs, projectMemo }) {
  const part = summarizeScan(scan, findings, profile, dev, caches, trashItems, xcode, docker, ml, refs || fileRefs(scan), projectMemo);
  const content = [
    { type: 'text', text: `Folder context (the same for every part):\n${JSON.stringify(folderContext(scan, profile))}`, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: `User request: ${request}\n\nThis part (file names and metadata only):\n${JSON.stringify(part)}` },
  ];
  const messages = [{ role: 'user', content }];
  // A retry keeps the earlier turns as they were (the cached prefix still matches) and adds Claude's plan as
  // its own turn, then only the checker's errors.
  if (previous) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(previous.plan) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: `Your previous plan FAILED validation:\n${previous.errors.map((e) => `- ${e.action ? `[${e.action}] ` : ''}${e.message}`).join('\n')}\n\nReturn a corrected full plan.` }] });
  }
  return {
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: PLAN_SCHEMA } },
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages,
  };
}

// The SDK loads only when Claude is first used (local and demo modes never need it; it cost ~55 ms at startup).
function makeClient(apiKey) {
  const Anthropic = require('@anthropic-ai/sdk');
  return new Anthropic({ apiKey, maxRetries: 1 });
}

async function llmPlan(args) {
  const { apiKey, signal, onStarted, client = makeClient(apiKey) } = args;
  // signal: the engine aborts it on timeout, so a slow request stops (and stops billing) instead of running on.
  // One SDK retry for a busy or failed connection (429, 5xx, network) before an answer starts streaming
  // (review #4); the abort signal still stops it on timeout.
  const options = { signal, maxRetries: 1 };
  const body = buildRequest(args);
  let response;
  try {
    // Streamed, so a long answer never hits an HTTP timeout. (Test stand-ins only have create.)
    if (typeof client.beta.messages.stream === 'function') {
      const stream = client.beta.messages.stream(body, options);
      // message_start arrives once the input (and so the cache) is processed: other parts may start now.
      if (onStarted) stream.on('streamEvent', (event) => event.type === 'message_start' && onStarted());
      response = await stream.finalMessage();
    } else {
      response = await client.beta.messages.create(body, options);
    }
    if (onStarted) onStarted();
  } catch (err) {
    if (signal && signal.aborted) throw err;
    throw new Error(friendlyApiError(err));
  }
  if (response.stop_reason === 'refusal') throw new Error('The model declined this request.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return JSON.parse(text);
  } catch {
    // Unparseable output becomes a validation error so the retry loop can fix it.
    return { summary: '', actions: null, questions: [] };
  }
}

// Claude names files by id and folders by relative path (fewer tokens). Turn them back into absolute paths
// before anything checks the plan. A path with ".." is left as written, so the checker still rejects it.
function expandRefs(plan, { scan, refs }) {
  const { pathOf } = refs || fileRefs(scan);
  const dotDot = (v) => v.split(/[\\/]/).includes('..');
  const expand = (v) => {
    if (typeof v !== 'string' || !v) return v;
    if (pathOf.has(v)) return pathOf.get(v);
    if (path.isAbsolute(v) || dotDot(v)) return v;
    return path.join(scan.root, v);
  };
  // Ids name files only, so they're read only where a file goes ("path" of a file op, "keep"). A folder
  // called "f3" in mkdir or dest stays a folder name (review #9).
  const asFolder = (v) => (typeof v !== 'string' || !v || path.isAbsolute(v) || dotDot(v) ? v : path.join(scan.root, v));
  const fix = (a) => {
    if (!a || typeof a !== 'object') return;
    if (a.op === 'mkdir') a.path = asFolder(a.path);
    else if (a.op !== 'remove_docker' && a.op !== 'remove_simulator') a.path = expand(a.path);
    if (a.op === 'move' || a.op === 'rename') a.dest = asFolder(a.dest);
    if (a.op === 'trash_duplicate') a.keep = expand(a.keep);
  };
  // Each group becomes one ordinary move per file, after the plan's own actions (so its mkdirs come first),
  // with an id that names the file ("mv-f12"), so a checker error points at the right file.
  const ungroup = (holder) => {
    if (!holder || typeof holder !== 'object' || !Array.isArray(holder.moves)) return;
    if (!Array.isArray(holder.actions)) holder.actions = holder.actions == null ? [] : holder.actions;
    if (!Array.isArray(holder.actions)) return; // not a plan shape: the checker reports it
    for (const g of holder.moves) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.files)) continue;
      for (const f of g.files) {
        holder.actions.push({ id: `mv-${f}`, op: 'move', path: f, dest: g.dest, keep: '', reason: typeof g.reason === 'string' ? g.reason : '' });
      }
    }
    delete holder.moves;
  };
  ungroup(plan);
  for (const q of Array.isArray(plan.questions) ? plan.questions : []) for (const c of (q && Array.isArray(q.if_chosen) ? q.if_chosen : [])) ungroup(c);
  for (const a of Array.isArray(plan.actions) ? plan.actions : []) fix(a);
  for (const q of Array.isArray(plan.questions) ? plan.questions : []) {
    for (const c of (q && Array.isArray(q.if_chosen) ? q.if_chosen : [])) for (const a of (c && Array.isArray(c.actions) ? c.actions : [])) fix(a);
  }
  return plan;
}

// Red-team F13: what the user sees when Claude can't be reached. Never the raw response, which can
// carry request ids and internal error JSON.
function friendlyApiError(err) {
  const status = err && err.status;
  const code = err && (err.code || (err.cause && err.cause.code));
  if (/credit balance is too low/i.test(String(err && err.message))) return "The Anthropic account behind this API key is out of credit, so Claude can't plan right now. Add credit in the Anthropic Console, or turn on LOCAL to keep cleaning with on-device rules.";
  if (status === 429) return 'Claude is busy right now (too many requests). Try again in a minute.';
  if (status === 401 || status === 403) return "Claude didn't accept the API key. Check the key in the .env file.";
  if (status >= 500 || status === 529) return 'Claude is having trouble right now. Try again in a few minutes.';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(String(code)) || /timed? ?out|network|fetch failed/i.test(String(err && err.message))) {
    return "I couldn't reach Claude. Check your internet connection and try again.";
  }
  return `Claude returned an error${status ? ` (${status})` : ''}. Try again.`;
}

// ---------- Offline demo planner (no LLM) ----------

const CATEGORIES = [
  ['Images', ['.jpg', '.jpeg', '.png', '.gif', '.heic', '.webp']],
  ['Music', ['.mp3', '.wav', '.aiff', '.flac', '.m4a']],
  ['Video', ['.mp4', '.mov', '.mkv']],
  ['Documents', ['.pdf', '.doc', '.docx', '.pages', '.txt', '.pptx', '.key', '.xlsx']],
  ['Installers', ['.dmg', '.pkg', '.zip']],
];
const COURSE = /(?<![A-Za-z])([A-Z]{2,4})[ _-]?(\d{4})(?!\d)/i;
// Camera and screenshot names look like course codes (IMG_4802, DSC_1234); they never name a class (U3).
const CAMERA = /^(img|dsc|dscn|dscf|mov|vid|pxl|scn|dji|gopr|mvi|cimg|wp|photo|screen)$/i;

function demoPlan({ request, scan, dev = [], caches = [], trashItems = [], xcode = [], docker = [], dockerMessage = null, ml = [], findings, profile, previous, intent = { matched: [], isIntent: false } }) {
  const want = (re) => re.test(request);
  // "I'm done with the robotics class" is a cleanup, not a request to sort files (U5b).
  const sortSchool = !want(/done with|finished with|over with/i) && want(/school|class|course|lecture/i);
  const sortAll = want(/organi[sz]e|sort|tidy|clean up|folders?/i);
  const doneWith = want(/done with|finished with|over with/i);
  // U6: natural wording ("delete my old node_modules", "my disk is full") is a space request too.
  const dedupe = want(/dup|space|storage|clean|free|copies|delete|remove|node_modules|venv|reclaim|disk|full|\bgb\b/i) || doneWith;
  // U5: when the request is clearly about code (projects, build folders), it stays on dev clutter: no
  // quarantine, duplicate, or document-version detours.
  const devIntent = doneWith || want(/node_modules|venv|build folders?|dependenc|projects?\b/i);
  const root = profile.data.targetPlan.destRoots[0] || scan.root;
  const actions = [];
  const questions = [];
  const made = new Set(scan.dirs.map((d) => path.join(scan.root, d)));
  const gone = new Set();
  // US-04: files inside a protected folder are left alone (the validator would reject them anyway).
  const guarded = (p) => Boolean(profile.protectedBy && profile.protectedBy(p, scan.root));
  let n = 0;
  // On a retry, leave out anything the validator already rejected instead of proposing it again.
  const rejected = new Set();
  if (previous && Array.isArray(previous.plan.actions)) {
    const bad = new Set(previous.errors.map((e) => e.action));
    for (const a of previous.plan.actions) if (bad.has(a.id)) rejected.add(`${a.op}:${a.path}`);
  }
  const add = (a) => {
    if (!rejected.has(`${a.op}:${a.path}`)) actions.push({ id: `a${++n}`, dest: '', keep: '', ...a });
  };
  const ensureDir = (dir) => {
    if (made.has(dir)) return;
    if (!made.has(path.dirname(dir)) && path.dirname(dir) !== scan.root) ensureDir(path.dirname(dir));
    made.add(dir);
    add({ op: 'mkdir', path: dir, reason: `New folder for ${path.basename(dir)}` });
  };

  // US-30: only when asked to empty the Trash; nothing else in the plan.
  if (want(/(empty|clear|delete).*(trash|bin)|(trash|bin).*(empty|for good|permanent)/i)) {
    for (const t of trashItems) add({ op: 'delete_from_trash', path: t.path, reason: `${t.name} is already in the Trash` });
    return { summary: trashItems.length ? `Your Trash has ${trashItems.length} item(s). Check the ones to delete for good.` : 'Your Trash is empty.', actions, questions };
  }
  // US-10: an ML-cache request plans only downloaded models the ML check offered.
  if (want(/hugging ?face|pytorch|\bmodels?\b|ml cache/i) || ml.some((x) => x.named)) {
    // Naming a model means that model only (N2).
    const offered = ml.some((x) => x.named) ? ml.filter((x) => x.named) : ml.filter((x) => x.offered);
    for (const x of offered) add({ op: 'delete_rebuildable', path: x.path, reason: x.reason });
    const named = ml.some((x) => x.named);
    const summary = named ? `Here's the model you named: ${offered.map((x) => x.model).join(', ')}. It re-downloads the next time you load it.` : offered.length ? `I found ${offered.length} downloaded model(s) you haven't used in 30 days.` : "I didn't find any downloaded models you haven't used in 30 days.";
    return { summary, actions, questions };
  }
  // US-09: a Docker request plans only Docker's own clutter, nothing in the folder.
  if (want(/docker|containers?\b|images?\b.*docker/i)) {
    for (const d of docker) add({ op: 'remove_docker', path: d.path, reason: d.reason });
    const summary = dockerMessage || (docker.length ? `I found ${docker.length} Docker item(s) nothing uses. Volumes are never touched.` : "I didn't find any Docker images or build cache that nothing uses.");
    return { summary, actions, questions };
  }
  // US-08: an Xcode request plans only Xcode's own clutter, nothing in the folder.
  if (want(/xcode|simulators?|derived ?data/i)) {
    for (const x of xcode) add({ op: x.type === 'simulator' ? 'remove_simulator' : 'delete_rebuildable', path: x.path, reason: x.reason });
    return { summary: xcode.length ? `I found ${xcode.length} Xcode item(s) you haven't used in a while.` : "I didn't find any Xcode build data or simulators you haven't used in a while.", actions, questions };
  }
  if (want(/cache/i)) {
    for (const c of caches) add({ op: 'clear_cache', path: c.path, reason: c.reason });
  }
  for (const f of devIntent ? [] : findings) {
    if (guarded(f.path)) continue;
    add({ op: 'quarantine', path: f.path, reason: f.evidence.join('; ') });
    gone.add(f.path);
  }
  if (dedupe) {
    // Rebuildable dev folders first: that's where the space is. If the request names projects
    // ("done with CS 3140"), only those; if it's ambiguous, ask instead.
    if (intent.ambiguous) questions.push(intent.ambiguous);
    const named = new Set(intent.matched);
    // "delete my old node_modules" means node_modules; "my venvs" means Python environments (N4).
    const onlyType = want(/node_modules/i) && !want(/venv|python|conda/i) ? 'node_modules' : want(/venv|python|conda/i) && !want(/node_modules/i) ? 'python' : null;
    for (const d of dev) {
      if (d.label !== 'rebuildable' || rejected.has(d.path) || intent.ambiguous) continue;
      if (onlyType === 'node_modules' && d.type !== 'node_modules') continue;
      if (onlyType === 'python' && !['python-venv', 'conda-env'].includes(d.type)) continue;
      const project = path.basename(d.project);
      if (doneWith && !named.has(project)) continue;
      if ((intent.kept || []).includes(project)) continue;
      const why = named.has(project) ? `${project}: you said you're done with it. ${d.reason}` : `${project}: ${d.reason}`;
      add({ op: 'delete_rebuildable', path: d.path, project, reason: why });
    }
    // U1: a general space request also offers what Docker, old models, and Xcode can give back. Not for a
    // request about duplicates or organizing (N1).
    const spaceIntent = want(/space|storage|free up|reclaim|disk|full|\bgb\b|as much|everything/i) && !want(/dup|copies|organi[sz]e|sort|tidy/i);
    if (spaceIntent && !devIntent && !intent.matched.length) {
      for (const d of docker) add({ op: 'remove_docker', path: d.path, reason: d.reason });
      for (const x of ml.filter((m) => m.offered)) add({ op: 'delete_rebuildable', path: x.path, reason: x.reason });
      for (const x of xcode) add({ op: x.type === 'simulator' ? 'remove_simulator' : 'delete_rebuildable', path: x.path, reason: x.reason });
      if (want(/as much|everything|\d+\s*gb/i) && !want(/cache/i)) for (const c of caches) add({ op: 'clear_cache', path: c.path, reason: c.reason });
    }
    for (const g of devIntent ? [] : scan.duplicates) {
      const [keep, ...rest] = g.files;
      for (const p of rest) {
        if (gone.has(p) || gone.has(keep) || guarded(p)) continue;
        // Identical files inside code projects (a LICENSE, an index.js) aren't clutter.
        if (profile.zoneFor(p) === 'never' || profile.zoneFor(keep) === 'never') continue;
        add({ op: 'trash_duplicate', path: p, keep, reason: `Exact copy of ${path.basename(keep)}` });
        gone.add(p);
      }
    }
  }
  // Similar names with different contents are versions: ask instead of guessing. Only when organizing (U5).
  const byStem = new Map();
  for (const f of sortSchool || sortAll ? scan.files : []) {
    // Files inside code projects are source, not versions of a document.
    if (profile.zoneFor(f.path) === 'never' || guarded(f.path)) continue;
    const stem = f.name.toLowerCase().replace(/\s*\(\d+\)|[-_ ]?(final|v\d+|copy)(?=[-_ .(]|$)/gi, '');
    if (!byStem.has(stem)) byStem.set(stem, []);
    byStem.get(stem).push(f);
  }
  const versionFiles = new Set();
  for (const group of byStem.values()) {
    const unique = new Set(group.map((f) => f.sha256 || `${f.size}`));
    if (group.length < 2 || unique.size < 2) continue;
    const text = `I found ${group.length} different versions of "${group[0].name}". What should I do with them?`;
    const answer = profile.data.preferences.find((p) => p.startsWith(text.replace(/\?$/, '')));
    if (!answer) {
      group.forEach((f) => versionFiles.add(f.path));
      questions.push({ text, options: ['Keep all of them', 'Keep only the newest', 'Put them in a Versions folder'] });
    } else if (!answer.endsWith('Keep all of them')) {
      const newest = [...group].sort((a, b) => b.modified.localeCompare(a.modified))[0];
      const dir = path.join(root, answer.endsWith('Keep only the newest') ? 'Old versions' : 'Versions');
      ensureDir(dir);
      for (const f of group) {
        versionFiles.add(f.path);
        if (answer.endsWith('Keep only the newest') && f === newest) continue;
        add({ op: 'move', path: f.path, dest: dir, reason: `You said: ${answer.split(': ').pop()}` });
      }
    }
  }
  if (sortSchool || sortAll) {
    for (const f of scan.files) {
      if (gone.has(f.path) || versionFiles.has(f.path) || f.isBundle || guarded(f.path)) continue;
      if (path.dirname(f.path) !== scan.root) continue; // only tidy the top level
      // US-23: the engine read page 1 only for an opted-in PDF whose name doesn't say the class, so page 1
      // decides. With no code there, a school request puts it in School/Unsorted; a general tidy-up files it by type.
      const page = f.firstPage && (f.firstPage.course !== 'Unsorted' || sortSchool) ? f.firstPage : null;
      const hit = f.firstPage ? null : f.name.match(COURSE);
      const course = hit && !CAMERA.test(hit[1]) ? hit : null;
      let dir = null;
      if (page) {
        dir = path.join(root, 'School', page.course);
      } else if (course && (sortSchool || sortAll)) {
        dir = path.join(root, 'School', `${course[1].toUpperCase()}${course[2]}`);
      } else if (sortAll) {
        const cat = CATEGORIES.find(([, exts]) => exts.includes(f.ext));
        if (cat) dir = path.join(root, cat[0]);
      }
      if (!dir) continue;
      ensureDir(dir);
      add({ op: 'move', path: f.path, dest: dir, reason: page ? page.reason : course ? `Matches class ${course[1].toUpperCase()} ${course[2]}` : `${path.basename(dir)} file` });
    }
  }
  // The engine adds "(User picked …)" to the request after a question; that's internal, not for the reply (U14).
  const asked = request.includes(' (User ') ? request.slice(0, request.indexOf(' (User ')) : request;
  const summary = actions.length ? `Here's my plan for "${asked}".` : 'I could not find anything to do for that request.';
  return { summary, actions, questions };
}

// An injected client (tests, or a future server proxy) also means "use the LLM".
// US-20: what the app says once when local mode is turned on.
function localModeNotice() {
  return "Local mode is on: nothing leaves your laptop, not even file names. Plans use on-device rules, so they may be slower or less accurate than Claude's.";
}

async function makePlan(args) {
  // US-20: in local mode nothing goes over the network; the on-device planner makes the plan.
  if (args.local) return { mode: 'local', plan: demoPlan(args) };
  if (args.apiKey || args.client) return { mode: 'llm', plan: await llmPlan(args) };
  return { mode: 'demo', plan: demoPlan(args) };
}

// US-22: a big folder is planned in batches small enough for one request each.
// Parts of up to `size` files. Members of one duplicate group always land in the same part, so trashing a
// copy can be planned against its kept copy (a part may run over by the size of one group).
function batches(files, size = MAX_FILES_IN_PROMPT, duplicates = []) {
  const groupOf = new Map();
  for (const g of duplicates) for (const f of g.files) groupOf.set(f, g.files);
  const byPath = new Map(files.map((f) => [f.path, f]));
  const placed = new Set();
  const out = [];
  let current = [];
  for (const f of files) {
    if (placed.has(f.path)) continue;
    const unit = (groupOf.get(f.path) || [f.path]).map((p) => byPath.get(p)).filter((x) => x && !placed.has(x.path));
    if (current.length && current.length + unit.length > size) {
      out.push(current);
      current = [];
    }
    for (const x of unit) {
      placed.add(x.path);
      current.push(x);
    }
  }
  if (current.length) out.push(current);
  return out;
}

// US-22: one plan from the batch results. A batch that still failed becomes a question instead of hiding
// the batches that worked.
function mergeBatchPlans(results) {
  const actions = [];
  const questions = [];
  const seen = new Set();
  const failed = [];
  results.forEach((r, i) => {
    // The same action from two batches is planned once.
    if (r.ok) {
      for (const a of r.actions || []) {
        const key = a && a.op && a.path ? `${a.op}|${a.path}` : null;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        actions.push(a);
      }
      // A part's own questions (look-alike versions and the like) are kept, not dropped.
      questions.push(...(r.questions || []));
    } else if (!r.skipped) failed.push(i + 1);
  });
  // No raw checker text here: it can carry full paths (round 3 F6). The Safety Log has the details.
  if (failed.length) {
    const parts = failed.length === 1 ? `part ${failed[0]}` : `parts ${failed.join(', ')}`;
    questions.push({ text: `I couldn't make a safe plan for ${parts} of this folder, so I left ${failed.length === 1 ? 'it' : 'them'} out. The rest is ready.`, options: ['OK'], info: true });
  }
  return { actions, questions: mergeQuestions(questions) };
}

const stepKey = (a) => (a && a.op && a.path ? `${a.op}|${a.path}` : JSON.stringify(a));

// Each part asks on its own, so the same question ("Duplicates": remove or leave?) came back once per part.
// Questions with the same memo and the same options become one; answering it applies every part's choice.
function mergeQuestions(questions) {
  const out = [];
  const byKey = new Map();
  for (const q of questions) {
    const memo = q && typeof q.memo === 'string' ? q.memo.trim().toLowerCase() : '';
    const key = memo && Array.isArray(q.options) ? `${memo}|${q.options.join('|')}` : null;
    const into = key && byKey.get(key);
    if (!into) {
      const copy = { ...q, ...(Array.isArray(q.if_chosen) ? { if_chosen: q.if_chosen.map((c) => (c && typeof c === 'object' ? { ...c, actions: [...(c.actions || [])] } : c)) } : {}) };
      if (key) byKey.set(key, copy);
      out.push(copy);
      continue;
    }
    for (const c of Array.isArray(q.if_chosen) ? q.if_chosen : []) {
      if (!c || typeof c !== 'object') continue;
      const same = (into.if_chosen || []).find((x) => x && x.option === c.option);
      // Each part's option creates its own folders, so the same step (e.g. "mkdir Archive") appears once
      // per part: keep it once, or the checker refuses the answer as a duplicate step (review R3 #1).
      if (same) {
        const have = new Set(same.actions.map(stepKey));
        for (const a of c.actions || []) if (!have.has(stepKey(a))) {
          have.add(stepKey(a));
          same.actions.push(a);
        }
      } else (into.if_chosen = into.if_chosen || []).push({ ...c, actions: [...(c.actions || [])] });
    }
    into.mergedParts = (into.mergedParts || 1) + 1;
  }
  // The text came from the first part; say the answer covers the others too (review R3 #2).
  return out.map((q) => (q.mergedParts > 1 ? (({ mergedParts, ...rest }) => ({ ...rest, text: `${rest.text} (This also covers the same question in ${mergedParts - 1} other part${mergedParts === 2 ? '' : 's'} of this folder.)` }))(q) : q));
}

module.exports = { makeClient, localModeNotice, batches, mergeBatchPlans, MAX_FILES_IN_PROMPT, makePlan, demoPlan, PLAN_SCHEMA, MODEL, buildRequest, expandRefs, fileRefs, SYSTEM };
