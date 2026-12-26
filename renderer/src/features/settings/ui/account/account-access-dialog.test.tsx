import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { useAccountView } from '@/features/settings/hooks/account-context';
import type { SignInPromptObserver } from '@/features/settings/hooks/use-account';
import { AccountProvider } from '@/features/settings/ui/account/account-provider';
import { accountPort, SIGNED_OUT_ACCOUNT } from '@/test/fakes/settings';
import { queryWrapper, withQueryClient } from '@/test/query';

afterEach(cleanup);
function Entry() {
  const account = useAccountView();
  return (
    <>
      <button onClick={() => account.signIn('sidebar')}>Open sign-in</button>
      <span>{account.account?.signedIn ? 'Account signed in' : 'Account signed out'}</span>
    </>
  );
}
function mount(port = accountPort(), onSignInPrompt?: SignInPromptObserver) {
  const open = vi.fn(async () => true);
  const view = withQueryClient(
    <AccountProvider
      port={port}
      openExternal={open}
      {...(onSignInPrompt ? { onSignInPrompt } : {})}
    >
      <Entry />
    </AccountProvider>,
  );
  return { ...view, open, port, user: userEvent.setup() };
}
it('completes email login inside the application and updates account state without opening a browser', async () => {
  const { user, port, open } = mount();
  await user.click(screen.getByText('Open sign-in'));
  await user.click(await screen.findByRole('button', { name: 'Continue with Email' }));
  await user.type(await screen.findByRole('textbox', { name: 'Email' }), 'ada@example.com');
  await user.click(screen.getByRole('button', { name: 'Send email code' }));
  const code = await screen.findByRole('textbox', { name: 'Six-digit code' });
  await waitFor(() => expect(document.activeElement).toBe(code));
  expect(screen.getByRole('dialog', { name: 'Sign in to StashBase' })).not.toBeNull();
  expect(screen.getByDisplayValue('ada@example.com')).not.toBeNull();
  expect(screen.getByRole('textbox', { name: 'Email' }).hasAttribute('readonly')).toBe(false);
  expect(screen.getByRole('button', { name: 'Continue with Google' })).not.toBeNull();
  await user.type(code, '123456');
  expect(screen.getByRole('button', { name: 'Resend in 60s' }).hasAttribute('disabled')).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Account signed in');
  expect(port.sendEmail).toHaveBeenCalledWith(
    'ada@example.com',
    expect.any(AbortSignal),
    'sidebar',
  );
  expect(port.verifyEmail).toHaveBeenCalledWith('email-flow', '123456', expect.any(AbortSignal));
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('cancels the host flow when the dialog closes and permits correcting the email', async () => {
  const { user, port } = mount();
  await user.click(screen.getByText('Open sign-in'));
  await user.click(await screen.findByRole('button', { name: 'Continue with Email' }));
  await user.type(await screen.findByRole('textbox', { name: 'Email' }), 'wrong@example.com');
  await user.click(screen.getByRole('button', { name: 'Send email code' }));
  await user.type(await screen.findByRole('textbox', { name: 'Six-digit code' }), '123');
  expect(screen.queryByRole('button', { name: 'Change email' })).toBeNull();
  const email = screen.getByRole('textbox', { name: 'Email' });
  await user.clear(email);
  await user.type(email, 'correct@example.com');
  expect(port.cancelEmail).toHaveBeenCalledWith('email-flow');
  expect(email.hasAttribute('disabled')).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(email));
  expect(screen.getByDisplayValue('correct@example.com')).not.toBeNull();
  expect(screen.getByRole('button', { name: /^Send code in/ }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Six-digit code' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Continue with Google' })).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(port.verifyEmail).not.toHaveBeenCalled();
});
it('offers Google first with Email expandable and keeps the Google sign-in wait in the dialog', async () => {
  const { user, open, port } = mount();
  await user.click(screen.getByText('Open sign-in'));
  const dialog = within(await screen.findByRole('dialog', { name: 'Sign in to StashBase' }));
  expect(dialog.getByText('Get free Agent credits every month.')).not.toBeNull();
  expect(dialog.queryByRole('textbox', { name: 'Email' })).toBeNull();
  expect(dialog.queryByRole('button', { name: 'Continue without signing in' })).toBeNull();
  await user.click(dialog.getByRole('button', { name: 'Continue with Google' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith('https://accounts.example/sign-in'));
  expect(port.startSignIn).toHaveBeenCalledWith(expect.any(AbortSignal), 'sidebar');
  expect(dialog.getByRole('status').textContent).toBe('Complete sign-in in your browser');
  expect(dialog.getByRole('button', { name: 'Open in browser' })).not.toBeNull();
  await user.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(await dialog.findByRole('button', { name: 'Continue with Email' })).not.toBeNull();
  expect(dialog.queryByRole('button', { name: 'Cancel' })).toBeNull();
});
it('opens the email fallback when Google sign-in cannot exchange its code', async () => {
  const port = accountPort(SIGNED_OUT_ACCOUNT, {
    signInStatus: vi.fn(async () => ({
      state: 'error' as const,
      error: 'The sign-in request timed out.',
    })),
  });
  const { user } = mount(port);
  await user.click(screen.getByText('Open sign-in'));
  await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));
  const email = await screen.findByRole('textbox', { name: 'Email' });
  await user.type(email, 'ada@example.com');
  await user.click(screen.getByRole('button', { name: 'Send email code' }));
  expect(port.sendEmail).toHaveBeenCalledWith(
    'ada@example.com',
    expect.any(AbortSignal),
    'sidebar',
  );
});
it('shows the cold-launch modal with a subtle skip action and dismisses it for the rest of the run', async () => {
  const observed = vi.fn();
  const port = accountPort({ ...SIGNED_OUT_ACCOUNT, signInPrompt: true });
  const { user } = mount(port, observed);
  const dialog = within(await screen.findByRole('dialog', { name: 'Welcome to StashBase' }));
  expect(dialog.getByText('Sign in to get free Agent credits every month.')).not.toBeNull();
  expect(observed).toHaveBeenCalledWith('launch', 'shown');
  await user.click(dialog.getByRole('button', { name: 'Continue without signing in' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(port.dismissSignInPrompt).toHaveBeenCalledOnce();
  expect(observed).toHaveBeenCalledWith('launch', 'skipped');
});
it('defers the cold-launch modal until launchPromptEnabled becomes true and re-reads account state', async () => {
  const observed = vi.fn();
  let projectOpen = false;
  const port = accountPort(SIGNED_OUT_ACCOUNT, {
    load: vi.fn(async () => ({ ...SIGNED_OUT_ACCOUNT, signInPrompt: projectOpen })),
  });
  const open = vi.fn(async () => true);
  const view = withQueryClient(
    <AccountProvider
      launchPromptEnabled={false}
      onSignInPrompt={observed}
      openExternal={open}
      port={port}
    >
      <Entry />
    </AccountProvider>,
  );

  await waitFor(() => expect(port.load).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(observed).not.toHaveBeenCalled();

  projectOpen = true;
  const Wrapper = queryWrapper(view.client);
  view.rerender(
    <Wrapper>
      <AccountProvider
        launchPromptEnabled
        onSignInPrompt={observed}
        openExternal={open}
        port={port}
      >
        <Entry />
      </AccountProvider>
    </Wrapper>,
  );

  const dialog = within(await screen.findByRole('dialog', { name: 'Welcome to StashBase' }));
  expect(dialog.getByRole('button', { name: 'Continue without signing in' })).not.toBeNull();
  expect(port.load).toHaveBeenCalledTimes(2);
  expect(observed).toHaveBeenCalledWith('launch', 'shown');
});
