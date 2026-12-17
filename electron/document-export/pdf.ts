import { BrowserWindow, session } from "electron";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { renderHtml } from "./html.ts";

import type { MarkdownNode } from "../../shared/markdown-export.ts";

import type { ExportImage } from "./images.ts";

export async function generatePdf(
  root: MarkdownNode,
  images: ReadonlyMap<string, ExportImage>,
  operationId: string,
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "stashbase-export-"));

  const file = join(dir, "document.html");
  const isolated = session.fromPartition(`document-export:${operationId}`);

  let win: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await writeFile(file, renderHtml(root, images), {
      mode: 0o600,
      flag: "wx",
    });

    const allowed = pathToFileURL(file).href;

    isolated.webRequest.onBeforeRequest((request, reply) =>
      reply({
        cancel:
          request.url !== allowed &&
          !request.url.startsWith("data:image/png;base64,"),
      }),
    );

    isolated.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );

    isolated.setPermissionCheckHandler(() => false);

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

    contents.setWindowOpenHandler(() => ({
      action: "deny",
    }));

    contents.on("will-navigate", (event) => event.preventDefault());

    contents.on("will-redirect", (event) => event.preventDefault());

    const convert = async () => {
      await win!.loadFile(file);

      return contents.printToPDF({
        pageSize: "A4",
        preferCSSPageSize: true,
        printBackground: true,
      });
    };

    return await Promise.race([
      convert(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("PDF export timed out.")),
          60_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);

    if (win && !win.isDestroyed()) {
      win.destroy();
    }

    isolated.webRequest.onBeforeRequest(null);

    await rm(dir, {
      recursive: true,
      force: true,
    });
  }
}
