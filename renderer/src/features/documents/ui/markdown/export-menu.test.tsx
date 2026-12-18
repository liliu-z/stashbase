import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { DocumentExportMenu } from './export-menu';

const RECEIPT = '33333333-3333-4333-8333-333333333333';

afterEach(cleanup);

describe('Markdown export menu', () => {
  it('offers DOCX and PDF and reports the completed native result', async () => {
    const user = userEvent.setup();
    const onResult = vi.fn();
    const onExport = vi.fn(async (format: 'docx' | 'pdf') => ({
      status: 'success' as const,
      name: `proposal.${format}`,
      receiptId: RECEIPT,
      warnings: [],
    }));
    render(<DocumentExportMenu onExport={onExport} onResult={onResult} />);

    await user.click(screen.getByRole('button', { name: 'Export document' }));
    await user.click(screen.getByRole('menuitem', { name: 'Word document (.docx)' }));

    expect(onExport).toHaveBeenCalledWith('docx', expect.any(AbortSignal));
    expect(onResult).toHaveBeenNthCalledWith(1, null);
    expect(onResult).toHaveBeenNthCalledWith(2, {
      status: 'success',
      name: 'proposal.docx',
      receiptId: RECEIPT,
      warnings: [],
    });
  });

  it('keeps native cancellation silent', async () => {
    const user = userEvent.setup();
    const onResult = vi.fn();
    render(
      <DocumentExportMenu onExport={async () => ({ status: 'cancelled' })} onResult={onResult} />,
    );

    await user.click(screen.getByRole('button', { name: 'Export document' }));
    await user.click(screen.getByRole('menuitem', { name: 'PDF document (.pdf)' }));

    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(null);
  });
});
