/**
 * Shared Markdown Export IR parser (server-owned).
 *
 * Strips leading YAML frontmatter into optional document metadata (title/author),
 * parses GFM Markdown with bounded node/depth guards, recognizes `<br>` tags
 * inside table cells and paragraphs, and extracts StashBase-compatible TeX math
 * delimiters without hijacking currency prices like `$5 and $10`.
 */
import { fromMarkdown, type Extension as FromMarkdownExtension, type Options as FromMarkdownOptions } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import YAML from 'yaml';

type MicromarkExtension = NonNullable<FromMarkdownOptions['extensions']>[number];
type MicromarkConstruct = Exclude<
  NonNullable<NonNullable<MicromarkExtension['text']>[number]>,
  readonly unknown[]
>;
type MicromarkTokenizer = MicromarkConstruct['tokenize'];
type MicromarkEffects = Parameters<MicromarkTokenizer>[0];
type MicromarkState = ReturnType<MicromarkTokenizer>;
type MicromarkCode = Parameters<MicromarkState>[0];
type MicromarkTokenType = Parameters<MicromarkEffects['enter']>[0];

const T = {
  flow: 'mathFlow' as MicromarkTokenType,
  flowFence: 'mathFlowFence' as MicromarkTokenType,
  flowFenceSeq: 'mathFlowFenceSequence' as MicromarkTokenType,
  flowValue: 'mathFlowValue' as MicromarkTokenType,
  flowBreak: 'mathFlowLineBreak' as MicromarkTokenType,
  text: 'mathText' as MicromarkTokenType,
  textFence: 'mathTextFence' as MicromarkTokenType,
  textData: 'mathTextData' as MicromarkTokenType,
  textBreak: 'mathTextLineBreak' as MicromarkTokenType,
} as const;

const MAX_EXPORT_AST_NODES = 40_000;
const MAX_EXPORT_AST_DEPTH = 64;

export interface ExportMarkdownNode {
  type: string;
  children?: ExportMarkdownNode[];
  value?: string;
  lang?: string | null;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  identifier?: string;
  alt?: string | null;
  align?: Array<'left' | 'right' | 'center' | null> | null;
  display?: boolean;
}

interface ExportDocumentMetadata {
  title?: string;
  author?: string;
}

export interface ExportDocument {
  root: ExportMarkdownNode;
  metadata: ExportDocumentMetadata;
  definitions: Map<string, string>;
  imageUrls: string[];
}

export class MarkdownExportComplexityError extends Error {
  constructor() {
    super('Markdown is too complex to export.');
    this.name = 'MarkdownExportComplexityError';
  }
}

const BR_HTML_TAG = /^<br\s*\/?>$/iu;
const HTML_COMMENT = /<!--(?:-?>|[\s\S]*?-->)/gu;
const MATH_CODE_LANG = /^(?:math|latex)$/iu;

// The same delimiters the editor accepts in `splitLeadingYamlFrontmatter`.
const FRONTMATTER_OPENING = /^\uFEFF?---[\t ]*(?:\r\n?|\n)/u;
const FRONTMATTER_CLOSING = /^(?:---|\.\.\.)[\t ]*(?:\r\n?|\n|$)/gmu;

/** Extract optional leading YAML frontmatter (`--- ... ---`), keeping body intact.
 *  Text between two rules that is not a set of YAML fields stays in the body. */
function splitExportFrontmatter(source: string): {
  body: string;
  metadata: ExportDocumentMetadata;
} {
  const metadata: ExportDocumentMetadata = {};
  const opening = FRONTMATTER_OPENING.exec(source);
  if (!opening) return { body: source, metadata };
  FRONTMATTER_CLOSING.lastIndex = opening[0].length;
  const closing = FRONTMATTER_CLOSING.exec(source);
  if (!closing) return { body: source, metadata };

  const parsed = YAML.parseDocument(source.slice(opening[0].length, closing.index));
  const isFields = parsed.contents === null || YAML.isMap(parsed.contents);
  if (parsed.errors.length > 0 || !isFields) return { body: source, metadata };

  const title = parsed.get('title');
  if (typeof title === 'string' && title.trim()) metadata.title = title.trim().slice(0, 300);
  const author = parsed.get('author');
  if (typeof author === 'string' && author.trim()) metadata.author = author.trim().slice(0, 200);
  return { body: source.slice(FRONTMATTER_CLOSING.lastIndex), metadata };
}

function isLineEnding(code: MicromarkCode): boolean {
  return code !== null && code < -2;
}

function isSpaceOrTab(code: MicromarkCode): boolean {
  return code === -2 || code === -1 || code === 32;
}

function isWhitespace(code: MicromarkCode): boolean {
  return code === null || code <= 32 || /\s/u.test(String.fromCodePoint(code));
}

/** Price-safe single-dollar rules matching `renderer/src/shared/runtime/markdown-math.ts`:
 *  opening `$` must be followed by a non-space, and closing `$` must follow a
 *  non-space and not precede an ASCII digit (keeping `$5 and $10` literal). */
function dollarOpens(next: MicromarkCode): boolean {
  return !isWhitespace(next) && next !== 36;
}

function dollarCloses(previous: MicromarkCode, next: MicromarkCode): boolean {
  return !isWhitespace(previous) && !(next !== null && next >= 48 && next <= 57);
}

function consumeSpaces(
  effects: MicromarkEffects,
  next: MicromarkState,
  type: MicromarkTokenType,
  max?: number,
): MicromarkState {
  let size = 0;
  return start;

  function start(code: MicromarkCode): ReturnType<MicromarkState> {
    if (isSpaceOrTab(code) && (max === undefined || size < max)) {
      effects.enter(type);
      return more(code);
    }
    return next(code);
  }

  function more(code: MicromarkCode): ReturnType<MicromarkState> {
    if (isSpaceOrTab(code) && (max === undefined || size < max)) {
      effects.consume(code);
      size += 1;
      return more;
    }
    effects.exit(type);
    return next(code);
  }
}

/** Check whether a closing flow fence line (`$$` or `\]`, optionally inside
 *  blockquote/list prefixes) exists at or after `fromOffset` in `source`. */
function hasClosingFlowFence(source: string, fromOffset: number, fence: string): boolean {
  const isDollar = fence.startsWith('$');
  let pos = fromOffset;
  while (pos < source.length) {
    const idx = source.indexOf(fence, pos);
    if (idx < 0) return false;
    let lineStart = idx;
    while (lineStart > 0 && source.charCodeAt(lineStart - 1) !== 10 && source.charCodeAt(lineStart - 1) !== 13) {
      lineStart -= 1;
    }
    let lineEnd = idx + fence.length;
    while (lineEnd < source.length && source.charCodeAt(lineEnd) !== 10 && source.charCodeAt(lineEnd) !== 13) {
      lineEnd += 1;
    }
    const prefix = source.slice(lineStart, idx);
    const suffix = source.slice(idx + fence.length, lineEnd);
    if (/^[ \t>]*$/u.test(prefix) && (isDollar ? /^\$*[ \t]*$/u : /^[ \t]*$/u).test(suffix)) {
      return true;
    }
    pos = idx + fence.length;
  }
  return false;
}

/** Check whether a run of `count` backticks starting before `fromOffset` has a
 *  matching closing run of exact length `count` on the same line (forming a
 *  CommonMark inline code span rather than a lone LaTeX quote like `` `hi' ``). */
function hasClosingBacktickRunOnLine(source: string, fromOffset: number, count: number): boolean {
  let i = fromOffset;
  while (i < source.length) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) return false;
    if (ch === 96) {
      let run = 1;
      while (i + run < source.length && source.charCodeAt(i + run) === 96) run += 1;
      if (run === count) return true;
      i += run;
      continue;
    }
    i += 1;
  }
  return false;
}

/** Build a per-document micromark math extension so unclosed delimiters fail
 *  fast in O(N) without quadratic backtracking or swallowing the document. */
function createExportMathMicromark(source: string): MicromarkExtension {
  let noFlowDollarFrom = Number.POSITIVE_INFINITY;
  let noFlowBracketFrom = Number.POSITIVE_INFINITY;
  let noSingleDollarBefore = -1;
  let noDoubleDollarBefore = -1;
  let noParenBefore = -1;
  let noBracketBefore = -1;

  const mathFlowConstruct: MicromarkConstruct = {
    name: 'exportMathFlow',
    concrete: true,
    tokenize(effects, ok, nok) {
      const self = this;
      const tail = self.events[self.events.length - 1];
      const initialSize =
        tail && tail[1].type === 'linePrefix' ? tail[2].sliceSerialize(tail[1], true).length : 0;
      let fenceKind: '$' | '[' = '$';
      let sizeOpen = 0;
      let inContent = false;
      let hasNonSpace = false;

      const nonLazyContinuation: MicromarkConstruct = {
        partial: true,
        tokenize(subEffects, subOk, subNok) {
          return contStart;

          function contStart(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code === null) return subNok(code);
            if (inContent) subEffects.enter(T.flowBreak);
            subEffects.enter('lineEnding');
            subEffects.consume(code);
            subEffects.exit('lineEnding');
            if (inContent) subEffects.exit(T.flowBreak);
            return contLineStart;
          }

          function contLineStart(code: MicromarkCode): ReturnType<MicromarkState> {
            return self.parser.lazy[self.now().line] ? subNok(code) : subOk(code);
          }
        },
      };

      const closingFence: MicromarkConstruct = {
        partial: true,
        tokenize(subEffects, subOk, subNok) {
          let size = 0;
          const maxPrefix = self.parser.constructs.disable.null?.includes('codeIndented')
            ? undefined
            : 3;
          return consumeSpaces(subEffects, beforeCloseSeq, 'linePrefix', maxPrefix);

          function beforeCloseSeq(code: MicromarkCode): ReturnType<MicromarkState> {
            subEffects.enter(T.flowFence);
            subEffects.enter(T.flowFenceSeq);
            if (fenceKind === '[') {
              if (code !== 92) return subNok(code);
              subEffects.consume(code);
              return closeBracket;
            }
            return closeDollarSeq(code);
          }

          function closeBracket(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code !== 93) return subNok(code);
            subEffects.consume(code);
            subEffects.exit(T.flowFenceSeq);
            return consumeSpaces(subEffects, afterCloseSeq, 'whitespace');
          }

          function closeDollarSeq(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code === 36) {
              size += 1;
              subEffects.consume(code);
              return closeDollarSeq;
            }
            if (size < sizeOpen) return subNok(code);
            subEffects.exit(T.flowFenceSeq);
            return consumeSpaces(subEffects, afterCloseSeq, 'whitespace')(code);
          }

          function afterCloseSeq(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code === null || isLineEnding(code)) {
              subEffects.exit(T.flowFence);
              return subOk(code);
            }
            return subNok(code);
          }
        },
      };

      return start;

      function start(code: MicromarkCode): ReturnType<MicromarkState> {
        effects.enter(T.flow);
        effects.enter(T.flowFence);
        effects.enter(T.flowFenceSeq);
        if (code === 92) {
          fenceKind = '[';
          effects.consume(code);
          return openBracket;
        }
        return openDollarSeq(code);
      }

      function openBracket(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code !== 91) return nok(code);
        sizeOpen = 2;
        effects.consume(code);
        effects.exit(T.flowFenceSeq);
        return consumeSpaces(effects, afterOpenFence, 'whitespace');
      }

      function openDollarSeq(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === 36) {
          sizeOpen += 1;
          effects.consume(code);
          return openDollarSeq;
        }
        if (sizeOpen < 2) return nok(code);
        effects.exit(T.flowFenceSeq);
        return consumeSpaces(effects, afterOpenFence, 'whitespace')(code);
      }

      function afterOpenFence(code: MicromarkCode): ReturnType<MicromarkState> {
        if (!isLineEnding(code)) return nok(code);
        const offset = self.now().offset;
        if (fenceKind === '[') {
          if (offset >= noFlowBracketFrom || !hasClosingFlowFence(source, offset, '\\]')) {
            noFlowBracketFrom = Math.min(noFlowBracketFrom, offset);
            return nok(code);
          }
        } else {
          const expected = '$'.repeat(sizeOpen);
          if ((sizeOpen === 2 && offset >= noFlowDollarFrom) || !hasClosingFlowFence(source, offset, expected)) {
            if (sizeOpen === 2) noFlowDollarFrom = Math.min(noFlowDollarFrom, offset);
            return nok(code);
          }
        }
        effects.exit(T.flowFence);
        if (self.interrupt) return ok(code);
        return effects.attempt(nonLazyContinuation, beforeNonLazyContinuation, failUnclosed)(code);
      }

      function beforeNonLazyContinuation(code: MicromarkCode): ReturnType<MicromarkState> {
        return effects.attempt(closingFence, afterClosed, contentStart)(code);
      }

      function contentStart(code: MicromarkCode): ReturnType<MicromarkState> {
        inContent = true;
        return (
          initialSize
            ? consumeSpaces(effects, beforeContentChunk, 'linePrefix', initialSize)
            : beforeContentChunk
        )(code);
      }

      function beforeContentChunk(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === null) return nok(code);
        if (isLineEnding(code)) {
          return effects.attempt(nonLazyContinuation, beforeNonLazyContinuation, failUnclosed)(code);
        }
        effects.enter(T.flowValue);
        return contentChunk(code);
      }

      function contentChunk(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === null || isLineEnding(code)) {
          effects.exit(T.flowValue);
          return beforeContentChunk(code);
        }
        if (!isWhitespace(code)) hasNonSpace = true;
        effects.consume(code);
        return contentChunk;
      }

      function failUnclosed(code: MicromarkCode): ReturnType<MicromarkState> {
        return nok(code);
      }

      function afterClosed(code: MicromarkCode): ReturnType<MicromarkState> {
        if (!hasNonSpace) return nok(code);
        effects.exit(T.flow);
        return ok(code);
      }
    },
  };

  /** Tokenize inline TeX (`$x^2$`, `$$E=mc^2$$`, `\(x\)`, `\[x\]`) before
   *  CommonMark runs so escapes (`\\`, `\{`, `\$`) and emphasis (`*`, `_`)
   *  inside formulas stay intact, while keeping currency prices literal. */
  const mathTextConstruct: MicromarkConstruct = {
    name: 'exportMathText',
    tokenize(effects, ok, nok) {
      const self = this;
      const startOffset = self.now().offset;
      let dollars = 0;
      let closing = 0;
      let multiline = false;
      let hasNonSpace = false;
      let previous: MicromarkCode = null;
      let pendingBackticks = 0;

      const closeDoubleDollar: MicromarkConstruct = {
        partial: true,
        tokenize(subEffects, subOk, subNok) {
          let count = 0;
          return startClose;

          function startClose(code: MicromarkCode): ReturnType<MicromarkState> {
            if (!hasNonSpace) return subNok(code);
            subEffects.enter(T.textFence);
            return countDollars(code);
          }

          function countDollars(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code === 36) {
              count += 1;
              subEffects.consume(code);
              return countDollars;
            }
            if (count !== 2) return subNok(code);
            subEffects.exit(T.textFence);
            return subOk(code);
          }
        },
      };

      const closeSlashDelim: MicromarkConstruct = {
        partial: true,
        tokenize(subEffects, subOk, subNok) {
          return startClose;

          function startClose(code: MicromarkCode): ReturnType<MicromarkState> {
            if (!hasNonSpace || code !== 92) return subNok(code);
            subEffects.enter(T.textFence);
            subEffects.consume(code);
            return expectClosing;
          }

          function expectClosing(code: MicromarkCode): ReturnType<MicromarkState> {
            if (code !== closing) return subNok(code);
            subEffects.consume(code);
            subEffects.exit(T.textFence);
            return subOk(code);
          }
        },
      };

      function failAtBoundary(code: MicromarkCode): ReturnType<MicromarkState> {
        const endOffset = self.now().offset;
        if (dollars === 1) noSingleDollarBefore = Math.max(noSingleDollarBefore, endOffset);
        else if (dollars === 2) noDoubleDollarBefore = Math.max(noDoubleDollarBefore, endOffset);
        else if (closing === 41) noParenBefore = Math.max(noParenBefore, endOffset);
        else if (closing === 93) noBracketBefore = Math.max(noBracketBefore, endOffset);
        return nok(code);
      }

      return start;

      function start(code: MicromarkCode): ReturnType<MicromarkState> {
        effects.enter(T.text);
        effects.enter(T.textFence);
        if (code === 36) {
          dollars = 1;
          effects.consume(code);
          return openDollars;
        }
        if (code === 92) {
          effects.consume(code);
          return openSlash;
        }
        return nok(code);
      }

      function openDollars(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === 36) {
          dollars += 1;
          if (dollars > 2) return nok(code);
          effects.consume(code);
          return openDollars;
        }
        if (dollars === 1) {
          if (startOffset < noSingleDollarBefore || !dollarOpens(code)) return nok(code);
          multiline = false;
        } else {
          if (startOffset < noDoubleDollarBefore) return nok(code);
          multiline = true;
        }
        if (code === null) return nok(code);
        effects.exit(T.textFence);
        return beforeData(code);
      }

      function openSlash(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code !== 40 && code !== 91) return nok(code);
        closing = code === 40 ? 41 : 93;
        multiline = code === 91;
        if (closing === 41 && startOffset < noParenBefore) return nok(code);
        if (closing === 93 && startOffset < noBracketBefore) return nok(code);
        effects.consume(code);
        effects.exit(T.textFence);
        return beforeData;
      }

      function beforeData(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === null) return failAtBoundary(code);
        if (isLineEnding(code)) {
          if (!multiline) return failAtBoundary(code);
          effects.enter(T.textBreak);
          effects.enter('lineEnding');
          effects.consume(code);
          effects.exit('lineEnding');
          effects.exit(T.textBreak);
          previous = code;
          return beforeData;
        }
        if (dollars === 1 && code === 36) {
          if (!hasNonSpace) return nok(code);
          effects.enter(T.textFence);
          effects.consume(code);
          return closeSingleDollar;
        }
        if (dollars === 2 && code === 36) {
          return effects.attempt(closeDoubleDollar, finishOk, consumeDollarAsData)(code);
        }
        if (closing > 0 && code === 92) {
          return effects.attempt(closeSlashDelim, finishOk, consumeSlashAsData)(code);
        }
        effects.enter(T.textData);
        return data(code);
      }

      function closeSingleDollar(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === 36 || !dollarCloses(previous, code)) return nok(code);
        effects.exit(T.textFence);
        effects.exit(T.text);
        return ok(code);
      }

      function finishOk(code: MicromarkCode): ReturnType<MicromarkState> {
        effects.exit(T.text);
        return ok(code);
      }

      function consumeDollarAsData(code: MicromarkCode): ReturnType<MicromarkState> {
        effects.enter(T.textData);
        return consumeDollarRun(code);
      }

      function consumeDollarRun(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === 36) {
          hasNonSpace = true;
          previous = code;
          effects.consume(code);
          return consumeDollarRun;
        }
        return data(code);
      }

      function consumeSlashAsData(code: MicromarkCode): ReturnType<MicromarkState> {
        effects.enter(T.textData);
        hasNonSpace = true;
        previous = code;
        effects.consume(code);
        return dataAfterSlash;
      }

      function consumeBacktickRun(code: MicromarkCode): ReturnType<MicromarkState> {
        if (pendingBackticks > 0 && code === 96) {
          pendingBackticks -= 1;
          hasNonSpace = true;
          previous = code;
          effects.consume(code);
          return pendingBackticks > 0 ? consumeBacktickRun : data;
        }
        return data(code);
      }

      function data(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === null) return failAtBoundary(code);
        if (isLineEnding(code) || (dollars > 0 && code === 36) || (closing > 0 && code === 92)) {
          effects.exit(T.textData);
          return beforeData(code);
        }
        if (dollars > 0 && code === 92) {
          hasNonSpace = true;
          previous = code;
          effects.consume(code);
          return dataAfterSlash;
        }
        // Keep an unclosed currency amount like `$10` from swallowing a
        // following inline code span (`` `$a*b$` `` or `` ``$a*b$`` ``), while
        // permitting unpaired LaTeX quote backticks like `` $\text{`hi'}$ ``.
        if (dollars === 1 && code === 96) {
          const runStart = self.now().offset;
          let run = 1;
          while (runStart + run < source.length && source.charCodeAt(runStart + run) === 96) {
            run += 1;
          }
          if (hasClosingBacktickRunOnLine(source, runStart + run, run)) return nok(code);
          pendingBackticks = run;
          return consumeBacktickRun(code);
        }
        if (!isWhitespace(code)) hasNonSpace = true;
        previous = code;
        effects.consume(code);
        return data;
      }

      function dataAfterSlash(code: MicromarkCode): ReturnType<MicromarkState> {
        if (code === null) return failAtBoundary(code);
        if (isLineEnding(code)) {
          effects.exit(T.textData);
          return beforeData(code);
        }
        if (!isWhitespace(code)) hasNonSpace = true;
        previous = code;
        effects.consume(code);
        return data;
      }
    },
  };

  return {
    flow: {
      36: mathFlowConstruct,
      92: mathFlowConstruct,
    },
    text: {
      36: mathTextConstruct,
      92: mathTextConstruct,
    },
  };
}

function createExportMathMdastExtension(): FromMarkdownExtension {
  const flowChunks: string[][] = [];
  const textChunks: string[][] = [];
  const textDisplay: boolean[] = [];
  const textOpened: boolean[] = [];

  return {
    enter: {
      mathFlow(token) {
        flowChunks.push([]);
        this.enter({ type: 'math', value: '', display: true } as unknown as Parameters<typeof this.enter>[0], token);
      },
      mathText(token) {
        textChunks.push([]);
        textDisplay.push(false);
        textOpened.push(false);
        this.enter({ type: 'math', value: '', display: false } as unknown as Parameters<typeof this.enter>[0], token);
      },
    } as FromMarkdownExtension['enter'],
    exit: {
      mathFlowValue(token) {
        flowChunks.at(-1)?.push(this.sliceSerialize(token));
      },
      mathFlowLineBreak() {
        flowChunks.at(-1)?.push('\n');
      },
      mathFlow(token) {
        const chunks = flowChunks.pop() ?? [];
        const node = this.stack[this.stack.length - 1] as unknown as ExportMarkdownNode;
        node.value = chunks.join('').replace(/^\n+|\n+$/gu, '').trim();
        this.exit(token);
      },
      mathTextFence(token) {
        if (!textOpened.at(-1)) {
          textOpened[textOpened.length - 1] = true;
          const fence = this.sliceSerialize(token);
          textDisplay[textDisplay.length - 1] = fence === '$$' || fence === '\\[';
        }
      },
      mathTextData(token) {
        textChunks.at(-1)?.push(this.sliceSerialize(token));
      },
      mathTextLineBreak() {
        textChunks.at(-1)?.push('\n');
      },
      mathText(token) {
        const chunks = textChunks.pop() ?? [];
        const display = textDisplay.pop() ?? false;
        textOpened.pop();
        const node = this.stack[this.stack.length - 1] as unknown as ExportMarkdownNode;
        node.display = display;
        node.value = chunks.join('').trim();
        this.exit(token);
      },
    } as FromMarkdownExtension['exit'],
  };
}

/** Normalize AST nodes:
 *  - Convert `<br>` / `<br/>` raw HTML nodes into proper `break` nodes.
 *  - Drop HTML comments: they are the writer's private notes, not document text.
 *  - Convert fenced `math` / `latex` code blocks into display `math` nodes.
 *  - Promote standalone display-math paragraphs into block `math` nodes.
 */
function normalizeNode(node: ExportMarkdownNode): ExportMarkdownNode {
  if (node.type === 'html' && BR_HTML_TAG.test((node.value ?? '').trim())) {
    return { type: 'break' };
  }

  if (node.type === 'code' && MATH_CODE_LANG.test((node.lang ?? '').trim())) {
    return { type: 'math', value: (node.value ?? '').trim(), display: true };
  }

  if (!node.children || node.children.length === 0) return node;

  const nextChildren: ExportMarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === 'html' && child.value?.includes('<!--')) {
      // An HTML block can hold a comment and visible text on the same line.
      const visible = child.value.replace(HTML_COMMENT, '').trim();
      if (visible) nextChildren.push(normalizeNode({ ...child, value: visible }));
    } else {
      nextChildren.push(normalizeNode(child));
    }
  }

  // Promote a paragraph containing only a single display math node into a block math node.
  if (
    node.type === 'paragraph' &&
    nextChildren.length === 1 &&
    nextChildren[0]?.type === 'math' &&
    nextChildren[0].display === true
  ) {
    return nextChildren[0];
  }

  return { ...node, children: nextChildren };
}

export function nodeChildren(node: ExportMarkdownNode): ExportMarkdownNode[] {
  return node.children ?? [];
}

function collectDefinitions(root: ExportMarkdownNode): Map<string, string> {
  const result = new Map<string, string>();
  const stack: ExportMarkdownNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (
      current.type === 'definition' &&
      current.identifier &&
      current.url &&
      !result.has(current.identifier)
    ) {
      result.set(current.identifier, current.url);
    }
    const list = nodeChildren(current);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      stack.push(list[i]!);
    }
  }
  return result;
}

export function resolveNodeUrl(
  node: ExportMarkdownNode,
  refs: ReadonlyMap<string, string>,
): string {
  return node.url ?? refs.get(node.identifier ?? '') ?? '';
}

export function safeExternalHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return ['https:', 'http:', 'mailto:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

export function parseExportMarkdown(rawMarkdown: string): ExportDocument {
  const { body, metadata } = splitExportFrontmatter(rawMarkdown);
  const parsed = fromMarkdown(body, {
    extensions: [gfm(), createExportMathMicromark(body)],
    mdastExtensions: [gfmFromMarkdown(), createExportMathMdastExtension()],
  }) as ExportMarkdownNode;

  const stack = [{ node: parsed, depth: 0 }];
  let count = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (++count > MAX_EXPORT_AST_NODES || item.depth > MAX_EXPORT_AST_DEPTH) {
      throw new MarkdownExportComplexityError();
    }
    for (const child of nodeChildren(item.node)) {
      stack.push({ node: child, depth: item.depth + 1 });
    }
  }

  const root = normalizeNode(parsed);
  const definitions = collectDefinitions(root);
  const seenImages = new Set<string>();
  const imageUrls: string[] = [];

  const imgStack: ExportMarkdownNode[] = [root];
  while (imgStack.length > 0) {
    const current = imgStack.pop()!;
    if (current.type === 'image' || current.type === 'imageReference') {
      const url = resolveNodeUrl(current, definitions);
      if (!seenImages.has(url)) {
        seenImages.add(url);
        imageUrls.push(url);
      }
    }
    const list = nodeChildren(current);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      imgStack.push(list[i]!);
    }
  }

  return { root, metadata, definitions, imageUrls };
}
