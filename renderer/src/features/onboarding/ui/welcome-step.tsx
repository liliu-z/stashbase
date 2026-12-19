import { ArrowRight } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Logo } from '@/shared/brand/logo';

export interface WelcomeStepProps {
  onGetStarted(): void;
  onSkip(): void;
  skipping?: boolean;
}

export function WelcomeStep({ onGetStarted, onSkip, skipping = false }: WelcomeStepProps) {
  return (
    <div className="flex flex-col items-center py-6 text-center">
      <div className="flex items-center gap-3">
        <Logo aria-hidden="true" className="size-10" />
        <span className="brand-wordmark text-display text-foreground">StashBase</span>
      </div>

      <h1 className="mt-8 text-display font-semibold tracking-tight text-foreground">
        Let&apos;s set up your workspace
      </h1>
      <p className="mt-3 max-w-lg text-body leading-relaxed text-muted-foreground">
        Tell us a little about what you&apos;re working on. We&apos;ll recommend some templates to
        help you get started.
      </p>

      <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
        <Button onClick={onGetStarted} trailingIcon={ArrowRight} variant="primary">
          Get started
        </Button>
        <Button disabled={skipping} onClick={onSkip} variant="ghost">
          Skip for now
        </Button>
      </div>
    </div>
  );
}
