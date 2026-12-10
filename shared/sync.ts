/**
 * The result of reconciling a folder against disk.
 *
 * `failed` is present even when empty — the renderer distinguishes "nothing
 * failed" from "sync did not run" by whether it got a result at all, not by
 * a missing key. `cancelled` means the caller abandoned the run because its
 * folder or window stopped being current, so the result is not a complete
 * picture.
 */
export interface SyncResult {
  /** Folder-relative child directories that could not be read. Their
   * prepared text is retained until a complete scan can establish absence. */
  failed: { name: string; error: string }[];
  /** True when the caller deliberately abandoned the sync because the
   *  target folder/window is no longer current. */
  cancelled?: boolean;
}
