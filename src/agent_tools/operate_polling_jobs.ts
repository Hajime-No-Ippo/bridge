import { openBrowser, pageJs, resolveBrowserTarget, waitForSelector } from '../ubuntu24/backend';

const CHROME_BUNDLE_ID = 'com.google.Chrome';

/**
 * Whichever of these appears first tells us the page has resolved.
 *
 * Deliberately mixes both outcomes — job cards AND the auth wall. Waiting only
 * for cards would burn the whole ceiling before discovering we are logged out,
 * which is the slow path we are trying to delete, not reproduce.
 */
const READY_SELECTOR = [
  '.jobs-search-results__list-item a[href*="/jobs/view/"]',
  '.job-card-container a[href*="/jobs/view/"]',
  '.authwall',
  'form.login__form',
  '[data-id="sign-in-form"]',
].join(', ');

export interface PollingJobsOperation {
  keywords?: string;
  location?: string;
  /** Seconds since posted. 3600 = latest 1 hour, 86400 = 24h (LinkedIn default). */
  fTpr?: number;
  /** How many results to pull. */
  limit?: number;
}

export interface JobListing {
  title: string;
  company: string;
  location?: string;
  viewUrl?: string;
}

function linkedInJobsUrl(op: PollingJobsOperation): string {
  const p = new URLSearchParams();
  p.set('keywords', op.keywords?.trim() || 'intern');
  p.set('location', op.location?.trim() || 'Dublin');
  const tpr = op.fTpr ?? 86400;
  p.set('f_TPR', `r${tpr}`);
  p.set('sortBy', 'DD');
  return `https://www.linkedin.com/jobs/search/?${p.toString()}`;
}

const CARD_JS = (limit: number) => `Array.from(document.querySelectorAll('.jobs-search-results__list-item a[href*="/jobs/view/"], .job-card-container a[href*="/jobs/view/"]')).filter((a,i,arr)=>arr.findIndex(x=>x.href===a.href)===i).slice(0,${limit}).map((a,i)=>{const card=a.closest('li, [class*=\"job-card\"]');const allText=[...card.querySelectorAll('span,div,a')].map(e=>e.innerText?.trim()).filter(Boolean).join(' | ');return allText.slice(0,250)}).join('||')`;

function parseJobListings(raw: string): JobListing[] {
  if (!raw) return [];
  return raw.split('||').map(entry => {
    const parts = entry.split(' | ');
    const title = parts[0] || '';
    const company = parts.find(p => p && p !== title && !p.startsWith('http') && p.length < 100 && !p.includes(' ' + title)) || '';
    const location = parts.find(p => p.includes('Ireland') || p.includes('Dublin') || p.includes('Remote')) || '';
    const viewUrl = parts.find(p => p.startsWith('http')) || '';
    return { title, company, location, viewUrl };
  }).filter(j => j.title && j.title !== 'Job Title');
}

export async function operatePollingJobs(op: PollingJobsOperation = {}): Promise<{
  loggedIn: boolean;
  url: string;
  jobs: JobListing[];
  /** How long the page actually took to become readable. Was a fixed 7000. */
  waitedMs: number;
  /** macOS/cua-driver only — CDP identifies a tab by targetId, not a window. */
  pid?: number;
  windowID?: number;
}> {
  const url = linkedInJobsUrl(op);
  await openBrowser(CHROME_BUNDLE_ID, url);
  const target = await resolveBrowserTarget(CHROME_BUNDLE_ID, 'linkedin.com');

  // Was a flat `sleep(7000)`. That number was wrong in both directions at once:
  // it burned seven seconds on a page ready in one, and still lost the race on
  // a slow load, because it had to be guessed before the page could be seen.
  // Now it returns the moment either outcome renders.
  const ready = await waitForSelector(target, READY_SELECTOR, { timeoutMs: 15_000 });

  const bodyStart = await pageJs(target, 'document.body.innerText.trim().slice(0,300)');
  const loggedIn = !bodyStart.includes('Sign in') && !bodyStart.includes('Join now');

  if (!loggedIn) {
    return { loggedIn: false, url, jobs: [], waitedMs: ready.waitedMs, pid: target.pid, windowID: target.windowID };
  }

  const raw = await pageJs(target, CARD_JS(op.limit ?? 15));

  return {
    loggedIn,
    url,
    jobs: parseJobListings(raw),
    waitedMs: ready.waitedMs,
    pid: target.pid,
    windowID: target.windowID,
  };
}
