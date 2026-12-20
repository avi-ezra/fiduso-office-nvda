// Guest-side NVDA harness. Runs inside the interactive Windows session.
// usage: node run.js <steps.json> <outDir>
// steps.json: [{"action":"goto","url":"https://..."},
//              {"action":"press","key":"Tab"},
//              {"action":"type","text":"hello"},
//              {"action":"wait","ms":1000},
//              {"action":"nvda","command":"nextHeading"}   // nvda.<command>() or a name from nvda.keyboardCommands
//              {"action":"nvda","command":"toggleFocus"}]  // alias for NVDA+Space
// Optional per-step: "settleMs" (default 900), "note".
// Optional top-level object form: {"viewport":{...},"steps":[...]}
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { nvda } = require('@guidepup/guidepup');

const [stepsFile, outDir] = process.argv.slice(2);
if (!stepsFile || !outDir) {
  console.error('usage: node run.js <steps.json> <outDir>');
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(stepsFile, 'utf8').replace(/^\uFEFF/, ''));
const steps = Array.isArray(raw) ? raw : raw.steps;
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const flush = (extra) =>
  fs.writeFileSync(
    path.join(outDir, 'speech-by-step.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), nvdaVersion: safe(() => nvda.version), steps: results, ...extra }, null, 2),
    'utf8'
  );
function safe(f) {
  try { return f(); } catch { return null; }
}

(async () => {
  let browser;
  let started = false;
  try {
    browser = await chromium.launch({
      headless: false,
      args: ['--force-renderer-accessibility', '--start-maximized', '--password-store=basic', '--no-first-run'],
    });
    const stateFile = process.env.STORAGE_STATE;
    const context = await browser.newContext({ viewport: null, ...(stateFile && fs.existsSync(stateFile) ? { storageState: stateFile } : {}) });
    const page = await context.newPage();
    await page.goto('about:blank');
    await page.bringToFront();
    await nvda.start({ capture: 'initial' });
    started = true;
    await sleep(2500);

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const settle = s.settleMs ?? 900;
      await nvda.clearSpokenPhraseLog();
      let error = null;
      let probe = null;
      try {
        switch (s.action) {
          case 'goto':
            await page.goto(s.url, { waitUntil: 'load', timeout: 60000 });
            await page.bringToFront();
            await sleep(s.settleMs ?? 2500);
            break;
          case 'press':
            await nvda.press(s.key);
            break;
          case 'type':
            await nvda.type(s.text);
            break;
          case 'clickCanvas': {
            // הקלקה על אזור הציור של העורך (בתוך מסגרת הרנדרר) כדי שהמיקוד יהיה בעורך לפני הקשות מקשים.
            // בגיליון אין תמיד canvas, לכן יש חלופות לפי סדר.
            let fr = null;
            for (let k = 0; k < 60 && !fr; k++) {
              fr = page.frames().find((f) => f.url().includes('office-renderer')) || null;
              if (!fr) await sleep(1000);
            }
            if (!fr) throw new Error('no renderer frame');
            const pos = { x: s.x ?? 200, y: s.y ?? 100 };
            let done = false;
            for (const sel of s.selector ? [s.selector] : ['canvas', '[role=grid]', '[tabindex]', 'body']) {
              const loc = fr.locator(sel).first();
              if (await loc.count()) { await loc.click({ position: pos, timeout: 15000 }); done = true; break; }
            }
            if (!done) throw new Error('nothing to click in renderer frame');
            break;
          }
          case 'probe': {
            // רישום מצב המיקוד והאלמנטים במסגרת הרנדרר, לאבחון (לא נאמר בדיבור)
            const fr = page.frames().find((f) => f.url().includes('office-renderer'));
            const top = await page.evaluate(() => { const a = document.activeElement; return a ? a.tagName + '#' + a.id : null; });
            const inner = fr ? await fr.evaluate(() => {
              const a = document.activeElement;
              const c = (q) => document.querySelectorAll(q).length;
              return { active: a ? a.tagName + '#' + a.id + '[' + (a.getAttribute('role') || '') + ']' : null, hasFocus: document.hasFocus(), inspect: null, canvas: c('canvas'), textarea: c('textarea'), input: c('input'), grid: c('[role=grid]'), tabindex: c('[tabindex]') };
            }).catch((e) => String(e.message).slice(0, 80)) : 'no frame';
            if (fr && inner && typeof inner === 'object') {
              inner.inspect = await fr.evaluate(async () => {
                const e = window.gridcraft || window.wordcraft || window.deckcraft;
                try { return JSON.stringify(await e.request('document.inspect', {})).slice(0, 400); } catch (x) { return 'inspect failed: ' + String(x && x.message).slice(0, 80); }
              }).catch(() => null);
            }
            probe = { top, inner };
            break;
          }
          case 'wait':
            await sleep(s.ms ?? 1000);
            break;
          case 'nvda':
            if (s.command === 'toggleFocus') await nvda.press('Insert+Space');
            else if (typeof nvda[s.command] === 'function') await nvda[s.command]();
            else if (nvda.keyboardCommands && nvda.keyboardCommands[s.command]) await nvda.perform(nvda.keyboardCommands[s.command]);
            else throw new Error('unknown nvda command: ' + s.command);
            break;
          default:
            throw new Error('unknown action: ' + s.action);
        }
      } catch (e) {
        error = String(e && e.message ? e.message : e);
      }
      await sleep(settle);
      if (s.shot) {
        try { await page.screenshot({ path: path.join(outDir, `step-${String(i + 1).padStart(2, '0')}.png`) }); } catch {}
      }
      const phrases = await nvda.spokenPhraseLog();
      results.push({
        step: i + 1,
        action: s.action,
        arg: s.url ?? s.key ?? s.text ?? s.command ?? s.ms ?? null,
        note: s.note ?? null,
        phrases,
        probe,
        error,
      });
      flush({ complete: false });
    }
    flush({ complete: true });
  } catch (e) {
    flush({ complete: false, fatal: String(e && e.stack ? e.stack : e) });
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (started) { try { await nvda.stop(); } catch (e) { console.error('nvda.stop', e); } }
    if (browser) { try { await browser.close(); } catch {} }
    fs.writeFileSync(path.join(outDir, 'done.flag'), String(process.exitCode || 0));
    process.exit(process.exitCode || 0);
  }
})();
