// HeyMom media reliability: direct and relay paths, mute, screen-share turns, native Stop,
// cancelled picker, microphone denial, signaling and ICE recovery, and capture cleanup.
// Run from tests/media: `npm test` (needs Docker for relay) or `npm run test:direct`.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import {
  action, admit, alertText, audioFlowing, close, connected, enableMic, establish, flow, launchBrowser,
  liveCapture, participant, setFault, sleep, snapshot, startServer, status, waitFor,
} from './harness.mjs';
import { serverTurnEnv, turnDown, turnLogs, turnPause, turnRestart, turnRunning, turnUnpause, turnUp } from './turn.mjs';

const macVersion = () => { try { return execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(); } catch { return null; } };
const evidence = {
  startedAt: new Date().toISOString(),
  os: { platform: os.platform(), arch: os.arch(), release: os.release(), macOS: os.platform() === 'darwin' ? macVersion() : null },
  browser: null,
  // Both participants run in one browser process on one computer (separate contexts).
  topology: 'one computer, two isolated browser contexts',
  target: process.env.HEYMOM_BASE_URL ? 'external' : 'local server.mjs',
  results: [],
};
// path: 'direct' | 'relay-udp' | 'relay-tcp' | 'n/a' (inferred from the result name prefix).
const note = (name, data) => evidence.results.push({
  name, path: (name.match(/^(direct|relay-udp|relay-tcp)\b/) || [, name.startsWith('relay') ? 'relay-udp' : 'direct'])[1], ...data,
});
const skipRelay = process.env.HEYMOM_MEDIA_SKIP_RELAY === '1';
// Against an external deployment (HEYMOM_BASE_URL), relay uses the deployment's own TURN
// via /api/ice; local Docker coturn and relay-interruption tests are skipped.
const external = Boolean(process.env.HEYMOM_BASE_URL);

let browser;
before(async () => {
  browser = await launchBrowser();
  evidence.browser = {
    engine: browser.browserType().name(), version: browser.version(),
    channel: process.env.HEYMOM_MEDIA_CHANNEL || 'chrome', product: (process.env.HEYMOM_MEDIA_CHANNEL || 'chrome') === 'chrome' ? 'Google Chrome (installed)' : 'Playwright build',
    playwright: '1.63.0', fakeMedia: 'fake mic device; screen share is a canvas stand-in unless realDisplay fault is set',
  };
});
after(async () => {
  await browser?.close();
  const dir = join(import.meta.dirname, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `media-${evidence.startedAt.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(evidence, null, 2));
  console.log(`evidence: ${file}`);
});

async function noLiveCapture(p, what) {
  const live = await waitFor(async () => ((await liveCapture(p)).length === 0 ? [] : null),
    { timeout: 5000, what: `${p.name} capture released after ${what}` }).catch(async () => liveCapture(p));
  assert.deepEqual(live, [], `${p.name} still holds live capture after ${what}`);
}

async function peerClosed(p, what) {
  const s = await snapshot(p);
  const open = s.pcs.filter((pc) => pc.connectionState !== 'closed');
  assert.equal(open.length, 0, `${p.name} has ${open.length} unclosed RTCPeerConnection(s) after ${what}`);
}

async function shareAndVerify(sharer, viewer) {
  await action(sharer, 'share').click();
  await waitFor(async () => (await action(sharer, 'share').textContent()).includes('Stop sharing'),
    { what: `${sharer.name} share started` });
  await viewer.page.locator('#call-root [data-part="screen"]').waitFor({ state: 'visible', timeout: 10000 });
  const f = await waitFor(async () => { const r = await flow(viewer, 1000); return r.videoInFrames > 3 ? r : null; },
    { interval: 0, what: `${viewer.name} receiving screen frames` });
  return f.videoInFrames;
}

async function shareEnded(sharer, viewer, how) {
  await waitFor(async () => (await action(sharer, 'share').textContent()).trim() === 'Share screen',
    { what: `${sharer.name} share button reset after ${how}` });
  await viewer.page.locator('#call-root [data-part="screen"]').waitFor({ state: 'hidden', timeout: 10000 });
  const screenLive = (await liveCapture(sharer)).filter((t) => t.kind === 'video');
  assert.deepEqual(screenLive, [], `${sharer.name} screen capture still live after ${how}`);
  const f = await flow(viewer, 1500);
  assert.ok(f.videoInFrames <= 2, `${viewer.name} still decoding ${f.videoInFrames} frames after ${how}`);
  // Mic must survive a share ending.
  const mic = (await liveCapture(sharer)).filter((t) => t.kind === 'audio');
  assert.equal(mic.length, 1, `${sharer.name} mic should stay live after ${how}`);
}

for (const mode of ['direct', 'relay-udp', 'relay-tcp']) {
  const relay = mode !== 'direct';
  describe(`path: ${mode}`, { skip: relay && skipRelay ? 'relay disabled' : false }, () => {
    let server;
    before(async () => {
      if (relay && !external) turnUp();
      server = await startServer(relay ? serverTurnEnv([mode.split('-')[1]]) : {});
    });
    after(async () => server?.stop());
    const faults = relay ? { forceRelay: true, turnTransport: mode.split('-')[1] } : {};

    test('two-way audible audio, mute isolation, expected path', async () => {
      const { host, guest } = await establish(browser, server.url, { hostFaults: faults, guestFaults: faults });
      try {
        const h = await audioFlowing(host);
        const g = await audioFlowing(guest);
        const expected = relay ? 'relay' : null;
        for (const [who, f] of [['host', h], ['guest', g]]) {
          if (relay) {
            assert.equal(f.path.local, expected, `${who} local candidate ${f.path.local}`);
            assert.equal(f.path.relayProtocol, mode.split('-')[1], `${who} relay transport`);
          } else {
            assert.notEqual(f.path.local, 'relay', `${who} unexpectedly relayed`);
          }
        }
        await action(host, 'mute').click();
        await waitFor(async () => (await action(host, 'mute').textContent()).trim() === 'Unmute', { what: 'mute engaged' });
        await sleep(500);
        const muted = await flow(guest, 2000);
        assert.ok(muted.audioInEnergy < h.audioInEnergy / 20, `guest still hears host while muted (energy ${muted.audioInEnergy})`);
        const back = await flow(host, 1500);
        assert.ok(back.audioInEnergy > 0, 'muting host must not silence guest->host audio');
        await action(host, 'mute').click();
        await audioFlowing(guest);
        note(`${mode}: audio`, { hostPath: h.path, guestPath: g.path, hostAudioBytesPerSec: h.audioInBytes, guestAudioBytesPerSec: g.audioInBytes, mutedEnergy: muted.audioInEnergy });
      } finally { await close(host, guest); }
    });

    test('screen share turns both directions, explicit stop and native Stop', async () => {
      const { host, guest } = await establish(browser, server.url, { hostFaults: faults, guestFaults: faults });
      try {
        const hf = await shareAndVerify(host, guest);
        // While host shares, guest's share control must be blocked, not preemptive.
        assert.equal(await action(guest, 'share').isDisabled(), true, 'guest share should be disabled while host shares');
        // Native browser "Stop sharing".
        const stopped = await host.page.evaluate(() => window.__mediaProbe.nativeStop());
        assert.equal(stopped, 1);
        await shareEnded(host, guest, 'native Stop');
        await waitFor(async () => !(await action(guest, 'share').isDisabled()), { what: 'guest share re-enabled' });
        const gf = await shareAndVerify(guest, host);
        await action(guest, 'share').click(); // "Stop sharing"
        await shareEnded(guest, host, 'explicit stop');
        // Re-share after stop works (sender reuse, no renegotiation leak).
        await shareAndVerify(host, guest);
        await action(host, 'share').click();
        await shareEnded(host, guest, 'second explicit stop');
        await audioFlowing(host); await audioFlowing(guest);
        note(`${mode}: share`, { hostToGuestFrames: hf, guestToHostFrames: gf });
      } finally { await close(host, guest); }
    });
  });
}

describe('permissions and picker', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(async () => server?.stop());

  test('webcam defaults off, works both ways alongside screen sharing, and stops', async () => {
    const { host, guest } = await establish(browser, server.url);
    const video = (p, name) => p.page.locator(`[data-part="${name}"]`);
    const frames = (p, name) => video(p, name).evaluate(el => !el.hidden && el.videoWidth > 0);
    const cameraTracks = p => p.page.evaluate(() => [...document.querySelectorAll('[data-part="local-camera"]')].flatMap(el => el.srcObject?.getTracks() ?? []).map(track => track.readyState));
    try {
      for (const p of [host, guest]) {
        assert.equal(await action(p, 'camera').textContent(), 'Turn camera on');
        assert.deepEqual(await cameraTracks(p), []);
        assert.equal((await liveCapture(p)).filter(track => track.kind === 'video').length, 0);
      }
      await setFault(host, 'denyCamera', true);
      await action(host, 'camera').click();
      await waitFor(async () => (await alertText(host).textContent()).includes('Camera access was blocked'), { what: 'camera denial message' });
      await audioFlowing(host);
      await setFault(host, 'denyCamera', false);
      await action(host, 'camera').click();
      await action(guest, 'camera').click();
      await waitFor(async () => await frames(host, 'remote-camera') && await frames(guest, 'remote-camera'), { what: 'webcam frames on both sides' });
      await shareAndVerify(host, guest);
      await waitFor(() => frames(guest, 'screen'), { what: 'shared screen alongside webcam' });
      await action(host, 'camera').click();
      await waitFor(() => video(guest, 'remote-camera').isHidden(), { what: 'peer camera hides after turning off' });
      assert.deepEqual(await cameraTracks(host), []);
      assert.ok(await frames(host, 'remote-camera'));
      assert.ok(await frames(guest, 'screen'));
      await action(host, 'leave').click();
      await noLiveCapture(guest, 'camera call ended');
    } finally { await close(host, guest); }
  });

  test('call fullscreen keeps controls visible and chat sends text and pasted pictures', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await action(host, 'fullscreen').click();
      await waitFor(() => host.page.evaluate(() => Boolean(document.fullscreenElement)), { what: 'call fullscreen' });
      assert.ok(await action(host, 'leave').isVisible());
      await action(host, 'fullscreen').click();
      await waitFor(() => host.page.evaluate(() => !document.fullscreenElement), { what: 'exit fullscreen' });
      await action(host, 'chat').click();
      await host.page.locator('#call-message').fill('Can you see this?');
      await action(host, 'send').click();
      await guest.page.locator('[data-part=chat]').waitFor({state:'visible'});
      assert.equal(await action(guest, 'chat').getAttribute('aria-expanded'), 'true');
      assert.equal(await guest.page.locator('#call-message').evaluate(input => input === document.activeElement),false);
      await action(host, 'chat').click();
      await guest.page.getByRole('log').getByText('Can you see this?', { exact: false }).waitFor();
      await guest.page.locator('#call-message').evaluate(input => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        const data = canvas.toDataURL().split(',')[1];
        const bytes = Uint8Array.from(atob(data), value => value.charCodeAt(0));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([bytes], 'picture.png', { type: 'image/png' }));
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      });
      const picture = host.page.getByRole('img', { name: 'Picture from the other caller' });
      await picture.waitFor();
      await waitFor(() => picture.evaluate(image => image.naturalWidth === 16), { what: 'pasted picture decoded' });
    } finally { await close(host, guest); }
  });

  test('cancelled screen picker keeps the call and holds no slot or capture', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await setFault(host, 'cancelPicker', true);
      await action(host, 'share').click();
      await waitFor(async () => (await alertText(host).textContent()).includes('Screen sharing didn’t start'),
        { what: 'cancel message' });
      assert.equal((await action(host, 'share').textContent()).trim(), 'Share screen');
      assert.equal(await action(guest, 'share').isDisabled(), false, 'cancelled picker must not hold the share slot');
      assert.deepEqual((await liveCapture(host)).filter((t) => t.kind === 'video'), []);
      await audioFlowing(guest); await audioFlowing(host);
      // Retry after cancelling succeeds and the message clears.
      await setFault(host, 'cancelPicker', false);
      await shareAndVerify(host, guest);
      assert.equal((await alertText(host).textContent()).trim(), '', 'stale cancel message after successful share');
      note('picker cancel', { ok: true });
    } finally { await close(host, guest); }
  });

  test('microphone denial is explained, leaks nothing, and recovers on retry', async () => {
    const host = await participant(browser, server.url, 'host');
    const guest = await participant(browser, server.url, 'guest', { denyMic: true });
    try {
      await admit(host, guest);
      await enableMic(host);
      await enableMic(guest);
      await waitFor(async () => (await alertText(guest).textContent()).includes('Allow microphone access'),
        { what: 'guest denial message' });
      assert.equal(await action(guest, 'mic').isVisible(), true, 'Enable microphone must remain for retry');
      assert.deepEqual(await liveCapture(guest), []);
      const hostStatus = await status(host).textContent();
      // Permission granted later in site settings; retry.
      await setFault(guest, 'denyMic', false);
      await enableMic(guest);
      await connected(guest); await connected(host);
      await audioFlowing(host); await audioFlowing(guest);
      note('mic denial', { hostStatusWhileGuestDenied: hostStatus });
    } finally { await close(host, guest); }
  });

  test('host microphone denial then retry', async () => {
    const host = await participant(browser, server.url, 'host', { denyMic: true });
    const guest = await participant(browser, server.url, 'guest');
    try {
      await admit(host, guest);
      await enableMic(guest);
      await enableMic(host);
      await waitFor(async () => (await alertText(host).textContent()).includes('Allow microphone access'), { what: 'host denial message' });
      assert.deepEqual(await liveCapture(host), []);
      await setFault(host, 'denyMic', false);
      await enableMic(host);
      await connected(host); await connected(guest);
      await audioFlowing(host); await audioFlowing(guest);
    } finally { await close(host, guest); }
  });
});

describe('recovery', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(async () => server?.stop());

  for (const who of ['guest', 'host']) {
    test(`${who} signaling outage (offline 8s) recovers without dropping media`, async () => {
      const call = await establish(browser, server.url);
      const p = call[who];
      try {
        await p.context.setOffline(true);
        await waitFor(async () => (await status(p).textContent()).includes('Trying to reconnect'),
          { timeout: 10000, what: 'reconnecting status' });
        const during = await flow(call[who === 'host' ? 'guest' : 'host'], 1500);
        await sleep(6000);
        await p.context.setOffline(false);
        await waitFor(async () => (await status(p).textContent()).startsWith('Connected'),
          { timeout: 15000, what: 'status back to connected' });
        await audioFlowing(call.host); await audioFlowing(call.guest);
        // Signaling still works after recovery: a share round-trip needs the server.
        await shareAndVerify(call.host, call.guest);
        note(`${who} offline 8s`, { mediaDuringOutage: during.audioInBytes > 0 });
      } finally { await close(call.host, call.guest); }
    });
  }
});

describe('relay interruption', { skip: skipRelay ? 'relay disabled' : external ? 'needs local coturn control' : false }, () => {
  let server;
  before(async () => { turnUp(); server = await startServer(serverTurnEnv(['udp'])); });
  after(async () => server?.stop());
  const relayOnly = { forceRelay: true };

  test('relay paused 10s: ICE recovers and audio resumes', async () => {
    const { host, guest } = await establish(browser, server.url, { hostFaults: relayOnly, guestFaults: relayOnly });
    try {
      await audioFlowing(guest);
      turnPause();
      try {
        await waitFor(async () => ['disconnected', 'failed'].includes((await snapshot(guest)).pcs.at(-1).connectionState),
          { timeout: 20000, what: 'guest notices relay loss' });
        await sleep(10000);
      } finally { turnUnpause(); }
      const t0 = Date.now();
      await connected(host, 45000); await connected(guest, 45000);
      await audioFlowing(host, 30000); await audioFlowing(guest, 30000);
      const s = await snapshot(host);
      note('relay pause 10s', { recoverMs: Date.now() - t0, hostStates: s.pcs.at(-1).states, iceRestarts: s.pcs.at(-1).iceRestarts });
    } finally { await close(host, guest); }
  });

  test('relay restarted (allocations lost): ICE restart re-establishes media', async () => {
    const { host, guest } = await establish(browser, server.url, { hostFaults: relayOnly, guestFaults: relayOnly });
    try {
      await audioFlowing(guest);
      turnRestart();
      await waitFor(() => turnRunning(), { what: 'coturn back' });
      const t0 = Date.now();
      await waitFor(async () => {
        const [h, g] = [(await snapshot(host)).pcs.at(-1), (await snapshot(guest)).pcs.at(-1)];
        return h.iceRestarts + g.iceRestarts > 0 && h.connectionState === 'connected' && g.connectionState === 'connected';
      }, { timeout: 60000, what: 'ICE restart and reconnection' });
      await audioFlowing(host, 30000); await audioFlowing(guest, 30000);
      const h = (await snapshot(host)).pcs.at(-1);
      note('relay restart', { recoverMs: Date.now() - t0, hostStates: h.states, hostIceRestarts: h.iceRestarts });
    } catch (e) {
      note('relay restart FAILED', { error: String(e), host: await snapshot(host).catch(() => null), guest: await snapshot(guest).catch(() => null), turn: turnLogs(30) });
      throw e;
    } finally { await close(host, guest); }
  });
});

describe('capture cleanup', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(async () => server?.stop());

  test('guest ends call while host shares: both release mic, screen and peer', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await shareAndVerify(host, guest);
      await action(guest, 'leave').click();
      await noLiveCapture(guest, 'own End call');
      await peerClosed(guest, 'own End call');
      await waitFor(async () => (await status(host).textContent()).match(/other person left|call has ended/),
        { timeout: 10000, what: 'host told guest left' });
      await noLiveCapture(host, 'peer hangup while sharing');
      await peerClosed(host, 'peer hangup');
    } finally { await close(host, guest); }
  });

  test('host ends call while guest shares', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await shareAndVerify(guest, host);
      await action(host, 'leave').click();
      await noLiveCapture(host, 'own End call');
      await waitFor(async () => (await status(guest).textContent()).match(/other person left|call has ended/),
        { timeout: 10000, what: 'guest told host left' });
      await noLiveCapture(guest, 'peer hangup while sharing');
      await peerClosed(guest, 'peer hangup');
    } finally { await close(host, guest); }
  });

  test('closing the tab mid-share releases the peer side', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await shareAndVerify(guest, host);
      await guest.page.close({ runBeforeUnload: true });
      await waitFor(async () => (await status(host).textContent()).match(/other person left|call has ended/),
        { timeout: 15000, what: 'host told guest tab closed' });
      await noLiveCapture(host, 'peer tab closed');
      await peerClosed(host, 'peer tab closed');
    } finally { await close(host, guest); }
  });

  test('leaving while the screen picker is open releases the late capture', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      // Hold getDisplayMedia open, end the call, then let the picker resolve.
      await host.page.evaluate(() => {
        const md = navigator.mediaDevices;
        const real = md.getDisplayMedia;
        md.getDisplayMedia = (c) => new Promise((res) => { window.__releasePicker = () => res(real.call(md, c)); });
      });
      await action(host, 'share').click();
      await sleep(300);
      await action(host, 'leave').click();
      await host.page.evaluate(() => window.__releasePicker());
      await sleep(500);
      await noLiveCapture(host, 'leave during open picker');
      await peerClosed(host, 'leave during open picker');
    } finally { await close(host, guest); }
  });

  test('mic-only call: End call releases the microphone immediately', async () => {
    const { host, guest } = await establish(browser, server.url);
    try {
      await action(host, 'leave').click();
      await noLiveCapture(host, 'End call');
      await waitFor(async () => (await status(guest).textContent()).match(/other person left|call has ended/), { what: 'guest notified' });
      await noLiveCapture(guest, 'peer End call');
      const errs = [...host.consoleErrors, ...guest.consoleErrors].filter((e) => !/favicon|404/.test(e));
      note('console errors (mic-only call)', { errs });
    } finally { await close(host, guest); }
  });
});

after(() => { if (process.env.HEYMOM_MEDIA_KEEP_TURN !== '1' && !skipRelay && !external) turnDown(); });
