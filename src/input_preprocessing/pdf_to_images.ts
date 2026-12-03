import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../agent_config/config';
import { log } from '../session_logging/log';

/**
 * Turning a PDF into one PNG per page, for models that read images but not PDF.
 *
 * This is a fallback layer, not a codec: the heavy lifting is delegated to
 * whichever renderer the host happens to have, tried in preference order —
 * pdftoppm (poppler), then ImageMagick, then Ghostscript. The bridge never
 * claims to parse PDFs itself, only to know how to ask the tools that do.
 */

const run = (cmd: string, args: string[]): boolean => {
  try {
    execFileSync(cmd, args, { timeout: 120_000, stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
};

const have = (cmd: string): boolean => run('which', [cmd]);

export interface PdfImages {
  /** One PNG per page, page order preserved. */
  pages: Buffer[];
}

/** The trailing page number in `page-12.png`, so 10 sorts after 2. */
const pageNumber = (name: string): number => {
  const m = name.match(/(\d+)\D*$/);
  return m ? Number(m[1]) : 0;
};

/**
 * Render `buf` (PDF bytes) to PNGs. Returns an error string instead of throwing
 * when no converter exists, so the caller can tell the user *why*.
 */
export async function pdfToImages(buf: ArrayBuffer): Promise<PdfImages | { error: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'pdf2img-'));
  const pdfPath = join(dir, 'in.pdf');
  try {
    writeFileSync(pdfPath, Buffer.from(buf));

    const dpi = config.pdfDpi;
    const max = config.pdfMaxPages;
    let ok = false;

    if (have('pdftoppm')) {
      ok = run('pdftoppm', ['-png', '-r', String(dpi), '-f', '1', '-l', String(max), pdfPath, join(dir, 'page')]);
    }
    if (!ok && (have('magick') || have('convert'))) {
      const bin = have('magick') ? 'magick' : 'convert';
      ok = run(bin, ['-density', String(dpi), `${pdfPath}[0-${max - 1}]`, join(dir, 'page-%d.png')]);
    }
    if (!ok && have('gs')) {
      ok = run('gs', [
        '-q', '-dNOPAUSE', '-dBATCH',
        '-dFirstPage=1', `-dLastPage=${max}`,
        '-sDEVICE=png16m', `-r${dpi}`,
        '-o', join(dir, 'page-%d.png'),
        pdfPath,
      ]);
    }

    if (!ok) {
      return { error: 'no PDF-to-image converter found (need pdftoppm, ImageMagick, or Ghostscript)' };
    }

    const pages: Buffer[] = [];
    let total = 0;
    const names = readdirSync(dir)
      .filter(n => /^page.*\.png$/.test(n))
      .sort((a, b) => pageNumber(a) - pageNumber(b));

    for (const name of names) {
      if (pages.length >= max) break;
      const data = readFileSync(join(dir, name));
      if (total + data.byteLength > config.maxInboundBytes) break;
      total += data.byteLength;
      pages.push(data);
    }

    if (pages.length === 0) return { error: 'the PDF produced no pages' };
    log.info('pdf', `rendered ${pages.length} page(s) from ${Math.round(buf.byteLength / 1024)}KB PDF at ${dpi} DPI`);
    return { pages };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
