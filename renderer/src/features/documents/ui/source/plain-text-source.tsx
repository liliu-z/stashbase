import type { ReactNode } from 'react';

import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { DocumentSourcePort } from '@/features/documents/application/ports';
import { CodeEditorDocument } from '@/features/documents/ui/code-editor/document';

import { TextSurface } from './text';
import type { DocumentViewerStatus } from './viewer';

/** Plain-text CodeMirror editor for raw source files and conflict merges. */
export function PlainTextEditor({
  active,
  name,
  navigation,
  runtime,
  text,
}: {
  active: boolean;
  name: string;
  navigation: DocumentNavigationRuntime;
  runtime: DocumentRuntime;
  text: {
    onChange(value: string): void;
    readOnly: boolean;
    value: string;
  };
}) {
  return (
    <CodeEditorDocument
      active={active}
      ariaLabel={`${name} source`}
      content={text.value}
      language={{ kind: 'plain' }}
      navigation={navigation}
      onChange={text.onChange}
      readOnly={text.readOnly}
      runtime={runtime}
    />
  );
}

/** A text source edited as plain text: a `.txt` file, or a table's source. */
export function PlainTextSource({
  active,
  name,
  navigation,
  runtime,
  sourceApi,
  status,
}: {
  active: boolean;
  name: string;
  navigation: DocumentNavigationRuntime;
  runtime: DocumentRuntime;
  sourceApi: DocumentSourcePort;
  status(status: DocumentViewerStatus): ReactNode;
}) {
  return (
    <TextSurface
      active={active}
      editorLabel="text editor"
      name={name}
      runtime={runtime}
      sourceApi={sourceApi}
      status={status}
    >
      {(text) => (
        <PlainTextEditor
          active={active}
          name={name}
          navigation={navigation}
          runtime={runtime}
          text={text}
        />
      )}
    </TextSurface>
  );
}
