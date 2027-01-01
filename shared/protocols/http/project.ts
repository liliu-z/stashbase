import { z } from 'zod';
import { MODULE_ID_RE } from '../../module-manifest';

const folderPathSchema = z.string().min(1).max(4096)
  .refine((value) => value.trim().length > 0, 'Path must contain a visible character.');
const folderNameSchema = z.string().min(1).max(255);

const registeredProjectSchema = z.object({
  openedAt: z.string().trim().min(1).max(64),
  path: folderPathSchema,
});

const activeProjectFolderSchema = z.object({
  name: folderNameSchema,
  path: folderPathSchema,
  unavailable: z.literal(true).optional(),
});

export const projectRegistrySnapshotSchema = z.object({
  current: activeProjectFolderSchema.nullable(),
  homeDir: folderPathSchema,
  recent: z.array(registeredProjectSchema).max(1000),
});

export const projectOpenFolderRequestSchema = z
  .object({
    path: folderPathSchema,
  })
  .strict();

export const projectInspectFolderRequestSchema = z
  .object({
    path: folderPathSchema,
  })
  .strict();

const suggestedProjectFolderSchema = z
  .object({
    name: folderNameSchema,
    path: folderPathSchema,
  })
  .strict();

const projectInspectFolderWarningSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('broad-root'),
      suggestedFolders: z.array(suggestedProjectFolderSchema).max(6).optional(),
    })
    .strict(),
  z
    .object({
      entryThreshold: z.number().int().positive().optional(),
      kind: z.literal('large-folder'),
    })
    .strict(),
  z.object({ kind: z.literal('slow-folder') }).strict(),
]);

export const projectInspectFolderResponseSchema = z
  .object({
    warning: projectInspectFolderWarningSchema.nullable(),
  })
  .strict();

export const projectRemoveFolderRequestSchema = z
  .object({
    path: folderPathSchema,
  })
  .strict();

export const projectPruneMissingResponseSchema = z.object({
  removed: z.array(folderPathSchema).max(1000),
  snapshot: projectRegistrySnapshotSchema,
});

export const projectRevealFolderRequestSchema = z
  .object({
    path: folderPathSchema,
  })
  .strict();

export const projectRevealFolderResponseSchema = z.object({}).strict();

const projectCreateErrorCodeSchema = z.enum([
  'DESTINATION_EXISTS',
  'INVALID_FOLDER_NAME',
  'INVALID_LOCATION',
  'CREATE_FAILED',
  'CREATE_INCOMPLETE',
  'UNKNOWN_MODULE',
  'MODULE_CONFLICT',
  'MODULE_DOWNLOAD_FAILED',
  'CREATE_CANCELLED',
]);

/** Where a new project starts: the last used directory while it still exists,
 *  otherwise the folder home. */
export const copyLocationSchema = z.object({ path: z.string().min(1) }).strip();

export const projectCreateRequestSchema = z
  .object({
    location: folderPathSchema.optional(),
    modules: z.array(z.string().trim().regex(MODULE_ID_RE)).max(20).optional(),
    name: z.string().trim().min(1).max(64),
  })
  .strict();

export const projectCreateResponseSchema = z
  .object({
    path: folderPathSchema,
  })
  .strip();

export const projectCreateFailureSchema = z
  .object({
    code: projectCreateErrorCodeSchema.optional(),
    destination: z.object({ directory: z.boolean(), path: z.string().min(1) }).optional(),
    error: z.string().trim().min(1).max(500),
    retainedPath: z.string().min(1).optional(),
  })
  .strip();

const projectAddModuleErrorCodeSchema = z.enum([
  'INVALID_PROJECT',
  'PROJECT_NOT_REGISTERED',
  'UNKNOWN_MODULE',
  'MODULE_ALREADY_EXISTS',
  'MODULE_CONFLICT',
  'MODULE_DOWNLOAD_FAILED',
  'ADD_CANCELLED',
  'ADD_INCOMPLETE',
  'ADD_FAILED',
]);

export const projectAddModuleRequestSchema = z
  .object({
    folderPath: folderPathSchema,
    moduleId: z.string().trim().regex(MODULE_ID_RE),
    registerIfNeeded: z.boolean().optional(),
  })
  .strict();

export const projectAddModuleResponseSchema = z
  .object({
    dir: z.string().min(1),
    moduleId: z.string().min(1),
    updatedFiles: z.array(z.string().min(1)),
  })
  .strip();

export const projectAddModuleFailureSchema = z
  .object({
    code: projectAddModuleErrorCodeSchema.optional(),
    error: z.string().trim().min(1).max(500),
    retainedPath: z.string().min(1).optional(),
  })
  .strip();

export const projectFailureSchema = z.object({
  code: z.string().trim().min(1).max(64).optional(),
  error: z.string().trim().min(1).max(500),
});

export type ProjectAddModuleErrorCode = z.infer<typeof projectAddModuleErrorCodeSchema>;
export type ProjectCreateErrorCode = z.infer<typeof projectCreateErrorCodeSchema>;
export type ProjectFolderScopeWarning = z.infer<typeof projectInspectFolderWarningSchema>;
export type ProjectRegistrySnapshotWire = z.infer<typeof projectRegistrySnapshotSchema>;
