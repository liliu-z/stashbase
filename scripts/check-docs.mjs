import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const packageScripts = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
).scripts ?? {};

const coreDocuments = {
  'AGENTS.md': ['Core Principles (Implementation & Review)', 'Documentation Map (One Concern, One File)', 'Task Routing'],
  'ARCHITECTURE.md': ['Module Navigation Map', 'Runtime Ownership', 'Renderer Boundaries'],
  'CONTRIBUTING.md': ['Local Development', 'Debugging'],
  'REVIEW.md': ['Four Review Layers', 'Diff-first Review', 'Intent-first Review', 'Review Output Contract'],
  'TESTING.md': ['Validation Gates', 'Boundary Test Suites', 'Product Acceptance and Release Verification'],
  'RELEASE.md': ['Implementation Map', 'Release Runbook', 'Validation for Pipeline Changes'],
};
const strictReferenceDocs = new Set(['ARCHITECTURE.md', 'REVIEW.md', 'RELEASE.md']);
const builtinPnpmCommands = new Set(['install', 'add', 'remove', 'exec', 'dlx', 'run', 'test', 'storybook']);

function repositoryFiles(pathspec) {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', pathspec], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).split('\0')
    .filter(Boolean)
    .filter((file) => fs.existsSync(path.join(repoRoot, file)));
}

// Git and the checks below spell repository paths with '/'; path.relative uses
// '\\' on Windows, which would silently skip root/prefix checks there.
function repoRelative(file) {
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

function headingAnchor(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[\p{P}\p{S}]/gu, (character) => character === '-' || character === '_' ? character : '')
    .replace(/\s/g, '-');
}

const repoFiles = repositoryFiles('*');
const files = repositoryFiles('*.md').map((file) => path.join(repoRoot, file));
const contents = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
const anchors = new Map(files.map((file) => {
  const found = new Set();
  for (const match of contents.get(file).matchAll(/^#{1,6}\s+(.+)$/gm)) {
    found.add(headingAnchor(match[1].replace(/\s+#+\s*$/, '')));
  }
  return [file, found];
}));

for (const [source, markdown] of contents) {
  const relativeSource = repoRelative(source);
  // Module payloads under `modules/<id>/` contain project-relative template links
  // validated by `pnpm check:modules`, not repository documentation links.
  if (/^modules\/[^/]+\//.test(relativeSource)) continue;
  if (
    Object.hasOwn(coreDocuments, relativeSource)
    && /(?:\]\([^\n)]*|`[^`\n]*)research\//.test(markdown)
  ) {
    failures.push(`${relativeSource}: move durable decisions or gaps out of temporary research before referencing them`);
  }
  for (const match of markdown.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const rawTarget = match[1].trim().replace(/^<|>$/g, '');
    if (!rawTarget || /^(?:https?:|mailto:)/i.test(rawTarget)) continue;
    const [rawPath, rawAnchor] = rawTarget.split('#', 2);
    const target = rawPath ? path.resolve(path.dirname(source), decodeURIComponent(rawPath)) : source;
    if (!fs.existsSync(target)) {
      failures.push(`${relativeSource}: missing link target ${rawTarget}`);
      continue;
    }
    if (rawAnchor && target.endsWith('.md')) {
      const expected = decodeURIComponent(rawAnchor).toLowerCase();
      if (!anchors.get(target)?.has(expected)) {
        failures.push(`${relativeSource}: missing anchor #${rawAnchor} in ${repoRelative(target)}`);
      }
    }
  }

  for (const match of markdown.matchAll(/`([^`\n]+)`/g)) {
    const referencedPath = match[1].trim();
    if (
      !/\.(?:cjs|css|html|js|json|md|mjs|py|toml|ts|tsx|ya?ml)$/.test(referencedPath)
      || /[*{]|→|\s/.test(referencedPath)
      || referencedPath.startsWith('/')
      || referencedPath.startsWith('~')
    ) continue;
    const exact = path.join(repoRoot, referencedPath);
    const suffix = `/${referencedPath.replaceAll('\\', '/')}`;
    const exists = fs.existsSync(exact)
      || repoFiles.some((candidate) => candidate === referencedPath || candidate.endsWith(suffix));
    const isStrictReference = strictReferenceDocs.has(relativeSource);
    const hasRepoPrefix = /^(?:\.github|docs|electron|mcp|native|python|scripts|server|shared|renderer)\//.test(referencedPath);
    if (!exists && (isStrictReference || hasRepoPrefix)) {
      failures.push(`${relativeSource}: missing referenced path ${referencedPath}`);
    }
  }
}

const forbidden = [
  'design-docs/',
  'code-review/',
  'release-checklists/',
  'MAINTENANCE.md',
  'docs/installation.md',
  'docs/using-stashbase.md',
  'docs/mcp-configuration.md',
  'docs/README.md',
  'docs/history/',
];
for (const [file, markdown] of contents) {
  for (const legacy of forbidden) {
    if (markdown.includes(legacy)) failures.push(`${repoRelative(file)}: references retired path ${legacy}`);
  }
}

const agentsDoc = contents.get(path.join(repoRoot, 'AGENTS.md')) ?? '';
for (const [name, headings] of Object.entries(coreDocuments)) {
  const markdown = contents.get(path.join(repoRoot, name));
  if (!markdown) {
    failures.push(`${name}: missing core document`);
    continue;
  }
  for (const heading of headings) {
    if (!markdown.split('\n').includes(`## ${heading}`)) failures.push(`${name}: missing ## ${heading}`);
  }
  if (name !== 'AGENTS.md' && !agentsDoc.includes(`(${name})`)) {
    failures.push(`AGENTS.md: missing route to ${name}`);
  }
}

for (const [file, markdown] of contents) {
  if (!Object.hasOwn(coreDocuments, repoRelative(file))) continue;
  for (const match of markdown.matchAll(/\bpnpm\s+([a-z][a-z0-9:_-]*)/gi)) {
    const script = match[1];
    if (!builtinPnpmCommands.has(script) && !packageScripts[script]) {
      failures.push(`${repoRelative(file)}: missing package script ${script}`);
    }
  }
}

if (failures.length > 0) {
  console.error(`[docs] ${failures.length} validation failure(s):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`[docs] verified ${files.length} repository Markdown files, local links, implementation references, and documented commands`);
}
