// Loaded before every test file (npm test uses --import). Points HOME at a throwaway folder, so no test
// can scan or change the real ~/.npm, ~/Library, ~/.Trash, or anything else on this Mac (red-team F14).
const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.env.CLEANASAURUS_REAL_HOME) process.env.CLEANASAURUS_REAL_HOME = os.homedir();
// Every temp folder a test makes goes inside one folder per test file, removed when the file finishes.
// Before this, each run left its folders behind (hundreds of GB over a few weeks of runs).
const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanasaurus-run-'));
process.env.TMPDIR = runTmp;
process.on('exit', () => {
  try {
    fs.rmSync(runTmp, { recursive: true, force: true });
  } catch {
    // A folder a test left unreadable; the OS clears temp folders eventually.
  }
});
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanasaurus-test-home-'));
// Every Mac home has a Library folder; FEAT-01's lock tests link to it.
fs.mkdirSync(path.join(process.env.HOME, 'Library'));
