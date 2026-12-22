// Exercise the built UI against a simulated future release without launching installers.
const { chromium } = require('playwright-core');
const { strict: assert } = require('node:assert');
const { version } = require('../package.json');

async function test(browser, android, url) {
  const next = 'v' + version.replace(/\d+$/, n => String(Number(n) + 1));
  const page = await browser.newPage({
    viewport: android ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    userAgent: android ? 'Mozilla/5.0 (Linux; Android 14)' : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    hasTouch: android,
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(tag => {
    localStorage.setItem('ryanengine_tutorial_seen_v1', '1');
    window.isTauri = true;
    window.calls = [];
    window.release = tag;
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        window.calls.push([cmd, args]);
        if (cmd === 'interfaces') return [];
        if (cmd === 'latest_version') return window.release;
        if (cmd === 'download_installer') {
          if (window.fail) throw new Error('Download failed.');
          return new Promise(resolve => { window.finish = resolve; });
        }
        return false;
      },
    };
  }, next);
  await page.route('https://api.github.com/repos/CallMeRyanYT/RyanEngine/releases/latest',
    route => route.fulfill({ json: { tag_name: next } }));
  await page.goto(url);
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = page.locator('form.panel-card');
  const download = panel.getByRole('button', { name: /Download update/ });
  const check = () => button('Check for updates').click();
  const called = cmd => page.evaluate(c => window.calls.filter(([k]) => k === c).map(([, args]) => args), cmd);
  await button('Settings and Tools').click();
  assert.equal(await download.count(), 0);
  await check();
  await download.waitFor();
  assert.match(await download.innerText(), new RegExp(next));
  await panel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (process.env.UPDATE_SCREENSHOTS) {
    await panel.screenshot({ path: process.env.UPDATE_SCREENSHOTS + (android ? '/update-android.png' : '/update-windows.png') });
  }
  await download.click();
  if (android) {
    await panel.getByText(/Download opened in your browser/).waitFor();
    assert.deepEqual(await called('open_update'), [{ tag: next }]);
    assert.deepEqual(await called('download_installer'), []);
  } else {
    await panel.locator('[aria-busy=true]').waitFor();
    assert(await button('Check for updates').isDisabled());
    await button('Close drawer').click();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.finish());
    await button('Settings and Tools').click();
    await panel.getByRole('button', { name: /Show in Downloads/ }).click();
    assert.deepEqual(await called('download_installer'), [{ tag: next }]);
    assert.deepEqual(await called('show_installer'), [{ tag: next }]);
    await page.evaluate(() => { window.fail = true; });
    await check();
    await download.click();
    await button('Download in browser').click();
    assert.deepEqual(await called('open_update'), [{ tag: next }]);
    await page.evaluate(v => { window.release = v; }, version);
    await check();
    await panel.getByText('You’re up to date.').waitFor();
    assert.equal(await download.count(), 0);
  }
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  const { preview } = await import('vite');
  const server = await preview({ preview: { host: '127.0.0.1', port: 4382, strictPort: true } });
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
    for (const android of [false, true]) await test(browser, android, 'http://127.0.0.1:4382');
    console.log('Windows and Android update flows passed.');
  } finally {
    await browser?.close();
    server.httpServer.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
