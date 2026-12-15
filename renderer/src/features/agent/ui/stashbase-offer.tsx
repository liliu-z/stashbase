import { Button } from '@/components/ui/button';

/** A one-off choice on the existing recovery surface. */
export function StashBaseOffer({
  creditLabel,
  newChat,
  primary,
  onChoose,
}: {
  creditLabel: string;
  newChat: boolean;
  primary: boolean;
  onChoose(): void;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
      <Button size="compact" variant={primary ? 'primary' : 'tertiary'} onClick={onChoose}>
        Try StashBase Agent
      </Button>
      <span className="tabular-nums">{creditLabel}</span>
      {newChat && (
        <p className="w-full">Review your request in a new chat. Chat history stays here.</p>
      )}
    </div>
  );
}
