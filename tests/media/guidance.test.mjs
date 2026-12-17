// Exercise the instructions with two independent callers and synthetic devices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  action, connected, launchBrowser, liveCapture, participant, snapshot, startServer, status,
} from './harness.mjs';

const part = (p, name) => p.page.locator(`#call-root [data-part="${name}"]`);

async function guidedButton(p, name) {
  const target = p.page.locator(`#call-root button.guided[data-action="${name}"]`);
  await target.waitFor({ state: 'visible' });
  assert.equal(await p.page.locator('#call-root button.guided:visible').count(), 1);
  assert(await target.isEnabled());
  // Check before clicking, since Playwright will otherwise scroll the target into view.
  assert(await target.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
      button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), `${p.name} can reach ${name} without scrolling or dismissing an overlay`);
}

async function centeredPrompt(p, text) {
  const guide = part(p, 'guide').filter({ hasText: text });
  await guide.waitFor({ state: 'visible' });
  const frame = await part(p, 'stage').boundingBox();
  const box = await guide.boundingBox();
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const center = frame[axis] + frame[size] / 2;
    assert(box[axis] <= center && box[axis] + box[size] >= center,
      `${p.name} sees the prompt in the middle of the call`);
  }
}

test('guide each caller from approval to audio and optional video, keeping shared screens clear', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const host = await participant(browser, server.url, 'desktop');
  const guest = await participant(browser, server.url, 'phone');
  const peers = [host, guest];
  for (const p of peers) p.page.setDefaultTimeout(8000);
  await host.page.setViewportSize({ width: 1280, height: 720 });
  await guest.page.setViewportSize({ width: 390, height: 844 });
  await guest.page.emulateMedia({ reducedMotion: 'reduce' });
  await guest.page.evaluate(() => {
    const devices = navigator.mediaDevices;
    Object.defineProperty(devices, 'getDisplayMedia', { value: undefined });
    // Keep the permission prompt open until the test explicitly approves it.
    const capture = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async constraints => {
      if (constraints.audio) await new Promise(resolve => { window.allowMic = resolve; });
      return capture(constraints);
    };
  });

  await host.page.locator('#start-call').click();
  const code = part(host, 'code');
  await code.waitFor({ state: 'visible' });
  await guest.page.locator('#join-code').fill((await code.textContent()).replace(/\D/g, ''));
  await guest.page.locator('#join-submit').click();
  await part(host, 'approval').waitFor({ state: 'visible' });
  await guidedButton(host, 'approve');
  await status(guest).filter({ hasText: /wait|let you join|accept/i }).waitFor();
  for (const p of peers) assert.deepEqual((await snapshot(p)).tracks, []);

  await action(host, 'approve').click();
  for (const p of peers) {
    await centeredPrompt(p, /enable microphone/i);
    await guidedButton(p, 'mic');
    assert.deepEqual((await snapshot(p)).tracks, [], 'approval does not start capture');
  }
  assert(await guest.page.evaluate(() => !document.querySelector('#call-root').getAnimations({ subtree: true })
    .some(a => a.effect.getComputedTiming().activeDuration > 100)), 'reduced motion stops pulsing');
  assert(await guest.page.evaluate(() => !window.allowMic), 'no unsolicited microphone prompt');

  await action(guest, 'mic').click();
  await guest.page.waitForFunction(() => typeof window.allowMic === 'function');
  await centeredPrompt(guest, /allow|permission|microphone/i);
  await action(host, 'mic').click();
  await action(host, 'mic').waitFor({ state: 'hidden' });
  await centeredPrompt(host, /connect|wait|other person/i);
  assert.deepEqual(await liveCapture(guest), []);
  await guest.page.evaluate(() => window.allowMic());
  await Promise.all(peers.map(p => connected(p)));
  for (const p of peers) {
    await centeredPrompt(p, /turn camera on/i);
    await guidedButton(p, 'camera');
    assert.deepEqual((await liveCapture(p)).map(track => track.source), ['mic']);
  }

  await guest.context.grantPermissions(['microphone', 'camera']);
  await action(guest, 'camera').click();
  await part(guest, 'local-camera').waitFor({ state: 'visible' });
  await part(guest, 'guide').waitFor({ state: 'hidden' });
  await action(guest, 'mute').click();
  await guidedButton(guest, 'mute');
  assert.equal(await action(guest, 'mute').textContent(), 'Unmute');
  await action(guest, 'mute').click();
  assert(!await action(guest, 'mute').evaluate(button => button.classList.contains('guided')));

  await action(host, 'share').click();
  await part(host, 'local-screen').waitFor({ state: 'visible' });
  await part(guest, 'screen').waitFor({ state: 'visible' });
  for (const p of peers) await part(p, 'guide').waitFor({ state: 'hidden' });
  await action(host, 'leave').click();
});

test('delayed approval response cannot undo the connection or enable the next device', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const host = await participant(browser, server.url, 'host');
  const guest = await participant(browser, server.url, 'guest');
  host.page.setDefaultTimeout(8000);
  guest.page.setDefaultTimeout(8000);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await host.page.route('**/api/room/approve', async route => {
    await route.fetch();
    await wait;
    await route.abort();
  });
  await host.page.locator('#start-call').click();
  await part(host, 'code').waitFor({ state: 'visible' });
  await guest.page.locator('#join-code').fill((await part(host, 'code').textContent()).replace(/\D/g, ''));
  await guest.page.locator('#join-submit').click();
  await action(host, 'approve').click();
  try {
    await guidedButton(host, 'mic');
    const prevented = await action(host, 'mic').evaluate(el =>
      !el.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', repeat:true, bubbles:true, cancelable:true})));
    assert(prevented);
    assert.deepEqual(await liveCapture(host), []);
  } finally {
    release();
  }
  await Promise.all([host, guest].map(p => action(p, 'mic').click()));
  await Promise.all([connected(host), connected(guest)]);
  assert.equal(await part(host, 'error').textContent(), '');
  await action(host, 'audio-only').click();
  assert(await part(host, 'guide').isHidden());
  assert(await action(host, 'camera').isVisible());
  assert.match(await status(host).textContent(), /Share screen/);
  await action(host, 'leave').click();
});
