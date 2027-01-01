/**
 * The files transport. Beyond the shared ladder these routes can refuse a
 * mutation two ways the listing never meets — a name already taken and a name
 * the server rejects — and they report a folder that moved under an open
 * window as a 409, so scope loss is read from the body as well as the status.
 */
import {
  FilesError,
  type FilesOperationFailure,
  type FilesPort,
} from '@/features/workspace/application/ports';
import { joinTreePath, type WorkspaceListing } from '@/features/workspace/domain/tree';
import {
  request,
  type ResponseSchema,
  type TransportFailure,
  type TransportRequest,
} from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  interactiveNoteCreateRequestSchema,
  interactiveNoteCreateResponseSchema,
  workspaceCreateEntryRequestSchema,
  workspaceDeleteEntryResponseSchema,
  workspaceDirectoryChildrenSchema,
  workspaceEntryPathResponseSchema,
  workspaceEntryRequestSchema,
  workspaceFailureSchema,
  workspaceFilesSchema,
  workspaceMoveEntryRequestSchema,
  workspaceRenameEntryRequestSchema,
  workspaceRevealRequestSchema,
  workspaceRevealResponseSchema,
  type WorkspaceFilesWire,
} from '@/protocols/http/files';
import { encodePathSegments } from '@/shared/utils/file-path';

import { createFileOperation } from './file-operation';

function mapListing(listing: WorkspaceFilesWire): WorkspaceListing {
  return {
    files: listing.files.map((file) => ({
      availability: file.availability ?? 'available',
      format: file.format,
      kind: file.entryKind ?? 'regular',
      path: file.name,
      size: file.size,
    })),
    folderName: listing.folder,
    folders: listing.folders.map((folder) => ({
      kind: folder.kind ?? 'normal',
      ...(folder.lazy ? { lazy: true as const } : {}),
      path: folder.path,
    })),
    showHiddenFiles: listing.showHiddenFiles,
    ...(listing.truncated ? { truncated: true as const } : {}),
  };
}

/** The files routes answer with a wider ladder than the shared one: a folder
 *  that moved under an open window (409 FOLDER_CHANGED), a name already taken,
 *  and a name the server refuses outright. */
function operationFailure({ response, serverMessage }: TransportFailure): FilesError {
  const failure = workspaceFailureSchema.safeParse(response.body);
  const detail = serverMessage === null ? undefined : { cause: new Error(serverMessage) };
  const code = failure.success ? failure.data.code : undefined;
  if (code === 'COMPANION_LINKS_UNREADABLE')
    return new FilesError(
      'companion-links-unreadable',
      'The document links cannot be safely updated.',
      detail,
    );
  if (code === 'FILE_MOVE_PARTIAL')
    return new FilesError('move-partial', 'The file move was partially applied.', detail);
  if (code === 'FILE_IN_USE')
    return new FilesError('entry-in-use', 'A file in this folder is open in another app.', detail);
  if (response.status === 404)
    return new FilesError('entry-missing', 'That file or folder is no longer available.', detail);
  if (response.status === 415)
    return new FilesError(
      'entry-unsupported',
      'StashBase cannot change this kind of file or folder.',
      detail,
    );
  const folderChanged =
    response.status === 409 && failure.success && failure.data.code === 'FOLDER_CHANGED';
  const scopeLost =
    response.status === 412 ||
    folderChanged ||
    (response.status === 410 && failure.success && failure.data.code === 'FOLDER_UNAVAILABLE');
  const unauthorized =
    response.status === 401 || response.status === 403 || response.status === 410;
  const conflict = response.status === 409 && !folderChanged;
  const rejected = response.status === 400;
  return new FilesError(
    scopeLost
      ? 'scope-lost'
      : unauthorized
        ? 'unauthorized'
        : conflict
          ? 'conflict'
          : rejected
            ? 'rejected'
            : 'unavailable',
    scopeLost
      ? 'This project is no longer available in this window.'
      : unauthorized
        ? 'This window can no longer access that project.'
        : conflict
          ? 'Something with that name already exists.'
          : rejected
            ? 'That name cannot be used.'
            : 'The files are unavailable.',
    detail,
  );
}

function folderQuery(folderPath: string): string {
  return new URLSearchParams({ folder: folderPath }).toString();
}

/** One files call: the shared envelope plus the files failure ladder. */
function files(
  path: string,
  signal: AbortSignal,
  extra?: { body?: unknown; method?: TransportRequest['method'] },
): TransportRequest<FilesOperationFailure> {
  return {
    ...(extra?.body === undefined ? {} : { body: extra.body }),
    error: FilesError,
    failure: operationFailure,
    failureSchema: workspaceFailureSchema,
    ...(extra?.method === undefined ? {} : { method: extra.method }),
    path,
    signal,
  };
}

/** The server settles a created or renamed entry's own path, and answers with
 *  it under either key. */
const entryPathSchema: ResponseSchema<{ path: string; linksSkipped?: string[] }> = {
  safeParse(input) {
    const parsed = workspaceEntryPathResponseSchema.safeParse(input);
    if (!parsed.success) return { success: false };
    const { name, path = name, linksSkipped } = parsed.data;
    return path === undefined
      ? { success: false }
      : { success: true, data: { path, ...(linksSkipped?.length ? { linksSkipped } : {}) } };
  },
};

export function createFilesAdapter(client: HttpClient): FilesPort {
  const mutate = createFileOperation(client);
  return {
    async load(folderPath, signal, options) {
      const params = new URLSearchParams({ folder: folderPath });
      if (options?.shallow) params.set('shallow', '1');
      if (options?.expand?.length) {
        for (const dir of options.expand) params.append('expand', dir);
      }
      return mapListing(
        await request(client, {
          ...files(`/api/files?${params.toString()}`, signal),
          schema: workspaceFilesSchema,
        }),
      );
    },
    async loadChildren(folderPath, dir, signal) {
      const params = new URLSearchParams({ dir, folder: folderPath });
      const wire = await request(client, {
        ...files(`/api/files/children?${params.toString()}`, signal),
        schema: workspaceDirectoryChildrenSchema,
      });
      return {
        dir: wire.dir,
        files: wire.files.map((file) => ({
          availability: file.availability ?? 'available',
          format: file.format,
          kind: file.entryKind ?? 'regular',
          path: file.name,
          size: file.size,
        })),
        folders: wire.folders.map((folder) => ({
          kind: folder.kind ?? 'normal',
          ...(folder.lazy ? { lazy: true as const } : {}),
          path: folder.path,
        })),
        showHiddenFiles: wire.showHiddenFiles,
      };
    },
    async reveal(folderPath, targetPath, signal) {
      const reveal = workspaceRevealRequestSchema.safeParse({ folderPath, path: targetPath });
      if (!reveal.success) throw new FilesError('unavailable', 'The item identity is invalid.');
      await request(client, {
        ...files(
          `/api/reveal/${encodePathSegments(reveal.data.path)}?${folderQuery(reveal.data.folderPath)}`,
          signal,
          { method: 'POST' },
        ),
        schema: workspaceRevealResponseSchema,
      });
    },
    async createEntry(folderPath, kind, parentPath, name, signal) {
      const create = workspaceCreateEntryRequestSchema.safeParse({
        folderPath,
        kind,
        name,
        parentPath,
      });
      if (!create.success) throw new FilesError('rejected', 'That name cannot be used.');
      const { data } = create;
      return mutate({
        ...files(
          data.kind === 'file'
            ? `/api/files?${folderQuery(data.folderPath)}`
            : `/api/folders?${folderQuery(data.folderPath)}`,
          signal,
          {
            body:
              data.kind === 'file'
                ? { dir: data.parentPath, name: data.name }
                : { path: joinTreePath(data.parentPath, data.name) },
            method: 'POST',
          },
        ),
        schema: entryPathSchema,
      });
    },
    async createInteractiveNote(folderPath, parentPath, signal) {
      const body = interactiveNoteCreateRequestSchema.parse({ parentPath });
      return mutate({
        ...files(`/api/interactive-notes?${folderQuery(folderPath)}`, signal, {
          body,
          method: 'POST',
        }),
        schema: interactiveNoteCreateResponseSchema,
      });
    },
    async renameEntry(folderPath, entry, name, signal) {
      const rename = workspaceRenameEntryRequestSchema.safeParse({
        folderPath,
        kind: entry.kind,
        name,
        path: entry.path,
      });
      if (!rename.success) throw new FilesError('rejected', 'That name cannot be used.');
      const { data } = rename;
      return mutate({
        ...files(
          `/api/${data.kind === 'file' ? 'files' : 'folders'}/${encodePathSegments(data.path)}?${folderQuery(data.folderPath)}`,
          signal,
          { body: { new_name: data.name }, method: 'PATCH' },
        ),
        schema: entryPathSchema,
      });
    },
    async moveEntry(folderPath, entry, parentPath, signal) {
      const move = workspaceMoveEntryRequestSchema.safeParse({
        folderPath,
        kind: entry.kind,
        parentPath,
        path: entry.path,
      });
      if (!move.success) throw new FilesError('rejected', 'That item cannot be moved.');
      const { data } = move;
      return mutate({
        ...files(
          `/api/${data.kind === 'file' ? 'files' : 'folders'}/${encodePathSegments(data.path)}?${folderQuery(data.folderPath)}`,
          signal,
          { body: { dir: data.parentPath }, method: 'PATCH' },
        ),
        schema: entryPathSchema,
      });
    },
    async deleteEntry(folderPath, entry, signal) {
      const remove = workspaceEntryRequestSchema.safeParse({
        folderPath,
        kind: entry.kind,
        path: entry.path,
      });
      if (!remove.success) throw new FilesError('rejected', 'The item identity is invalid.');
      const { data } = remove;
      await mutate({
        ...files(
          `/api/${data.kind === 'file' ? 'files' : 'folders'}/${encodePathSegments(data.path)}?${folderQuery(data.folderPath)}`,
          signal,
          { method: 'DELETE' },
        ),
        schema: workspaceDeleteEntryResponseSchema,
      });
    },
  };
}
