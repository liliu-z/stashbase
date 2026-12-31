import {
  CloudFileUnavailableError,
  discoverFiles,
  readStableFile,
  ScanDirectoryNames,
  verifiedSpelling,
  type DiscoveryEntry,
  type StableFile,
} from "../cloud-upload/discovery.ts";
import { MAX_SYNC_FILE_BYTES } from "./policy.ts";
import { eligiblePath } from "./scope.ts";
import type { Binding } from "./store.ts";

export {
  CloudFileUnavailableError as SyncFileUnavailableError,
  ScanDirectoryNames,
  verifiedSpelling,
  type DiscoveryEntry,
  type StableFile,
};

/** Yield one entry at a time, keeping only one bounded-depth directory stack.
 * A caller can suspend after a finite slice and continue on the next turn. */
export async function* discover(
  binding: Binding,
  nestedRoots: readonly string[],
  permitted: (relative: string) => boolean = () => true,
): AsyncGenerator<DiscoveryEntry> {
  yield* discoverFiles(binding, {
    profile: "sync",
    permitted: (relative) => eligiblePath(binding, relative, nestedRoots) && permitted(relative),
  });
}

export async function readStableSnapshot(
  binding: Binding,
  relative: string,
): Promise<StableFile | null> {
  return readStableFile(binding, relative, MAX_SYNC_FILE_BYTES);
}
