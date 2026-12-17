// Browser and server plumbing for the HeyMom media reliability suite.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, '..', '..');
const probeSource = readFileSync(join(here, 'instrument.js'), 'utf8');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    }).on('error', reject);
  });
}

// Starts the integrated server from the repo root, or uses HEYMOM_BASE_URL (e.g. staging tunnel).
export async function startServer(extraEnv = {}) {
  if (process.env.HEYMOM_BASE_URL) {
    return { url: process.env.HEYMOM_BASE_URL.replace(/\/$/, ''), stop: async () => {}, external: true };
  }
  const port = await freePort();
  const log = [];
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port),
      // Many rooms are created from one loopback address during the suite.
      ROOM_CREATE_PER_MINUTE: '200', ROOM_CREATE_PER_HOUR: '1000',
      ROOM_JOIN_PER_MINUTE: '200', ROOM_JOIN_PER_HOUR: '1000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${log.join('')}`);
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch {}
    await sleep(100);
  }
  return {
    url, log,
    stop: async () => { child.kill('SIGTERM'); await sleep(200); },
  };
}

export async function launchBrowser() {
  return chromium.launch({
    channel: process.env.HEYMOM_MEDIA_CHANNEL || 'chrome',
    headless: process.env.HEADED !== '1',
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
}

// One participant = one isolated browser context (separate storage, like two computers).
export async function participant(browser, baseUrl, name, faults = {}) {
  const context = await browser.newContext({ permissions: ['microphone'] });
  await context.addInitScript((f) => { window.__heymomFaults = f; }, faults);
  await context.addInitScript(probeSource);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  await page.goto(baseUrl + '/');
  return { name, context, page, consoleErrors };
}

export const status = (p) => p.page.locator('#call-root [data-part="status"]');
export const alertText = (p) => p.page.locator('#call-root [data-part="error"]');
export const action = (p, name) => p.page.locator(`#call-root [data-action="${name}"]`);
export const snapshot = (p) => p.page.evaluate(() => window.__mediaProbe.snapshot());
export const setFault = (p, key, value) => p.page.evaluate(([k, v]) => { window.__mediaProbe.faults[k] = v; }, [key, value]);

export async function waitFor(fn, { timeout = 20000, interval = 250, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${what}; last=${JSON.stringify(last, null, 0)?.slice(0, 800)}`);
}

// Host starts, guest joins with the spoken code, host approves.
export async function admit(host, guest) {
  await host.page.locator('#start-call').click();
  const codeEl = host.page.locator('#call-root [data-part="code"]');
  await codeEl.waitFor({ state: 'visible' });
  const code = (await codeEl.textContent()).replace(/\D/g, '');
  if (!/^\d{6}$/.test(code)) throw new Error(`unexpected code text`);
  await guest.page.locator('#join-code').fill(code.replace(/^(...)/, '$1 '));
  await guest.page.locator('#join-submit').click();
  await action(host, 'approve').waitFor({ state: 'visible' });
  await action(host, 'approve').click();
  await action(host, 'mic').waitFor({ state: 'visible' });
  await action(guest, 'mic').waitFor({ state: 'visible' });
  return code;
}

export async function enableMic(p) {
  await action(p, 'mic').click();
}

export async function connected(p, timeout = 25000) {
  return waitFor(async () => {
    const s = await snapshot(p);
    const pc = s.pcs.at(-1);
    return pc && pc.connectionState === 'connected' && pc.path ? pc : null;
  }, { timeout, what: `${p.name} peer connected` });
}

// Full happy path to an established call.
export async function establish(browser, baseUrl, { hostFaults = {}, guestFaults = {} } = {}) {
  const host = await participant(browser, baseUrl, 'host', hostFaults);
  const guest = await participant(browser, baseUrl, 'guest', guestFaults);
  await admit(host, guest);
  await enableMic(host);
  await enableMic(guest);
  await connected(host);
  await connected(guest);
  return { host, guest };
}

// Media counters across a window. Audio energy growth distinguishes sound from silence.
export async function flow(p, ms = 1500) {
  const a = (await snapshot(p)).pcs.at(-1);
  await sleep(ms);
  const b = (await snapshot(p)).pcs.at(-1);
  return {
    audioInBytes: b.audioIn.bytes - a.audioIn.bytes,
    audioInEnergy: b.audioIn.energy - a.audioIn.energy,
    audioOutBytes: b.audioOut.bytes - a.audioOut.bytes,
    videoInFrames: b.videoIn.frames - a.videoIn.frames,
    videoOutFrames: b.videoOut.frames - a.videoOut.frames,
    connectionState: b.connectionState,
    path: b.path,
  };
}

export async function audioFlowing(p, timeout = 15000) {
  return waitFor(async () => {
    const f = await flow(p, 1000);
    return f.audioInBytes > 1000 && f.audioInEnergy > 0 ? f : null;
  }, { timeout, interval: 0, what: `${p.name} receiving audible audio` });
}

export async function liveCapture(p) {
  const s = await snapshot(p);
  return s.tracks.filter((t) => t.readyState === 'live');
}

// Leave explicitly (End call) before closing, so the server releases the room right away.
export async function close(...ps) {
  for (const p of ps) {
    if (!p) continue;
    try {
      const leave = action(p, 'leave');
      if (!p.page.isClosed() && await leave.isVisible({ timeout: 500 }) &&
          (await leave.textContent()).trim() === 'End call') {
        await leave.click({ timeout: 2000 });
        await sleep(300);
      }
    } catch {}
    await p.context.close().catch(() => {});
  }
}
