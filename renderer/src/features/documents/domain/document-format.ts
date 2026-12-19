import {
  fileCapabilitiesForPath,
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

export function documentEncodingLabel(encoding: string): string {
  return encoding
    .replace(/^windows/u, 'Windows')
    .replace(/^(iso|koi|gb|euc|big|shift|utf)/u, (prefix) => prefix.toUpperCase());
}

export function isHeicSourceName(name: string, url?: string): boolean {
  if (/\.heic$/iu.test(name.trim())) return true;
  if (!url) return false;
  try {
    return /\.heic$/iu.test(new URL(url, 'http://localhost').pathname);
  } catch {
    return false;
  }
}
