/** Pinned cloud inventory and the explicit consent for one link scope. */
import { Button } from '@/components/ui/button';
import type { ShareFile, ShareReview } from '@/features/settings/application/share-ports';

import { SettingsRow } from './rows';
import { SHARE_CONSENT, shareScopeName } from './share-copy';
import { ReviewFileTree } from './share-review-file-tree';
import { syncText as t } from './sync-copy';

export function ShareLinkReview({
  review,
  mode,
  currentScope,
  pageNumber,
  original,
  busy,
  reviewBlocked,
  scopeUnavailable,
  confirmDisabled,
  onUpdateNow,
  onRead,
  onCloseOriginal,
  onFirstPage,
  onNextPage,
  onCancel,
  onConfirm,
}: {
  review: ShareReview;
  mode: 'enable' | 'replace';
  currentScope?: number | null | undefined;
  pageNumber: number;
  original?: { path: string; text: string | null } | undefined;
  busy: boolean;
  reviewBlocked: boolean;
  scopeUnavailable: boolean;
  confirmDisabled: boolean;
  onUpdateNow?: (() => void) | undefined;
  onRead(file: ShareFile): void;
  onCloseOriginal(): void;
  onFirstPage(): void;
  onNextPage(): void;
  onCancel(): void;
  onConfirm(): void;
}) {
  const scope = review.scopeVersion;
  return (
    <SettingsRow
      title={<span className="wrap-anywhere">{review.name}</span>}
      detail={review.account}
    >
      <p className="text-body">
        {review.includedCount.toLocaleString()} {t('files')} · {review.folderCount.toLocaleString()}{' '}
        {t('folders')} · {review.excludedCount.toLocaleString()} {t('excluded')}
      </p>
      <p className="mt-2 text-caption text-muted-foreground">
        {t('Current committed cloud files. Other devices may have unsynced changes.')}
      </p>
      <p className="mt-2 text-body">
        {t('Reviewed file types')} · {shareScopeName(scope)}
      </p>
      {mode === 'replace' &&
        currentScope !== undefined &&
        currentScope !== null &&
        scope !== currentScope && (
          <p className="mt-1 text-caption text-muted-foreground">
            {t(
              scope > currentScope
                ? 'This replacement adds file types. Previously private eligible files and future changes of those types will be visible.'
                : 'This replacement removes file types from the link. Readers may already have copied their content.',
            )}
          </p>
        )}
      {onUpdateNow && (
        <Button
          className="mt-2"
          disabled={busy || reviewBlocked}
          variant="secondary"
          onClick={onUpdateNow}
        >
          {t('Update now and review again')}
        </Button>
      )}
      <details className="mt-2 text-caption">
        <summary className="cursor-pointer">
          {t('Review files')} ({review.included.length})
        </summary>
        <ReviewFileTree files={review.included} busy={busy} onRead={onRead} />
      </details>
      {original && (
        <section aria-label={original.path} className="mt-2 min-w-0 border border-border p-2">
          <p className="text-caption font-medium wrap-anywhere">{original.path}</p>
          <pre className="mt-2 max-h-72 overflow-auto text-caption wrap-anywhere whitespace-pre-wrap select-text">
            {original.text ?? t('Cloud original text unavailable')}
          </pre>
          <Button size="compact" variant="secondary" onClick={onCloseOriginal}>
            {t('Close preview')}
          </Button>
        </section>
      )}
      <details className="mt-2 text-caption">
        <summary className="cursor-pointer">
          {t('Review exclusions')} ({review.excluded.length})
        </summary>
        <ul className="mt-1 max-h-44 space-y-1 overflow-auto">
          {review.excluded.map((file) => (
            <li key={file.path} className="wrap-anywhere">
              {file.path} · {t('share exclusion ' + file.reason)}
            </li>
          ))}
        </ul>
      </details>
      <div className="mt-2 flex flex-wrap gap-2">
        {pageNumber > 1 && (
          <Button disabled={busy} variant="secondary" onClick={onFirstPage}>
            {t('Review from first page')}
          </Button>
        )}
        {review.nextCursor && (
          <Button disabled={busy} variant="secondary" onClick={onNextPage}>
            {t('Next page')}
          </Button>
        )}
      </div>
      <p className="mt-2 text-caption text-muted-foreground">
        {t('Page')} {pageNumber.toLocaleString()}
      </p>
      <p className="mt-2 text-caption text-muted-foreground">
        {t(
          'Eligible Markdown and text files up to 1 MB are shared. Agent instructions and generated Sync conflict and recovery copies are excluded. Review confidential content and use a dedicated project for public files.',
        )}
      </p>
      {scope >= 2 && scope <= 3 && (
        <>
          <p className="mt-2 text-caption text-muted-foreground">
            {t(
              'Eligible PNG, JPEG and WebP files up to 5 MB are shown as static images without source metadata such as EXIF or GPS. Visible sensitive information remains public.',
            )}
          </p>
          <p className="mt-2 text-caption text-muted-foreground">
            {t(
              'Media originals are listed by name, type, size and cloud version. To inspect their contents, open a current synced copy in Documents or connect the folder first. This review has not opened the media originals.',
            )}
          </p>
        </>
      )}
      {scope === 3 && (
        <p className="mt-2 text-caption text-muted-foreground">
          {t(
            'Eligible PDFs up to 10 MB are shown as a static preview of the first page only. Document metadata and embedded files are omitted. Check visible sensitive information and use permanent redaction before sharing.',
          )}
        </p>
      )}
      <p className="mt-3 text-body">{t(SHARE_CONSENT)}</p>
      {mode === 'replace' && (
        <p className="mt-1 text-caption text-muted-foreground">
          {t(
            'Replacing this link breaks all previous links. Content already copied by readers cannot be recalled.',
          )}
        </p>
      )}
      {scopeUnavailable && (
        <p role="status" className="mt-1 text-caption text-muted-foreground">
          {t('This sharing format scope is currently unavailable.')}
        </p>
      )}
      {review.includedCount === 0 && (
        <p role="status" className="mt-1 text-caption text-muted-foreground">
          {t('No eligible cloud files to share.')}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button disabled={busy} variant="secondary" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button disabled={confirmDisabled} onClick={onConfirm}>
          {t(mode === 'enable' ? 'Create link' : 'Confirm replacement')}
        </Button>
      </div>
    </SettingsRow>
  );
}
