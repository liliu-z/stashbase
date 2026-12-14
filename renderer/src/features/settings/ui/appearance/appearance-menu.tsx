/** Document reading typography popover: prose font (Serif / Sans) and text size. */
import { Popover } from '@base-ui/react/popover';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Elevated } from '@/components/ui/elevated';
import { Tooltip } from '@/components/ui/tooltip';
import type { AppearancePort } from '@/features/settings/application/ports';
import { isReadingFont, READING_FONT_CHOICES } from '@/features/settings/domain/appearance';
import { useAppearance } from '@/features/settings/hooks/use-appearance';
import { PresetChoice } from '@/features/settings/ui/appearance/preset-choice';
import { ReadingSizeSlider } from '@/features/settings/ui/appearance/reading-size-slider';
import { useShape } from '@/lib/shape-context';
import { SizeProvider } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { FailureNotice } from '@/shared/ui/failure-notice';

function ReadingTextGlyph() {
  return (
    <span
      aria-hidden
      className="block leading-none [text-box:trim-both_cap_alphabetic]"
      style={{
        fontFamily: 'var(--font-reading)',
        fontSize: 14,
        fontSizeAdjust: 'cap-height 0.72',
      }}
    >
      Aa
    </span>
  );
}

function Section({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="m-0 text-caption font-normal text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

export function AppearanceMenu({ appearanceApi }: { appearanceApi: AppearancePort }) {
  const appearance = useAppearance(appearanceApi);
  const shape = useShape();
  const preferences = appearance.preferences;
  return (
    <Popover.Root>
      <Tooltip content="Appearance" side="bottom">
        <Popover.Trigger
          render={
            <Button
              aria-label="Appearance"
              disabled={preferences === null}
              size="icon-compact"
              variant="ghost"
            >
              <ReadingTextGlyph />
            </Button>
          }
        />
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner
          align="start"
          className="z-50 outline-none"
          side="bottom"
          sideOffset={6}
        >
          <Popover.Popup
            aria-label="Appearance"
            className={cn(
              'flex w-64 max-w-[calc(100vw-16px)] flex-col gap-4 p-4 outline-none',
              shape.container,
            )}
            render={<Elevated offset={2} shadowLevel={3} />}
          >
            <SizeProvider size="compact">
              <Section title="Font">
                <PresetChoice
                  choices={READING_FONT_CHOICES}
                  disabled={preferences === null}
                  fill
                  label="Document font"
                  onChoose={(value) => {
                    if (isReadingFont(value)) appearance.change({ readingFont: value });
                  }}
                  value={preferences?.readingFont ?? null}
                />
              </Section>
              <Section title="Text size">
                <ReadingSizeSlider appearance={appearance} />
              </Section>
            </SizeProvider>
            {appearance.failure && (
              <FailureNotice className="text-caption" failure={appearance.failure} />
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
