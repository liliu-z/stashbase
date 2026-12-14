/** The renderer's model of one folder's preparation snapshot.
 *  It is explanatory state: derived artifacts on disk remain the completion
 *  truth. Paths are folder-relative visible source paths. */

export type PreparationProgress =
  | {
      readonly lane: 'light' | 'heavy';
      readonly phase: 'queued' | 'yielded';
      readonly tasksAhead: number;
    }
  | {
      readonly phase: 'extracting';
      readonly currentPage?: number;
    };

interface PreparationFailure {
  readonly attempts: number;
  /** A full disk stopped it: freeing space, not the file, is the remedy. */
  readonly diskFull?: true;
  readonly lastError: string;
  readonly path: string;
  readonly status: 'failed' | 'cancelled';
}

/** The host's standing warning about folders its last scan could not read.
 *  `sentence` is written by the host for the reader — it names the exact
 *  folders, which no fixed line here could — so it is carried as a sentence
 *  rather than as an error's message. */
interface FolderIndexWarning {
  readonly at: string;
  readonly sentence: string;
}

export interface FolderIndexStatus {
  readonly conversionProgress: Readonly<Record<string, PreparationProgress>>;
  readonly conversionRevision: number;
  readonly conversionVersions: Readonly<Record<string, number>>;
  readonly folderPath: string;
  /** The host's standing folder-scan warning. */
  readonly indexWarning: FolderIndexWarning | null;
  readonly pendingConversions: readonly string[];
  readonly preparationFailures: readonly PreparationFailure[];
  /** Visible searchable sources found by the folder's last scan. */
  readonly total: number;
  readonly treeVersion: number;
}
