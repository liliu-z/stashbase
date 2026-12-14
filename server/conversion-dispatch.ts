/**
 * Deep dispatch module for AppData-derived source formats.
 *
 * Each format owns one `ConversionSpec`; this module iterates them so callers
 * ask for lifecycle operations without repeating format switches, cleanup
 * rules, or interactive-promotion logic.
 */
import fs from 'node:fs';
import { fileCapabilitiesForPath } from '../shared/file-formats.ts';
import {
  currentDerivedTextPath,
  discoverCandidateSources,
  isConversionTextUnavailable,
  maybeConvert,
  promoteConversion,
  type ConversionSpec,
} from './conversion.ts';
import { collectSourceCandidates } from './source-walk.ts';
import { clearRecord } from './conversion-status.ts';
import { noteDerivedAccess } from './derived-store.ts';
import { DOCX_SPEC } from './docx.ts';
import { filesystemPath } from './filesystem-path.ts';
import { IMAGE_SPEC } from './image.ts';
import { PDF_SPEC } from './pdf.ts';

export interface ConvertibleOptions {
  urgency?: 'interactive';
}

export type ConvertibleReprocessResult =
  | { status: 'unsupported' }
  | { status: 'queued' };

/** Cap automatic background preparation per reconcile pass so opening a huge
 *  external drive with thousands of PDFs does not queue hours of background
 *  extraction or thrash the derived store. Opening or reprocessing any file
 *  still prepares it on demand. */
const MAX_EAGER_DISCOVERY_SOURCES = 200;

/** Formats prepared automatically during folder discovery, uploads, and moves.
 *  DOCX runs before PDF so light conversions are not crowded out by the eager
 *  discovery cap. Standalone images are excluded: opening photo- or asset-heavy
 *  folders must not burn CPU, block PDFs, or fill AppData with OCR notes.
 *  Explicit Reprocess still allows on-demand image OCR through `ALL_SPECS`. */
const AUTO_SPECS: readonly ConversionSpec[] = [DOCX_SPEC, PDF_SPEC];
const ALL_SPECS: readonly ConversionSpec[] = [DOCX_SPEC, PDF_SPEC, IMAGE_SPEC];

export function isAutoConvertibleSource(candidate: string): boolean {
  return findAutoSpec(candidate) !== null;
}

export function queueConvertibleSource(
  sourceAbs: string,
  displayName = sourceAbs,
  options: ConvertibleOptions = {},
): boolean {
  const spec = findAutoSpec(displayName);
  if (!spec) return false;
  queue(spec, sourceAbs, options);
  return true;
}

export function reprocessConvertibleSource(
  sourceAbs: string,
  displayName = sourceAbs,
  options: ConvertibleOptions = {},
): ConvertibleReprocessResult {
  const spec = findSpec(displayName);
  if (!spec) return { status: 'unsupported' };
  clearRecord(filesystemPath.absolute(sourceAbs));
  (spec.cleanupBeforeConvert ?? spec.cleanupDerived)?.(sourceAbs);
  queue(spec, sourceAbs, { ...options, urgency: 'interactive' });
  return { status: 'queued' };
}

export function prepareConvertibleSource(sourceAbs: string, displayName = sourceAbs): boolean {
  const spec = findSpec(displayName);
  if (!spec?.interactive) return false;
  const sourcePath = filesystemPath.absolute(sourceAbs);
  if (!promoteConversion(sourcePath, 'interactive')) {
    queue(spec, sourceAbs, { urgency: 'interactive' });
  }
  return true;
}

export async function discoverConvertibleSources(
  folderAbs: string,
  knownCandidates?: readonly string[],
  maxEagerSources = MAX_EAGER_DISCOVERY_SOURCES,
): Promise<void> {
  const candidates = knownCandidates
    ?? await collectSourceCandidates(folderAbs, (candidate) => findAutoSpec(candidate) != null);
  const budget = { remaining: maxEagerSources, capped: false };
  for (const spec of AUTO_SPECS) await discoverCandidateSources(candidates, spec, undefined, budget);
}

export async function currentPreparedTextPathAsync(
  sourceAbs: string,
  displayName = sourceAbs,
  known?: { sourceMtimeMs: number; derivedMtimeMs: number },
): Promise<string | null> {
  const spec = findSpec(displayName);
  if (!spec || isConversionTextUnavailable(sourceAbs)) return null;
  try {
    if (!known) {
      const [source, derived] = await Promise.all([
        fs.promises.stat(sourceAbs), fs.promises.stat(spec.derivedNote(sourceAbs)),
      ]);
      if (!source.isFile() || !derived.isFile()) return null;
      known = { sourceMtimeMs: source.mtimeMs, derivedMtimeMs: derived.mtimeMs };
    }
    const current = await currentDerivedTextPath(spec, sourceAbs, known);
    if (!current || isConversionTextUnavailable(sourceAbs)) return null;
    noteDerivedAccess(sourceAbs);
    return current;
  } catch {
    return null;
  }
}

export function preparedTextCandidatePath(sourceAbs: string, displayName = sourceAbs): string | null {
  return findSpec(displayName)?.derivedNote(sourceAbs) ?? null;
}

function findAutoSpec(candidate: string): ConversionSpec | null {
  if (fileCapabilitiesForPath(candidate)?.preparation !== 'auto') return null;
  return AUTO_SPECS.find((spec) => spec.matches(candidate)) ?? null;
}

function findSpec(candidate: string): ConversionSpec | null {
  return ALL_SPECS.find((spec) => spec.matches(candidate)) ?? null;
}

function queue(spec: ConversionSpec, sourceAbs: string, options: ConvertibleOptions): void {
  maybeConvert(sourceAbs, spec, { urgency: options.urgency ?? 'background' });
}
