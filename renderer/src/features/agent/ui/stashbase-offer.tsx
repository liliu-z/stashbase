import { Button } from '@/components/ui/button';

const NEW_CHAT_NOTE = 'Copies your message to a new chat draft. History stays here.';

/** A one-off choice on the existing recovery surface. */
export function StashBaseOffer({
  creditLabel,
  newChat,
  primary,
  surface = 'inline',
  onChoose,
}: {
  creditLabel: string;
  newChat: boolean;
  primary: boolean;
  surface?: 'inline' | 'dialog';
  onChoose(): void;
}) {
  if (surface === 'dialog') {
    return (
      <Button className="w-full" variant={primary ? 'primary' : 'tertiary'} onClick={onChoose}>
        Try StashBase Agent
      </Button>
    );
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
      <Button size="compact" variant={primary ? 'primary' : 'tertiary'} onClick={onChoose}>
        Try StashBase Agent
      </Button>
      <span className="tabular-nums">{creditLabel}</span>
      {newChat && <p className="w-full">{NEW_CHAT_NOTE}</p>}
    </div>
  );
}
