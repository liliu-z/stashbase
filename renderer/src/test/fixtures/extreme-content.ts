/**
 * Shared extreme-content fixtures for Storybook visual audits and Content
 * Resilience reviews. Swap these into any surface that renders user input,
 * filesystem paths, Agent output, or external errors at its minimum supported
 * width instead of inventing clean demo strings like `plan.md`.
 */

const LONG_PAPER_PREFIX =
  'Research_Paper_on_Longitudinal_Knowledge_Management_and_Collaborative_Drafting_Workflows_in_Local_First_Writing_Workspaces_With_Multi_Agent_Revisions_and_Citation_Verification_Extended_Edition_2026_Final_Submission';

/** 220-character filename (with extension) that pushes OS filename and tab limits. */
const longFilenameV1 = `${LONG_PAPER_PREFIX}_rev-v1.pdf`;
const longFilenameV2 = `${LONG_PAPER_PREFIX}_rev-v2.pdf`;

/** 10-level nested folder path for testing deep directory truncation and wrapping. */
const deepNestedDir = [
  'archive',
  '2026',
  'quarter-1',
  'manuscripts',
  'revisions',
  'peer-review',
  'supplementary',
  'appendices',
  'figures',
  'final',
].join('/');

/** 500-character unspaced URL and hash token that break naive word wrapping. */
const continuousUrl = `https://archive.example.org/publications/2026/manuscripts/snapshots/${'a1b2c3d4e5f6'.repeat(34)}/download?digest=sha256:${'9f8e7d6c5b4a'.repeat(5)}`;
const continuousHash = 'sha256:4f9a7c2e1b8d6a3f0e5c2b9a8d7e6f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e';

/** Multilingual filename combining CJK, Japanese, Emoji, and combining accents. */
const multilingualFilename =
  '研究ノート_日本語サマリー_中文长文档草稿_cafe\u0301_🧪🚀_最终修订版-2026-v2.md';

/** Realistic error containing an unspaced deep absolute path and diagnostics. */
const overlongError = [
  `ENOENT: spawn /Users/writer/Projects/LongitudinalKnowledgeWorkspace/2026/quarter-1/manuscripts/revisions/peer-review/supplementary/appendices/figures/final/${longFilenameV2}`,
  `failed while reading ${continuousUrl}`,
  `digest=${continuousHash}`,
].join(' ');

/** Dense unspaced summary for testing narrow 320px task and status cards. */
const overlongSummary = `Published ${deepNestedDir}/${longFilenameV2} and verified ${continuousUrl} (${continuousHash}) against ${multilingualFilename}`;

export const EXTREME_CONTENT = {
  continuousHash,
  continuousUrl,
  deepNestedDir,
  deepNestedFilePath: `${deepNestedDir}/${longFilenameV2}`,
  longFilenameV1,
  longFilenameV2,
  multilingualFilename,
  overlongError,
  overlongSummary,
} as const;
