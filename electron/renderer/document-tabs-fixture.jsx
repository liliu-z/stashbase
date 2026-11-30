import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useStore } from 'zustand';
import { createDocumentTabsRuntime } from '../../renderer/src/features/documents/application/tabs-runtime';
import { useDocumentCommands } from '../../renderer/src/features/documents/hooks/use-document-commands';
import { SandboxedHtmlFrame } from '../../renderer/src/features/documents/ui/html/document';

/** Real Documents owners, with no source reads or writes needed for tab navigation. */
export function mount(url) {
  const unavailable = async () => { throw new Error('Unexpected source operation in tab fixture'); };
  const source = { folderPath: '/project', path: 'preview.html' };
  const tabs = createDocumentTabsRuntime({
    api: { load: unavailable, overwrite: unavailable, save: unavailable },
    createId: () => { throw new Error('Unexpected new tab'); },
    createQueries: () => ({ cancel: async () => {}, remove() {}, replaceSource() {} }),
    folderPath: '/project', generation: 1,
    restored: {
      activeTabId: 'tab-1',
      tabs: ['preview.html', 'second.md', 'third.md'].map((path, index) => ({
        id: `tab-${index + 1}`, source: { ...source, path },
      })),
    },
  });
  document.body.innerHTML = '<div id="tab-fixture"></div>';
  const host = document.getElementById('tab-fixture');
  const root = createRoot(host);
  function Fixture({ enabled }) {
    const active = useStore(tabs.store, state => state.activeTabId);
    useDocumentCommands(tabs.navigation, tabs, { enabled });
    return <div>
      <p>Active document: <output>{active}</output></p>
      <button id="outside">Outside the preview</button>
      <SandboxedHtmlFrame active={enabled && active === 'tab-1'} name="preview.html"
        navigation={tabs.navigation} source={source} tabId="tab-1" url={url}
        onNavigate={() => {}} onOpenExternal={async () => false} />
    </div>;
  }
  const enabled = value => flushSync(() => root.render(<Fixture enabled={value} />));
  enabled(true);
  return {
    enabled,
    activate: id => tabs.activate(id),
    snapshot: () => ({ active: tabs.store.getState().activeTabId, count: tabs.store.getState().tabs.length }),
    dispose() { root.unmount(); tabs.dispose(); },
  };
}
