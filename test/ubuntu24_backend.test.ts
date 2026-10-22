import { afterEach, describe, expect, test } from 'bun:test';

process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_ALLOWED_CHAT_IDS = '111';

const { browserBackend, pollUntil, waitForNetworkIdle } =
  await import('../src/ubuntu24/backend.ts');
const { cdpPageCall } = await import('../src/ubuntu24/browser_cdp.ts');

const saved = process.env.BROWSER_BACKEND;
afterEach(() => {
  if (saved === undefined) delete process.env.BROWSER_BACKEND;
  else process.env.BROWSER_BACKEND = saved;
});

describe('backend selection', () => {
  test('defaults to the platform', () => {
    delete process.env.BROWSER_BACKEND;
    // cua-driver is macOS-only; CDP runs anywhere else.
    expect(browserBackend()).toBe(process.platform === 'darwin' ? 'cua' : 'cdp');
  });

  test('BROWSER_BACKEND forces the Linux path on any platform', () => {
    // This override is what makes phase 1 verifiable before an Ubuntu box
    // exists — without it the CDP code could not be exercised on a Mac at all.
    process.env.BROWSER_BACKEND = 'cdp';
    expect(browserBackend()).toBe('cdp');
    process.env.BROWSER_BACKEND = 'cua';
    expect(browserBackend()).toBe('cua');
  });

  test('an unrecognised value falls back rather than throwing', () => {
    // A typo in .env must not take the bridge down at import time.
    process.env.BROWSER_BACKEND = 'webdriver';
    expect(browserBackend()).toBe(process.platform === 'darwin' ? 'cua' : 'cdp');
  });
});

describe('readiness waits on the macOS fallback path', () => {
  // The CDP path is event-driven and needs a real browser; it is verified
  // against Chrome separately. What is testable here is the cua-driver
  // fallback, which is the half that cannot subscribe and therefore polls.
  test('returns as soon as the probe reports the node, not on a fixed delay', async () => {
    let calls = 0;
    const r = await pollUntil(() => ++calls >= 3, { timeoutMs: 5000, intervalMs: 10 });
    expect(r.ok).toBe(true);
    expect(calls).toBe(3);
    // Returns on the third probe, not after a 7-second sleep.
    expect(r.waitedMs).toBeLessThan(1000);
  });

  test('reports honestly when the node never arrives', async () => {
    const r = await pollUntil(() => false, { timeoutMs: 120, intervalMs: 10 });
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeGreaterThanOrEqual(100);
  });

  test('a page that refuses to evaluate mid-navigation is retried, not fatal', async () => {
    // Mid-navigation the page throws rather than answering false. That is the
    // ordinary case while waiting for a load, not a reason to give up.
    let calls = 0;
    const r = await pollUntil(
      () => { if (++calls < 3) throw new Error('page is navigating'); return true; },
      { timeoutMs: 5000, intervalMs: 10 },
    );
    expect(r.ok).toBe(true);
    expect(calls).toBe(3);
  });

  test('a probe that is true immediately costs nothing', async () => {
    const r = await pollUntil(() => true, { timeoutMs: 5000, intervalMs: 250 });
    expect(r.ok).toBe(true);
    expect(r.waitedMs).toBeLessThan(50);
  });

  test('network idle is not faked on cua — it reports that it cannot answer', async () => {
    // A fallback here could only be another sleep, which is the exact thing
    // these functions exist to delete.
    process.env.BROWSER_BACKEND = 'cua';
    const r = await waitForNetworkIdle({ bundleID: 'x' }, { timeoutMs: 5000 });
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBe(0);   // no time burned pretending
  });
});

describe('cdpPageCall argument handling', () => {
  // These reject before any socket is opened, so they need no Chrome.
  test('query_dom without a selector is refused', async () => {
    await expect(cdpPageCall({ bundleID: 'x' }, 'query_dom', {})).rejects.toThrow('css_selector');
  });

  test('execute_javascript is not a pageCall action', async () => {
    // pageJs is the route for arbitrary JS; routing it here would silently
    // return the wrong shape.
    await expect(cdpPageCall({ bundleID: 'x' }, 'execute_javascript')).rejects.toThrow('pageJs');
  });
});
