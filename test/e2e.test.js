// End-to-end check in real Chrome with a fake microphone.
// Run with: npm run test:e2e   (needs Google Chrome installed)

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCREENSHOT = process.env.FOURIER_SCREENSHOT;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const EXACT = 1e-5; // Float32 playback buffers against the Float32 recording

function serve() {
  const server = createServer(async (request, response) => {
    const path = normalize(new URL(request.url, 'http://x').pathname);
    const file = join(ROOT, path === '/' ? 'index.html' : path);
    try {
      const body = await readFile(file);
      response.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const snapshot = () => {
  const s = window.fourier;
  let on = 0;
  for (const value of s.enabled) on += value;
  let worstError = 0;
  let peak = 0;
  for (let t = 0; t < s.original.length; t++) {
    worstError = Math.max(worstError, Math.abs(s.original[t] - s.rebuilt[t]));
    peak = Math.max(peak, Math.abs(s.original[t]));
  }
  return {
    on,
    total: s.analysis.partialCount,
    samples: s.original.length,
    sampleRate: s.audio.sampleRate,
    worstError,
    peak,
    loudest: s.analysis.ranked[0],
    playing: s.playing?.kind ?? null,
  };
};

// Edits are applied on the next animation frame, so wait for that before reading.
async function settled(page) {
  await page.waitForFunction(() => !window.fourier.updateQueued);
  return page.evaluate(snapshot);
}

test('record, break down, remove partials, rebuild, play', async () => {
  const server = await serve();
  const browser = await chromium.launch({
    channel: 'chrome',
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);

    // Microphone path.
    // The countdown must be visible before recording, and the recording
    // phase must be marked while the second is being captured.
    await page.evaluate(() => {
      window.phaseTimes = {};
      const stage = document.getElementById('stage');
      new MutationObserver(() => {
        const phase = stage.dataset.phase;
        if (phase && !(phase in window.phaseTimes)) window.phaseTimes[phase] = performance.now();
      }).observe(stage, { attributes: true, attributeFilter: ['data-phase'] });
    });
    await page.click('#recordBtn');
    await page.waitForSelector('#stage[data-phase="countdown"]');
    assert.equal(await page.textContent('#stageBig'), '3');
    assert.equal(await page.isVisible('#workspace'), false);
    await page.waitForSelector('#stage[data-phase="recording"]');
    if (SCREENSHOT) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: SCREENSHOT.replace('.png', '-recording.png') });
    }
    await page.waitForSelector('#stage[data-phase="done"]');
    // Timed inside the page: how long the display said "recording", and how
    // long the countdown gave the user to get ready.
    const times = await page.evaluate(() => window.phaseTimes);
    const recordingShownMs = times.done - times.recording;
    const countdownMs = times.recording - times.countdown;
    console.log(`countdown ${Math.round(countdownMs)} ms, recording shown ${Math.round(recordingShownMs)} ms`);
    assert.ok(
      recordingShownMs > 950 && recordingShownMs < 1250,
      `recording display lasted about one second (${recordingShownMs} ms)`,
    );
    assert.ok(countdownMs > 2000, `countdown gives time to get ready (${countdownMs} ms)`);
    await page.waitForSelector('#workspace:not([hidden])', { timeout: 15000 });
    assert.equal(await page.isVisible('#stage'), false);
    let s = await settled(page);
    assert.equal(s.samples, s.sampleRate, 'exactly one second is recorded');
    assert.equal(s.total, Math.floor(s.samples / 2) + 1);
    assert.equal(s.on, s.total, 'everything starts switched on');
    assert.ok(s.peak > 0.01, `fake microphone produced signal (peak ${s.peak})`);
    assert.ok(s.worstError < EXACT, `full rebuild equals the recording (${s.worstError})`);
    assert.match(await page.textContent('#stats'), /100\.0%/);

    // Keep only the loudest partial.
    await page.$eval('#loudest', (slider) => {
      slider.value = 0;
      slider.dispatchEvent(new Event('input'));
    });
    await page.waitForFunction(() => window.fourier.enabled.reduce((a, b) => a + b, 0) === 1);
    s = await settled(page);
    assert.ok(s.worstError > EXACT, 'one sine wave is not the whole recording');

    // Erase a band by dragging on the chart, then restore it with Shift.
    await page.click('#allOn');
    await page.waitForFunction(
      () => window.fourier.enabled.reduce((a, b) => a + b, 0) === window.fourier.analysis.partialCount,
    );
    const box = await page.locator('#spectrum').boundingBox();
    const y = box.y + box.height / 2;
    const drag = async () => {
      await page.mouse.move(box.x + box.width * 0.5, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.7, y, { steps: 8 });
      await page.mouse.up();
    };
    await drag();
    await page.waitForFunction(
      () => window.fourier.enabled.reduce((a, b) => a + b, 0) < window.fourier.analysis.partialCount,
    );
    s = await settled(page);
    assert.ok(s.on < s.total && s.on > 0, `drag erased a band (${s.on} of ${s.total} left)`);
    await page.keyboard.down('Shift');
    await drag();
    await page.keyboard.up('Shift');
    await page.waitForFunction(
      () => window.fourier.enabled.reduce((a, b) => a + b, 0) === window.fourier.analysis.partialCount,
    );

    // Toggle the loudest partial from its row.
    await page.locator('.partial input').first().uncheck();
    await page.waitForFunction(() => window.fourier.enabled[window.fourier.analysis.ranked[0]] === 0);
    s = await settled(page);
    assert.equal(s.on, s.total - 1);
    assert.ok(s.worstError > EXACT);

    // Playback starts, follows an edit, and stops.
    await page.check('#loop');
    await page.click('#playRebuilt');
    assert.equal((await settled(page)).playing, 'rebuilt');

    // While playing, the play position moves and the live slice has signal.
    await page.waitForFunction(() => window.fourier.playhead !== null);
    const firstPlayhead = await page.evaluate(() => window.fourier.playhead);
    await page.waitForFunction(
      (first) => window.fourier.playhead !== null && window.fourier.playhead !== first,
      firstPlayhead,
    );
    const liveSeen = await page.evaluate(async () => {
      // The fake microphone beeps, so sample for a while to catch a loud slice.
      let loudest = 0;
      const until = performance.now() + 1200;
      while (performance.now() < until) {
        for (const value of window.fourier.liveAmplitude) loudest = Math.max(loudest, value);
        await new Promise(requestAnimationFrame);
      }
      return loudest;
    });
    assert.ok(liveSeen > 0, 'the live slice shows what is playing');
    assert.ok(
      await page.evaluate(() => window.fourier.sliceData.some((value) => value > 0)),
      'the sliced view has content',
    );
    await page.click('#allOn');
    await page.waitForTimeout(100);
    assert.equal((await settled(page)).playing, 'rebuilt', 'still playing after an edit');
    await page.click('#playRebuilt');
    assert.equal((await settled(page)).playing, null);
    await page.waitForFunction(() => window.fourier.playhead === null);
    await page.locator('.partial button').first().click();
    assert.match((await settled(page)).playing, /^solo-\d+$/);
    await page.locator('.partial button').first().click();

    // Demo path: a 220 Hz square wave has its loudest partial at 220 Hz.
    await page.click('#demoSquareBtn');
    await page.waitForFunction(() => window.fourier.analysis.ranked[0] === 220);
    s = await settled(page);
    assert.ok(s.worstError < EXACT);

    if (SCREENSHOT) {
      await page.click('#demoChordBtn');
      await page.waitForFunction(() => window.fourier.analysis.ranked[0] === 262);
      await page.click('#playRebuilt');
      await page.waitForFunction(() => window.fourier.playhead > 0.15);
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
      await page.click('#playRebuilt');
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.close();
  }
});
