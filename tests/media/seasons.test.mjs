import test from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, startServer } from './harness.mjs';

test('seasonal homepage', async t => {
  const server = await startServer();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  await t.test('local calendar changes on return without clearing a call code', async () => {
    // Honolulu is UTC−10 year round. UTC has already reached the next day at 23:59.
    const page = await browser.newPage({ timezoneId: 'Pacific/Honolulu' });
    const theme = () => page.locator('html').getAttribute('data-theme');
    await page.clock.setFixedTime('2026-11-30T23:59:59-10:00');
    await page.goto(server.url);
    assert.equal(await theme(), 'classic');
    const code = page.locator('#join-code');
    await code.fill('012345');
    const value = await code.inputValue();
    for (const [date, expected] of [
      ['2026-12-01', 'christmas'], ['2026-12-26', 'christmas'],
      ['2026-12-27', 'newyear'], ['2027-01-01', 'newyear'], ['2027-01-31', 'newyear'],
      ['2027-02-01', 'valentine'], ['2027-02-14', 'valentine'], ['2027-02-15', 'classic'],
      ['2027-03-21', 'classic'], ['2027-03-22', 'easter'],
      ['2027-03-28', 'easter'], ['2027-03-29', 'classic'],
      ['2027-04-30', 'classic'], ['2027-05-01', 'mothers'],
      ['2027-05-09', 'mothers'], ['2027-05-10', 'classic'],
      ['2027-06-30', 'classic'], ['2027-07-01', 'july'],
      ['2027-07-04', 'july'], ['2027-07-05', 'classic'],
      ['2027-10-17', 'classic'], ['2027-10-18', 'halloween'],
      ['2027-10-31', 'halloween'], ['2027-11-01', 'classic'],
      ['2027-11-18', 'classic'], ['2027-11-19', 'thanksgiving'],
      ['2027-11-25', 'thanksgiving'], ['2027-11-26', 'classic'],
      ['2029-03-26', 'easter'], ['2029-04-01', 'easter'], ['2029-04-02', 'classic'],
      ['2028-05-14', 'mothers'], ['2028-05-15', 'classic'],
    ]) {
      await page.clock.setFixedTime(date + 'T23:59:59-10:00');
      await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
      assert.equal(await theme(), expected, date);
      assert.equal(await code.inputValue(), value, date);
    }
    await page.clock.setFixedTime('2027-01-31T23:59:59-10:00');
    await page.goto(server.url + '/?theme=unknown');
    assert.equal(await theme(), 'newyear');
    await page.close();
  });

  await t.test('previews fit phones and keep desktop call controls above the fold', async () => {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    for (const theme of ['christmas', 'newyear', 'valentine', 'mothers', 'easter', 'july', 'halloween', 'thanksgiving', 'classic']) {
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(server.url + '/?theme=' + theme);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.match(await page.locator('.intro').innerText(), /Free video calls and screen sharing with Mom/);
      assert(await page.getByRole('heading', { name: 'Share your screen with Mom' }).isVisible());
      const startButtons = page.getByRole('button', { name: 'Start a FREE Video Call', exact: true });
      assert.equal(await startButtons.count(), 2, theme);
      const donate = page.getByRole('link', { name: 'Donate', exact: true });
      assert(await donate.evaluate(a => getComputedStyle(a).color !== getComputedStyle(a).backgroundColor), theme);
      if (theme === 'classic') {
        assert(await page.locator('.album').isVisible());
      } else {
        const art = page.locator('img#season-art');
        await art.waitFor({ state: 'visible' });
        await art.evaluate(img => img.decode());
        assert(await art.evaluate(img => img.naturalWidth > 0 && Boolean(img.alt)), theme);
      }
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 720 });
        await page.evaluate(() => document.fonts.ready);
        const label = theme + ' at ' + width + 'px';
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label);
        assert(await startButtons.evaluateAll(buttons => buttons.every(button => {
          const text = [...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
          const range = document.createRange();
          range.selectNodeContents(text);
          return range.getClientRects().length === 1 && button.scrollWidth <= button.clientWidth;
        })), label + ' start button text fits on one line');
        for (const id of ['#start-call', '#join-code', '#join-submit']) {
          const rect = await page.locator(id).boundingBox();
          assert(rect && rect.x >= 0 && rect.x + rect.width <= width + 0.5, label + ' ' + id);
          if (width === 1280) assert(rect.y >= 0 && rect.y + rect.height <= 720, label + ' ' + id);
        }
      }
      if (theme !== 'classic') {
        await page.locator('#season-letter').click();
        assert(await page.locator('#note').isVisible(), theme);
        await page.keyboard.press('Escape');
      }
    }
    await page.close();
  });

  await t.test('snow globe, reduced motion and artwork fallback', async () => {
    const page = await browser.newPage({reducedMotion: 'no-preference'});
    page.setDefaultTimeout(4500);
    await page.goto(server.url + '/?theme=christmas');
    await page.locator('#shake-globe').click();
    await page.getByRole('button', { name: 'Pause animation' }).click();
    assert(await page.locator('#shake-globe').isHidden());
    await page.getByRole('button', { name: 'Play animation' }).click();
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.locator('.motion').waitFor({state:'hidden'});
    assert(await page.locator('#atmosphere').isHidden());
    await page.route('**/seasons/*.webp', route => route.abort());
    await page.goto(server.url + '/?theme=newyear');
    await page.locator('.album').waitFor({state:'visible'});
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'classic');
    assert(await page.locator('#join-code').isEditable());
    await page.close();
  });
});
