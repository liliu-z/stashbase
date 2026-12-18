// Parse untrusted PowerPoint (.pptx) presentations off the host thread.
// Extracts ordered slides (titles, paragraphs, bullets, tables, SmartArt text,
// speaker notes, and image references) without inflating media entries.
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Parser } from 'htmlparser2';
import { normalizeZipEntryName, openPptxArchive } from './pptx-zip.mjs';

const MAX_SLIDES = 500;
const MAX_XML_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_XML_BYTES = 48 * 1024 * 1024;
const MAX_MEDIA_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_BLOCKS_PER_SLIDE = 500;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 64;
const MAX_IMAGES_PER_SLIDE = 64;
const MAX_TITLE_CHARS = 2_000;
const MAX_PARAGRAPH_CHARS = 32_768;
const MAX_CELL_CHARS = 16_384;
const MAX_NOTES_CHARS = 100_000;
const MAX_ALT_CHARS = 2_000;

const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const VALID_MEDIA_ENTRY_RE = /^ppt\/media\/[^/\\]+$/i;

function localName(tagName) {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

function attrValue(attrs, name) {
  if (Object.hasOwn(attrs, name)) return attrs[name];
  const suffix = ':' + name;
  for (const key of Object.keys(attrs)) {
    if (key.endsWith(suffix)) return attrs[key];
  }
  return undefined;
}

function clampString(value, max) {
  if (value.length <= max) return value;
  return value.slice(0, max);
}

function cleanLine(text) {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
}

function resolveRelTarget(partPath, target) {
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const cleaned = target.split('#')[0].replace(/\\/g, '/');
  if (!cleaned) return null;
  const baseDir = cleaned.startsWith('/') ? '' : path.posix.dirname(partPath);
  const resolved = path.posix.normalize(cleaned.startsWith('/') ? cleaned.slice(1) : path.posix.join(baseDir, cleaned));
  if (!resolved || resolved.startsWith('..') || path.posix.isAbsolute(resolved)) return null;
  return resolved;
}

function relsPathFor(partPath) {
  const dir = path.posix.dirname(partPath);
  const base = path.posix.basename(partPath);
  return dir === '.' ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`;
}

function parseRels(xml, ownerPartPath) {
  const byId = new Map();
  const byType = new Map();
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (localName(name) !== 'Relationship') return;
        const mode = attrs.TargetMode ?? attrs.targetmode;
        if (mode && mode.toLowerCase() === 'external') return;
        const id = attrs.Id ?? attrs.id;
        const type = attrs.Type ?? attrs.type ?? '';
        const rawTarget = attrs.Target ?? attrs.target ?? '';
        const target = resolveRelTarget(ownerPartPath, rawTarget);
        if (!id || !target) return;
        const entry = { id, type, target };
        byId.set(id, entry);
        const typeKey = type.split('/').pop()?.toLowerCase() ?? '';
        if (typeKey) {
          const list = byType.get(typeKey) ?? [];
          list.push(entry);
          byType.set(typeKey, list);
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return { byId, byType };
}

function parsePresentationSlideIds(xml) {
  const ids = [];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (localName(name) !== 'sldId') return;
        // `<p:sldId id="256" r:id="rId1"/>` carries both numeric `id` and
        // namespaced relationship `r:id`; read the relationship attribute.
        const rId =
          attrs['r:id'] ??
          Object.entries(attrs).find(([key]) => key.endsWith(':id'))?.[1];
        if (rId) ids.push(rId);
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return ids;
}

function parseSlideXml(xml, slideRels) {
  let title;
  const blocks = [];
  const images = [];
  const seenImageIds = new Set();

  // State stacks for nested shapes, tables, paragraphs, pictures.
  const shapeStack = [];
  let inTable = false;
  let currentTable = null;
  let currentRow = null;
  let currentCellParagraphs = null;
  let inPic = false;
  let currentPicAlt = '';
  let currentPicName = '';
  let currentParagraph = null;
  let inTextRun = false;
  let skippedFieldDepth = 0;

  const pushBlock = (block) => {
    if (blocks.length < MAX_BLOCKS_PER_SLIDE) blocks.push(block);
  };

  const recordImage = (rId, alt, name) => {
    if (!rId || !slideRels || images.length >= MAX_IMAGES_PER_SLIDE) return;
    const rel = slideRels.byId.get(rId);
    if (!rel) return;
    const target = normalizeZipEntryName(rel.target);
    if (!VALID_MEDIA_ENTRY_RE.test(target)) return;
    const key = target.toLowerCase();
    if (seenImageIds.has(key)) return;
    seenImageIds.add(key);
    const fileName = path.posix.basename(target);
    const ext = path.posix.extname(fileName).toLowerCase();
    const cleanedAlt = alt ? clampString(cleanLine(alt), MAX_ALT_CHARS) : '';
    images.push({
      id: target,
      name: clampString(name || fileName, 256),
      ...(cleanedAlt ? { alt: cleanedAlt } : {}),
      supported: SUPPORTED_IMAGE_EXTS.has(ext),
    });
  };

  const parser = new Parser(
    {
      onopentag(rawName, attrs) {
        const tag = localName(rawName);

        if (tag === 'sp') {
          shapeStack.push({ phType: '', paragraphs: [] });
          return;
        }
        if (tag === 'ph' && shapeStack.length > 0) {
          const phType = (attrs.type ?? '').toLowerCase();
          if (phType) shapeStack[shapeStack.length - 1].phType = phType;
          return;
        }

        if (tag === 'pic') {
          inPic = true;
          currentPicAlt = '';
          currentPicName = '';
          return;
        }
        if (inPic && tag === 'cNvPr') {
          currentPicAlt = (attrs.descr || attrs.title || '').trim();
          currentPicName = (attrs.name || '').trim();
          return;
        }
        if (tag === 'blip') {
          const embed = attrValue(attrs, 'embed');
          if (embed) {
            recordImage(embed, inPic ? currentPicAlt : '', inPic ? currentPicName : '');
          }
          return;
        }

        if (tag === 'tbl' && !inTable) {
          inTable = true;
          currentTable = [];
          return;
        }
        if (inTable && tag === 'tr') {
          currentRow = [];
          return;
        }
        if (inTable && currentRow && tag === 'tc') {
          currentCellParagraphs = [];
          return;
        }

        if (tag === 'p') {
          currentParagraph = { parts: [], level: 0, hasBullet: false, buNone: false };
          return;
        }
        if (currentParagraph && tag === 'pPr') {
          const lvl = Number.parseInt(attrs.lvl ?? '0', 10);
          if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 8) {
            currentParagraph.level = lvl;
          }
          return;
        }
        if (currentParagraph && (tag === 'buChar' || tag === 'buAutoNum' || tag === 'buBlip')) {
          currentParagraph.hasBullet = true;
          return;
        }
        if (currentParagraph && tag === 'buNone') {
          currentParagraph.buNone = true;
          return;
        }
        if (currentParagraph && tag === 'fld') {
          const fldType = (attrs.type ?? '').toLowerCase();
          if (fldType === 'slidenum') skippedFieldDepth += 1;
          return;
        }
        if (currentParagraph && skippedFieldDepth === 0) {
          if (tag === 't') {
            inTextRun = true;
          } else if (tag === 'br') {
            currentParagraph.parts.push('\n');
          } else if (tag === 'tab') {
            currentParagraph.parts.push(' ');
          }
        }
      },
      ontext(text) {
        if (inTextRun && currentParagraph && skippedFieldDepth === 0) {
          currentParagraph.parts.push(text);
        }
      },
      onclosetag(rawName) {
        const tag = localName(rawName);
        if (tag === 't') {
          inTextRun = false;
          return;
        }
        if (tag === 'fld') {
          if (skippedFieldDepth > 0) skippedFieldDepth -= 1;
          return;
        }
        if (tag === 'p' && currentParagraph) {
          const text = cleanLine(currentParagraph.parts.join(''));
          if (text) {
            if (currentCellParagraphs) {
              currentCellParagraphs.push(text);
            } else if (shapeStack.length > 0) {
              shapeStack[shapeStack.length - 1].paragraphs.push({
                text,
                level: currentParagraph.level,
                bullet: !currentParagraph.buNone && (currentParagraph.hasBullet || currentParagraph.level > 0),
              });
            }
          }
          currentParagraph = null;
          inTextRun = false;
          return;
        }
        if (inTable && tag === 'tc' && currentCellParagraphs && currentRow) {
          if (currentRow.length < MAX_TABLE_COLS) {
            const cellText = currentCellParagraphs.join(' ').replace(/\s+/g, ' ').trim();
            currentRow.push(clampString(cellText, MAX_CELL_CHARS));
          }
          currentCellParagraphs = null;
          return;
        }
        if (inTable && tag === 'tr' && currentRow && currentTable) {
          if (currentTable.length < MAX_TABLE_ROWS && currentRow.some((cell) => cell.length > 0)) {
            currentTable.push(currentRow);
          }
          currentRow = null;
          return;
        }
        if (inTable && tag === 'tbl') {
          if (currentTable && currentTable.length > 0) {
            const width = currentTable.reduce((max, row) => Math.max(max, row.length), 0);
            if (width > 0) {
              const normalizedRows = currentTable.map((row) =>
                row.length === width ? row : [...row, ...Array(width - row.length).fill('')],
              );
              pushBlock({ kind: 'table', rows: normalizedRows });
            }
          }
          inTable = false;
          currentTable = null;
          currentRow = null;
          currentCellParagraphs = null;
          return;
        }
        if (tag === 'pic') {
          inPic = false;
          currentPicAlt = '';
          currentPicName = '';
          return;
        }
        if (tag === 'sp' && shapeStack.length > 0) {
          const shape = shapeStack.pop();
          if (!shape || shape.paragraphs.length === 0) return;
          if (shape.phType === 'sldnum') return;
          if ((shape.phType === 'title' || shape.phType === 'ctrtitle') && !title) {
            const joinedTitle = shape.paragraphs
              .map((p) => p.text.replace(/\s+/g, ' ').trim())
              .filter(Boolean)
              .join(' ');
            if (joinedTitle) {
              title = clampString(joinedTitle, MAX_TITLE_CHARS);
              return;
            }
          }
          for (const para of shape.paragraphs) {
            const isBodyList = shape.phType === 'body' && shape.paragraphs.length > 1;
            const bullet = para.bullet || (isBodyList && para.level > 0);
            pushBlock({
              kind: 'paragraph',
              text: clampString(para.text, MAX_PARAGRAPH_CHARS),
              ...(para.level > 0 ? { level: para.level } : {}),
              ...(bullet ? { bullet: true } : {}),
            });
          }
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();

  return { title, blocks, images };
}

function parseDiagramDataXml(xml) {
  const items = [];
  let inParagraph = false;
  let inText = false;
  let parts = [];

  const parser = new Parser(
    {
      onopentag(rawName) {
        const tag = localName(rawName);
        if (tag === 'p') {
          inParagraph = true;
          parts = [];
        } else if (inParagraph && tag === 't') {
          inText = true;
        } else if (inParagraph && tag === 'br') {
          parts.push(' ');
        }
      },
      ontext(text) {
        if (inParagraph && inText) parts.push(text);
      },
      onclosetag(rawName) {
        const tag = localName(rawName);
        if (tag === 't') {
          inText = false;
        } else if (tag === 'p' && inParagraph) {
          const cleaned = cleanLine(parts.join(''));
          if (cleaned) items.push(clampString(cleaned, MAX_PARAGRAPH_CHARS));
          inParagraph = false;
          inText = false;
          parts = [];
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return items;
}

function parseNotesXml(xml) {
  const shapeStack = [];
  let currentParagraph = null;
  let inText = false;
  let skippedFieldDepth = 0;
  const paragraphs = [];

  const parser = new Parser(
    {
      onopentag(rawName, attrs) {
        const tag = localName(rawName);
        if (tag === 'sp') {
          shapeStack.push({ phType: '', paragraphs: [] });
          return;
        }
        if (tag === 'ph' && shapeStack.length > 0) {
          const phType = (attrs.type ?? '').toLowerCase();
          if (phType) shapeStack[shapeStack.length - 1].phType = phType;
          return;
        }
        if (tag === 'p') {
          currentParagraph = [];
          return;
        }
        if (currentParagraph && tag === 'fld') {
          const fldType = (attrs.type ?? '').toLowerCase();
          if (fldType === 'slidenum') skippedFieldDepth += 1;
          return;
        }
        if (currentParagraph && skippedFieldDepth === 0) {
          if (tag === 't') inText = true;
          else if (tag === 'br') currentParagraph.push('\n');
          else if (tag === 'tab') currentParagraph.push(' ');
        }
      },
      ontext(text) {
        if (currentParagraph && inText && skippedFieldDepth === 0) {
          currentParagraph.push(text);
        }
      },
      onclosetag(rawName) {
        const tag = localName(rawName);
        if (tag === 't') {
          inText = false;
          return;
        }
        if (tag === 'fld') {
          if (skippedFieldDepth > 0) skippedFieldDepth -= 1;
          return;
        }
        if (tag === 'p' && currentParagraph) {
          const cleaned = cleanLine(currentParagraph.join(''));
          if (cleaned && shapeStack.length > 0) {
            shapeStack[shapeStack.length - 1].paragraphs.push(cleaned);
          }
          currentParagraph = null;
          inText = false;
          return;
        }
        if (tag === 'sp' && shapeStack.length > 0) {
          const shape = shapeStack.pop();
          if (!shape || shape.phType === 'sldimg' || shape.phType === 'sldnum') return;
          for (const text of shape.paragraphs) paragraphs.push(text);
        }
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();

  if (paragraphs.length === 0) return undefined;
  return clampString(paragraphs.join('\n\n'), MAX_NOTES_CHARS);
}

function parsePresentation(source) {
  const archive = openPptxArchive(source);
  try {
    let totalXmlBytes = 0;
    const readXml = (entryName) => {
      const remaining = MAX_TOTAL_XML_BYTES - totalXmlBytes;
      if (remaining <= 0) {
        throw new Error('This presentation contains too much XML data to preview.');
      }
      const bytes = archive.readEntry(entryName, Math.min(MAX_XML_ENTRY_BYTES, remaining));
      if (!bytes) return null;
      totalXmlBytes += bytes.length;
      return bytes.toString('utf8');
    };

    const presentationXml = readXml('ppt/presentation.xml');
    if (!presentationXml) {
      throw new Error('This file is not a valid PowerPoint (.pptx) presentation.');
    }

    const presRelsXml = readXml(relsPathFor('ppt/presentation.xml'));
    const presRels = presRelsXml ? parseRels(presRelsXml, 'ppt/presentation.xml') : null;

    const orderedSlides = [];
    const seenSlides = new Set();
    if (presRels) {
      for (const rId of parsePresentationSlideIds(presentationXml)) {
        const rel = presRels.byId.get(rId);
        if (!rel) continue;
        const key = rel.target.toLowerCase();
        if (seenSlides.has(key) || !archive.hasEntry(rel.target)) continue;
        seenSlides.add(key);
        orderedSlides.push(rel.target);
      }
    }

    if (orderedSlides.length === 0) {
      const discovered = archive
        .listEntries()
        .map((entry) => ({ entry, match: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entry) }))
        .filter((item) => item.match !== null)
        .sort((a, b) => Number(a.match[1]) - Number(b.match[1]));
      for (const item of discovered) orderedSlides.push(item.entry);
    }

    const slideCount = orderedSlides.length;
    const truncated = slideCount > MAX_SLIDES;
    const toParse = orderedSlides.slice(0, MAX_SLIDES);
    const slides = [];

    for (let i = 0; i < toParse.length; i += 1) {
      const slidePath = toParse[i];
      const slideXml = readXml(slidePath);
      if (!slideXml) continue;

      const relsXml = readXml(relsPathFor(slidePath));
      const slideRels = relsXml ? parseRels(relsXml, slidePath) : null;
      const parsed = parseSlideXml(slideXml, slideRels);

      // Append SmartArt diagram text when not already represented in slide shapes.
      if (slideRels) {
        const diagramRels = slideRels.byType.get('diagramdata') ?? [];
        if (diagramRels.length > 0) {
          const existingText = new Set(
            [
              parsed.title ?? '',
              ...parsed.blocks.flatMap((block) =>
                block.kind === 'paragraph' ? [block.text] : block.rows.flat(),
              ),
            ]
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean),
          );
          for (const rel of diagramRels) {
            const diagXml = readXml(rel.target);
            if (!diagXml) continue;
            for (const item of parseDiagramDataXml(diagXml)) {
              if (parsed.blocks.length >= MAX_BLOCKS_PER_SLIDE) break;
              const normalized = item.trim().toLowerCase();
              if (!normalized || existingText.has(normalized)) continue;
              existingText.add(normalized);
              parsed.blocks.push({ kind: 'paragraph', text: item, bullet: true });
            }
          }
        }
      }

      let notes;
      if (slideRels) {
        const notesRel = (slideRels.byType.get('notesslide') ?? [])[0];
        if (notesRel) {
          const notesXml = readXml(notesRel.target);
          if (notesXml) notes = parseNotesXml(notesXml);
        }
      }

      slides.push({
        number: i + 1,
        ...(parsed.title ? { title: parsed.title } : {}),
        blocks: parsed.blocks,
        ...(notes ? { notes } : {}),
        images: parsed.images,
      });
    }

    return {
      slideCount,
      slides,
      ...(truncated ? { truncated: true } : {}),
    };
  } finally {
    archive.close();
  }
}

function extractMedia(source, entryName) {
  const normalized = normalizeZipEntryName(entryName);
  if (!VALID_MEDIA_ENTRY_RE.test(normalized)) {
    throw new Error('Invalid presentation media entry.');
  }
  const archive = openPptxArchive(source);
  try {
    const bytes = archive.readEntry(normalized, MAX_MEDIA_ENTRY_BYTES);
    if (!bytes) return null;
    return bytes;
  } finally {
    archive.close();
  }
}

try {
  const source = typeof workerData.filePath === 'string' ? workerData.filePath : workerData.bytes;
  if (workerData.task === 'media') {
    const bytes = extractMedia(source, workerData.entry);
    parentPort?.postMessage({ bytes });
  } else {
    const presentation = parsePresentation(source);
    parentPort?.postMessage({ presentation });
  }
} catch (error) {
  parentPort?.postMessage({
    error: error instanceof Error ? error.message : 'This presentation could not be read.',
  });
}
