/** Local mock read-only Q&A over published snapshot files (STASHBASE_PUBLISH_MOCK=1). */
import path from "node:path";

interface MockChatCitation {
  path: string;
  snippet: string;
  line: number;
}

export interface MockChatReply {
  answer: string;
  citations: MockChatCitation[];
}

export interface MockSearchResult {
  files: Array<{
    id: string;
    path: string;
    totalMatches: number;
    matches: Array<{
      line: number;
      text: string;
      ranges: Array<{ start: number; end: number }>;
    }>;
  }>;
  totalMatches: number;
  truncated: boolean;
}

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".srt",
  ".vtt",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".css",
  ".py",
  ".sh",
  ".sql",
]);

function extractTerms(question: string): string[] {
  const normalized = question.toLowerCase().trim();
  const latin = normalized.match(/[a-z0-9_-]{2,}/g) ?? [];
  const cjkRuns = normalized.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  const cjkBigrams: string[] = [];
  for (const run of cjkRuns) {
    if (run.length <= 4) {
      cjkBigrams.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        cjkBigrams.push(run.slice(i, i + 2));
      }
    }
  }
  return Array.from(new Set([...latin, ...cjkRuns, ...cjkBigrams])).slice(0, 16);
}

function stripTags(raw: string, ext: string): string {
  if (ext === ".html" || ext === ".htm") {
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ");
  }
  return raw;
}

export function answerMockPublishedQuestion(
  title: string,
  files: ReadonlyArray<{ path: string; sha256: string; size: number }>,
  readBlob: (sha256: string) => Buffer | null,
  question: string,
  activeFile?: string,
): MockChatReply {
  const trimmed = question.trim();
  const terms = extractTerms(trimmed);
  const hits: Array<{ score: number; citation: MockChatCitation }> = [];

  for (const file of files) {
    const ext = path.extname(file.path).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) || file.size > 512 * 1024) continue;
    const rawBytes = readBlob(file.sha256);
    if (!rawBytes) continue;
    const text = stripTags(rawBytes.toString("utf8"), ext);
    const lines = text.split(/\r?\n/);

    let bestLineIndex = -1;
    let bestLineScore = 0;
    let fileScore = 0;
    const lowerPath = file.path.toLowerCase();
    for (const term of terms) {
      if (lowerPath.includes(term)) fileScore += 3;
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const lower = line.toLowerCase();
      let lineScore = 0;
      for (const term of terms) {
        if (lower.includes(term)) lineScore += term.length >= 3 ? 2 : 1;
      }
      if (lineScore > bestLineScore) {
        bestLineScore = lineScore;
        bestLineIndex = i;
      }
      fileScore += lineScore;
    }

    if (activeFile && file.path === activeFile) fileScore += 1;

    if (bestLineIndex >= 0 && bestLineScore > 0) {
      const rawSnippet = lines
        .slice(Math.max(0, bestLineIndex), Math.min(lines.length, bestLineIndex + 2))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      hits.push({
        score: fileScore + bestLineScore * 2,
        citation: {
          path: file.path,
          line: bestLineIndex + 1,
          snippet: rawSnippet.length > 180 ? `${rawSnippet.slice(0, 177)}…` : rawSnippet,
        },
      });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, 4).map((item) => item.citation);

  if (top.length === 0) {
    const sampleFiles = files
      .slice(0, 5)
      .map((file) => `\`${file.path}\``)
      .join(", ");
    const fallbackCitations: MockChatCitation[] = files.slice(0, 3).map((file) => ({
      path: file.path,
      line: 1,
      snippet: `Published file (${file.size.toLocaleString()} B)`,
    }));
    return {
      answer: `Here is an overview of **${title}** (${files.length} published files${sampleFiles ? `: ${sampleFiles}` : ""}). In local preview mode, Reader Chat uses keyword matching across published text files — try asking with a specific term or filename from this project.`,
      citations: fallbackCitations,
    };
  }

  const bulletLines = top
    .map((item) => `- **${item.path}** (L${item.line}): ${item.snippet}`)
    .join("\n");
  return {
    answer: `Based on the published snapshot of **${title}**, here are the most relevant passages:\n\n${bulletLines}`,
    citations: top,
  };
}

export function searchMockPublishedFiles(
  files: ReadonlyArray<{ path: string; sha256: string; size: number }>,
  readBlob: (sha256: string) => Buffer | null,
  options: { query: string; caseSensitive: boolean; wholeWord: boolean },
): MockSearchResult {
  const query = options.query.trim();
  if (!query) return { files: [], totalMatches: 0, truncated: false };
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = options.wholeWord ? `\\b${escaped}\\b` : escaped;
  const regex = new RegExp(pattern, options.caseSensitive ? "g" : "gi");

  const results: MockSearchResult["files"] = [];
  let totalMatches = 0;
  let truncated = false;

  for (const file of files) {
    const ext = path.extname(file.path).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) || file.size > 512 * 1024) continue;
    const rawBytes = readBlob(file.sha256);
    if (!rawBytes) continue;
    const lines = rawBytes.toString("utf8").split(/\r?\n/);
    const fileMatches: MockSearchResult["files"][number]["matches"] = [];
    let fileTotal = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? "";
      regex.lastIndex = 0;
      const ranges: Array<{ start: number; end: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = regex.exec(lineText)) !== null) {
        if (m[0].length === 0) break;
        ranges.push({ start: m.index, end: m.index + m[0].length });
        if (ranges.length >= 20) break;
      }
      if (ranges.length > 0) {
        fileTotal += ranges.length;
        if (fileMatches.length < 20) {
          fileMatches.push({ line: i + 1, text: lineText, ranges });
        }
      }
    }

    if (fileTotal > 0) {
      totalMatches += fileTotal;
      results.push({
        id: file.path,
        path: file.path,
        totalMatches: fileTotal,
        matches: fileMatches,
      });
      if (results.length >= 50) {
        truncated = true;
        break;
      }
    }
  }

  return { files: results, totalMatches, truncated };
}
