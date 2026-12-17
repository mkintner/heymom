import test from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import { launchBrowser, startServer, admit, participant, action, enableMic, connected } from './harness.mjs';

test('installation, footer links and a phone viewing a shared screen', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  for (const [device, guide] of [['iPhone 13', 'iphone'], ['Pixel 7', 'android']]) {
    const page = await browser.newPage(devices[device]);
    await page.goto(server.url);
    await page.click('#install');
    assert(await page.isVisible('#' + guide + '-guide'));
    assert.equal(await page.locator('#install-guide section:visible').count(), 1);
    assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
    await page.click('.close-guide');
    if (guide === 'iphone') {
      await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
      await page.reload();
      assert(await page.isHidden('#install'));
    } else {
      await page.evaluate(() => {
        const event = new Event('beforeinstallprompt', { cancelable: true });
        event.prompt = () => { window.prompted = true; };
        event.userChoice = Promise.resolve({ outcome: 'dismissed' });
        dispatchEvent(event);
      });
      await page.click('#install');
      await page.click('#native-install');
      assert(await page.evaluate(() => window.prompted));
      assert(await page.isVisible('#android-guide'));
      await page.evaluate(() => dispatchEvent(new Event('appinstalled')));
      assert(await page.isHidden('#install'));
    }
    await page.close();
  }

  const host = await participant(browser, server.url, 'computer');
  const phone = await participant(browser, server.url, 'phone');
  await phone.page.setViewportSize({ width: 360, height: 740 });
  await phone.page.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined }));
  const links = await phone.page.locator('footer a').all();
  assert.equal(links.length, 5);
  for (const link of links) {
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.match(await link.getAttribute('rel'), /noopener/);
  }
  await admit(host, phone);
  await enableMic(host);
  await enableMic(phone);
  await Promise.all([connected(host), connected(phone)]);
  assert(await action(phone, 'share').isHidden());
  assert(await action(phone, 'camera').isVisible());
  await action(host, 'share').click();
  await phone.page.waitForFunction(() => {
    const video = document.querySelector('video[data-part="screen"]');
    return video.videoWidth > 0 && video.clientWidth > 250 && video.clientHeight > 100;
  });
  assert(await phone.page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  await action(phone, 'leave').click();
});
