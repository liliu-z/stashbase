import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { SignInPageLink, SignInTerminalFallback } from './sign-in-page-link';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
});

function stubClipboard(writeText: ReturnType<typeof vi.fn>) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

describe('SignInPageLink', () => {
  it('opens the sign-in page and copies the link to the clipboard', async () => {
    const onOpen = vi.fn();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);
    const url = 'https://claude.ai/oauth/authorize?code=true&state=1';

    render(<SignInPageLink onOpen={onOpen} url={url} />);

    expect(screen.getByText(/Didn't open\?/)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }));
    expect(onOpen).toHaveBeenCalledWith(url);

    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(url);
    expect(screen.getByRole('button', { name: 'Copied' })).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    expect(screen.getByRole('button', { name: 'Copy link' })).not.toBeNull();
  });

  it('keeps the Copy link label when the clipboard refuses the write', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    stubClipboard(writeText);

    render(<SignInPageLink onOpen={vi.fn()} url="https://claude.ai/oauth/authorize" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Copy link' })).not.toBeNull();
  });
});

describe('SignInTerminalFallback', () => {
  it('stays hidden during the grace period, then reveals and copies the CLI command', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    render(<SignInTerminalFallback command="claude auth login" />);

    expect(screen.queryByText('claude auth login')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(44_999);
    });
    expect(screen.queryByText('claude auth login')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByText('claude auth login')).not.toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('claude auth login');
    expect(screen.getByRole('button', { name: 'Copied' })).not.toBeNull();
  });
});
