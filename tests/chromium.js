import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { listenLocal } from '../transport/server.js';

const executable = [
  process.env.STREAMFIRST_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path));
assert.ok(executable, 'Set STREAMFIRST_CHROMIUM to a local Chromium binary');

async function until(read, description, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) {
      return value;
    }
    await delay(25);
  }
  throw new Error('Timed out waiting for ' + description);
}

class Debugger {
  constructor(socket) {
    this.socket = socket;
    this.next = 0;
    this.pending = new Map();
    this.requests = [];
    this.exceptions = [];
    this.downloads = [];
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const reply = this.pending.get(message.id);
      if (reply) {
        this.pending.delete(message.id);
        clearTimeout(reply.timeout);
        if (message.error) {
          reply.reject(new Error(message.error.message));
        } else {
          reply.resolve(message.result);
        }
      } else if (message.method === 'Network.requestWillBeSent') {
        this.requests.push(message.params.request.url);
      } else if (message.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(message.params.exceptionDetails.text);
      } else if (message.method === 'Browser.downloadWillBegin') {
        this.downloads.push({ state: 'begin', url: message.params.url, suggestedFilename: message.params.suggestedFilename });
      } else if (message.method === 'Browser.downloadProgress') {
        this.downloads.push({
          state: message.params.state,
          guid: message.params.guid,
          receivedBytes: message.params.receivedBytes,
          totalBytes: message.params.totalBytes,
        });
      }
    });
    socket.addEventListener('close', () => {
      for (const reply of this.pending.values()) {
        clearTimeout(reply.timeout);
        reply.reject(new Error('Chromium closed the debugger'));
      }
      this.pending.clear();
    });
  }

  command(method, params = {}) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Chromium did not answer ' + method));
      }, 9000);
      this.pending.set(id, { resolve, reject, timeout });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async show(expression) {
    const { result, exceptionDetails } = await this.command('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    }
    return result.value;
  }
}

async function openDebugger(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return new Debugger(socket);
}

const scratchBase = resolve('.browser-run');
await mkdir(scratchBase, { recursive: true });
const scratch = await mkdtemp(join(scratchBase, 'profile-'));
const app = await listenLocal();
const browser = spawn(executable, [
  '--headless=new',
  '--disable-background-networking',
  '--disable-component-update',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=0',
  '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + scratch,
  'about:blank',
], { stdio: 'ignore', windowsHide: true });

function waitInPage(debug, condition, description, timeout) {
  return until(() => debug.show(condition), description, timeout);
}

async function phase(debug, name) {
  await waitInPage(debug,
    "document.querySelector('#status').textContent.startsWith(" + JSON.stringify(name + ' ·') + ")",
    name + ' dispatch');
}

async function start(debug, profile, edition = 'tidal') {
  // Wrapped in an IIFE: Runtime.evaluate keeps top-level lexical bindings in
  // the page's global lexical environment across calls, so bare const names
  // would collide on the second dispatch.
  await debug.show(`(() => {
    window.previousCover = document.querySelector('#window [data-kind=cover]');
    const editionPicker = document.querySelector('#edition');
    editionPicker.value = ${JSON.stringify(edition)};
    editionPicker.dispatchEvent(new Event('change'));
    const profilePicker = document.querySelector('#profile');
    profilePicker.value = ${JSON.stringify(profile)};
    profilePicker.dispatchEvent(new Event('change'));
    document.querySelector('#controls').requestSubmit();
  })();`);
  await waitInPage(debug,
    "document.querySelector('#window [data-kind=cover]') && document.querySelector('#window [data-kind=cover]') !== window.previousCover",
    'new cover for ' + edition + ' / ' + profile);
}

function selector(column, action) {
  return '#index [data-column=' + column + '] [data-action=' + action + ']';
}

async function action(debug, css) {
  const query = 'document.querySelector(' + JSON.stringify(css) + ')';
  await waitInPage(debug, query + ' && !' + query + '.disabled', css + ' enabled');
  await debug.show(query + '.click()');
}

async function tier(debug, reading, column) {
  await waitInPage(debug,
    "document.querySelector('#reader').open && document.querySelector('#reader').dataset.tier === " +
    JSON.stringify(reading),
    reading + ' reading dialog');
  if (column) {
    const rendered = await debug.show("document.querySelector('#reader-body article').dataset.column");
    assert.equal(rendered, column);
  }
}

async function closeReading(debug) {
  await action(debug, '#return');
  await waitInPage(debug, "!document.querySelector('#reader').open", 'return to desk');
}

async function readerTitle(debug) {
  return debug.show("document.querySelector('#reader-title').textContent");
}

async function rowState(debug, column) {
  const rowSelector = '#index [data-column=' + column + ']';
  return debug.show(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector)});
    if (!row) return null;
    const open = row.querySelector('[data-action=open]');
    return {
      title: row.querySelector('.index-label b')?.textContent ?? null,
      state: row.querySelector('.index-label span')?.textContent ?? null,
      tier: row.dataset.tier,
      dwell: row.dataset.dwell,
      disabled: open.disabled,
      label: open.textContent,
    };
  })()`);
}

async function waitRow(debug, column, attribute, value, description, timeout) {
  return waitInPage(debug,
    `document.querySelector('#index [data-column=${column}]').dataset.${attribute} === ${JSON.stringify(value)}`,
    description,
    timeout);
}

async function receipt(debug, profile) {
  await debug.show("document.querySelector('#diagnostics').open = true");
  await waitInPage(debug,
    "!!document.querySelector('#measurements [data-focus=measurement-view]')",
    'measurements section');
  const view = "document.querySelector('#measurements [data-focus=measurement-view]')";
  await debug.show(view + ".value = 'reads'; " + view + ".dispatchEvent(new Event('change'))");
  await waitInPage(debug,
    "Array.from(document.querySelectorAll('#measurements caption')).some(node => node.textContent.includes('sender opening the stream'))",
    'the current sender journal');
  await action(debug, '#measurements [data-focus=save-receipt]');
  let filename;
  try {
    filename = await until(async () => {
      const names = await readdir(scratch);
      const match = names.find(name => name.startsWith('tidal-' + profile + '-') && name.endsWith('-dispatch.json'));
      if (!match) {
        return null;
      }
      // Chromium may create the download target before the blob bytes land, so
      // only accept the file once it parses as a complete receipt.
      try {
        const parsed = JSON.parse(await readFile(join(scratch, match), 'utf8'));
        return parsed && parsed.browser && parsed.sender ? match : null;
      } catch {
        return null;
      }
    }, 'saved ' + profile + ' receipt');
  } catch (error) {
    const names = await readdir(scratch).catch(() => []);
    throw new Error(error.message + ' | profile=' + profile +
      ' | dir=' + JSON.stringify(names) +
      ' | downloads=' + JSON.stringify(debug.downloads ?? []));
  }
  return JSON.parse(await readFile(join(scratch, filename), 'utf8'));
}

async function narrowCase(debug) {
  await start(debug, 'narrow');
  // Capture the progressive snapshot at the first column frame itself. The
  // dwell wait below now takes ~1.2 s, by which time the seal has arrived, so
  // this observation has to happen before the gate deadline.
  const progressive = await debug.show(`(async () => {
    const started = performance.now();
    while (performance.now() - started < 8000 &&
           !document.querySelector('#window [data-column=crossing]')) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return {
      phase: document.querySelector('#status').textContent.split(' · ')[0],
      rendered: document.querySelectorAll('#window [data-kind=column]').length,
      sealed: !!document.querySelector('#window [data-kind=seal]'),
      collectedDisabled: document.querySelector('#volume').disabled,
    };
  })()`);
  assert.equal(progressive.phase, 'reading');
  assert.equal(progressive.rendered, 1);
  assert.equal(progressive.sealed, false);
  assert.equal(progressive.collectedDisabled, true);

  // First exposure starts a continuous preview spell; the full read is locked
  // until the dwell threshold is reached, and the deadline flips the row on
  // its own timer (no scroll or input in between).
  await waitRow(debug, 'crossing', 'dwell', 'pending', 'crossing preview spell starts');
  const pending = await rowState(debug, 'crossing');
  assert.equal(pending.tier, 'waiting');
  assert.equal(pending.dwell, 'pending');
  assert.equal(pending.disabled, true);
  assert.equal(pending.label, 'Reading preview…');

  await waitRow(debug, 'crossing', 'tier', 'full', 'crossing dwell deadline unlocks the full read');
  const ready = await rowState(debug, 'crossing');
  assert.equal(ready.tier, 'full');
  assert.equal(ready.dwell, 'ready');
  assert.equal(ready.disabled, false);
  assert.equal(ready.label, 'Read column');

  await action(debug, selector('crossing', 'open'));
  await tier(debug, 'full', 'crossing');
  assert.equal(await readerTitle(debug), 'Crossing log');
  await closeReading(debug);
  await phase(debug, 'sealed');
  assert.equal(await debug.show("document.querySelector('#index [data-column=pier]').dataset.tier"), 'waiting');
  for (const column of ['meadow', 'pier']) {
    await debug.show(`
      if (document.querySelector('#index [data-column=${column}]').dataset.tier === 'waiting') {
        document.querySelector(${JSON.stringify(selector(column, 'open'))}).click();
      }
    `);
    await waitRow(debug, column, 'tier', 'full', column + ' earns its continuous dwell after reveal');
  }
  await action(debug, '#next');
  await tier(debug, 'full', 'meadow');
  await closeReading(debug);
  await action(debug, '#volume');
  await tier(debug, 'volume');
  assert.deepEqual(await debug.show("[...document.querySelectorAll('#reader-body article')].map(n=>n.dataset.column)"),
    ['crossing', 'meadow', 'pier']);
  await closeReading(debug);
  const saved = await receipt(debug, 'narrow');
  const first = saved.browser.milestones[0];
  assert.equal(first.id, 'crossing');
  assert.ok(first.firstRead < first.lastRead);
  assert.ok(first.arrived <= first.seen);
  assert.ok(first.dwell !== null, 'the crossing dwell milestone is recorded');
  assert.ok(first.seen <= first.dwell, 'dwell completion follows the first visible sample');
  assert.ok(first.dwellLag >= 1000,
    'the recorded crossing dwell spans the continuous threshold (dwellLag=' + first.dwellLag + ')');
  assert.ok(first.dwell <= first.firstVisit, 'the full read opens only after the dwell unlock');
  assert.ok(first.seen <= first.firstVisit);
  assert.ok(first.firstVisit !== null, 'the crossing full visit is recorded');
  assert.equal(saved.browser.resource.protocol, 'http/1.1');
  assert.ok(saved.browser.resource.responseStart < saved.browser.resource.responseEnd);
  assert.equal(saved.browser.bytes, saved.sender.writtenBytes);
  assert.equal(saved.browser.resource.decoded, saved.browser.bytes);
  return { progressive, ready, saved };
}

async function groupedCase(debug) {
  await start(debug, 'bundle');
  await phase(debug, 'sealed');
  const saved = await receipt(debug, 'bundle');
  const byRead = saved.browser.frames.map(frame => frame.read);
  assert.ok(new Set(byRead).size < byRead.length);
  assert.equal(saved.sender.writes.length, 2);
  return { saved };
}

async function incompleteCase(debug, profile, expected, exposed) {
  await start(debug, profile);
  await phase(debug, expected);
  const rows = await debug.show("[...document.querySelectorAll('#index .index-row')].map(n=>[n.dataset.column,n.dataset.tier])");
  assert.equal(rows.find(([column]) => column === exposed)[1], 'digest');
  assert.equal(await debug.show("document.querySelector('#volume').disabled"), true);
  await action(debug, selector(exposed, 'open'));
  await tier(debug, 'digest', exposed);
  await closeReading(debug);
  const saved = await receipt(debug, profile);
  assert.equal(saved.browser.outcome.state, expected);
  assert.equal(saved.browser.outcome.trailingBytes > 0, profile === 'broken');
  return { rows, saved };
}

async function cancelledCase(debug) {
  await start(debug, 'field');
  await action(debug, '#stop');
  await phase(debug, 'cancelled');
  const saved = await receipt(debug, 'field');
  assert.equal(saved.browser.outcome.state, 'cancelled');
  assert.equal(saved.sender.state, 'cancelled');
  assert.ok(saved.sender.writtenBytes < saved.sender.expectedBytes);
  return { saved };
}

// A column that merely brushes past the window before the threshold must not
// unlock. Leaving the window discards the partial spell; coming back starts a
// fresh 1200 ms spell, and the deadline unlocks without another scroll.
async function brushResetCase(debug) {
  await start(debug, 'field');
  await waitRow(debug, 'crossing', 'dwell', 'pending', 'brush: crossing preview spell starts');
  assert.equal((await rowState(debug, 'crossing')).disabled, true);

  // Wait until the third column has rendered so the scroll container has
  // enough range to move crossing completely out of the clip. Scrolling while
  // only cover/crossing/meadow exist can clamp scrollTop below the distance
  // needed to hide crossing, leaving its bottom edge intersecting. This still
  // happens well before crossing's ~1200 ms dwell deadline.
  await waitInPage(debug, "!!document.querySelector('#window [data-column=pier]')",
    'brush: pier column gives scroll room');

  const scrollDiag = await debug.show(`(() => {
    const windowNode = document.querySelector('#window');
    const node = document.querySelector('#window [data-column=crossing]');
    const relativeTop = node.getBoundingClientRect().top - windowNode.getBoundingClientRect().top;
    const target = windowNode.scrollTop + relativeTop + node.getBoundingClientRect().height + 16;
    windowNode.scrollTop = target;
    windowNode.dispatchEvent(new Event('scroll'));
    let nodeRect = node.getBoundingClientRect();
    let windowRect = windowNode.getBoundingClientRect();
    // If the clamp still leaves crossing intersecting, use the maximum scroll.
    if (nodeRect.bottom > windowRect.top + 2) {
      windowNode.scrollTop = windowNode.scrollHeight;
      windowNode.dispatchEvent(new Event('scroll'));
      nodeRect = node.getBoundingClientRect();
      windowRect = windowNode.getBoundingClientRect();
    }
    return {
      target: Math.round(target),
      scrollTop: Math.round(windowNode.scrollTop),
      maxScroll: windowNode.scrollHeight - windowNode.clientHeight,
      relTop: Math.round(nodeRect.top - windowRect.top),
      relBottom: Math.round(nodeRect.bottom - windowRect.top),
    };
  })()`);
  console.log('brush scroll geometry:', JSON.stringify(scrollDiag));
  try {
    await waitRow(debug, 'crossing', 'dwell', 'none', 'brush: leaving the window interrupts the spell');
  } catch (error) {
    const diag = await rowState(debug, 'crossing');
    const geometry = await debug.show(`(() => {
      const w = document.querySelector('#window');
      const n = document.querySelector('#window [data-column=crossing]');
      const wr = w.getBoundingClientRect(), nr = n.getBoundingClientRect();
      return { scrollTop: w.scrollTop, maxScroll: w.scrollHeight - w.clientHeight,
        relTop: nr.top - wr.top, relBottom: nr.bottom - wr.top,
        articleCount: document.querySelectorAll('#window [data-kind=column]').length };
    })()`);
    throw new Error(error.message + ' | row=' + JSON.stringify(diag) + ' | geometry=' + JSON.stringify(geometry));
  }
  assert.equal((await rowState(debug, 'crossing')).tier, 'waiting');
  await delay(300);

  await debug.show(`
    document.querySelector('#window').scrollTop = 0;
    document.querySelector('#window').dispatchEvent(new Event('scroll'));
  `);
  await waitRow(debug, 'crossing', 'dwell', 'pending', 'brush: re-exposure starts a fresh spell');
  assert.equal((await rowState(debug, 'crossing')).disabled, true);
  await delay(350);
  assert.equal((await rowState(debug, 'crossing')).disabled, true,
    'the partial spell after returning must not unlock early');

  await waitRow(debug, 'crossing', 'tier', 'full', 'brush: the restarted spell reaches its deadline');
  const state = await rowState(debug, 'crossing');
  assert.equal(state.dwell, 'ready');
  assert.equal(state.disabled, false);

  await action(debug, selector('crossing', 'open'));
  await tier(debug, 'full', 'crossing');
  assert.equal(await readerTitle(debug), 'Crossing log');
  await closeReading(debug);
  return { after: state };
}

// Opening the Pocket digest covers the reading window. The overlay is an
// interruption too: the partial dwell is discarded and the spell restarts when
// the digest closes, after which the timer-driven unlock still fires.
async function pocketOcclusionCase(debug) {
  await start(debug, 'field');
  await waitRow(debug, 'crossing', 'dwell', 'pending', 'pocket: crossing preview spell starts');
  assert.equal((await rowState(debug, 'crossing')).disabled, true);
  await delay(150);

  await action(debug, selector('crossing', 'pocket'));
  await tier(debug, 'digest', 'crossing');
  assert.equal(await readerTitle(debug), 'Crossing log');
  await delay(600);
  await closeReading(debug);

  let state = await rowState(debug, 'crossing');
  assert.equal(state.dwell, 'pending');
  assert.equal(state.disabled, true);
  await delay(400);
  state = await rowState(debug, 'crossing');
  assert.equal(state.dwell, 'pending');
  assert.equal(state.disabled, true, 'pocket occlusion must restart the dwell clock');

  await waitRow(debug, 'crossing', 'tier', 'full', 'pocket: the restarted spell reaches its deadline');
  state = await rowState(debug, 'crossing');
  assert.equal(state.dwell, 'ready');
  assert.equal(state.disabled, false);

  await action(debug, selector('crossing', 'open'));
  await tier(debug, 'full', 'crossing');
  assert.equal(await readerTitle(debug), 'Crossing log');
  await closeReading(debug);
  return { after: state };
}

// Tidal and ridge both have a first column with id "crossing" but they are
// different drafts ("Crossing log" vs "Saddle crossing"). A fresh dispatch is a
// fresh session/tracker, so draft A's credit cannot transfer: ridge B must be
// continuously displayed for the full threshold, then the timer unlocks B and
// opening it renders the ridge manuscript.
async function editionSwapCase(debug) {
  await start(debug, 'narrow', 'ridge');

  // Record in-page transition timestamps for the freshly rebuilt ridge row.
  await debug.show(`(() => {
    const row = document.querySelector('#index [data-column=crossing]');
    window.__swapProbe = { pendingAt: null, fullAt: null };
    const sample = () => {
      const probe = window.__swapProbe;
      const now = performance.now();
      if (probe.pendingAt === null && row.dataset.dwell === 'pending') {
        probe.pendingAt = now;
      }
      if (probe.fullAt === null && row.dataset.tier === 'full') {
        probe.fullAt = now;
      }
    };
    new MutationObserver(sample).observe(row, {
      attributes: true,
      attributeFilter: ['data-tier', 'data-dwell'],
    });
    sample();
  })()`);

  const early = await debug.show(`({
    edition: document.querySelector('#window').dataset.edition,
    publication: document.querySelector('#publication').textContent,
    rowTitle: document.querySelector('#index [data-column=crossing] .index-label b').textContent,
    tier: document.querySelector('#index [data-column=crossing]').dataset.tier,
    dwell: document.querySelector('#index [data-column=crossing]').dataset.dwell,
    openDisabled: document.querySelector('#index [data-column=crossing] [data-action=open]').disabled,
  })`);
  assert.equal(early.edition, 'ridge');
  assert.equal(early.publication, 'Ridge traverse');
  assert.equal(early.rowTitle, 'Saddle crossing');
  assert.notEqual(early.dwell, 'ready');

  await waitRow(debug, 'crossing', 'dwell', 'pending', 'ridge draft starts its own preview spell');
  const pending = await rowState(debug, 'crossing');
  assert.equal(pending.title, 'Saddle crossing');
  assert.equal(pending.tier, 'waiting');
  assert.equal(pending.dwell, 'pending');
  assert.equal(pending.disabled, true);

  // Nothing scrolls or clicks the row: staying visible reaches the deadline.
  await waitRow(debug, 'crossing', 'tier', 'full', 'ridge draft earns its own dwell and unlocks');
  const probe = await debug.show('window.__swapProbe');
  assert.ok(probe.pendingAt !== null && probe.fullAt !== null, 'probe recorded both transitions');
  const spellMs = probe.fullAt - probe.pendingAt;
  assert.ok(spellMs >= 1000,
    'ridge crossing waited its own continuous dwell (observed ' + spellMs.toFixed(0) + ' ms)');

  const ready = await rowState(debug, 'crossing');
  assert.equal(ready.title, 'Saddle crossing');
  assert.equal(ready.dwell, 'ready');
  assert.equal(ready.disabled, false);

  await action(debug, selector('crossing', 'open'));
  await tier(debug, 'full', 'crossing');
  assert.equal(await readerTitle(debug), 'Saddle crossing');
  await closeReading(debug);
  return { early, probe, ready };
}

let debug;
try {
  const portFile = await until(async () => {
    try {
      return await readFile(join(scratch, 'DevToolsActivePort'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return null;
    }
  }, 'Chromium debugging port');
  const port = portFile.split('\n')[0].trim();
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  debug = await openDebugger(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  const version = await debug.command('Browser.getVersion');
  await debug.command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: scratch });
  await debug.command('Network.enable');
  await debug.command('Runtime.enable');
  await debug.command('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await debug.command('Page.navigate', { url: app.url });
  await waitInPage(debug, "document.querySelector('#start') && !document.querySelector('#start').disabled", 'desk controls');
  const narrow = await narrowCase(debug);
  const bundle = await groupedCase(debug);
  const extract = await incompleteCase(debug, 'extract', 'sealed', 'pier');
  const broken = await incompleteCase(debug, 'broken', 'partial', 'meadow');
  const cancelled = await cancelledCase(debug);
  const brush = await brushResetCase(debug);
  const pocket = await pocketOcclusionCase(debug);
  const swap = await editionSwapCase(debug);
  const requestedReadings = debug.requests.filter(url => new URL(url).pathname === '/api/read').map(url => {
    const query = new URL(url).searchParams;
    return { edition: query.get('edition'), column: query.get('column'), tier: query.get('tier') };
  });
  // The original five reads remain the ordered prefix; the dwell scenarios add
  // the brush re-unlock, the pocket digest + restarted full read, and the ridge
  // draft-B full read.
  assert.deepEqual(requestedReadings.map(read => [read.edition, read.column, read.tier]), [
    ['tidal', 'crossing', 'full'],
    ['tidal', 'meadow', 'full'],
    ['tidal', null, 'volume'],
    ['tidal', 'pier', 'digest'],
    ['tidal', 'meadow', 'digest'],
    ['tidal', 'crossing', 'full'],
    ['tidal', 'crossing', 'digest'],
    ['tidal', 'crossing', 'full'],
    ['ridge', 'crossing', 'full'],
  ]);
  assert.deepEqual(debug.exceptions, []);
  const evidence = {
    chromium: version.product,
    userAgent: version.userAgent,
    origin: app.url,
    measuredAt: new Date().toISOString(),
    cases: { narrow, bundle, extract, broken, cancelled, brush, pocket, swap },
    requestedReadings,
  };
  const evidencePath = process.env.STREAMFIRST_EVIDENCE || join(scratchBase, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`${version.product}: 8 scenarios passed. Browser receipts written to ${evidencePath}.`);
} finally {
  debug?.socket.close();
  app.server.close();
  app.server.closeAllConnections();
  if (browser.exitCode === null) {
    browser.kill();
  }
  if (process.env.STREAMFIRST_KEEP_PROFILE) {
    console.warn('Keeping browser profile at ' + scratch + ' (STREAMFIRST_KEEP_PROFILE set)');
  } else {
    try {
      await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch (error) {
      console.warn('Browser profile cleanup: ' + error.message);
    }
  }
}
