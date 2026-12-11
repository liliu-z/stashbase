import { z } from 'zod';
import { isPublicHttpsUrl, MODULE_ID_RE, moduleDirIssue } from '../../module-manifest';

/**
 * The Gallery index: pluggable modules a reader can browse and combine when
 * creating a new local project.
 *
 * The whole service contract is one published JSON document, fetched through
 * the daemon's proxy because the renderer's CSP pins `connect-src` to `'self'`.
 *
 * Validate the fields the product uses and strip unknown fields. There is no
 * version gate: adding metadata does not retire an otherwise usable catalog.
 * One unusable entry refuses the whole publication, so callers fall back to
 * the bundled snapshot instead of quietly dropping modules.
 */
const line = (max: number) => z.string().trim().min(1).max(max);

export const galleryModuleSchema = z
  .object({
    id: z.string().trim().regex(MODULE_ID_RE, 'A valid module id is required.'),
    name: line(200),
    category: line(80),
    description: line(1_000),
    /** Plain text; a blank line separates introduction paragraphs. */
    about: line(8_000).optional(),
    /** Root folder name created inside an assembled project. */
    dir: z.string().trim().superRefine((value, ctx) => {
      const issue = moduleDirIssue(value);
      if (issue) ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue });
    }),
    /** Published `.tar.gz` module archive on the Gallery CDN (optional for local dev). */
    archive: line(2_048).optional(),
    /** One cover, loaded through the daemon image proxy (or relative local route). */
    screenshot: line(2_048).optional(),
    /** Optional display name for community contributor attribution (omitted for official modules). */
    author: line(80).optional(),
    /** Optional public HTTPS link to the contributor's profile or website. */
    authorUrl: line(2_048)
      .refine(isPublicHttpsUrl, { message: 'Author URL must be a public HTTPS URL.' })
      .optional(),
    /** Optional public HTTPS URL to the module's source folder for co-creation. */
    sourceUrl: line(2_048)
      .refine(isPublicHttpsUrl, { message: 'Source URL must be a public HTTPS URL.' })
      .optional(),
  })
  .strip();

const galleryBaseTemplateSchema = z
  .object({
    /** Published `.tar.gz` archive for `modules/_base/`. */
    archive: line(2_048),
  })
  .strip();

export const galleryIndexSchema = z
  .object({
    /** Optional remote starter shell (`modules/_base/`). When absent or
     *  unreachable, project creation falls back to the built-in starter. */
    base: galleryBaseTemplateSchema.optional(),
    /** Bounded because this document arrives from outside the machine and is
     *  browsed as a single shelf. Refusing an invalid publication whole falls
     *  back to the bundled snapshot instead of silently dropping entries. */
    modules: z.array(galleryModuleSchema).max(500),
  })
  .strip();

export type GalleryModuleWire = z.infer<typeof galleryModuleSchema>;
export type GalleryIndexWire = z.infer<typeof galleryIndexSchema>;
