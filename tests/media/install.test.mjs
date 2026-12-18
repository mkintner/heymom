import test from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import { launchBrowser, startServer, admit, participant, action, enableMic, connected } from './harness.mjs';

test('installation, footer links and a phone viewing a shared screen', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  for (const [device, guide] of [['iPhone 13', 'iphone'], ['Pixel 7', 'android'], [null, 'computer']]) {
    const page = await browser.newPage({ ...devices[device], reducedMotion: 'reduce' });
    await page.goto(server.url);
    const install = page.locator('#install');
    const bounds = await install.boundingBox();
    assert(bounds.y < 50 && bounds.x > page.viewportSize().width / 2);
    assert.equal(await page.locator('#how-it-works + #install-guide section:visible').count(), 3);
    assert(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth));
    // A profile without native installation gets the matching instructions.
    assert.equal(await install.getAttribute('href'), '#' + guide + '-guide');
    if (guide === 'iphone') {
      await install.click();
      await page.waitForURL('**/#iphone-guide');
      assert((await page.locator('#iphone-guide').boundingBox()).y < 80);
      await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
      await page.reload();
      assert(await install.isHidden());
    } else {
      await page.evaluate(() => {
        const event = new Event('beforeinstallprompt', { cancelable: true });
        event.prompt = () => { window.prompted = (window.prompted || 0) + 1; };
        event.userChoice = Promise.resolve({ outcome: 'dismissed' });
        dispatchEvent(event);
      });
      assert(await page.isVisible('#' + guide + '-guide #native-install'));
      await install.click();
      assert.equal(await page.evaluate(() => window.prompted), 1);
      assert(await page.isHidden('#native-install'));
      assert.equal(await page.evaluate(() => document.activeElement.id), guide + '-guide');
      await install.click();
      await page.waitForURL('**/#' + guide + '-guide');
      assert.equal(await page.evaluate(() => window.prompted), 1);
      await page.evaluate(() => dispatchEvent(new Event('appinstalled')));
      assert(await install.isHidden());
    }
    await page.close();
  }

  const host = await participant(browser, server.url, 'computer');
  const phone = await participant(browser, server.url, 'phone');
  await phone.page.setViewportSize({ width: 360, height: 740 });
  await phone.page.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined }));
  const links = await phone.page.locator('footer a').all();
  assert.equal(links.length, 8);
  const destinations = await Promise.all(links.map(link => link.getAttribute('href')));
  for (const [url, name] of [['https://cnerd.ai/', 'CNERD.ai'], ['https://heyshow.me/', 'Hey! Show.Me']]) {
    const logo = phone.page.locator(`footer a[href="${url}"] img`);
    assert.equal(await logo.getAttribute('alt'), name);
    assert(await logo.isVisible());
    assert(await logo.evaluate(img => img.complete && img.naturalWidth > 0));
  }
  assert(destinations.includes('https://cnerd.ai/shop/donate?app=heymom'));
  assert(destinations.includes('https://github.com/mkintner/heyshowme'));
  assert(destinations.includes('https://github.com/mkintner/heymom#run-your-own-copy-on-hostinger'));
  for (const link of links) {
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.match(await link.getAttribute('rel'), /noopener/);
  }
  const credits = await browser.newPage({viewport: {width: 320, height: 720}});
  assert(destinations.includes('/credits.html'));
  await credits.goto(server.url + '/credits.html');
  for (const url of ['https://cnerd.ai/', 'https://heyshow.me/']) {
    const link = credits.locator('header a[href="' + url + '"]');
    assert(await link.isVisible());
    await link.click({trial: true});
  }
  assert(await credits.evaluate(() => document.documentElement.scrollWidth === innerWidth));
  assert.match(await credits.locator('#license').innerText(), /HeyMom.me Attribution License 1.0/);
  assert.match(await credits.locator('#release').innerText(), /0.8.0/);
  await credits.close();
  await admit(host, phone);
  assert(await phone.page.isHidden('#install'));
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
