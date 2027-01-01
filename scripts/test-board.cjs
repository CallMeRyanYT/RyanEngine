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
  // Keep the board test offline and free of startup update banners.
  await p.addInitScript(() => localStorage.setItem('ryanengine_update_autocheck_v1', '0'));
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
  const checkResize = async (width, height) => {
    await p.setViewportSize({ width, height });
    // Read one layout snapshot so a toolbar transition cannot mix two different frames.
    const [board, frame, stage, banner, dock, phase] = await p.evaluate(() =>
      ['.chess-board', '.board-frame', '.board-stage', '.close-loss-banner', '.control-dock', '.close-loss-compact']
        .map(selector => document.querySelector(selector).getBoundingClientRect().toJSON()),
    );
    const size = `${width}x${height}`;
    const mode = p.locator('.top-chip--close-loss');
    const full = (await mode.getAttribute('data-outcome')) === 'full-loss';
    const shadow = await p.locator('.board-frame').evaluate(e => getComputedStyle(e).boxShadow);
    assert(shadow.includes(full ? '239, 68, 68' : '249, 115, 22'), `Outcome glow at ${size}`);
    assert.equal(frame.y, board.y);
    assert(Math.abs(frame.height - board.height) < 1);
    const chip = await mode.boundingBox();
    assert(chip.x >= 0 && chip.x + chip.width <= width && chip.y + chip.height <= stage.y, `Toolbar at ${size}`);
    assert(board.width > 110 && Math.abs(board.width - board.height) < 1, `Square board at ${size}`);
    assert(Math.abs(frame.x + frame.width - board.x - board.width) < 1, `No empty strip at ${size}`);
    if (width <= 680 || height <= 650 || await btn('Restore').isVisible()) {
      if (full) assert.equal(await mode.innerText(), 'FL ON');
      assert(banner.height === 0 && phase.width > 0, `Phase belongs in the toolbar at ${size}`);
    } else {
      assert(banner.height > 0 && banner.y >= stage.y - 1 && banner.bottom <= board.y, `Banner fits at ${size}`);
    }
    assert(frame.y + frame.height <= stage.y + stage.height + 1, `Frame fits at ${size}`);
    assert(dock.y + dock.height <= height + 1, `Dock fits at ${size}`);
  };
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
    for (let i = 0; i < 3; i++) await sq('g1').click();
    await piece('g1');
    assert.equal(await p.locator('[data-state=draw]').count(), 0);
    await sq('g1').click();
    for (let i = 0; i < 2; i++) {
      for (const move of ['g1f3', 'g8f6', 'f3g1', 'f6g8']) {
        await drag(move.slice(0, 2), move.slice(2));
      }
    }
    await p.getByRole('region', { name: 'Interactive Chessboard' }).getByText('Draw · Threefold repetition', { exact: true }).waitFor();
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
    await click('Settings and Tools');
    await p.getByRole('tab', { name: 'Engine & Sync' }).click();
    await p.locator('.safe-blunder-panel input[type=checkbox]').check();
    await click('Close drawer');
    await click('Match outcome · Normal');
    await click('Float');
    await sleep(270);
    await checkResize(352, 520);
    await checkResize(320, 420);
    await checkResize(900, 640);
    await checkResize(360, 520);
    await snap('mini14');
    await click('Match outcome · Close Loss');
    await checkResize(320, 420);
    await checkResize(352, 520);
    await checkResize(900, 660);
    await snap('mini-full-loss');
    await click('Restore');
    await p.emulateMedia({ reducedMotion: 'reduce' });
    await checkResize(360, 520);
    await checkResize(580, 420);
    await checkResize(1280, 800);
    await snap('desktop-full-loss');
    await click('Turn Off');
    await btn('Match outcome · Normal').waitFor();
    assert.equal(await p.locator('.board-frame').evaluate(e => getComputedStyle(e).boxShadow), 'none');
    await click('Match outcome · Normal');
    await checkResize(1280, 800);
    await click('Match outcome · Close Loss');
    await click('New game');
    await btn('Match outcome · Normal').waitFor();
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
    const settings = async () => {
      await click('Settings and Tools');
      await p.getByRole('tab', { name: 'Engine & Sync' }).click();
    };
    const vision = p.getByRole('checkbox', { name: /^Human Mate Vision/ });
    const reset = p.getByRole('checkbox', { name: /^Auto-reset after each game/ });
    await settings();
    assert.ok(await vision.isChecked() && await reset.isChecked());
    assert.equal(await btn('Auto (2/3)').getAttribute('aria-pressed'), 'true');
    await click('2 Moves');
    await click('3 Moves');
    await vision.uncheck();
    assert.ok(await btn('2 Moves').isDisabled());
    await p.reload();
    await settings();
    assert.ok(!(await vision.isChecked()));
    await vision.check();
    assert.equal(await btn('3 Moves').getAttribute('aria-pressed'), 'true');
    await reset.uncheck();
    await p.getByRole('tab', { name: /Telemetry/ }).click();
    await p.getByText('Mate Vision', { exact: true }).waitFor();
    await click('Close drawer');
    await click('Match outcome · Normal');
    await click('Match outcome · Close Loss');
    await click('New game');
    await btn('Match outcome · Full Loss').waitFor();
    await p.reload();
    await btn('Match outcome · Full Loss').waitFor();
    await settings();
    assert.ok(await vision.isDisabled());
    await click('Max Stockfish');
    assert.ok(await btn('Match outcome · Normal').isDisabled());
    await click('Human-Weighted');
    await btn('Auto (2/3)').click();
    await reset.check();
    await click('Close drawer');
    await btn('Match outcome · Normal').waitFor();
    console.log('match preferences, vision, telemetry, reset opt-out and Max override passed');
    await loadFen('4k3/8/8/8/8/8/7q/4K3 w - - 0 22');
    await click('Match outcome · Normal');
    await click('Match outcome · Close Loss');
    await p.getByText('Full Loss · Safe to Resign', { exact: true }).waitFor({ timeout: 12000 });
    await p.getByText('Trading Down', { exact: true }).waitFor();
    await click('Turn Off');
    await click('New game');
    // Exercise real sync dispatch, with no external board or network required.
    const { Chess } = require('chess.js');
    const live = new Chess();
    let relay;
    let recoveries = 0;
    await p.routeWebSocket('ws://127.0.0.1:8765/**', ws => {
      relay = ws;
      ws.onMessage(raw => {
        const msg = JSON.parse(raw);
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
        if (msg.type === 'recover') {
          recoveries++;
          ws.send(JSON.stringify({
            type: 'board_state', fen: live.fen(), orientation: 'white',
            moves: live.history({ verbose: true }).map(m => m.lan), initialFen: new Chess().fen(),
            turn: live.turn(), mode: 'human-weighted', matchOutcome: 'normal',
          }));
        }
      });
    });
    await settings();
    await p.getByRole('tab', { name: 'PC Sync' }).click();
    await p.getByLabel('PC relay URL').fill('ws://127.0.0.1:8765/');
    await click('Connect to PC');
    await btn('Disconnect').waitFor();
    await click('Close drawer');
    const sendBoard = () => relay.send(JSON.stringify({
      type: 'board_state', fen: live.fen(), orientation: 'white',
    }));
    sendBoard();
    await sq('e2').locator('.board-sq__piece').waitFor();
    await click('Match outcome · Normal');
    await click('Match outcome · Close Loss');
    live.move('e4');
    sendBoard();
    await sq('e4').locator('.board-sq__piece').waitFor();
    sendBoard();
    await btn('Match outcome · Full Loss').waitFor();
    live.reset();
    sendBoard();
    await btn('Match outcome · Normal').waitFor();
    await sq('e2').locator('.board-sq__piece').waitFor();
    console.log('Live Sync keeps the mode mid-game and resets at a fresh start position');
    for (const move of ['e4', 'e5', 'Nf3', 'Nc6']) live.move(move);
    await p.setViewportSize({ width: 360, height: 780 });
    await click('Reconnect / Resync · Live');
    await sq('c6').locator('.board-sq__piece').waitFor();
    await piece('f3');
    assert.equal(recoveries, 1);
    await snap('resynced');
    console.log('Phone header recovery restored a four-ply snapshot');
    // Drop the next Maia request in a real WebView-like browser. A replacement
    // worker must reanalyze this same off-book position without any user input.
    await p.evaluate(() => {
      const send = Worker.prototype.postMessage;
      const terminate = Worker.prototype.terminate;
      let stalled;
      window.dropped = false;
      window.replaced = false;
      Worker.prototype.postMessage = function (msg, ...args) {
        if (!stalled && msg?.type === 'predict') {
          stalled = this;
          window.dropped = true;
          return;
        }
        return send.call(this, msg, ...args);
      };
      Worker.prototype.terminate = function () {
        if (stalled === this) window.replaced = true;
        return terminate.call(this);
      };
    });
    for (const move of ['Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5']) live.move(move);
    sendBoard();
    await p.waitForFunction(() => window.dropped);
    await p.waitForFunction(() => window.replaced, undefined, { timeout: 12000 });
    await p.locator('.suggestion-pill[data-state="suggestion"], .suggestion-pill[data-state="blitz"]').waitFor({ timeout: 8000 });
    await piece('b5');
    console.log('Hung Maia request recovered with a fresh suggestion');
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
