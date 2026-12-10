/** The renderer's model of one folder's preparation snapshot.
 *  It is explanatory state: derived artifacts and the daemon remain the
 *  completion truth. Paths are folder-relative visible source paths. */

export type PreparationProgress =
  | {
      readonly lane: 'light' | 'heavy';
      readonly phase: 'queued' | 'yielded';
      readonly tasksAhead: number;
    }
  | {
      readonly phase: 'extracting';
      readonly currentPage?: number;
    }
  | { readonly phase: 'indexing' };

interface PreparationFailure {
  readonly attempts: number;
  /** A full disk stopped it: freeing space, not the file, is the remedy. */
  readonly diskFull?: true;
  readonly lastError: string;
  readonly path: string;
  readonly status: 'failed' | 'cancelled';
}

/** The daemon's standing warning about one folder's index. `sentence` is
 *  written by the daemon for the reader — it names the exact piece that is
 *  missing, which no fixed line here could — so it is carried as a sentence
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
  readonly indexed: number;
  /** Whether the visible sources' embedding work has come to rest. It paces
   *  polling beside the conversion queues; it is not a presentation state. */
  readonly indexSettled: boolean;
  /** The daemon's standing index warning. */
  readonly indexWarning: FolderIndexWarning | null;
  readonly pendingConversions: readonly string[];
  readonly preparationFailures: readonly PreparationFailure[];
  readonly total: number;
  readonly treeVersion: number;
}
