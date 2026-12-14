import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { ExactSearchPort } from '@/features/retrieval/application/ports';
import type { SearchNavigationIntent } from '@/features/retrieval/domain/exact-search';
import type { PreparationCounts } from '@/features/retrieval/domain/search-notices';
import { FeatureError } from '@/shared/domain/feature-error';
import { exactSearchApi, indexDecisionApi } from '@/test/fakes/retrieval';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { SearchSurface } from './surface';

const FOLDER = '/project/research';
const noPreparation: PreparationCounts = { cancelled: 0, failed: 0, pending: 0 };

function renderSurface(exactApi: ExactSearchPort) {
  const QueryWrapper = queryWrapper(createTestQueryClient());
  const onNavigate = vi.fn(async (_intent: SearchNavigationIntent) => true);
  return {
    onNavigate,
    ...render(
      <QueryWrapper>
        <SearchSurface
          active
          decisionApi={indexDecisionApi()}
          delayMs={1}
          exactApi={exactApi}
          focusRevision={0}
          folderPath={FOLDER}
          indexWarning={null}
          onNavigate={onNavigate}
          preparation={noPreparation}
          readyCount={0}
        />
      </QueryWrapper>,
    ),
  };
}

const queryField = () => screen.getByRole('combobox', { name: 'Search current workspace' });

afterEach(cleanup);

describe('search surface', () => {
  it('renders keyword matches under the keyword results listbox', async () => {
    renderSurface(
      exactSearchApi({
        search: vi.fn(async () => ({
          files: [
            {
              id: 'file-1',
              matches: [{ line: 4, ranges: [{ end: 6, start: 0 }], text: 'answer one' }],
              source: { folderPath: FOLDER, path: 'notes.md' },
              totalMatches: 1,
            },
          ],
          totalMatches: 1,
          truncated: false,
        })),
      }),
    );
    const user = userEvent.setup();

    await user.type(queryField(), 'answer');
    expect(await screen.findByRole('option', { name: /answer one/u })).not.toBeNull();
    expect(screen.getByRole('listbox', { name: 'Keyword search results' })).not.toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('reads a refused search through its failure kind and retries it', async () => {
    const search = vi
      .fn<ExactSearchPort['search']>()
      .mockRejectedValueOnce(new FeatureError('ExactSearchError', 'scope-lost', 'raw detail'))
      .mockResolvedValue({
        files: [
          {
            id: 'file-1',
            matches: [{ line: 1, ranges: [{ end: 9, start: 0 }], text: 'recovered' }],
            source: { folderPath: FOLDER, path: 'notes.md' },
            totalMatches: 1,
          },
        ],
        totalMatches: 1,
        truncated: false,
      });
    renderSurface(exactSearchApi({ search }));
    const user = userEvent.setup();

    await user.click(queryField());
    await user.paste('answer');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('That project is no longer available in this window.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: /recovered/u })).not.toBeNull();
  });

  it('shows the empty keyword message when nothing matches', async () => {
    renderSurface(
      exactSearchApi({
        search: vi.fn(async () => ({ files: [], totalMatches: 0, truncated: false })),
      }),
    );

    await userEvent.setup().type(queryField(), 'answer');

    expect(await screen.findByText('No exact matches.')).not.toBeNull();
  });

  it('explains the query length limit instead of reporting StashBase unavailable', async () => {
    const search = vi.fn();
    renderSurface(exactSearchApi({ search }));
    const user = userEvent.setup();

    await user.click(queryField());
    await user.paste('x'.repeat(4097));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      'Search query is too long (maximum 4,096 characters). Shorten the text and try again.',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(search).not.toHaveBeenCalled();
  });
});
