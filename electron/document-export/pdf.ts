/**
 * Isolated offscreen PDF printer for Markdown export.
 *
 * Reuses one shared in-memory Chromium session partition (`document-export`)
 * with an active allowlist of temp `file://` URLs so repeated PDF exports never
 * leak Chromium `BrowserContext` instances while concurrent windows remain
 * isolated. JavaScript, popups, navigation, permissions, and all network
 * requests remain disabled.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BrowserWindow, session, type Session } from 'electron';

const PDF_PRINT_TIMEOUT_MS = 60_000;
const EXPORT_PARTITION = 'document-export';

const FOOTER_TEMPLATE =
  '<div style="width:100%;font-size:8.5px;color:#71717a;text-align:right;padding:0 20mm;' +
  'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;">' +
  '<span class="pageNumber"></span> / <span class="totalPages"></span></div>';

const activeAllowedUrls = new Set<string>();
let sharedSession: Session | null = null;

function getExportSession(): Session {
  if (sharedSession) return sharedSession;
  const isolated = session.fromPartition(EXPORT_PARTITION);
  isolated.webRequest.onBeforeRequest((request, reply) => {
    const allowed =
      activeAllowedUrls.has(request.url) ||
      request.url.startsWith('data:image/');
    reply({ cancel: !allowed });
  });
  isolated.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  isolated.setPermissionCheckHandler(() => false);
  sharedSession = isolated;
  return isolated;
}

export async function printHtmlToPdf(html: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'stashbase-export-'));
  const file = join(dir, 'document.html');
  const allowedUrl = pathToFileURL(file).href;
  const isolated = getExportSession();

  let win: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  activeAllowedUrls.add(allowedUrl);
  try {
    await writeFile(file, html, { mode: 0o600, flag: 'wx' });

    win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: isolated,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });

    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-redirect', (event) => event.preventDefault());

    const convert = async () => {
      await win!.loadFile(file);
      return contents.printToPDF({
        pageSize: 'A4',
        preferCSSPageSize: true,
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: '<span></span>',
        footerTemplate: FOOTER_TEMPLATE,
      });
    };

    return await Promise.race([
      convert(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('PDF export timed out.')), PDF_PRINT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    activeAllowedUrls.delete(allowedUrl);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
