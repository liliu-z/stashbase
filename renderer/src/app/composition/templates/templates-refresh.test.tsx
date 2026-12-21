import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import type { TemplateEntry, TemplatesIndex, TemplatesPort } from '@/features/templates/public';

import { useTemplatesShop } from './use-templates-shop';

afterEach(cleanup);

function Shop({ port, onUse }: { port: TemplatesPort; onUse: (entry: TemplateEntry) => void }) {
  const shop = useTemplatesShop(port, onUse, false, null);
  return (
    <>
      {shop.band}
      <button onClick={shop.browse}>Browse Templates</button>
      {shop.surfaces}
    </>
  );
}

it('uses the refreshed module for an already-open detail and create action', async () => {
  let publish!: (entries: readonly TemplateEntry[]) => void;
  const response = new Promise<TemplatesIndex>((resolve) => {
    publish = (modules) => resolve({ modules });
  });
  const onUse = vi.fn();
  render(
    <Providers>
      <Shop port={{ loadIndex: () => response }} onUse={onUse} />
    </Providers>,
  );
  fireEvent.click(screen.getByRole('button', { name: /LinkedIn Ghostwriter/ }));
  const updated: TemplateEntry = {
    about: null,
    author: null,
    authorUrl: null,
    category: 'writing',
    description: 'Updated description',
    dir: 'linkedin-ghostwriter',
    id: 'linkedin-ghostwriter',
    name: 'Updated LinkedIn Module',
    screenshot: null,
    sourceUrl: null,
  };
  await act(async () => publish([updated]));
  const detail = screen.getByRole('dialog', { name: 'Templates' });
  await waitFor(() =>
    expect(within(detail).getByRole('heading', { name: 'Updated LinkedIn Module' })).toBeTruthy(),
  );
  fireEvent.click(within(detail).getByRole('button', { name: 'Use in new project' }));
  expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ id: updated.id, dir: updated.dir }));
});

it('retries an unavailable catalog when the shop is reopened', async () => {
  const loadIndex = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ modules: [] });
  render(
    <Providers>
      <Shop port={{ loadIndex }} onUse={vi.fn()} />
    </Providers>,
  );
  await screen.findByText(/The latest templates are unavailable/);
  fireEvent.click(screen.getByRole('button', { name: 'Browse Templates' }));
  await waitFor(() => expect(loadIndex).toHaveBeenCalledTimes(2));
});

it('removes the action when publication withdraws the selected module', async () => {
  let publish!: (entries: readonly TemplateEntry[]) => void;
  const response = new Promise<TemplatesIndex>((resolve) => {
    publish = (modules) => resolve({ modules });
  });
  render(
    <Providers>
      <Shop port={{ loadIndex: () => response }} onUse={vi.fn()} />
    </Providers>,
  );
  fireEvent.click(screen.getByRole('button', { name: /LinkedIn Ghostwriter/ }));
  await act(async () => publish([]));
  await screen.findByText(/This template is no longer available/);
  expect(screen.queryByRole('button', { name: 'Use in new project' })).toBeNull();
});
