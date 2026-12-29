import { chromium } from 'playwright-core';

export async function inspectPage(base, link, expectedText) {
  const url = new URL(link);
  if (url.origin !== new URL(base).origin || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password) throw new Error('Expected a public same-site page.');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^WP_/i.test(name)));
  const browser = await chromium.launch({ channel: process.env.WP_BROWSER || 'msedge', env });
  try {
    const results = [];
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      await page.route('**/*', route => {
        const req = route.request();
        if (!['GET', 'HEAD'].includes(req.method()) ||
            (req.isNavigationRequest() && new URL(req.url()).origin !== url.origin)) return route.abort();
        return route.continue();
      });
      const response = await page.goto(url.href, { timeout: 15000, waitUntil: 'load' });
      const issues = await page.evaluate(text => {
        const errors = [];
        if (document.documentElement.scrollWidth > innerWidth + 1) errors.push('Horizontal overflow');
        if (!document.body.innerText.trim()) errors.push('Empty page text');
        if (text && !document.body.innerText.includes(text)) errors.push('Expected text missing');
        if ([...document.images].some(img => img.currentSrc && img.complete && !img.naturalWidth)) errors.push('Broken image');
        return errors;
      }, expectedText);
      if (!response?.ok()) issues.push('HTTP ' + response?.status());
      results.push({ type: 'text', text: JSON.stringify({ width, issues, passed: !issues.length }) },
        { type: 'image', mimeType: 'image/jpeg', data: (await page.screenshot({ type: 'jpeg', quality: 75, animations: 'disabled' })).toString('base64') });
      await page.close();
    }
    return { content: results };
  } finally {
    await browser.close();
  }
}
