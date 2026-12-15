/** Empty-chat suggestions and the composer menu share one project query.
 * The dialog snapshots the version when opened so polling can never silently
 * rebase a pending edit onto another writer's changes. */

import { Popover } from '@base-ui/react/popover';
import { ArrowUpRight, Pencil, Plus, Trash2, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Elevated } from '@/components/ui/elevated';
import { Tooltip } from '@/components/ui/tooltip';
import { ShortcutsError, type ShortcutsPort } from '@/features/agent/application/ports';
import type { Shortcut, ShortcutDraft } from '@/features/agent/domain/prompt-shortcuts';
import { usePromptShortcuts } from '@/features/agent/hooks/use-prompt-shortcuts';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

interface Props {
  port: ShortcutsPort;
  folder: string;
  generation: number;
  disabled: boolean;
  insert(text: string): void;
}

export function ShortcutGrid({ port, folder, generation, disabled, insert }: Props) {
  const shape = useShape();
  const { query } = usePromptShortcuts(port, folder, generation, true);
  const items = query.data?.shortcuts.filter((item) => !item.problem);
  if (query.error || !items?.length) return null;
  return (
    <div className="mx-auto grid w-full max-w-md grid-cols-2 gap-2">
      {items.map((item) => (
        <button
          type="button"
          key={item.id}
          disabled={disabled}
          className={cn(
            shape.panel,
            'min-w-0 border border-border px-3 py-3 text-sm wrap-anywhere hover:bg-hover enabled:cursor-pointer disabled:opacity-50',
          )}
          onClick={() => insert(item.prompt)}
        >
          {item.label}
        </button>
      ))}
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
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const inserting = useRef(false);
  const { query, change } = usePromptShortcuts(port, folder, generation, open && !disabled);
  const data = query.data;
  const problem = query.error ? 'Could not load shortcuts.' : data?.problem;
  function start(item?: Shortcut) {
    if (!data) return;
    setEdit({ item, version: data.version });
    setOpen(false);
  }
  return (
    <>
      <Popover.Root
        open={open && !disabled}
        onOpenChange={(next) => {
          inserting.current = false;
          setOpen(next);
        }}
      >
        <Tooltip content="Shortcuts" side="top">
          <Popover.Trigger
            disabled={disabled}
            render={<Button aria-label="Shortcuts" size="icon-compact" variant="ghost" />}
          >
            <Zap />
          </Popover.Trigger>
        </Tooltip>
        <Popover.Portal>
          <Popover.Positioner side="top" align="start" sideOffset={8} className="z-50">
            <Popover.Popup
              aria-label="Shortcuts"
              finalFocus={() => !inserting.current}
              className={cn(
                shape.container,
                'max-h-[min(24rem,var(--available-height))] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto p-2 text-sm',
              )}
              render={<Elevated offset={2} shadowLevel={3} />}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                const rows = Array.from(
                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    '[data-row]:not([disabled])',
                  ),
                );
                if (!rows.length) return;
                event.preventDefault();
                const current = rows.findIndex((row) => row === event.target);
                const next =
                  event.key === 'ArrowDown' ? current + 1 : current < 0 ? -1 : current - 1;
                rows[(next + rows.length) % rows.length]?.focus();
              }}
            >
              {problem ? (
                <p role="alert">{problem}</p>
              ) : !data ? (
                <p>Loading shortcuts…</p>
              ) : (
                <>
                  {data.shortcuts.map((item, index) => (
                    <div key={item.id} className="group flex items-center gap-1">
                      <button
                        type="button"
                        data-row
                        disabled={!!item.problem || disabled}
                        className="flex min-w-0 flex-1 items-center gap-1 px-2 py-2 text-left text-muted-foreground hover:text-foreground enabled:[&>span]:cursor-pointer enabled:[&>svg]:cursor-pointer"
                        onClick={() => {
                          inserting.current = true;
                          setOpen(false);
                          insert(item.prompt);
                        }}
                      >
                        <span className="wrap-anywhere">
                          {item.label || 'Shortcut ' + (index + 1)}
                          {item.problem && <small className="block">{item.problem}</small>}
                        </span>
                        {!item.problem && <ArrowUpRight className="size-3 shrink-0" aria-hidden />}
                      </button>
                      <Button
                        data-row={item.problem ? true : undefined}
                        aria-label={'Edit ' + (item.label || 'shortcut ' + (index + 1))}
                        size="icon-compact"
                        variant="ghost"
                        className="group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
                        onClick={() => start(item)}
                      >
                        <Pencil />
                      </Button>
                    </div>
                  ))}
                  <Button
                    data-row
                    leadingIcon={Plus}
                    disabled={data.shortcuts.length >= 30}
                    onClick={() => start()}
                    variant="ghost"
                  >
                    Add shortcut
                  </Button>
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
  const shape = useShape();
  const { item, version } = edit;
  const [label, setLabel] = useState(item?.label ?? '');
  const [prompt, setPrompt] = useState(item?.usesLabel ? '' : (item?.prompt ?? ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    if (disabled && !saving) setDeleting(false);
  }, [disabled, saving]);
  async function submit(remove: boolean) {
    if (saving || disabled) return;
    if (!remove && (!label.trim() || label.trim().length > 80))
      return setError('Enter a label of 1 to 80 characters.');
    if (!remove && prompt.length > 32000)
      return setError('Use at most 32,000 characters for the prompt.');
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
      setError(
        reason instanceof ShortcutsError && reason.kind === 'conflict'
          ? 'The file changed. Copy your edits and reopen the shortcut to review the latest version.'
          : 'Could not update shortcuts. Check .shortcuts.json and try again.',
      );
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
      <DialogContent>
        <DialogTitle>{item ? 'Edit shortcut' : 'Add shortcut'}</DialogTitle>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <label>
            Label
            <input
              className={cn(shape.input, 'block w-full border p-2')}
              value={label}
              disabled={saving}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <label>
            Prompt (optional)
            <textarea
              rows={5}
              className={cn(shape.input, 'block w-full border p-2')}
              placeholder="Use the current label"
              value={prompt}
              disabled={saving}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>
          {error && !deleting && <p role="alert">{error}</p>}
          <DialogFooter>
            {item && (
              <Button
                type="button"
                variant="secondary"
                leadingIcon={Trash2}
                className="mr-auto text-destructive destructive-on-accent hover:text-destructive"
                disabled={saving || disabled}
                onClick={() => {
                  setError('');
                  setDeleting(true);
                }}
              >
                Delete
              </Button>
            )}
            <Button type="button" variant="ghost" disabled={saving} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || disabled}>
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
            confirmClassName="destructive-on-accent"
            pending={saving && deleting}
            failure={error}
            onCancel={() => setDeleting(false)}
            onConfirm={() => void submit(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
