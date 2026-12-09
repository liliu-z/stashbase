import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { AgentRuntimeError, type AccountPort } from '@/features/settings/application/ports';
import { useAccountView } from '@/features/settings/hooks/account-context';
import { AccountProvider } from '@/features/settings/ui/account/account-provider';
import {
  accountPort,
  agentRuntimePort,
  IDLE_ALLOWANCE,
  SIGNED_IN_ACCOUNT,
  SIGNED_OUT_ACCOUNT,
} from '@/test/fakes/settings';
import { withQueryClient } from '@/test/query';

import { TitlebarAccountControls } from './titlebar-account-controls';

afterEach(cleanup);

function AccessProbe() {
  const { accessOpen } = useAccountView();
  return <span data-testid="access-open">{String(accessOpen)}</span>;
}

function renderControls({
  account = accountPort(),
  onOpenAccount = vi.fn(),
  onOpenSettings = vi.fn(),
}: {
  account?: AccountPort;
  onOpenAccount?: () => void;
  onOpenSettings?: () => void;
} = {}) {
  const runtime = agentRuntimePort({
    getAllowance: vi.fn(async () => IDLE_ALLOWANCE),
  });
  withQueryClient(
    <AccountProvider openExternal={vi.fn()} port={account}>
      <AccessProbe />
      <TitlebarAccountControls
        agentRuntimeApi={runtime}
        onOpenAccount={onOpenAccount}
        onOpenSettings={onOpenSettings}
      />
    </AccountProvider>,
  );
  return { onOpenAccount, onOpenSettings };
}

describe('TitlebarAccountControls', () => {
  it('offers Settings and Sign in on Welcome when signed out', async () => {
    const { onOpenSettings } = renderControls({
      account: accountPort(SIGNED_OUT_ACCOUNT),
    });

    const user = userEvent.setup();
    const settingsButton = screen.getByRole('button', { name: 'Settings' });
    expect(settingsButton.textContent).toBe('');
    await user.click(settingsButton);
    expect(onOpenSettings).toHaveBeenCalledOnce();

    expect(screen.getByTestId('access-open').textContent).toBe('false');
    const signInButton = await screen.findByRole('button', { name: 'Sign in' });
    await waitFor(() => expect((signInButton as HTMLButtonElement).disabled).toBe(false));
    await user.click(signInButton);
    expect(screen.getByTestId('access-open').textContent).toBe('true');
  });

  it('offers Retry when loading the account fails', async () => {
    const load = vi
      .fn<AccountPort['load']>()
      .mockRejectedValueOnce(new AgentRuntimeError('unavailable', 'Account unreachable'))
      .mockResolvedValueOnce(SIGNED_OUT_ACCOUNT);
    renderControls({ account: accountPort(SIGNED_OUT_ACCOUNT, { load }) });

    const retry = await screen.findByRole('button', { name: 'Retry' });
    const user = userEvent.setup();
    await user.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).not.toBeNull());
  });

  it('opens the shared account menu when signed in and routes actions', async () => {
    const signOut = vi.fn(async () => SIGNED_OUT_ACCOUNT);
    const { onOpenAccount, onOpenSettings } = renderControls({
      account: accountPort(SIGNED_IN_ACCOUNT, { signOut }),
    });

    const user = userEvent.setup();
    const accountTrigger = await screen.findByRole('button', {
      name: `Account: ${SIGNED_IN_ACCOUNT.displayName}`,
    });
    await user.click(accountTrigger);

    expect(await screen.findByText(SIGNED_IN_ACCOUNT.email ?? '')).not.toBeNull();
    await user.click(screen.getByRole('menuitem', { name: 'Plans and billing' }));
    expect(onOpenAccount).toHaveBeenCalledOnce();

    await user.click(accountTrigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await user.click(accountTrigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(signOut).toHaveBeenCalledOnce();
  });

  it('keeps Sign in clickable while a browser sign-in is waiting so the dialog can reopen', async () => {
    const startSignIn = vi.fn(async () => ({
      flowId: 'flow-1',
      url: 'https://accounts.example/sign-in',
    }));
    renderControls({
      account: accountPort(SIGNED_OUT_ACCOUNT, { startSignIn }),
    });

    const user = userEvent.setup();
    const signInButton = await screen.findByRole('button', { name: 'Sign in' });
    await waitFor(() => expect((signInButton as HTMLButtonElement).disabled).toBe(false));
    await user.click(signInButton);
    await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));
    await waitFor(() => expect(startSignIn).toHaveBeenCalledOnce());

    // Closing the dialog while the browser wait continues leaves the button
    // live and labelled "Sign in" so the reader can return to it.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByTestId('access-open').textContent).toBe('false'));
    const waitingButton = screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement;
    expect(waitingButton.disabled).toBe(false);
    await user.click(waitingButton);
    expect(screen.getByTestId('access-open').textContent).toBe('true');
  });
});
