/** One Template entry's page, and the section frame its spec sheet is built
 *  from. The reasoning behind the order of the page sits on the component. */
import { ArrowLeft, Check, ChevronDown, Folder, FolderOpen } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownContent,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
} from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import type { TemplateEntry } from '@/features/templates/domain/entry';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureLine } from '@/shared/ui/failure-notice';

import { TemplateScreenshot } from './screenshots';

/** Plain text into paragraphs: a blank line is the one separator the index
 *  promises, and a stray run of them is not a third paragraph. Each carries a
 *  key of its own text, numbered on repeat, so a list of them needs no index. */
function paragraphs(text: string): { key: string; text: string }[] {
  const seen = new Map<string, number>();
  return text
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((paragraph) => {
      const repeat = seen.get(paragraph) ?? 0;
      seen.set(paragraph, repeat + 1);
      return { key: repeat === 0 ? paragraph : `${paragraph}#${repeat}`, text: paragraph };
    });
}

/** A run of "1. …" paragraphs is a list of steps; anything else stays prose.
 *  Prose after the steps is a closing note, a step quieter than what the
 *  project does, who it is for, and how to use it. */
type AboutBlock =
  | { kind: 'paragraph'; aside: boolean; key: string; text: string }
  | { kind: 'steps'; key: string; steps: { key: string; lead: string | null; text: string }[] };

const STEP = /^\d+\.\s+(.*)$/su;
/** "Set up: say …" leads with a short name worth catching at a glance. */
const STEP_LEAD = /^([^:]{1,24}):\s+(.*)$/su;

function aboutBlocks(text: string): AboutBlock[] {
  const blocks: AboutBlock[] = [];
  for (const paragraph of paragraphs(text)) {
    const step = STEP.exec(paragraph.text);
    if (!step) {
      const aside = blocks.some((block) => block.kind === 'steps');
      blocks.push({ aside, kind: 'paragraph', ...paragraph });
      continue;
    }
    const body = step[1] ?? '';
    const lead = STEP_LEAD.exec(body);
    const item = {
      key: paragraph.key,
      lead: lead ? (lead[1] ?? null) : null,
      text: lead ? (lead[2] ?? '') : body,
    };
    const last = blocks.at(-1);
    if (last?.kind === 'steps') last.steps.push(item);
    else blocks.push({ key: paragraph.key, kind: 'steps', steps: [item] });
  }
  return blocks;
}

const SAID = /"([^"]+)"|“([^”]+)”/gu;

/** A step's quoted phrases are what the reader types in Chat, so each wears
 *  an ink-tint chip instead of a pair of quote marks. */
function StepText({ text }: { text: string }) {
  const shape = useShape();
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (const match of text.matchAll(SAID)) {
    if (match.index > from) parts.push(text.slice(from, match.index));
    parts.push(
      <span
        className={cn(
          'mx-0.5 inline-block border border-border bg-foreground/5 px-2 py-0.5 align-baseline text-caption leading-none font-medium whitespace-nowrap text-foreground/90',
          shape.circle,
        )}
        key={match.index}
      >
        {match[1] ?? match[2]}
      </span>,
    );
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

export interface TemplateTargetProject {
  readonly added?: boolean | undefined;
  readonly current?: boolean | undefined;
  readonly description?: string | undefined;
  readonly name: string;
  readonly path: string;
}

const NO_EXISTING_PROJECTS: readonly TemplateTargetProject[] = [];

/** Details show one cover and the project introduction. Local acquisition
 * and window allocation belong to the shared project-entry flow. */
export function TemplateEntryPage({
  adding = false,
  creating = false,
  entry,
  existingProjects = NO_EXISTING_PROJECTS,
  failure = null,
  onAddToProject,
  onBack,
  onChooseFolderForTemplate,
  onCreateProject,
  onOpenExternal,
}: {
  adding?: boolean;
  creating?: boolean;
  entry: TemplateEntry;
  existingProjects?: readonly TemplateTargetProject[] | undefined;
  failure?: string | null;
  onAddToProject?: ((entry: TemplateEntry, projectPath: string) => void) | undefined;
  onBack(): void;
  onChooseFolderForTemplate?: ((entry: TemplateEntry) => void) | undefined;
  onCreateProject(entry: TemplateEntry): void;
  onOpenExternal?: ((href: string) => void) | undefined;
}) {
  const currentProject = existingProjects.find((project) => project.current) ?? null;
  const canAddToExisting = Boolean(onAddToProject && existingProjects.length > 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          'grid min-h-0 flex-1 content-start items-start gap-6 overflow-y-auto',
          '@xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]',
        )}
      >
        <div className="min-w-0">
          <TemplateScreenshot name={entry.name} screenshot={entry.screenshot} />
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          {entry.about ? (
            <div className="flex flex-col gap-3 text-body leading-relaxed text-foreground">
              {aboutBlocks(entry.about).map((block) =>
                block.kind === 'paragraph' ? (
                  <p className={cn('m-0', block.aside && 'text-muted-foreground')} key={block.key}>
                    {block.text}
                  </p>
                ) : (
                  <ol
                    className="m-0 flex list-none flex-col gap-2 p-0 [counter-reset:step]"
                    key={block.key}
                  >
                    {block.steps.map((step) => (
                      <li
                        className="relative pl-6 [counter-increment:step] before:absolute before:left-0 before:text-muted-foreground before:tabular-nums before:content-[counter(step)'.']"
                        key={step.key}
                      >
                        {step.lead ? <span className="font-medium">{step.lead}: </span> : null}
                        <StepText text={step.text} />
                      </li>
                    ))}
                  </ol>
                ),
              )}
            </div>
          ) : (
            <p className="m-0 text-body leading-relaxed text-muted-foreground">
              The introduction for this template isn’t published yet.
            </p>
          )}
          {entry.author && (
            <p className="m-0 pt-1 text-caption text-muted-foreground">
              Contributed by{' '}
              {entry.authorUrl ? (
                <a
                  className="text-foreground/80 underline decoration-border underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
                  href={entry.authorUrl}
                  onClick={
                    onOpenExternal
                      ? (event) => {
                          event.preventDefault();
                          if (entry.authorUrl) onOpenExternal(entry.authorUrl);
                        }
                      : undefined
                  }
                  rel="noreferrer"
                  target="_blank"
                >
                  {entry.author}
                </a>
              ) : (
                <span className="text-foreground/80">{entry.author}</span>
              )}
            </p>
          )}
        </div>
      </div>

      {failure && (
        <FailureLine className="mt-3 shrink-0" tone="input">
          {failure}
        </FailureLine>
      )}

      <div className="mt-4 flex shrink-0 flex-wrap items-center justify-between gap-4 border-t border-border pt-4">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            className="shrink-0 px-1.5"
            leadingIcon={ArrowLeft}
            onClick={onBack}
            size="compact"
            variant="ghost"
          >
            All templates
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          {currentProject ? (
            <>
              <Button
                className="shrink-0"
                disabled={adding}
                loading={creating}
                onClick={() => onCreateProject(entry)}
                variant="tertiary"
              >
                Use in new project
              </Button>
              {currentProject.added ? (
                <Button className="shrink-0" disabled leadingIcon={Check} variant="tertiary">
                  Added to project
                </Button>
              ) : (
                <Button
                  className="shrink-0"
                  disabled={!onAddToProject || creating}
                  loading={adding}
                  onClick={() => onAddToProject?.(entry, currentProject.path)}
                  variant="primary"
                >
                  Add to current project
                </Button>
              )}
            </>
          ) : (
            <>
              {canAddToExisting ? (
                <DropdownMenu disabled={adding || creating}>
                  <DropdownTrigger
                    render={
                      <Button
                        className="shrink-0"
                        disabled={creating}
                        loading={adding}
                        trailingIcon={ChevronDown}
                        variant="tertiary"
                      >
                        {onChooseFolderForTemplate ? 'Add to existing…' : 'Add to existing project'}
                      </Button>
                    }
                  />
                  <DropdownContent align="end" className="max-h-72 min-w-60 overflow-y-auto">
                    {existingProjects.map((project) => {
                      const description = project.added ? 'Already added' : project.description;
                      return (
                        <MenuItem
                          {...(description ? { description } : {})}
                          disabled={Boolean(project.added) || adding || creating}
                          icon={project.added ? Check : Folder}
                          key={project.path}
                          label={project.name}
                          onSelect={() => onAddToProject?.(entry, project.path)}
                        />
                      );
                    })}
                    {onChooseFolderForTemplate && (
                      <>
                        <DropdownSeparator />
                        <MenuItem
                          disabled={adding || creating}
                          icon={FolderOpen}
                          label="Choose folder from computer…"
                          onSelect={() => onChooseFolderForTemplate(entry)}
                        />
                      </>
                    )}
                  </DropdownContent>
                </DropdownMenu>
              ) : onChooseFolderForTemplate ? (
                <Button
                  className="shrink-0"
                  disabled={creating}
                  loading={adding}
                  onClick={() => onChooseFolderForTemplate(entry)}
                  variant="tertiary"
                >
                  Add to existing folder…
                </Button>
              ) : (
                <Button className="shrink-0" disabled variant="tertiary">
                  Add to existing project
                </Button>
              )}
              <Button
                className="shrink-0"
                disabled={adding}
                loading={creating}
                onClick={() => onCreateProject(entry)}
                variant="primary"
              >
                Use in new project
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
