import { TabsSubtle, TabsSubtleItem } from '@/components/ui/tabs-subtle';

import type { SearchBackendRegistry } from './backend';

export interface SearchTabStripProps {
  backends: SearchBackendRegistry;
  onSelect(id: string): void;
  selectedId: string;
}

/** One tab per registered backend, in registry order. */
export function SearchTabStrip({ backends, onSelect, selectedId }: SearchTabStripProps) {
  const selectedIndex = Math.max(
    0,
    backends.findIndex((backend) => backend.id === selectedId),
  );
  return (
    <TabsSubtle
      aria-label="Search mode"
      onSelect={(index) => {
        const next = backends[index];
        if (next) onSelect(next.id);
      }}
      selectedIndex={selectedIndex}
      size="compact"
    >
      {backends.map((backend) => (
        <TabsSubtleItem
          icon={backend.icon}
          key={backend.id}
          label={backend.label}
          title={backend.tabTitle}
        />
      ))}
    </TabsSubtle>
  );
}
