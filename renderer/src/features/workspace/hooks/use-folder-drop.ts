/** Tracks desktop file drags over the Welcome surface so a folder drop can
 *  open a project without flickering across nested elements or leaving the
 *  highlight stuck after a cancelled drag. */
import { useEffect, useRef, useState, type DragEvent } from 'react';

function carriesFiles(dataTransfer: DataTransfer | null): boolean {
  return Array.from(dataTransfer?.types ?? []).includes('Files');
}

export interface FolderDropOptions {
  disabled: boolean;
  onDropFiles(files: FileList): void;
}

export function useFolderDrop({ disabled, onDropFiles }: FolderDropOptions) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const doc = surfaceRef.current?.ownerDocument;
    if (!dragging || !doc) return;
    const view = doc.defaultView;
    const clear = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    doc.addEventListener('dragend', clear);
    view?.addEventListener('blur', clear);
    return () => {
      doc.removeEventListener('dragend', clear);
      view?.removeEventListener('blur', clear);
    };
  }, [dragging]);

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || !carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = event.dataTransfer?.files;
    const accepts = !disabled && (carriesFiles(event.dataTransfer) || (files?.length ?? 0) > 0);
    dragDepth.current = 0;
    setDragging(false);
    if (!accepts || !files || files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onDropFiles(files);
  };

  return {
    dragging: !disabled && dragging,
    handlers: { onDragEnter, onDragLeave, onDragOver, onDrop },
    surfaceRef,
  };
}
