// Prints poster.html to a 36 x 48 in (Arch E) PDF with the app's own Electron, and reports whether
// anything overflows the page. Usage, from app/:
//   npx electron ../presentation/poster/print.js ../presentation/poster/poster.html ../presentation/Cleanasaurus_Poster_ArchE_36x48.pdf
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

// Paths are resolved against the folder the command was run from, not this script's folder.
const [html, out] = process.argv.slice(2).map((p) => path.resolve(process.cwd(), p));

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, width: 3456, height: 4608 });
    await win.loadFile(html);
    await win.webContents.executeJavaScript('document.fonts.ready.then(() => true)');
    await new Promise((r) => setTimeout(r, 800));
    const report = await win.webContents.executeJavaScript(`(() => ({
      pageH: document.querySelector('.page').scrollHeight,
      fonts: [...document.fonts].map((f) => f.family + ':' + f.status),
      // Heights of the header and each body block, to see where space goes when something overflows.
      blocks: [...document.querySelectorAll('.hero, .body > *, .colstack > *, .guide > *, .stack > *')].map((e) => [e.className || e.tagName, Math.round(e.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().height)]),
    }))()`);
    console.log(JSON.stringify(report));
    if (report.pageH > 4608) console.error(`Content is ${report.pageH - 4608}px taller than the page.`);
    const pdf = await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, margins: { marginType: 'none' } });
    fs.writeFileSync(out, pdf);
    app.exit(0);
  } catch (err) {
    console.error(err.message);
    app.exit(1);
  }
});
