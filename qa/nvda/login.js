// כניסה כחשבון QA ל־fiduso.net ול־office.fiduso.net, ושמירת מצב הדפדפן ל־state.json.
// הפרטים מגיעים ממשתנה הסביבה OFFICE_QA13_JSON (סוד). לעולם לא מדפיסים ערכים.
// usage: node login.js <stateOut>
const fs = require('fs');
const { chromium } = require('playwright');

const stateOut = process.argv[2];
const id = JSON.parse(process.env.OFFICE_QA13_JSON || '{}');
for (const v of Object.values(id)) if (typeof v === 'string' && v) console.log('::add-mask::' + v);
for (const k of ['email', 'password', 'mailbox_token']) if (!id[k]) { console.error('missing field: ' + k); process.exit(2); }

const central = 'https://fiduso.net';
const office = 'https://office.fiduso.net';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mailCode(since) {
  const headers = { Authorization: 'Bearer ' + id.mailbox_token };
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch('https://api.mail.tm/messages', { headers })).json();
    for (const m of list['hydra:member'] || []) {
      if (new Date(m.createdAt).getTime() < since - 60000) continue;
      const full = await (await fetch('https://api.mail.tm' + m['@id'], { headers })).json();
      const hit = /\b(\d{6})\b/.exec(String(full.text || full.intro || ''));
      if (hit) return hit[1];
    }
    await sleep(3000);
  }
  throw new Error('no email code arrived');
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--password-store=basic'] });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.setDefaultTimeout(60000);
  try {
    const since = Date.now();
    await p.goto(central + '/login');
    await p.locator('input[name=email]').first().fill(id.email);
    await p.locator('input[name=password]').first().fill(id.password);
    await p.locator('input[name=password]').first().press('Enter');
    await p.waitForURL((u) => u.origin === central && u.pathname !== '/login');
    if (new URL(p.url()).pathname.startsWith('/login/challenge')) {
      const code = await mailCode(since);
      console.log('::add-mask::' + code);
      await p.locator('input[name=code]').fill(code);
      await p.locator('input[name=code]').press('Enter');
      await p.waitForURL((u) => u.origin === central && !u.pathname.startsWith('/login'));
    }
    await p.goto(office + '/auth/login?return=%2Fdocuments');
    await p.waitForURL((u) => u.origin === office && /^(\/he)?\/documents$/.test(u.pathname));
    await ctx.storageState({ path: stateOut });
    console.log('login ok');
  } catch (e) {
    console.error('login failed at path ' + new URL(p.url()).pathname + ': ' + String(e.message).split('\n')[0].replace(/\S*@\S*/g, '<redacted>'));
    try { await p.screenshot({ path: 'login-fail.png' }); } catch {}
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
