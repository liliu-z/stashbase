import fs from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow, Dialog, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';

import {
  PROJECT_DROPPED_FOLDER_CHANNEL,
  PROJECT_FOLDER_DIALOG_CAPABILITY,
  PROJECT_FOLDER_DIALOG_CHANNEL,
  type ProjectDroppedFolderFailure,
  type ProjectDroppedFolderResponse,
  type ProjectFolderDialogFailure,
  type ProjectFolderDialogResponse,
  projectDroppedFolderFailureSchema,
  projectDroppedFolderResponseSchema,
  projectFolderDialogFailureSchema,
  projectFolderDialogRequestSchema,
  projectFolderDialogResponseSchema,
  projectFolderPathRequestSchema,
} from '../../shared/protocols/electron/project.ts';

export { PROJECT_FOLDER_DIALOG_CAPABILITY };

type BrowserWindowConstructor = {
  fromWebContents(webContents: WebContents): BrowserWindow | null;
};

export interface DialogAuthorization {
  expectedOrigins: ReadonlySet<string>;
  hasCapability(window: BrowserWindow, capability: string): boolean;
  isLiveWindow(window: BrowserWindow): boolean;
}

export interface SenderAuthorization extends DialogAuthorization {
  BrowserWindow: BrowserWindowConstructor;
}

export interface DialogDependencies extends SenderAuthorization {
  dialog: Pick<Dialog, 'showOpenDialog'>;
  ipcMain: Pick<IpcMain, 'handle'>;
  statPath?: (targetPath: string) => Promise<{ isDirectory(): boolean }>;
}

const failure = (
  kind: ProjectFolderDialogFailure['failure']['kind'],
  message: string,
): ProjectFolderDialogFailure =>
  projectFolderDialogFailureSchema.parse({ ok: false, failure: { kind, message } });

const droppedFailure = (
  kind: ProjectDroppedFolderFailure['failure']['kind'],
  message: string,
): ProjectDroppedFolderFailure =>
  projectDroppedFolderFailureSchema.parse({ ok: false, failure: { kind, message } });

function frameOrigin(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return null;
    if (url.protocol === 'app:' && url.hostname === 'renderer' && !url.port) {
      return 'app://renderer';
    }
    return url.origin === 'null' ? null : url.origin;
  } catch {
    return null;
  }
}

export function authorizeSender(
  event: IpcMainInvokeEvent,
  dependencies: SenderAuthorization,
  capability = PROJECT_FOLDER_DIALOG_CAPABILITY,
): BrowserWindow | null {
  const senderWindow = dependencies.BrowserWindow.fromWebContents(event.sender);
  if (!senderWindow || !dependencies.isLiveWindow(senderWindow)) return null;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
  const origin = frameOrigin(event.senderFrame.url);
  if (!origin || !dependencies.expectedOrigins.has(origin)) return null;
  if (!dependencies.hasCapability(senderWindow, capability)) return null;
  return senderWindow;
}

export function registerDialog(
  dependencies: DialogDependencies,
): void {
  dependencies.ipcMain.handle(
    PROJECT_FOLDER_DIALOG_CHANNEL,
    async (event, rawRequest): Promise<ProjectFolderDialogResponse> => {
      const senderWindow = authorizeSender(event, dependencies);
      if (!senderWindow) {
        return failure('unauthorized', 'This window cannot open the folder picker.');
      }

      const request = projectFolderDialogRequestSchema.safeParse(rawRequest);
      if (!request.success) {
        return failure('invalid-response', 'The folder request was invalid.');
      }

      try {
        const properties: Array<'openDirectory' | 'createDirectory'> = ['openDirectory'];
        if (request.data.allowCreateDirectory) properties.push('createDirectory');
        const result = await dependencies.dialog.showOpenDialog(senderWindow, {
          title: 'Choose a folder',
          properties,
          ...(request.data.defaultPath ? { defaultPath: request.data.defaultPath } : {}),
        });
        return projectFolderDialogResponseSchema.parse({
          ok: true,
          folderPath: result.canceled ? null : (result.filePaths[0] ?? null),
        });
      } catch {
        return failure('unavailable', 'The folder picker is unavailable.');
      }
    },
  );

  const statPath = dependencies.statPath ?? ((targetPath: string) => fs.stat(targetPath));
  dependencies.ipcMain.handle(
    PROJECT_DROPPED_FOLDER_CHANNEL,
    async (event, rawRequest): Promise<ProjectDroppedFolderResponse> => {
      const senderWindow = authorizeSender(event, dependencies);
      if (!senderWindow) {
        return droppedFailure('unauthorized', 'This window cannot open folders.');
      }

      const request = projectFolderPathRequestSchema.safeParse(rawRequest);
      if (!request.success || !path.isAbsolute(request.data.folderPath)) {
        return droppedFailure('invalid-request', 'That item has no folder path on disk.');
      }

      try {
        const stats = await statPath(request.data.folderPath);
        if (!stats.isDirectory()) {
          return droppedFailure('not-directory', 'Drop a folder, not a file.');
        }
        return projectDroppedFolderResponseSchema.parse({
          ok: true,
          folderPath: request.data.folderPath,
        });
      } catch {
        return droppedFailure('unavailable', 'That folder could not be opened.');
      }
    },
  );
}
