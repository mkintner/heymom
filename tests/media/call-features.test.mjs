// Chrome with synthetic cameras, microphones and display frames. No TURN server required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  action, admit, connected, enableMic, establish, launchBrowser,
  liveCapture, participant, snapshot, startServer, status, waitFor,
} from './harness.mjs';

const part = (p, name) => p.page.locator(`#call-root [data-part="${name}"]`);

async function assertReleased(p) {
  await waitFor(async () => (await snapshot(p)).pcs.at(-1)?.connectionState === 'closed',
    { what: `${p.name} peer closed`, timeout: 6000 });
  assert.deepEqual(await liveCapture(p), []);
  assert.equal(await p.page.locator('.snapshot-review[open]').count(), 0);
}

async function sendText(p, text) {
  await p.page.locator('#call-message').fill(text);
  await action(p, 'send').click();
}

test('video clocks, incoming chat and reviewed snapshots between desktop and phone', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const host = await participant(browser, server.url, 'host');
  const guest = await participant(browser, server.url, 'guest');
  await guest.page.setViewportSize({ width: 390, height: 844 });
  await guest.page.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined }));
  await admit(host, guest);
  const peers = [host, guest];
  await Promise.all(peers.map(enableMic));
  await Promise.all(peers.map(p => connected(p)));
  for (const p of peers) {
    p.page.setDefaultTimeout(8000);
    await p.context.grantPermissions(['camera', 'microphone']);
    await action(p, 'camera').click();
    assert.equal(await part(p, 'time-zone').inputValue(), 'auto');
  }
  await part(host, 'time-zone').selectOption('America/New_York');
  await part(guest, 'time-zone').selectOption('Pacific/Honolulu');
  for (const [viewer, other] of [[host, guest], [guest, host]]) {
    await part(viewer, 'remote-clock').waitFor({ state: 'visible' });
    await waitFor(async () => {
      const local = await part(other, 'local-clock').textContent();
      const remote = await part(viewer, 'remote-clock').textContent();
      return local.startsWith('You · ') && remote === local.replace('You', 'Them');
    }, { what: `${viewer.name} sees the other caller’s time` });
  }
  assert.notEqual(await part(host, 'local-clock').textContent(), await part(guest, 'local-clock').textContent());
  await part(guest, 'time-zone').selectOption('hide');
  await part(host, 'remote-clock').waitFor({ state: 'hidden' });
  assert(await part(guest, 'remote-clock').isVisible());
  await part(guest, 'time-zone').selectOption('auto');
  await part(host, 'remote-clock').waitFor({ state: 'visible' });

  await action(host, 'chat').click();
  await action(guest, 'mute').focus();
  await sendText(host, 'Hi Mom!');
  await part(guest, 'messages').getByText('Hi Mom!').waitFor({ state: 'visible' });
  assert.equal(await action(guest, 'chat').getAttribute('aria-expanded'), 'true');
  assert(await action(guest, 'mute').evaluate(el => el === document.activeElement));
  await action(guest, 'close-chat').click();

  const preview = host.page.locator('.snapshot-review[open] img');
  await action(host, 'snapshot').click();
  await preview.waitFor({ state: 'visible' });
  assert(await preview.evaluate(el => el.naturalWidth > 0));
  const captures = (await snapshot(host)).tracks.filter(track => track.source === 'screen');
  assert.equal(captures.length, 1);
  assert.equal(captures[0].readyState, 'ended', 'stop screen capture before the user reviews the still');
  assert(await part(guest, 'chat').isHidden());
  await action(host, 'cancel-snapshot').click();
  await action(host, 'snapshot').click();
  await preview.waitFor({ state: 'visible' });
  await action(host, 'send-snapshot').click();
  const received = part(guest, 'messages').locator('img');
  await received.first().waitFor({ state: 'visible' });
  assert.equal(await received.count(), 1, 'the canceled snapshot was never sent');
  assert(await received.evaluate(el => el.naturalWidth > 0));
  assert(await part(guest, 'chat').isVisible());

  await action(host, 'share').click();
  await host.page.locator('#snapshot-hint').waitFor({ state: 'visible' });
  assert(await action(host, 'snapshot').isDisabled(), 'keep private previews off shared screens');
  await host.page.getByRole('button', { name: 'Stop sharing' }).click();
  await host.page.locator('#snapshot-hint').waitFor({ state: 'hidden' });
  assert(await action(host, 'snapshot').isEnabled());

  // Without screen capture, the user can review an existing screenshot instead.
  const file = guest.page.waitForEvent('filechooser');
  await action(guest, 'snapshot').click();
  await (await file).setFiles({
    name: 'example.png', mimeType: 'image/png', buffer: await received.screenshot(),
  });
  await guest.page.locator('.snapshot-review[open]').waitFor({ state: 'visible' });
  assert.equal(await part(host, 'messages').locator('img').count(), 1);
  await action(host, 'leave').click();
  await Promise.all(peers.map(assertReleased));
});

test('both callers release media at the deadline even if signaling goes offline', {
  skip: process.env.HEYMOM_BASE_URL ? 'requires a disposable server with a short call limit' : false,
}, async t => {
  const server = await startServer({ ROOM_CALL_TTL_MS: '12000' });
  let stopped = false;
  t.after(async () => { if (!stopped) await server.stop(); });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const { host, guest } = await establish(browser, server.url);
  const peers = [host, guest];
  for (const p of peers) {
    assert.match(await part(p, 'remaining').textContent(), /^0:\d\d left$/);
    assert((await liveCapture(p)).some(track => track.kind === 'audio'));
  }
  await server.stop();
  stopped = true;
  await Promise.all(peers.map(async p => {
    await status(p).filter({ hasText: 'Trying to reconnect' }).waitFor({ timeout: 5000 });
    await status(p).filter({ hasText: 'new code' }).waitFor({ timeout: 15000 });
    assert.equal(await action(p, 'leave').textContent(), 'Back to home');
    await assertReleased(p);
  }));
});
