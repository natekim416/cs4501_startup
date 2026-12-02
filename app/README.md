# Cleanasaurus MVP

A local desktop app (Electron) where an 8-bit maid T-rex chatbot cleans, organizes, and malware-checks your files from plain-English requests. Every plan the LLM writes goes through a validator before you see it. Failed plans go back to the LLM automatically (up to 3 tries), and when it's still stuck or sees something strange, it asks you and remembers the answer.

No server or backend service is needed. Everything runs on your computer.

![Cleanasaurus screenshot](docs/screenshot.png)

## Run it

```bash
cd app
npm install
npm run demo        # creates a messy fake folder at ~/CleanasaurusDemo/Downloads and opens the app on it
npm start           # opens the app; press ▶ TOUR for the guided tour or a poster benchmark scenario
npm test            # 129 tests: 101 pass, 28 todo for stories not built yet; one file per user story, plus MIN-1 … MIN-9, LLM-1 … LLM-7, REG-1 … REG-5
npm run test:todos  # fails if a todo test passes (it couldn't be testing its story)
npm run test:coverage  # same, with line and branch coverage (backend: 96.0% lines)
npm run test:live   # 5 tests against the real Claude API; needs ANTHROPIC_API_KEY in the repo root .env, skipped otherwise
npm run dev-demo    # creates fake dev projects at ~/CleanasaurusDemo/code (old, active, dirty, no lockfile, .env, a VM) and opens the app
npm run poster-demo # opens the poster benchmark laptop with 60-day-old CS 3140 folders
npm run poster-demo:recent # opens the five-day variant of the same benchmark
npm run test:ui     # opens the real app and clicks through it: plan, approve, undo, NEVER zone, questions, usage log
```

Click **▶ TOUR** and choose **Guided tour**, or **Benchmark: class ended 60 days ago** / **5 days ago** to open a fresh practice laptop with the benchmark request prefilled. Press **Send** to see the offline planner's results. See the [one-minute pitch and demo walkthrough](../presentation/ELEVATOR_PITCH.md) for both scenarios and the recorded CleanMyMac comparison.

**Claude vs. demo mode.** With `ANTHROPIC_API_KEY=your-key` in a `.env` file at the repo root (or the variable set in your shell, or a key pasted in the app's side panel), plans come from Claude (`claude-opus-5-5`, structured JSON output). Without a key, the app runs in **DEMO MODE** with an offline rule-based planner, so it still works in class with no internet. The validator, malware checks, zones, and undo are the same in both modes.

**Malware checks.** Uses ClamAV if installed (`brew install clamav`), plus built-in checks: the EICAR test signature, disguised file types (`syllabus.pdf.command`), pirated-software names, and unsigned apps. The demo folder contains two harmless test files that trigger these checks.

**Safety.** Nothing is permanently deleted. Duplicates go to the Dino Bin and flagged files to quarantine, both in the app's data folder, and every run can be undone. `~/Library`, `/System`, `/Applications`, and any git repo are never touched.

**Usage log (opt-in).** On first launch the dino asks whether it can keep a usage log, and you can change your answer any time in the USAGE LOG panel. The log records counts, sizes, and timings for scans, plans, approvals, questions, and undos in `usage-log.jsonl` in the app's data folder. It never records file names, folder names, or what you type, and nothing uploads it: EXPORT saves a copy for you to send, and turning the log off deletes it. Practice runs (the ▶ TOUR options and `npm run demo`) aren't logged.

## How it's split

| Area | Files | Owner |
|---|---|---|
| UI (chat, dino sprite, plan cards, questions, side panels) | `renderer/index.html`, `renderer/style.css`, `renderer/app.js`, `renderer/sprite.js` | Wesley Chang, Nate Park |
| Electron shell + IPC bridge | `main.js`, `preload.js` | Nate Park |
| Engine (scan → plan → validate → retry → ask) | `backend/engine.js` | Nate Kim |
| LLM planner + offline demo planner | `backend/planner.js` | Nate Kim |
| Validator (the guardrail) | `backend/validator.js` | Nate Kim |
| Scanner, malware checks, executor + undo, profile, usage log | `backend/scanner.js`, `backend/malware.js`, `backend/executor.js`, `backend/profile.js`, `backend/usage-log.js` | Nate Kim |
| Demo data + tests | `scripts/make-demo-folder.js`, `test/` | Everyone |

## What the validator checks

1. **Schema:** known operation, absolute paths, a reason for every action.
2. **Permission zones:** NEVER zones are rejected; ASK zones are unchecked until the user ticks them.
3. **Target plan:** new folders and moved files must land inside the user's chosen destination.
4. **Duplicate proof:** a file can only be trashed if its SHA-256 matches a copy that survives the plan.
5. **Malware ground truth:** only scanner-flagged files can be quarantined.
6. **Dry run:** the whole plan runs on a virtual copy of the folder: no overwrites, no missing folders, no lost files.
7. **Strange things:** moving or removing a file over 1 GB becomes a question for the user. The planner is also told to ask, not guess, about look-alike versions.
