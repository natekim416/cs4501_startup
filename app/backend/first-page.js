// US-23 (opt-in): use the course code printed on a PDF's first page when its file name doesn't have one.
// Without opting in, only file names are used, as before. Only page 1 is read, on this Mac, with macOS
// PDFKit, and only the course code found is kept: the page's text is never saved or sent anywhere.
const path = require('path');
const { execFileSync } = require('child_process');

const CODE = /\b([A-Za-z]{2,4})[\s_-]*(\d{4})\b/g;
// Terms, dates, and camera or scanner names look like course codes ("Fall 2025", "May 2026", "IMG_4802",
// "Scan 2026-11-03") but never name a class.
const NOT_A_COURSE = /^(fall|term|year|jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec|page|room|rev|ver|vol|no|img|dsc|dscn|dscf|mov|vid|pxl|scn|scan|dji|gopr|mvi|cimg|wp|photo|screen)$/i;
const MAX_TEXT = 4000; // more than a title slide holds
const BATCH = 100; // paths per osascript call, well under the argument limit

function firstCourse(text) {
  const m = [...String(text).matchAll(CODE)].find((x) => !NOT_A_COURSE.test(x[1]));
  return m ? { code: `${m[1].toUpperCase()}${m[2]}`, label: `${m[1].toUpperCase()} ${m[2]}` } : null;
}

// The course a file name already gives, like CS3140 from "CS3140 hw2.pdf", or null.
function courseInName(name) {
  const c = firstCourse(name);
  return c ? c.code : null;
}

function courseFor({ name, firstPage = '' }, { optIn = false } = {}) {
  if (!optIn) return null;
  const fromName = firstCourse(name);
  if (fromName) return { course: fromName.code, reason: `course code in the file name: ${fromName.code}` };
  const fromPage = firstCourse(firstPage);
  if (!fromPage) return { course: 'Unsorted', reason: 'no course code on page 1, so it goes to Unsorted' };
  return { course: fromPage.code, reason: `course code on page 1: ${fromPage.label}` };
}

// Runs in osascript (JavaScript for Automation). Paths arrive as arguments, never inside the script text.
const SCRIPT = `
ObjC.import('Foundation');
ObjC.import('PDFKit');
function run(argv) {
  return JSON.stringify(argv.map(function (p) {
    try {
      var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(p));
      if (doc.isNil() || doc.isLocked || doc.pageCount < 1) return '';
      var text = doc.pageAtIndex(0).string;
      return text.isNil() ? '' : ObjC.unwrap(text).slice(0, ${MAX_TEXT});
    } catch (e) {
      return '';
    }
  }));
}`;

function pdfKit(paths) {
  const out = execFileSync('osascript', ['-l', 'JavaScript', '-e', SCRIPT, ...paths], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out);
}

// The text of page 1 of each PDF, in order. A PDF that can't be read (broken, locked, missing) gives ''.
function readFirstPages(paths, { run = pdfKit } = {}) {
  if (run === pdfKit && process.platform !== 'darwin') return paths.map(() => '');
  const texts = [];
  for (let i = 0; i < paths.length; i += BATCH) {
    // Full paths only, so no name can be taken for an osascript option.
    const batch = paths.slice(i, i + BATCH).map((p) => path.resolve(p));
    let got = [];
    try {
      got = run(batch);
    } catch {
      // A failed or timed-out batch reads as no text; the files go to Unsorted, or the dino asks.
    }
    texts.push(...batch.map((_, k) => (Array.isArray(got) && typeof got[k] === 'string' ? got[k] : '')));
  }
  return texts;
}

// Said once, the first time a student turns it on.
function firstPageNotice() {
  return "Okay: for PDFs here whose names don't say the class, I'll read only page 1, on this Mac, to find a course code like CS 2150. I keep just the code. The page's text is never saved or sent, not even to Claude. Switch SORT PDFS BY back to NAME any time to stop.";
}

module.exports = { courseFor, courseInName, readFirstPages, firstPageNotice };
