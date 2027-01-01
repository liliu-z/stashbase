/**
 * Centralized in-code host resource, cache, concurrency, preparation, and
 * polling budgets.
 *
 * Kept in one pure, I/O-free L0 module so coupled limits (for example, keeping
 * per-search cache-miss spreadsheet parses well below the workbook LRU cache
 * capacity, or coordinating worker timeouts and derived-cache thresholds) stay
 * visible side by side and can be tuned without hunting across host modules.
 */
const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

export const RUNTIME_BUDGETS = {
  search: {
    maxDocuments: 10_000,
    maxBytes: 64 * MIB,
    maxFileBytes: 5 * MIB,
    maxMatches: 500,
    /** Cap matches collected per single file so one dense file early in path
     *  order cannot exhaust `maxMatches` and starve later folders. */
    maxMatchesPerFile: 50,
    /** Overall wall-clock budget for one keyword search so large folders with
     *  many uncached workbooks return partial hits instead of timing out callers. */
    maxElapsedMs: 12_000,
    /** Cap cache-miss spreadsheet parses per search (must stay well below
     *  `spreadsheet.cacheMaxEntries` so one search never thrashes the LRU cache
     *  or starves text/PDF/DOCX matches). */
    maxUncachedSpreadsheets: 16,
    maxUncachedSpreadsheetBytes: 16 * MIB,
    /** Head bytes sniffed before reading an unrecognized (`generic`) file in full
     *  so unknown binary files are rejected in O(1) without megabyte reads. */
    genericSniffBytes: 8 * KIB,
    /** Single-file byte ceiling for second-pass generic UTF-8 text search. */
    genericMaxFileBytes: 5 * MIB,
    /** Separate document cap for second-pass generic UTF-8 text search so huge
     *  code or engineering trees stay bounded and never starve registered docs. */
    genericMaxDocuments: 2_000,
    /** Separate cumulative byte cap for second-pass generic UTF-8 text search. */
    genericMaxBytes: 16 * MIB,
  },
  spreadsheet: {
    cacheMaxEntries: 64,
    cacheMaxBytes: 32 * MIB,
    workerTimeoutMs: 15_000,
    workerMaxOldGenerationSizeMb: 128,
  },
  pptx: {
    maxFileBytes: 256 * MIB,
    workerTimeoutMs: 15_000,
    cacheMaxEntries: 32,
    cacheMaxBytes: 16 * MIB,
  },
  heic: {
    maxSourceBytes: 32 * MIB,
    maxPreviewOutputBytes: 24 * MIB,
    decodeTimeoutMs: 15_000,
    maxConcurrentDecodes: 2,
    cacheMaxEntries: 6,
    cacheMaxBytes: 24 * MIB,
  },
  indexing: {
    /** Hard ceiling for a single source text that search will read. */
    maxIndexableBytes: 8 * MIB,
    /** Maximum size of a single transient chat attachment read by the built-in Agent. */
    maxAgentAttachmentBytes: 8 * MIB,
    /** Maximum size of a single inline image sent to Claude/Agent vision APIs (Anthropic 5 MB limit). */
    maxAgentImageBytes: 5 * MIB,
    /** Maximum single-image edge length accepted by Claude/Agent vision APIs. */
    maxAgentImageDimensionPx: 8_000,
    /** Maximum PDF pages accepted by the built-in Agent in one message or native PDF read (provider limit). */
    maxAgentPdfPages: 100,
    /** Yield the shared Node event loop during large directory scans. */
    scanYieldEvery: 2_048,
    scanYieldMs: 20,
    noTextCacheMaxEntries: 2_000,
    /** Bound automatic folder reconcile walks so huge folders switch to on-demand preparation instead of thrashing disk. */
    syncMaxEntries: 5_000,
    syncMaxElapsedMs: 2_500,
  },
  fileOperations: {
    listingConcurrency: 16,
    /** Bound initial workspace tree BFS so huge folders render root/shallow rows immediately and load deeper folders on expand. */
    listingMaxEntries: 3_000,
    listingMaxElapsedMs: 800,
    listingMaxExpandDirs: 64,
    linkScanBatch: 8,
    /** Skip full-tree rename link-rewrite scans when a folder exceeds this budget. */
    linkRewriteMaxEntries: 3_000,
    linkRewriteMaxElapsedMs: 1_000,
  },
  turnChanges: {
    baselineTimeoutMs: 400,
    maxTrackedFileBytes: 1 * MIB,
    maxTrackedFiles: 5_000,
    maxTrackedBytes: 32 * MIB,
    maxRecordedTurnsPerFolder: 20,
    turnTtlMs: 6 * 60 * 60 * 1_000,
    racyMtimeWindowMs: 2_000,
  },
  derivedCache: {
    /** Default total disk cap for `<appData>/derived.nosync/`. */
    maxBytes: 2 * GIB,
    targetRatio: 0.85,
    manifestFlushDebounceMs: 500,
    fullFingerprintMaxBytes: 2 * MIB,
    sampleWindowBytes: 64 * KIB,
    /** Free disk headroom required before resuming background extraction. */
    resumeFreeBytes: 1 * GIB,
    budgetCheckBytes: 4 * MIB,
    budgetCheckIntervalMs: 30_000,
  },
  preparation: {
    /** Gentle per-batch throttle for automatic PDF/DOCX background preparation. */
    streamBatchSize: 100,
    /** Ask before queueing automatic background preparation on unapproved folders. */
    autoPreparePauseThreshold: 1_000,
    /** Quiet breathing room between automatic streaming batches. */
    streamContinueDelayMs: 1_500,
    /** Cap concurrent on-demand Agent read promotions. */
    maxOnDemandConcurrent: 20,
    pdfJsInactivityTimeoutMs: 60_000,
    pdfJsTotalTimeoutMs: 180_000,
    /** Bounded on-demand JS text-layer extraction timeout for transient PDF attachments. */
    transientPdfTimeoutMs: 15_000,
    /** PDFs at or above this size sort into a deferred cost tier. */
    largePdfDeferBytes: 5 * MIB,
    docxTimeoutMs: 60_000,
    /** Bounded interactive wait before `read_file` returns 409 `CONVERSION_NOT_READY`. */
    readFileWaitTimeoutMs: 4_000,
    /** Bounded in-memory JS text-layer fallback when a small project PDF is still queued on the busy heavy lane. */
    readFileJsFallbackTimeoutMs: 6_000,
    readFileWaitMaxBytes: {
      docx: 15 * MIB,
      pdf: 10 * MIB,
    },
  },
  pi: {
    /** Single `stashbase_read_file` response budget in Pi before clean line-window truncation. */
    maxProjectReadChars: 64 * KIB,
    /** Hard character ceiling for any other `stashbase_*` MCP tool output in Pi. */
    maxMcpToolChars: 128 * KIB,
    /** Default timeout (seconds) for Pi `bash` / Windows `powershell` when the model omits `timeout`. */
    defaultShellTimeoutSeconds: 120,
    /** Upper bound (seconds) on model-supplied shell timeouts. */
    maxShellTimeoutSeconds: 600,
    /** Estimated/reported context token watermark where Pi starts pruning older tool outputs via `context_edit` at turn boundaries. */
    contextPruneTriggerTokens: 120_000,
    /** Recent tool-result tokens kept unpruned when trimming older tool outputs. */
    contextPruneProtectTokens: 32_000,
    /** Minimum text length for an old `toolResult` to be pruned when context is under pressure. */
    contextPruneMinToolChars: 4_000,
    /** Estimated tokens retained after compaction; kept compact so CJK conversations (which underestimate by ~6x) still fit after compaction. */
    compactionKeepRecentTokens: 10_000,
    /** Minimum `max_tokens` floor sent to the hosted gateway so context clamping never collapses below Claude thinking headroom. */
    minMaxTokensFloor: 4_096,
    /** Consecutive identical tool calls before Pi breaks out of a model doom loop. */
    doomLoopRepeatThreshold: 5,
    /** Bounded automatic retries for short-delay HTTP 429 rate limits inside the local hosted broker. */
    rateLimitMaxRetries: 2,
    /** Maximum `Retry-After` delay (ms) the local hosted broker waits automatically on HTTP 429. */
    rateLimitMaxRetryAfterMs: 15_000,
  },
  projectInspection: {
    largeFolderEntryThreshold: 3_000,
    timeBudgetMs: 600,
    timeoutMinEntries: 500,
    concurrency: 8,
  },
  scheduledTasks: {
    startDelayMs: 20_000,
    intervalMs: 60_000,
    /** Delay after OS resume before polling so loopback sockets settle first. */
    resumeDelayMs: 8_000,
    /** Quiet backoff before one retry on a transient transport/timeout error. */
    retryDelayMs: 2_000,
  },
} as const;
