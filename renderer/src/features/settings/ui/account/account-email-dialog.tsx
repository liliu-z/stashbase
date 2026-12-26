/** Shared modal chrome for sign-in and mailbox verification. */
import { useEffect, useRef, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureNotice } from '@/shared/ui/failure-notice';

interface EmailAccessFieldsState {
  readonly busy: boolean;
  readonly sent: boolean;
  readonly otp: string;
  readonly remaining: number;
  setOtp(value: string): void;
  send(): void;
}

function AccountEmailFields({
  email,
  onEmailChange,
  access,
}: {
  email: string;
  onEmailChange?: ((email: string) => void) | undefined;
  access: EmailAccessFieldsState;
}) {
  return (
    <>
      <InputGroup className="w-full">
        <InputField
          key="email"
          label="Email"
          resting="outline"
          placeholder="you@example.com"
          type="email"
          autoComplete="email"
          maxLength={320}
          required
          readOnly={!onEmailChange}
          disabled={access.busy}
          value={email}
          onChange={onEmailChange ?? (() => undefined)}
        />
        {access.sent && (
          <InputField
            label="Six-digit code"
            resting="outline"
            placeholder="000000"
            autoComplete="one-time-code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            value={access.otp}
            onChange={access.setOtp}
            disabled={access.busy}
            action={
              <Button
                size="compact"
                variant="tertiary"
                disabled={access.busy || access.remaining > 0}
                onClick={access.send}
              >
                {access.remaining > 0 ? `Resend in ${access.remaining}s` : 'Resend code'}
              </Button>
            }
          />
        )}
      </InputGroup>
      {access.sent && (
        <p className="text-caption text-muted-foreground" role="status">
          Check your inbox. The code expires in five minutes.
        </p>
      )}
    </>
  );
}

export function AccountEmailDialog({
  title,
  description,
  email,
  onEmailChange,
  access,
  submitLabel,
  onClose,
  choice,
  alternative,
  waiting,
  unavailable = false,
}: {
  title: string;
  description?: string | undefined;
  email: string;
  onEmailChange?: ((value: string) => void) | undefined;
  access: EmailAccessFieldsState & {
    verify(): void;
    failure: FailureView | null;
  };
  submitLabel: string;
  onClose(): void;
  /** Optional provider-choice step shown before the email form is expanded. */
  choice?: ReactNode;
  alternative?: ReactNode;
  waiting?: ReactNode;
  unavailable?: boolean;
}) {
  const form = useRef<HTMLFormElement>(null);
  const editableEmail = Boolean(onEmailChange);
  useEffect(() => {
    if (!access.busy && !waiting && !choice)
      form.current
        ?.querySelector<HTMLElement>(
          access.sent
            ? 'input[autocomplete="one-time-code"]'
            : editableEmail
              ? 'input'
              : 'button[type="submit"]',
        )
        ?.focus();
  }, [access.sent, access.busy, choice, waiting, editableEmail]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-[360px] px-8" initialFocus={choice ? 'panel' : 'first'}>
        <DialogHeader className="text-center">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="flex flex-col gap-4 text-caption">
          {!waiting &&
            (choice ?? (
              <>
                <form
                  ref={form}
                  className="flex flex-col gap-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!access.busy && !unavailable && (access.sent || access.remaining === 0)) {
                      if (access.sent) access.verify();
                      else access.send();
                    }
                  }}
                >
                  <AccountEmailFields email={email} onEmailChange={onEmailChange} access={access} />
                  <Button
                    className="w-full"
                    type="submit"
                    loading={access.busy}
                    disabled={access.busy || unavailable || (!access.sent && access.remaining > 0)}
                  >
                    {access.sent
                      ? submitLabel
                      : access.remaining > 0
                        ? `Send code in ${access.remaining}s`
                        : 'Send email code'}
                  </Button>
                </form>
                {alternative}
              </>
            ))}
          {waiting}
          {access.failure && <FailureNotice failure={access.failure} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
