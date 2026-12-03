/**
 * STAGE: Linux migration, phase 1 (browser backend). New file, nothing removed.
 * MIGRATES: nothing on its own — this is the seam that lets the macOS and Linux
 *           implementations coexist while phase 1 is proven.
 *
 * The four functions below are the entire surface the operate_*.ts tools use.
 * That is why the rewrite is tractable: reimplement these and every DOM
 * selector, the LinkedIn login guard and the f_TPR logic carry over untouched
 * (LINUX_MIGRATION.md §4.4).
 *
 * ONE BREAKING DIFFERENCE, and it is unavoidable. The cua-driver originals are
 * synchronous — execFileSync blocks until the driver exits. A socket cannot do
 * that, so everything here is async. Callers switching over must add `await`;
 * TypeScript flags every site. See PHASE-1 NOTES at the bottom of this file.
 *
 * Nothing imports this yet. Phase 1 builds and verifies the backend; wiring the
 * consumers is a deliberate second step, so a regression in either half stays
 * attributable to one change.
 */

import * as cua from '../agent_tools/browser_ops';
import {
  cdpOpenBrowser,
  cdpPageCall,
  cdpPageJs,
  cdpResolveTarget,
  cdpWaitForNetworkIdle,
  cdpWaitForSelector,
  type BrowserTarget,
  type PageAction,
  type WaitResult,
} from './browser_cdp';

export type { BrowserTarget, PageAction, WaitResult };

export type Backend = 'cdp' | 'cua';

/**
 * Which implementation to use.
 *
 * Platform decides by default — cua-driver only exists on macOS, CDP runs
 * anywhere. `BROWSER_BACKEND` overrides it, which is what makes phase 1
 * verifiable: it forces the Linux path on a Mac, against a real Chrome, before
 * any Ubuntu machine is involved.
 */
export function browserBackend(): Backend {
  const forced = (process.env.BROWSER_BACKEND ?? '').trim().toLowerCase();
  if (forced === 'cdp' || forced === 'cua') return forced;
  return process.platform === 'darwin' ? 'cua' : 'cdp';
}

export async function openBrowser(bundleID: string, url?: string): Promise<void> {
  if (browserBackend() === 'cdp') return cdpOpenBrowser(bundleID, url);
  cua.openBrowser(bundleID, url);
}

export async function resolveBrowserTarget(
  bundleID: string,
  urlMatch?: string,
): Promise<BrowserTarget> {
  if (browserBackend() === 'cdp') return cdpResolveTarget(bundleID, urlMatch);
  // The macOS target is already {bundleID, pid, windowID}; the widened type
  // just makes those two optional, so it passes through unchanged.
  return cua.resolveBrowserTarget(bundleID);
}

export async function pageCall(
  target: BrowserTarget,
  action: PageAction,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  if (browserBackend() === 'cdp') return cdpPageCall(target, action, extra);
  return cua.pageCall(target as cua.BrowserTarget, action as any, extra);
}

export async function pageJs(target: BrowserTarget, javascript: string): Promise<string> {
  if (browserBackend() === 'cdp') return cdpPageJs(target, javascript);
  return cua.pageJs(target as cua.BrowserTarget, javascript);
}

/** How often the macOS fallback re-asks. Only used where CDP events are unavailable. */
const CUA_POLL_MS = 250;

/**
 * Wait until `selector` exists — the portable replacement for a fixed sleep.
 *
 * The two backends reach it differently, and the difference is worth stating
 * rather than hiding. CDP subscribes: a MutationObserver in the page resolves
 * at the instant the node appears, one round trip, no interval. cua-driver
 * cannot subscribe to anything — it is a one-shot CLI — so it polls every
 * 250ms.
 *
 * The polling version is still strictly better than what it replaces. A blind
 * sleep pays its full cost every time and can still be too short; a poll
 * returns within 250ms of readiness and reports honestly when it times out.
 */
export async function waitForSelector(
  target: BrowserTarget,
  selector: string,
  opts: { timeoutMs?: number } = {},
): Promise<WaitResult> {
  if (browserBackend() === 'cdp') return cdpWaitForSelector(target, selector, opts);

  const js = `!!document.querySelector(${JSON.stringify(selector)})`;
  return pollUntil(
    () => cua.pageJs(target as cua.BrowserTarget, js).toLowerCase().includes('true'),
    { timeoutMs: opts.timeoutMs ?? 15_000 },
  );
}

/**
 * Re-ask `probe` until it answers true or the ceiling passes.
 *
 * Split out because it is the only part of the fallback with logic worth
 * testing — the probe itself needs a browser, this does not.
 *
 * A probe that THROWS is treated as "not yet", not as failure. Mid-navigation
 * a page will refuse to evaluate at all, and that is the ordinary case while
 * waiting for a page to load, not an error worth aborting on.
 */
export async function pollUntil(
  probe: () => boolean,
  opts: { timeoutMs: number; intervalMs?: number },
): Promise<WaitResult> {
  const interval = opts.intervalMs ?? CUA_POLL_MS;
  const started = Date.now();
  for (;;) {
    try {
      if (probe()) return { ok: true, waitedMs: Date.now() - started };
    } catch {
      // still loading — the ceiling below is what bounds this
    }
    if (Date.now() - started >= opts.timeoutMs) return { ok: false, waitedMs: Date.now() - started };
    await Bun.sleep(interval);
  }
}

/**
 * Wait until the page stops making requests.
 *
 * CDP only, and deliberately not faked on macOS. cua-driver exposes no network
 * visibility at all, so a fallback here could only be another sleep — which is
 * the exact thing this function exists to remove. `ok: false` with no time
 * spent means "this backend cannot answer", and callers should treat it as
 * "proceed" rather than "the page never settled".
 */
export async function waitForNetworkIdle(
  target: BrowserTarget,
  opts: { idleMs?: number; timeoutMs?: number } = {},
): Promise<WaitResult> {
  if (browserBackend() === 'cdp') return cdpWaitForNetworkIdle(target, opts);
  return { ok: false, waitedMs: 0 };
}

/*
 * PHASE-1 NOTES — what switching the consumers over will cost.
 *
 * Change the import in each of the four tools from './browser_ops' to
 * '../ubuntu24/backend', then add `await` at these call sites:
 *
 *   operate_chrome.ts        openBrowser, pageJs, pageCall x2
 *   operate_gmail.ts         openBrowser, pageCall
 *   operate_new_trends_twitter.ts   per its own calls
 *   operate_polling_jobs.ts  openBrowser, pageJs x2
 *
 * One real consequence beyond the awaits: operate_polling_jobs returns
 * `pid` and `windowID` to its caller, and under CDP both are undefined. Its
 * return type has to admit that rather than pretend otherwise — which is the
 * honest version of the change, not a regression.
 */
