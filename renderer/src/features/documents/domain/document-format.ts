import {
  fileCapabilitiesForPath,
  isHeicImagePath,
  viewerFormatOfPath,
  type ViewerFormat,
} from '@/contracts/file-formats';

/** The formats whose source file is itself the editable text. */
export type DocumentTextFormat = Extract<ViewerFormat, 'csv' | 'json' | 'md' | 'txt'>;

/** The renderer speaks the same format vocabulary as the server file listing;
 *  a name nothing claims opens as `generic`. */
export type DocumentViewerFormat = ViewerFormat;

export function documentTextFormat(path: string): DocumentTextFormat | null {
  const capability = fileCapabilitiesForPath(path);
  if (!capability?.editableInDocuments) return null;
  return capability.viewerFormat as DocumentTextFormat;
}

export function documentViewerFormat(path: string): DocumentViewerFormat {
  return viewerFormatOfPath(path);
}

/** True when an image requires bounded server-side decoding before the browser
 *  can render it (`.heic`), so the viewer fetches bytes and reports structured
 *  decoder failures instead of a generic broken `<img>`. */
export function needsServerImagePreview(path: string): boolean {
  return isHeicImagePath(path);
}

export function documentEncodingLabel(encoding: string): string {
  return encoding
    .replace(/^windows/u, 'Windows')
    .replace(/^(iso|koi|gb|euc|big|shift|utf)/u, (prefix) => prefix.toUpperCase());
}
