import { ChevronDown, FileDown, FileOutput, FileText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { DropdownContent, DropdownMenu, DropdownTrigger } from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import type { DocumentExportResult, ExportFormat } from '@/features/documents/application/ports';

export function DocumentExportMenu({
  onExport,
  onResult,
}: {
  onExport(format: ExportFormat, signal: AbortSignal): Promise<DocumentExportResult>;
  onResult(result: DocumentExportResult | null): void;
}) {
  const controller = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  const start = async (format: ExportFormat) => {
    if (pending) return;
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setPending(true);
    onResult(null);
    try {
      const result = await onExport(format, next.signal);
      if (!next.signal.aborted && result.status !== 'cancelled') onResult(result);
    } finally {
      if (controller.current === next) {
        controller.current = null;
        setPending(false);
      }
    }
  };

  return (
    <DropdownMenu>
      <DropdownTrigger
        render={
          <Button
            aria-label="Export document"
            disabled={pending}
            leadingIcon={FileDown}
            loading={pending}
            size="compact"
            trailingIcon={ChevronDown}
            variant="tertiary"
          >
            Export
          </Button>
        }
      />
      <DropdownContent align="end" className="w-56">
        <MenuItem
          disabled={pending}
          icon={FileText}
          label="Word document (.docx)"
          onSelect={() => void start('docx')}
        />
        <MenuItem
          disabled={pending}
          icon={FileOutput}
          label="PDF document (.pdf)"
          onSelect={() => void start('pdf')}
        />
      </DropdownContent>
    </DropdownMenu>
  );
}
