import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function checkLandingNavigation({ browser, origin, output }) {
  for (const language of ['en', 'ar']) {
    const context = await browser.newContext();
    try {
      await context.addInitScript(
        (locale) => localStorage.setItem('nuvia-language', locale),
        language,
      );
      const page = await context.newPage();
      for (const width of [1440, 980, 393]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(origin + '/#/landing');
        const card = page.locator('.step-card').first();
        await card.waitFor();
        await page.evaluate(() => document.fonts.ready);
        await card.evaluate((el) => {
          const nav = document.querySelector('.landing-nav');
          window.scrollBy({
            top: el.getBoundingClientRect().top - nav.offsetHeight / 3,
            behavior: 'instant',
          });
        });
        await page.waitForFunction(() =>
          document.querySelector('.step-card').classList.contains('is-visible'),
        );
        assert.equal(
          await page.locator('html').getAttribute('dir'),
          language === 'ar' ? 'rtl' : 'ltr',
        );
        assert.ok(
          await card.evaluate((el) => {
            const nav = document.querySelector('.landing-nav');
            const rect = el.getBoundingClientRect();
            const y = nav.clientHeight - 4;
            return (
              rect.top < y &&
              rect.bottom > y &&
              nav.contains(document.elementFromPoint(rect.left + rect.width / 2, y))
            );
          }),
          `Navigation must cover the process cards at ${width}px in ${language}`,
        );
        await page.screenshot({
          animations: 'disabled',
          path: join(output, `landing-nav-${language}-${width}.png`),
        });
        await page.locator('.landing-signin').click();
        await page.waitForURL('**/#/login');
      }
    } finally {
      await context.close();
    }
  }
}
