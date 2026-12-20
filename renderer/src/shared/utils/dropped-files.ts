export interface DroppedRegularFiles {
  readonly files: File[];
  readonly skippedDirectories: number;
}

type EntryCapableItem = DataTransferItem & {
  webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
};

/** Extracts regular dropped files while skipping OS directories and macOS
 *  package bundles (such as `.pages`, `.key`, `.rtfd`), whose `File` handles
 *  cannot be streamed in a multipart `FormData` upload. */
export function extractDroppedRegularFiles(
  dataTransfer: DataTransfer | null | undefined,
): DroppedRegularFiles {
  if (!dataTransfer) return { files: [], skippedDirectories: 0 };
  const droppedItems = Array.from(dataTransfer.items ?? []);
  if (droppedItems.length > 0) {
    const regularFiles: File[] = [];
    let skippedDirectories = 0;
    let inspectedEntries = false;
    for (const item of droppedItems) {
      if (item.kind && item.kind !== 'file') continue;
      const entry = (item as EntryCapableItem).webkitGetAsEntry?.();
      if (entry) {
        inspectedEntries = true;
        if (entry.isDirectory) {
          skippedDirectories += 1;
          continue;
        }
      }
      const file = item.getAsFile?.();
      if (file) regularFiles.push(file);
    }
    if (inspectedEntries || regularFiles.length > 0) {
      return { files: regularFiles, skippedDirectories };
    }
  }
  return { files: Array.from(dataTransfer.files ?? []), skippedDirectories: 0 };
}
