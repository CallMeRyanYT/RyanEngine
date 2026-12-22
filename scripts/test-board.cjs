const { chromium } = require('playwright-core');
const assert = require('assert/strict');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { mkdtempSync } = require('node:fs');
const artifacts = mkdtempSync(join(tmpdir(), 'ryan-board-'));
console.log('Screenshots', artifacts);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const { preview } = await import('vite');
  const server = await preview({ preview: { host: '127.0.0.1', port: 4379, strictPort: true } });
  const browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL || 'chrome',
    headless: true,
  });
  const p = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const c = await p.context().newCDPSession(p);
  p.setDefaultTimeout(5000);
  const errors = [];
  p.on('console', (msg) => {
    if (['warning', 'error'].includes(msg.type())) errors.push(msg.text().slice(0, 200));
  });
  p.on('pageerror', (err) => errors.push(err.message));
  const btn = (name) => p.getByRole('button', { name, exact: true });
  const click = (name) => btn(name).click();
  const sq = (s) => p.locator('[data-square="' + s + '"]');
  const center = async (s) => {
    let { x, y, width, height } = await sq(s).boundingBox();
    return [x + width / 2, y + height / 2];
  };
  const piece = async (s) => assert.equal(await sq(s).locator('.board-sq__piece').count(), 1, s);
  const touch = (type, [x, y] = []) =>
    c.send('Input.dispatchTouchEvent', {
      type: 'touch' + type,
      touchPoints: x ? [{ x, y, id: 4 }] : [],
    });
  const snap = (name) => p.screenshot({ path: artifacts + '/' + name + '.png' });
  const drag = async (a, b) => {
    await p.mouse.move(...(await center(a)));
    await p.mouse.down();
    await p.mouse.move(...(typeof b === 'string' ? await center(b) : b), { steps: 12 });
    await p.mouse.up();
    await sleep(45);
  };
  const loadFen = async (fen) => {
    await click('Settings and Tools');
    await p.getByRole('tab', { name: 'Board Editor' }).click();
    await p.locator('.fen-textarea').fill(fen);
    await click('Edit / Apply FEN');
    if (await btn('Close drawer').isVisible()) await click('Close drawer');
    await sleep(230);
  };
  try {
    await p.goto('http://127.0.0.1:4379');
    await click('Next');
    await click('Connect extension');
    await sleep(300);
    await snap('help14');
    await click('Done');
    await p.locator('.maia-pill.is-ready').waitFor({ state: 'attached' });
    await sleep(300);
    await sq('e2').tap();
    await p.locator('.is-selected').waitFor();
    assert.equal(await p.locator('.board-sq__dot').count(), 2);
    await sq('d4').tap();
    await piece('d2');
    await touch('Start', await center('e2'));
    await touch('Move', await center('e4'));
    await p.locator('[data-hover=""][data-square=e4]').waitFor();
    let ghost = await p.locator('.chess-board__drag-ghost').boundingBox(),
      [x, y] = await center('e4');
    assert(Math.abs(ghost.y + ghost.height / 2 - y + 36) < 2);
    assert(Math.abs(ghost.width / (await sq('e4').boundingBox()).width - 1.18) < 0.01);
    assert(
      Number(
        await sq('e2')
          .locator('.board-sq__piece')
          .evaluate((e) => getComputedStyle(e).opacity),
      ) < 0.5,
    );
    await snap('drag14');
    await touch('Cancel');
    await sleep(250);
    await piece('e2');
    await touch('Start', await center('e2'));
    await touch('Move', await center('e4'));
    await touch('End');
    await sleep(70);
    await piece('e4');
    await sq('d5').tap();
    await piece('d5');
    await sq('e4').tap();
    await sq('d5').locator('.board-sq__ring').waitFor();
    await sq('d5').tap();
    await piece('d5');
    assert.equal(await p.locator('.board-sq__piece').count(), 31);
    await click('Undo');
    await piece('e4');
    await piece('d5');
    await sleep(260);
    await drag('e4', 'e7');
    await sleep(250);
    await piece('e4');
    await drag('e4', [1, 2]);
    await sleep(250);
    await piece('e4');
    await click('Flip');
    await drag('e4', 'd5');
    await piece('d5');
    await click('New game');
    await click('Flip');
    console.log('pointer, cancel, legal taps, smart, invalid, capture, flip, undo passed');
    for (let i = 0; i < 2; i++) {
      for (const move of ['g1f3', 'g8f6', 'f3g1', 'f6g8']) {
        await drag(move.slice(0, 2), move.slice(2));
      }
    }
    await p.getByText('Draw · Threefold repetition', { exact: true }).waitFor();
    await click('Undo');
    await p.locator('[data-state=draw]').waitFor({ state: 'detached' });
    await click('New game');
    await click('Settings and Tools');
    await sleep(330);
    await snap('settings14');
    await click('Tournament Wood');
    await p.getByLabel(/Fast Blitz Animations/).check();
    await sleep(180);
    await snap('theme14');
    await p.getByLabel(/Auto-Queen Promotion/).uncheck();
    await click('Close drawer');
    await loadFen('7k/P7/8/8/8/8/8/4K3 w - - 0 1');
    await drag('a7', 'a8');
    await btn('Promote to knight').waitFor();
    await snap('promo14');
    await click('Promote to knight');
    await piece('a8');
    await p.locator('[data-state=draw]').waitFor();
    await click('Undo');
    await click('Low Time');
    await drag('a7', 'a8');
    await piece('a8');
    assert.equal(await p.locator('.promotion-picker').count(), 0);
    await click('New game');
    await click('Float');
    await p.setViewportSize({ width: 360, height: 520 });
    await sleep(270);
    await snap('mini14');
    await click('Restore');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await p.setViewportSize({ width: 1280, height: 800 });
    await sleep(250);
    await sq('e2').click();
    await sq('e4').click();
    await piece('e4');
    assert.equal(await p.evaluate(() => document.getAnimations().length), 0);
    await click('New game');
    await loadFen('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
    await drag('e1', 'g1');
    await piece('f1');
    await piece('g1');
    await click('Undo');
    await piece('e1');
    await piece('h1');
    await loadFen('7k/8/8/3pP3/8/8/8/4K3 w - d6 0 2');
    await sq('e5').click();
    await sq('d6').locator('.board-sq__ring').waitFor();
    await sq('d6').click();
    await piece('d6');
    assert.equal(await sq('d5').locator('.board-sq__piece').count(), 0);
    await p.reload();
    await p.locator('.app-shell[data-fast=true] [data-board-theme=tournament-wood]').waitFor();
    console.log('theme, promotion, reduced motion, float, persistence passed');
    assert.deepEqual(errors, []);
  } catch (e) {
    await snap('failed14');
    console.log((await p.locator('body').innerText()).slice(-500), errors);
    throw e;
  } finally {
    await browser.close();
    server.httpServer.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
