/**
 * A CSV or TSV file, shown as a table or as its source text. The table reads
 * the saved file in pages; the source edits it as plain text through the same
 * versioned save and conflict handling every text document uses. Switching to
 * the table saves the source first, so the table shows what was typed.
 */
import { FileCode2, Sheet } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from 'zustand';

import { Button } from '@/components/ui/button';
import { TabsSubtle, TabsSubtleItem } from '@/components/ui/tabs-subtle';
import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import { DOCUMENT_SOURCE_MESSAGES } from '@/features/documents/application/failure-messages';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type {
  DelimitedTablePort,
  DocumentSourcePort,
} from '@/features/documents/application/ports';
import { isDocumentDirty } from '@/features/documents/domain/document';
import { documentEncodingLabel } from '@/features/documents/domain/document-format';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import {
  cellMatchesQuery,
  selectTableMatch,
  tableFindStepHandlers,
  counted,
  DELIMITER_NAMES,
  tableSelectionText,
  type DelimitedTablePage,
} from '@/features/documents/domain/table';
import { useDelimitedTable } from '@/features/documents/hooks/use-delimited-table';
import { RefreshFailedBanner } from '@/features/documents/ui/banner';
import { FilePlaceholder } from '@/features/documents/ui/file-placeholder';
import { DocumentHeaderActions, useDocumentHeaderSlot } from '@/features/documents/ui/header-slot';
import { PlainTextSource } from '@/features/documents/ui/source/plain-text-source';
import { documentStatusRenderer } from '@/features/documents/ui/source/status';
import type { DocumentViewerStatus } from '@/features/documents/ui/source/viewer';
import { DataGrid } from '@/features/documents/ui/table/data-grid';

import { tableUnavailableCopy } from './presentation';

const ORIGIN = { firstColumn: 0, firstRow: 0 };
const TABLE_FIND_SCAN_LIMIT = 2_000;

/** The source view loads text, so it reports text failures in their words. */
const sourceStatus = documentStatusRenderer<'unsupported-encoding' | 'missing' | 'too-large'>(
  'DocumentSourceError',
  DOCUMENT_SOURCE_MESSAGES,
);

export interface CsvDocumentProps {
  active: boolean;
  name: string;
  navigation: DocumentNavigationRuntime;
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  runtime: DocumentRuntime;
  sourceApi: DocumentSourcePort;
  status(status: DocumentViewerStatus): ReactNode;
  tableApi: DelimitedTablePort;
}

export function CsvDocument({
  active,
  name,
  navigation,
  onAskAgent,
  runtime,
  sourceApi,
  status,
  tableApi,
}: CsvDocumentProps) {
  const { hosted: hostedHeader } = useDocumentHeaderSlot();
  const mode = useStore(runtime.store, (state) => state.tableMode);
  const dirty = useStore(runtime.store, (state) => !!state.editor && isDocumentDirty(state.editor));
  const conflict = useStore(runtime.store, (state) => state.editor?.save.kind === 'conflict');
  const table = useDelimitedTable(tableApi, runtime, active && mode === 'table');
  const { head } = table;
  const [focusCell, setFocusCell] = useState<{ column: number; nonce: number; row: number } | null>(
    null,
  );
  const findOwnerRef = useRef(Symbol('csv-table-find'));
  const matchesRef = useRef<Array<{ column: number; row: number }>>([]);
  const indexRef = useRef(-1);
  const nonceRef = useRef(0);

  const tablePage = head.data?.kind === 'table' ? head.data : null;
  const shown = tablePage ? (tablePage.editable ? mode : 'table') : mode;
  const readRows = table.readRows;

  useEffect(() => {
    if (!active || !tablePage || shown !== 'table') return;
    const owner = findOwnerRef.current;
    const controller = new AbortController();

    const focusMatch = (index: number) => {
      const result = selectTableMatch(matchesRef.current, index, (target) => {
        nonceRef.current += 1;
        setFocusCell({ column: target.column, nonce: nonceRef.current, row: target.row });
      });
      indexRef.current = result.nextIndex;
      return { current: result.current, total: result.total };
    };

    const scanRows = async (
      query: string,
      options: { caseSensitive: boolean; wholeWord: boolean },
      startRow: number,
      endRow: number,
    ) => {
      const rows = await readRows(startRow, endRow, controller.signal);
      const found: Array<{ column: number; row: number }> = [];
      for (let offset = 0; offset < rows.length; offset += 1) {
        const cells = rows[offset];
        if (!cells) continue;
        for (let column = 0; column < cells.length; column += 1) {
          if (cellMatchesQuery(cells[column] ?? '', query, options)) {
            found.push({ column, row: startRow + offset });
          }
        }
      }
      return found;
    };

    const release = navigation.claimFind(runtime.scope.id, owner, {
      ...tableFindStepHandlers(indexRef, focusMatch, () => {
        matchesRef.current = [];
        setFocusCell(null);
      }),
      async locateTarget(target) {
        if (tablePage.rowCount === 0) return { current: 0, total: 0 };
        const hintedRow =
          target.line !== undefined
            ? Math.max(0, Math.min(target.line - 1, tablePage.rowCount - 1))
            : null;
        if (hintedRow !== null) {
          const onRow = await scanRows(target.query, target, hintedRow, hintedRow);
          if (onRow.length > 0) {
            matchesRef.current = onRow;
            return focusMatch(0);
          }
        }
        const scanEnd = Math.min(tablePage.rowCount - 1, TABLE_FIND_SCAN_LIMIT - 1);
        const found = await scanRows(target.query, target, 0, scanEnd);
        matchesRef.current = found;
        if (found.length === 0) return { current: 0, total: 0 };
        return focusMatch(Math.min(Math.max(0, target.occurrenceIndex), found.length - 1));
      },
      async setQuery(query, options) {
        if (tablePage.rowCount === 0) return { current: 0, total: 0 };
        const scanEnd = Math.min(tablePage.rowCount - 1, TABLE_FIND_SCAN_LIMIT - 1);
        matchesRef.current = await scanRows(query, options, 0, scanEnd);
        indexRef.current = -1;
        return focusMatch(0);
      },
    });
    return () => {
      controller.abort();
      release();
    };
  }, [active, navigation, readRows, runtime.scope.id, shown, tablePage]);

  if (head.isPending) return <>{status({ name })}</>;
  if (!head.data) {
    return <>{status({ error: head.error, name, retry: () => void head.refetch() })}</>;
  }
  const page = head.data;
  if (page.kind !== 'table') {
    return (
      <FilePlaceholder role="status" {...tableUnavailableCopy(page)}>
        <p className="mt-3 font-mono text-caption break-all text-muted-foreground">{page.name}</p>
        {page.kind === 'unsupported-encoding' && page.canOpenWindows1252 && (
          <Button
            className="mt-4"
            onClick={table.openWindows1252}
            size="compact"
            type="button"
            variant="secondary"
          >
            Open as Windows-1252 (read-only)
          </Button>
        )}
      </FilePlaceholder>
    );
  }

  const choose = (next: 'source' | 'table') => {
    if (next === 'table') void runtime.save(sourceApi);
    runtime.setTableMode(next);
  };

  const encodingLabel = page.encoding
    ? ` · ${documentEncodingLabel(page.encoding)} · Read-only`
    : page.editable
      ? ''
      : ' · Too large to edit as text';
  const delimiterLabel = `${DELIMITER_NAMES[page.delimiter]}${encodingLabel}`;
  const viewSwitch = (
    <TabsSubtle
      aria-label="CSV view"
      iconOnly
      onSelect={(index) => choose(index === 0 ? 'table' : 'source')}
      selectedIndex={shown === 'table' ? 0 : 1}
      size="compact"
      track
    >
      <TabsSubtleItem icon={Sheet} label="Table" title="Table" />
      <TabsSubtleItem disabled={!page.editable} icon={FileCode2} label="Source" title="Source" />
    </TabsSubtle>
  );

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col bg-surface-2${hostedHeader ? ' border-t border-border' : ''}`}
      data-table-mode={shown}
    >
      <DocumentHeaderActions
        fallback={
          <div className="flex h-10 shrink-0 items-center gap-3 border-b border-border pr-[5px] pl-4">
            <p className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
              {delimiterLabel}
            </p>
            {viewSwitch}
          </div>
        }
      >
        <p
          className="max-w-[16rem] truncate text-caption text-muted-foreground"
          title={delimiterLabel}
        >
          {delimiterLabel}
        </p>
        {viewSwitch}
      </DocumentHeaderActions>
      {head.isError && <RefreshFailedBanner onRetry={() => void head.refetch()} />}
      {shown === 'table' ? (
        <DataGrid
          columnCount={page.columnCount}
          describe={(range, rows) =>
            tableSelectionText({ header: table.row(0), origin: ORIGIN, range, rows })
          }
          focusCell={focusCell}
          header
          label={name}
          onAskAgent={
            onAskAgent && ((text) => onAskAgent({ markdown: text, source: runtime.scope.source }))
          }
          onVisibleRows={table.onVisibleRows}
          origin={ORIGIN}
          readRows={table.readRows}
          row={table.row}
          rowCount={page.rowCount}
          sample={page.rows}
          status={tableStatus(page, dirty, conflict)}
        />
      ) : (
        <PlainTextSource
          active={active}
          name={name}
          navigation={navigation}
          runtime={runtime}
          sourceApi={sourceApi}
          status={sourceStatus}
        />
      )}
    </div>
  );
}

function tableStatus(
  page: Extract<DelimitedTablePage, { kind: 'table' }>,
  dirty: boolean,
  conflict: boolean,
): string {
  const parts = [`${counted(page.rowCount, 'row')} × ${counted(page.totalColumns, 'column')}`];
  if (page.totalColumns > page.columnCount) {
    parts.push(`Showing the first ${counted(page.columnCount, 'column')}`);
  }
  // The table reads the file; an edit still saving shows once it lands, and
  // one that met a newer file waits in Source for the reader's decision.
  if (conflict) parts.push('Your edits conflict with the file; open Source to compare');
  else if (dirty) parts.push('Showing the last saved version');
  return parts.join(' · ');
}
