/**
 * Project prompt shortcuts: quiet suggestions beneath the empty-chat greeting
 * and a compact composer menu for inserting, adding, editing, and deleting
 * reusable prompts.
 *
 * Both surfaces share one project-scoped query. The edit dialog snapshots the
 * file version when opened so background refreshes never silently rebase an
 * unsaved edit onto another writer's changes.
 */

import { Popover } from '@base-ui/react/popover';
import { Bookmark, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Elevated } from '@/components/ui/elevated';
import { InputField, InputGroup } from '@/components/ui/input-group';
import { Tooltip } from '@/components/ui/tooltip';
import { ShortcutsError, type ShortcutsPort } from '@/features/agent/application/ports';
import {
  emptyChatShortcutItems,
  SHORTCUT_LIMITS,
  type Shortcut,
  type ShortcutDraft,
} from '@/features/agent/domain/prompt-shortcuts';
import { usePromptShortcuts } from '@/features/agent/hooks/use-prompt-shortcuts';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureLine } from '@/shared/ui/failure-notice';
import { TextareaField } from '@/shared/ui/textarea-field';

interface Props {
  port: ShortcutsPort;
  folder: string;
  generation: number;
  disabled: boolean;
  insert(text: string): void;
}

const INITIAL_VISIBLE_SHORTCUTS = 6;

/** Centered suggestion pills beneath the empty-chat greeting. Keeps short
 *  labels light and balanced above the composer across narrow and wide panes. */
export function ShortcutGrid({ port, folder, generation, disabled, insert }: Props) {
  const shape = useShape();
  const scopeKey = `${folder}\0${generation}`;
  const [expandedScope, setExpandedScope] = useState<string | null>(null);
  const { query, dismissSuggestion } = usePromptShortcuts(port, folder, generation, true);
  const items = emptyChatShortcutItems(query.data);
  if (query.error || !items.length) return null;
  const overflow = items.length - INITIAL_VISIBLE_SHORTCUTS;
  const collapsible = overflow >= 2;
  const expanded = expandedScope === scopeKey;
  const visibleItems =
    collapsible && !expanded ? items.slice(0, INITIAL_VISIBLE_SHORTCUTS) : items;
  return (
    <div className="mx-auto mt-2 flex w-full max-w-[36rem] [flex-wrap:balance] flex-wrap justify-center gap-2">
      {visibleItems.map((item) =>
        item.dismissible ? (
          <div
            key={item.id}
            className={cn(
              shape.item,
              'inline-flex max-w-full min-w-0 items-center border border-border transition-colors duration-fast hover:bg-hover',
              disabled && 'opacity-50',
            )}
          >
            <button
              type="button"
              disabled={disabled}
              className={focusRing(
                cn(
                  shape.item,
                  'min-w-0 py-1.5 pr-1.5 pl-3.5 text-left text-caption wrap-anywhere text-foreground/85 transition-colors duration-fast outline-none hover:text-foreground enabled:cursor-pointer',
                ),
              )}
              onClick={() => insert(item.prompt)}
            >
              {item.label}
            </button>
            <button
              type="button"
              aria-label={`Dismiss ${item.label}`}
              title="Dismiss"
              disabled={disabled}
              className={focusRing(
                cn(
                  shape.item,
                  'mr-1.5 inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground/75 transition-colors duration-fast outline-none hover:bg-hover hover:text-foreground enabled:cursor-pointer',
                ),
              )}
              onClick={() => void dismissSuggestion(item.id)}
            >
              <X className="size-3" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            key={item.id}
            disabled={disabled}
            className={focusRing(
              cn(
                shape.item,
                'max-w-full min-w-0 border border-border px-3.5 py-1.5 text-left text-caption wrap-anywhere text-foreground/85 transition-colors duration-fast outline-none hover:bg-hover hover:text-foreground enabled:cursor-pointer disabled:opacity-50',
              ),
            )}
            onClick={() => insert(item.prompt)}
          >
            {item.label}
          </button>
        ),
      )}
      {collapsible && (
        <button
          type="button"
          disabled={disabled}
          aria-expanded={expanded}
          className={focusRing(
            cn(
              shape.item,
              'max-w-full min-w-0 border border-dashed border-border px-3 py-1.5 text-caption text-muted-foreground transition-colors duration-fast outline-none hover:border-foreground/25 hover:bg-hover hover:text-foreground enabled:cursor-pointer disabled:opacity-50',
            ),
          )}
          onClick={() => setExpandedScope(expanded ? null : scopeKey)}
        >
          {expanded ? 'Show less' : `+${overflow} more`}
        </button>
      )}
    </div>
  );
}

interface Edit {
  item?: Shortcut | undefined;
  version: string | null;
}

export function ShortcutButton({ port, folder, generation, disabled, insert }: Props) {
  const shape = useShape();
  const [open, setOpen] = useState(false);
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    if (disabled) setOpen(false);
  }
  const menuOpen = open && !disabled;
  const [edit, setEdit] = useState<Edit | null>(null);
  const inserting = useRef(false);
  const { query, change } = usePromptShortcuts(port, folder, generation, menuOpen);
  const data = query.data;
  const loadFailure = query.error ? 'Could not load shortcuts.' : null;
  const fileProblem = loadFailure ? null : (data?.problem ?? null);
  const atLimit = (data?.shortcuts.length ?? 0) >= SHORTCUT_LIMITS.shortcuts;

  function start(item?: Shortcut) {
    if (!data) return;
    setEdit({ item, version: data.version });
    setOpen(false);
  }

  return (
    <>
      <Popover.Root
        open={menuOpen}
        onOpenChange={(next) => {
          inserting.current = false;
          setOpen(next);
        }}
      >
        <Tooltip content="Shortcuts" side="top">
          <Popover.Trigger
            disabled={disabled}
            render={
              <Button
                active={menuOpen}
                aria-label="Shortcuts"
                size="icon-compact"
                variant="ghost"
              />
            }
          >
            <Bookmark />
          </Popover.Trigger>
        </Tooltip>
        <Popover.Portal>
          <Popover.Positioner side="top" align="start" sideOffset={6} className="z-50 outline-none">
            <Popover.Popup
              aria-label="Shortcuts"
              finalFocus={() => !inserting.current}
              className={cn(
                shape.card,
                'max-h-[min(24rem,var(--available-height))] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain p-2.5 text-body outline-none',
              )}
              render={<Elevated offset={2} shadowLevel={3} />}
              onKeyDown={(event) => {
                if (
                  event.key !== 'ArrowUp' &&
                  event.key !== 'ArrowDown' &&
                  event.key !== 'Home' &&
                  event.key !== 'End'
                ) {
                  return;
                }
                const rows = Array.from(
                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    '[data-row]:not([disabled])',
                  ),
                );
                if (!rows.length) return;
                event.preventDefault();
                if (event.key === 'Home') {
                  rows[0]?.focus();
                  return;
                }
                if (event.key === 'End') {
                  rows[rows.length - 1]?.focus();
                  return;
                }
                const targetRow =
                  event.target instanceof Element
                    ? event.target.closest('[data-shortcut-row]')?.querySelector('[data-row]')
                    : null;
                const current = rows.findIndex(
                  (row) => row === event.target || (targetRow !== null && row === targetRow),
                );
                const next =
                  event.key === 'ArrowDown' ? current + 1 : current < 0 ? -1 : current - 1;
                rows[(next + rows.length) % rows.length]?.focus();
              }}
            >
              {loadFailure ? (
                <FailureLine className="m-0 px-2.5 py-2" tone="capability">
                  {loadFailure}
                </FailureLine>
              ) : fileProblem ? (
                <FailureLine className="m-0 px-2.5 py-2" tone="input">
                  {fileProblem}
                </FailureLine>
              ) : !data ? (
                <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground" role="status">
                  Loading shortcuts…
                </p>
              ) : (
                <>
                  {data.shortcuts.length === 0 ? (
                    <p className="m-0 px-2.5 py-2 text-caption text-muted-foreground">
                      No shortcuts in this project yet.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {data.shortcuts.map((item, index) => (
                        <div
                          key={item.id}
                          data-shortcut-row
                          className={cn(
                            shape.bg,
                            'group flex items-center gap-1 pr-1 transition-colors duration-fast hover:bg-hover',
                          )}
                        >
                          <button
                            type="button"
                            data-row
                            disabled={!!item.problem || disabled}
                            className={focusRing(
                              cn(
                                shape.bg,
                                'flex min-w-0 flex-1 items-center px-2.5 py-1.5 text-left text-body text-foreground enabled:cursor-pointer disabled:text-muted-foreground',
                              ),
                            )}
                            onClick={() => {
                              inserting.current = true;
                              setOpen(false);
                              insert(item.prompt);
                            }}
                          >
                            <span className="min-w-0 flex-1 wrap-anywhere">
                              {item.label || `Shortcut ${index + 1}`}
                              {item.problem && (
                                <small className="block text-caption text-destructive">
                                  {item.problem}
                                </small>
                              )}
                            </span>
                          </button>
                          <Button
                            data-row={item.problem ? true : undefined}
                            aria-label={`Edit ${item.label || `shortcut ${index + 1}`}`}
                            size="icon-compact"
                            variant="ghost"
                            className="shrink-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0"
                            onClick={() => start(item)}
                          >
                            <Pencil />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="mt-1.5 border-t border-border/60 pt-1.5">
                    <Button
                      data-row
                      className="w-full justify-start"
                      leadingIcon={Plus}
                      disabled={atLimit}
                      onClick={() => start()}
                      size="compact"
                      variant="ghost"
                    >
                      Add shortcut
                    </Button>
                    {atLimit && (
                      <p className="m-0 px-2.5 pt-1 pb-0.5 text-caption text-muted-foreground">
                        Maximum of {SHORTCUT_LIMITS.shortcuts} shortcuts reached. Delete one to add
                        another.
                      </p>
                    )}
                  </div>
                </>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {edit && (
        <ShortcutDialog
          edit={edit}
          disabled={disabled}
          close={() => setEdit(null)}
          change={change}
        />
      )}
    </>
  );
}

interface FieldError {
  field: 'label' | 'prompt';
  message: string;
}

function writeFailureMessage(reason: unknown, remove: boolean): string {
  if (reason instanceof ShortcutsError) {
    if (reason.kind === 'conflict') {
      return remove
        ? 'The file changed before this shortcut could be deleted. Reopen Shortcuts to review the latest version.'
        : 'The file changed. Copy your edits and reopen the shortcut to review the latest version.';
    }
    if (reason.kind === 'limit') {
      return `This project already has ${SHORTCUT_LIMITS.shortcuts} shortcuts. Delete one before adding another.`;
    }
  }
  return 'Could not update shortcuts. Check .shortcuts.json and try again.';
}

function ShortcutDialog({
  edit,
  disabled,
  close,
  change,
}: {
  edit: Edit;
  disabled: boolean;
  close(): void;
  change(version: string | null, draft: ShortcutDraft | string): Promise<void>;
}) {
  const { item, version } = edit;
  const ids = {
    label: useId(),
    prompt: useId(),
    promptError: useId(),
  };
  const labelFieldRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [label, setLabel] = useState(item?.label ?? '');
  const [prompt, setPrompt] = useState(item?.usesLabel ? '' : (item?.prompt ?? ''));
  const [saving, setSaving] = useState(false);
  const [fieldError, setFieldError] = useState<FieldError | null>(null);
  const [submitError, setSubmitError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    if (disabled && !saving) setDeleting(false);
  }

  const labelError = fieldError?.field === 'label' ? fieldError.message : undefined;
  const promptError = fieldError?.field === 'prompt' ? fieldError.message : undefined;

  async function submit(remove: boolean) {
    if (saving || disabled) return;
    if (!remove) {
      const trimmed = label.trim();
      if (!trimmed || trimmed.length > SHORTCUT_LIMITS.label) {
        setFieldError({
          field: 'label',
          message: `Enter a label of 1 to ${SHORTCUT_LIMITS.label} characters.`,
        });
        setSubmitError('');
        labelFieldRef.current?.querySelector('input')?.focus();
        return;
      }
      if (prompt.length > SHORTCUT_LIMITS.prompt) {
        setFieldError({
          field: 'prompt',
          message: `Use at most ${SHORTCUT_LIMITS.prompt.toLocaleString('en-US')} characters for the prompt.`,
        });
        setSubmitError('');
        promptRef.current?.focus();
        return;
      }
      setFieldError(null);
      setSubmitError('');
    } else {
      setDeleteError('');
    }

    setSaving(true);
    try {
      await change(
        version,
        remove && item
          ? item.id
          : { id: item?.id, label: label.trim(), prompt: prompt.trim() ? prompt : undefined },
      );
      close();
    } catch (reason) {
      const message = writeFailureMessage(reason, remove);
      if (remove) setDeleteError(message);
      else setSubmitError(message);
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving && !deleting) close();
      }}
    >
      <DialogContent className="max-w-[440px]" closeDisabled={saving}>
        <DialogHeader className="pr-8">
          <DialogTitle>{item ? 'Edit shortcut' : 'Add shortcut'}</DialogTitle>
          <DialogDescription>
            Insert reusable instructions into any chat in this project.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <InputGroup className="w-full">
            <InputField
              ref={labelFieldRef}
              id={ids.label}
              autoComplete="off"
              disabled={saving}
              error={labelError}
              label="Label"
              placeholder="Summarize notes"
              resting="outline"
              value={label}
              onChange={(next) => {
                setLabel(next);
                if (fieldError?.field === 'label') setFieldError(null);
                if (submitError) setSubmitError('');
              }}
            />
          </InputGroup>
          <div className={cn('flex flex-col gap-1', saving && 'pointer-events-none opacity-50')}>
            <label
              className={cn(
                'pl-2.5 text-body',
                promptError ? 'text-destructive' : 'text-muted-foreground',
              )}
              htmlFor={ids.prompt}
            >
              Prompt (optional)
            </label>
            <TextareaField
              ref={promptRef}
              aria-describedby={promptError ? ids.promptError : undefined}
              className="px-2.5 placeholder:text-muted-foreground/70"
              disabled={saving}
              id={ids.prompt}
              invalid={Boolean(promptError)}
              onChange={(event) => {
                setPrompt(event.target.value);
                if (fieldError?.field === 'prompt') setFieldError(null);
                if (submitError) setSubmitError('');
              }}
              placeholder="Use the current label"
              rows={4}
              value={prompt}
            />
            {promptError && (
              <FailureLine className="m-0 pl-2.5" tone="input">
                <span id={ids.promptError}>{promptError}</span>
              </FailureLine>
            )}
          </div>
          {submitError && (
            <FailureLine className="m-0 pl-2.5" tone="input">
              {submitError}
            </FailureLine>
          )}
          <DialogFooter className="mt-2">
            {item && (
              <Button
                type="button"
                variant="ghost"
                leadingIcon={Trash2}
                className="mr-auto text-destructive hover:text-destructive"
                disabled={saving || disabled}
                onClick={() => {
                  setDeleteError('');
                  setDeleting(true);
                }}
              >
                Delete
              </Button>
            )}
            <Button type="button" variant="ghost" disabled={saving} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || disabled} loading={saving && !deleting}>
              Save
            </Button>
          </DialogFooter>
        </form>
        {item && (
          <ConfirmDialog
            open={deleting}
            destructive
            title="Delete shortcut?"
            description={
              <>
                This will permanently delete the shortcut{' '}
                <strong className="wrap-anywhere">{item.label || 'Untitled'}</strong> from this
                project.
              </>
            }
            confirmLabel="Delete"
            pending={saving && deleting}
            failure={deleteError || null}
            onCancel={() => {
              setDeleteError('');
              setDeleting(false);
            }}
            onConfirm={() => void submit(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
