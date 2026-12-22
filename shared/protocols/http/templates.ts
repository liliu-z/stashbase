import { z } from 'zod';
import {
  catalogOnboardingSchema,
  isPublicHttpsUrl,
  isSafeModuleDashboardPath,
  MODULE_ID_RE,
  moduleDirIssue,
  moduleOnboardingSchema,
  tolerantModulePlacementSchema,
} from '../../module-manifest';

/**
 * The Templates index: pluggable modules a reader can browse and combine when
 * creating a new local project.
 *
 * The whole service contract is one published JSON document, fetched through
 * the daemon's proxy because the renderer's CSP pins `connect-src` to `'self'`.
 *
 * Validate the fields the product uses and strip unknown fields. There is no
 * version gate: adding metadata does not retire an otherwise usable catalog.
 * `templateIndexSchema` validates the whole array, while remote catalog fetches
 * (`parseRemoteTemplatesIndex`) tolerate individual bad entries and fall back
 * to the bundled snapshot only when no usable modules remain. */
const line = (max: number) => z.string().trim().min(1).max(max);

export const templateModuleSchema = z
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
    /** Published `.tar.gz` module archive on the Templates CDN (optional for local dev). */
    archive: line(2_048).optional(),
    /** One cover, loaded through the daemon image proxy (or relative local route). */
    screenshot: line(2_048).optional(),
    /** Optional display name for community contributor attribution (omitted for official modules). */
    author: line(80).optional(),
    /** Optional public HTTPS link to the contributor's profile or website. */
    authorUrl: line(2_048)
      .refine(isPublicHttpsUrl, { message: 'Author URL must be a public HTTPS URL.' })
      .optional(),
    /** Optional placement override (`welcome-card` puts the template in Start a project instead of the Templates shelf). */
    placement: tolerantModulePlacementSchema.optional(),
    /** Optional HTML dashboard relative to the module folder (e.g. `index.html`). */
    dashboard: line(240)
      .refine(isSafeModuleDashboardPath, {
        message: 'Dashboard must be a safe relative HTML path inside the module.',
      })
      .optional(),
    /** Optional public HTTPS URL to the module's source folder for co-creation. */
    sourceUrl: line(2_048)
      .refine(isPublicHttpsUrl, { message: 'Source URL must be a public HTTPS URL.' })
      .optional(),
    /** Optional onboarding recommendation metadata declared by the module. */
    onboarding: moduleOnboardingSchema.optional(),
  })
  .strip();

const templateBaseSchema = z
  .object({
    /** Published `.tar.gz` archive for `modules/_base/`. */
    archive: line(2_048),
  })
  .strip();

export const templateIndexSchema = z
  .object({
    /** Optional remote starter shell (`modules/_base/`). When absent or
     *  unreachable, project creation falls back to the built-in starter. */
    base: templateBaseSchema.optional(),
    /** Optional onboarding focus options published alongside the module catalog. */
    onboarding: catalogOnboardingSchema.optional(),
    /** Bounded because this document arrives from outside the machine and is
     *  browsed as a single shelf. */
    modules: z.array(templateModuleSchema).max(500),
  })
  .strip();

export type TemplateModuleWire = z.infer<typeof templateModuleSchema>;
export type TemplateIndexWire = z.infer<typeof templateIndexSchema>;
