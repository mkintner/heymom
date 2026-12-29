// Independent gate for consent, capture shutdown and leakage through the real UI.
// Two isolated Chrome contexts act as the two people against a spawned server.
// Requirement IDs refer to qa/privacy/GATE.md.
// Run: node --test qa/privacy/ui.test.mjs   (QA_BASE_URL=<staging origin> to test a running candidate)
//
// Chrome's fake microphone is real capture through getUserMedia. The screen picker cannot be
// driven headless, so getDisplayMedia returns a canvas track, and the browser's own
// "Stop sharing" control is reproduced by ending that track the way the browser does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
// Playwright is already installed for the media suite; this gate adds no dependency of its own.
const { chromium } = createRequire(join(repo, 'tests', 'media', 'package.json'))('playwright');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, timeout = 20_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = String(e); }
    await sleep(200);
  }
  throw new Error(`timed out: ${what}; last=${JSON.stringify(last)?.slice(0, 500)}`);
}

const probe = () => {
  const P = (window.__qa = { calls: [], tracks: [], pcs: [], recorders: 0, faults: window.__qaFaults || {} });
  const note = (api, c) => P.calls.push({ api, constraints: JSON.parse(JSON.stringify(c ?? null)), activation: navigator.userActivation.isActive });
  const md = navigator.mediaDevices;
  const gum = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    note('getUserMedia', c);
    if (P.faults.denyMic) throw new DOMException('Permission denied', 'NotAllowedError');
    const s = await gum(c);
    s.getTracks().forEach((track) => P.tracks.push({ source: 'mic', track }));
    return s;
  };
  md.getDisplayMedia = async (c) => {
    note('getDisplayMedia', c);
    if (P.faults.cancelPicker) throw new DOMException('Permission denied by user', 'NotAllowedError');
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d');
    let n = 0;
    const timer = setInterval(() => { ctx.fillStyle = `hsl(${(n += 9) % 360} 60% 50%)`; ctx.fillRect(0, 0, 640, 360); }, 50);
    const s = canvas.captureStream(15);
    const [track] = s.getVideoTracks();
    track.addEventListener('ended', () => clearInterval(timer));
    P.tracks.push({ source: 'screen', track });
    return s;
  };
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...a) { const pc = new Native(...a); P.pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Native.prototype;
  if (window.MediaRecorder) {
    const R = window.MediaRecorder;
    window.MediaRecorder = function (...a) { P.recorders += 1; return new R(...a); };
  }
  // What the browser does when the person presses its own "Stop sharing" control.
  P.nativeStop = () => {
    const live = P.tracks.filter((t) => t.source === 'screen' && t.track.readyState === 'live').map((t) => t.track);
    for (const track of live) { track.stop(); track.dispatchEvent(new Event('ended')); }
    return live.length;
  };
  P.snapshot = async () => {
    const pc = P.pcs.at(-1);
    let energy = 0, audioBytes = 0, videoFrames = 0;
    if (pc && pc.connectionState !== 'closed') {
      (await pc.getStats()).forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio') { energy += s.totalAudioEnergy || 0; audioBytes += s.bytesReceived || 0; }
        if (s.type === 'inbound-rtp' && s.kind === 'video') videoFrames += s.framesDecoded || 0;
      });
    }
    const root = document.querySelector('#call-root');
    return {
      calls: P.calls,
      tracks: P.tracks.map(({ source, track }) => ({ source, kind: track.kind, readyState: track.readyState, enabled: track.enabled })),
      pcs: P.pcs.map((p) => p.connectionState),
      recorders: P.recorders,
      energy, audioBytes, videoFrames,
      remoteAudioAttached: Boolean(root?.querySelector('audio')?.srcObject),
      remoteVideoAttached: Boolean(root?.querySelector('video[data-part="screen"]')?.srcObject),
      remoteVideoShown: Boolean(root?.querySelector('video[data-part="screen"]') && !root.querySelector('video[data-part="screen"]').hidden),
      storage: { local: localStorage.length, session: sessionStorage.length, cookie: document.cookie },
      href: location.href,
      historyLength: history.length,
    };
  };
};

let server, browser, origin;
const secrets = new Set(); // every code and credential issued during the run
const urls = []; // every URL any page requested or navigated to

async function startServer() {
  if (process.env.QA_BASE_URL) return { url: process.env.QA_BASE_URL.replace(/\/$/, ''), log: null, stop: async () => {} };
  const port = await new Promise((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const log = [];
  // Production defaults for every limit and timer; nothing is relaxed for this run.
  const child = spawn(process.execPath, ['server.mjs'], { cwd: repo, env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  const url = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${url}/healthz`)).ok, 'server health');
  return { url, log, stop: async () => { child.kill('SIGTERM'); await sleep(300); } };
}

async function person(name, faults = {}) {
  const context = await browser.newContext({ permissions: ['microphone'] });
  await context.addInitScript((f) => { window.__qaFaults = f; }, faults);
  await context.addInitScript(probe);
  const page = await context.newPage();
  page.on('request', (r) => urls.push(r.url()));
  page.on('framenavigated', (f) => urls.push(f.url()));
  page.on('response', async (r) => {
    if (!/\/api\/(rooms|rooms\/join|room\/reissue)$/.test(new URL(r.url()).pathname) || !r.ok()) return;
    const body = await r.json().catch(() => null);
    if (!body) return;
    const mine = { code: body.code, credential: body.host?.credential ?? body.guest?.credential };
    if (mine.code) { secrets.add(mine.code); p.code = mine.code; }
    if (mine.credential) { secrets.add(mine.credential); p.credential = mine.credential; }
  });
  const p = {
    name, context, page,
    snap: () => page.evaluate(() => window.__qa.snapshot()),
    act: (action) => page.locator(`#call-root [data-action="${action}"]`),
    status: () => page.locator('#call-root [data-part="status"]').textContent(),
    error: () => page.locator('#call-root [data-part="error"]').textContent(),
    title: () => page.locator('#call-root h1').textContent(),
  };
  await page.goto(`${origin}/`);
  return p;
}

async function pairUp(hostFaults, guestFaults, { answer = 'approve' } = {}) {
  const host = await person('host', hostFaults);
  const guest = await person('guest', guestFaults);
  await host.page.locator('#start-call').click();
  const shown = host.page.locator('#call-root [data-part="code"]');
  await shown.waitFor({ state: 'visible' });
  const code = (await shown.textContent()).replace(/\D/g, '');
  assert.match(code, /^\d{6}$/);
  await guest.page.locator('#join-code').fill(`${code.slice(0, 3)} ${code.slice(3)}`);
  await guest.page.locator('#join-submit').click();
  await host.act(answer).waitFor({ state: 'visible' });
  return { host, guest, code };
}

async function connect(host, guest) {
  await host.act('approve').click();
  for (const p of [host, guest]) await p.act('mic').waitFor({ state: 'visible' });
  await host.act('mic').click();
  await guest.act('mic').click();
  for (const p of [host, guest]) await until(async () => (await p.snap()).pcs.at(-1) === 'connected', `${p.name} connected`, 30_000);
}

const live = (snap) => snap.tracks.filter((t) => t.readyState === 'live');
async function hears(p) {
  const a = await p.snap(); await sleep(1200); const b = await p.snap();
  return { energy: b.energy - a.energy, bytes: b.audioBytes - a.audioBytes };
}
const alive = async (credential) => (await fetch(`${origin}/api/room`, { headers: { authorization: `Bearer ${credential}` } })).status;

test.before(async () => {
  server = await startServer();
  origin = server.url;
  browser = await chromium.launch({
    channel: process.env.QA_CHANNEL || 'chrome',
    headless: process.env.HEADED !== '1',
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
});
test.after(async () => { await browser?.close(); await server?.stop(); });

test('full call: consent, mute, share turns, both stop paths, and shutdown for both people', async (t) => {
  const { host, guest } = await pairUp();

  await t.test('C1 nothing is captured and no peer connection exists before the host accepts', async () => {
    for (const p of [host, guest]) {
      const s = await p.snap();
      assert.deepEqual(s.calls, [], `${p.name} capture calls before acceptance`);
      assert.equal(s.pcs.length, 0, `${p.name} peer connections before acceptance`);
    }
    assert.match(await guest.status(), /Waiting for the person who started the call/);
  });

  await t.test('C1 acceptance alone captures nothing; each person turns their own microphone on', async () => {
    await host.act('approve').click();
    for (const p of [host, guest]) await p.act('mic').waitFor({ state: 'visible' });
    await sleep(1500);
    for (const p of [host, guest]) {
      const s = await p.snap();
      assert.deepEqual(s.calls, []);
      assert.equal(s.pcs.length, 0);
    }
    // The host talks first; the guest has still not been asked for anything.
    await host.act('mic').click();
    await until(async () => (await host.snap()).calls.length === 1, 'host microphone request');
    await sleep(1000);
    assert.deepEqual((await guest.snap()).calls, []);
    await guest.act('mic').click();
    for (const p of [host, guest]) await until(async () => (await p.snap()).pcs.at(-1) === 'connected', `${p.name} connected`, 30_000);
  });

  await t.test('C2 the only capture request is audio with video off, made from a user action', async () => {
    for (const p of [host, guest]) {
      const { calls, tracks } = await p.snap();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].api, 'getUserMedia');
      assert.equal(calls[0].constraints.audio, true);
      assert.ok(!calls[0].constraints.video, 'camera must not be requested');
      assert.equal(calls[0].activation, true);
      assert.deepEqual(tracks.map((x) => x.kind), ['audio']);
    }
    for (const p of [host, guest]) assert.ok((await hears(p)).energy > 0, `${p.name} hears the other person`);
  });

  await t.test('C6 mute silences what the other person receives and the control tells the truth', async () => {
    await host.act('mute').click();
    await until(async () => /^Unmute$/.test((await host.act('mute').textContent()).trim()), 'control shows the muted state');
    assert.equal((await host.snap()).tracks[0].enabled, false);
    await sleep(800);
    const muted = await hears(guest);
    assert.ok(muted.energy < 1e-6, `guest still hears audio energy ${muted.energy} while host is muted`);
    assert.match(await host.status(), /muted/i);
    assert.ok((await hears(host)).energy > 0, 'muting is one way');
    await host.act('mute').click();
    await until(async () => /^Mute$/.test((await host.act('mute').textContent()).trim()), 'control shows the live state');
    assert.equal((await host.snap()).tracks[0].enabled, true);
    assert.ok((await hears(guest)).energy > 0);
  });

  await t.test('C3/C4/C8 host shares from a click, the guest cannot share over it, and the in-app stop ends the track', async () => {
    assert.equal((await guest.snap()).remoteVideoShown, false);
    await host.act('share').click();
    await until(async () => (await guest.snap()).remoteVideoShown && (await guest.snap()).videoFrames > 0, 'guest sees host screen');
    const h = await host.snap();
    const share = h.calls.at(-1);
    assert.equal(share.api, 'getDisplayMedia');
    assert.equal(share.activation, true);
    assert.ok(!share.constraints.audio, 'no system audio capture');
    assert.equal(await guest.act('share').isDisabled(), true);
    assert.match(await guest.act('share').textContent(), /other person is sharing/i);
    // The server refuses a second sharer even if a client ignores its own disabled button.
    const forced = await fetch(`${origin}/api/room/share/claim`, { method: 'POST', headers: { authorization: `Bearer ${guest.credential}` } });
    assert.equal(forced.status, 409);
    assert.ok((await hears(guest)).energy > 0, 'voice continues during sharing');

    await host.act('share').click(); // now reads "Stop sharing"
    await until(async () => live(await host.snap()).every((x) => x.source === 'mic'), 'host display track ended');
    await until(async () => !(await guest.snap()).remoteVideoShown, 'guest viewer cleared');
    await until(async () => (await (await fetch(`${origin}/api/room`, { headers: { authorization: `Bearer ${host.credential}` } })).json()).sharer === null, 'claim released');
    assert.equal(live(await host.snap()).length, 1, 'microphone stays live after stopping the share');
  });

  await t.test('C4 the guest takes a turn and the browser\'s own stop control ends it everywhere', async () => {
    await until(async () => !(await guest.act('share').isDisabled()), 'guest share enabled');
    await guest.act('share').click();
    await until(async () => (await host.snap()).remoteVideoShown && (await host.snap()).videoFrames > 0, 'host sees guest screen');
    assert.equal(await guest.page.evaluate(() => window.__qa.nativeStop()), 1);
    await until(async () => !(await host.snap()).remoteVideoShown, 'host viewer cleared after native stop');
    await until(async () => (await (await fetch(`${origin}/api/room`, { headers: { authorization: `Bearer ${guest.credential}` } })).json()).sharer === null, 'claim released after native stop');
    await until(async () => /Share screen/.test(await guest.act('share').textContent()), 'guest control reset');
    assert.equal(live(await guest.snap()).filter((x) => x.source === 'screen').length, 0);
  });

  await t.test('C3 every screen capture came from its own click', async () => {
    for (const p of [host, guest]) {
      const shares = (await p.snap()).calls.filter((c) => c.api === 'getDisplayMedia');
      assert.equal(shares.length, 1);
      assert.ok(shares.every((c) => c.activation));
    }
  });

  await t.test('C5/L2 End call while the other person is sharing shuts down capture on both sides and kills both credentials', async () => {
    await guest.act('share').click();
    await until(async () => (await host.snap()).remoteVideoShown, 'host sees guest screen again');
    assert.equal(live(await guest.snap()).length, 2);
    await host.act('leave').click();

    const h = await until(async () => { const s = await host.snap(); return live(s).length === 0 ? s : null; }, 'host tracks ended');
    assert.ok(h.pcs.every((state) => state === 'closed'));
    assert.equal(await host.page.locator('#call-root').isHidden(), true);

    await until(async () => /Call ended/.test(await guest.title()), 'guest told the call ended', 10_000);
    const g = await guest.snap();
    assert.deepEqual(live(g), [], 'guest microphone and screen must both stop when the other person ends');
    assert.ok(g.pcs.every((state) => state === 'closed'));
    assert.equal(g.remoteAudioAttached, false);
    assert.equal(g.remoteVideoAttached, false);
    assert.match(await guest.status(), /left the call|ended/i);
    assert.equal(await alive(host.credential), 401);
    assert.equal(await alive(guest.credential), 401);
  });

  await t.test('G2/C9 nothing was stored, recorded or put in the address bar', async () => {
    for (const p of [host, guest]) {
      const s = await p.snap();
      assert.deepEqual(s.storage, { local: 0, session: 0, cookie: '' });
      assert.equal(s.recorders, 0);
      assert.equal(s.href, `${origin}/`);
      assert.equal(s.historyLength <= 2, true);
      assert.deepEqual(await p.context.cookies(), []);
    }
    await host.context.close();
    await guest.context.close();
  });
});

test('C1/L5 a declined guest is told, was never asked for the microphone, and holds a dead credential', async () => {
  const { host, guest } = await pairUp(undefined, undefined, { answer: 'deny' });
  await host.act('deny').click();
  await until(async () => /Call ended/.test(await guest.title()), 'guest told', 10_000);
  assert.match(await guest.status(), /declined or expired/i);
  const g = await guest.snap();
  assert.deepEqual(g.calls, []);
  assert.equal(g.pcs.length, 0);
  assert.equal(await alive(guest.credential), 401);
  assert.deepEqual((await host.snap()).calls, []);
  await host.act('leave').click();
  await until(async () => (await alive(host.credential)) === 401, 'host room closed');
  await host.context.close();
  await guest.context.close();
});

test('C7 a refused microphone and a cancelled screen picker leave no live track and the call usable', async () => {
  const { host, guest } = await pairUp({}, { denyMic: true });
  await host.act('approve').click();
  await guest.act('mic').waitFor({ state: 'visible' });
  await guest.act('mic').click();
  await until(async () => /Allow microphone access/.test(await guest.error()), 'guest sees how to fix the microphone');
  let g = await guest.snap();
  assert.deepEqual(live(g), []);
  assert.equal(await guest.act('mic').isVisible(), true, 'the person can try again');
  assert.equal(await guest.act('share').isVisible(), false, 'no sharing without a connected call');
  assert.equal(await alive(guest.credential), 200);

  // Permission granted on the second try; then the screen picker is cancelled.
  await guest.page.evaluate(() => { window.__qa.faults.denyMic = false; window.__qa.faults.cancelPicker = true; });
  await host.act('mic').click();
  await guest.act('mic').click();
  for (const p of [host, guest]) await until(async () => (await p.snap()).pcs.at(-1) === 'connected', `${p.name} connected`, 30_000);
  await guest.act('share').click();
  await until(async () => /didn.t start/.test(await guest.error()), 'guest told sharing did not start');
  g = await guest.snap();
  assert.deepEqual(live(g).map((x) => x.source), ['mic']);
  assert.equal((await (await fetch(`${origin}/api/room`, { headers: { authorization: `Bearer ${host.credential}` } })).json()).sharer, null);
  assert.ok((await hears(host)).energy > 0, 'voice survives a cancelled picker');
  assert.equal(await host.act('share').isDisabled(), false, 'the other person can still share');

  await t_closeTab(host, guest);
});

// C5: closing the tab ends the call for the other person promptly and stops their capture.
async function t_closeTab(host, guest) {
  await guest.page.close({ runBeforeUnload: true });
  await until(async () => /Call ended/.test(await host.title()), 'host told the other person left after their tab closed', 12_000);
  const h = await host.snap();
  assert.deepEqual(live(h), [], 'host capture stops when the other person closes their tab');
  assert.ok(h.pcs.every((state) => state === 'closed'));
  assert.equal(await alive(host.credential), 401);
  assert.equal(await alive(guest.credential), 401);
  await host.context.close();
  await guest.context.close();
}

test('G1/G2 codes and credentials reached no URL, no third party, and no server log', async () => {
  assert.ok(secrets.size >= 9, `captured ${secrets.size} codes and credentials during the run`);
  const foreign = urls.filter((u) => /^https?:/.test(u) && new URL(u).origin !== origin);
  assert.deepEqual(foreign, [], 'the page contacted another origin');
  for (const secret of secrets) {
    assert.ok(!urls.some((u) => u.includes(secret)), 'a code or credential appeared in a request URL');
  }
  if (server.log) {
    const text = server.log.join('');
    for (const secret of secrets) assert.ok(!text.includes(secret), 'a code or credential appeared in server output');
    assert.ok(!/candidate:|v=0|a=fingerprint|Bearer /.test(text), 'signaling content appeared in server output');
    assert.equal(text.trim(), '', `server wrote output during normal calls: ${text.slice(0, 300)}`);
  }
});
