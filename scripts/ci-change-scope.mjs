#!/usr/bin/env node
// Classifies changed repository paths for CI job/step gating.
// Always fails safe (true) when the diff base is unavailable or ambiguous.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = /^0+$/;

const SPEECH_PATTERNS = [
  /^server\/speech\//,
  /^electron\/speech\//,
  /^native\/transcription\//,
  /^assets\/speech\//,
  /^scripts\/fixtures\/speech\//,
  /^scripts\/profiling\/speech/,
  /^pnpm-lock\.yaml$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-change-scope\.mjs$/,
];

const RENDERER_PATTERNS = [
  /^renderer\//,
  /^shared\//,
  /^scripts\/renderer\//,
  /^dependency-cruiser\.config\.cjs$/,
  /^knip\.config\.js$/,
  /^toolchain\//,
  /^vite\.config\.ts$/,
  /^tsconfig\.json$/,
  /^\.oxlintrc\.json$/,
  /^pnpm-lock\.yaml$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-change-scope\.mjs$/,
];

function stripPackageVersion(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { version: _version, ...rest } = parsed;
    return JSON.stringify(rest);
  } catch {
    return null;
  }
}

export function isVersionOnlyPackageJsonChange(beforeJson, afterJson) {
  if (typeof beforeJson !== 'string' || typeof afterJson !== 'string') return false;
  const before = stripPackageVersion(beforeJson);
  const after = stripPackageVersion(afterJson);
  return before !== null && after !== null && before === after;
}

export function classifyChangedPaths(files, options = {}) {
  const { packageJsonVersionOnly = false } = options;
  if (!Array.isArray(files) || files.length === 0) {
    return { speech: true, renderer: true };
  }

  let speech = false;
  let renderer = false;

  for (const rawFile of files) {
    const file = String(rawFile).replaceAll('\\', '/').trim();
    if (!file) continue;

    if (file === 'package.json') {
      if (!packageJsonVersionOnly) {
        speech = true;
        renderer = true;
      }
      continue;
    }

    if (SPEECH_PATTERNS.some((pattern) => pattern.test(file))) speech = true;
    if (RENDERER_PATTERNS.some((pattern) => pattern.test(file))) renderer = true;
  }

  return { speech, renderer };
}

function readGitFile(ref, filePath, cwd) {
  try {
    return execFileSync('git', ['show', `${ref}:${filePath}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

export function detectCiChangeScope(options = {}) {
  const {
    cwd = process.cwd(),
    baseSha = '',
    headSha = 'HEAD',
  } = options;

  if (!baseSha || ZERO_SHA.test(baseSha)) {
    return { speech: true, renderer: true, reason: 'missing-base' };
  }

  let output;
  try {
    output = execFileSync('git', ['diff', '--name-only', `${baseSha}..${headSha}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { speech: true, renderer: true, reason: 'diff-unavailable' };
  }

  const files = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (files.length === 0) {
    return { speech: true, renderer: true, reason: 'empty-diff' };
  }

  let packageJsonVersionOnly = false;
  if (files.includes('package.json')) {
    const beforePkg = readGitFile(baseSha, 'package.json', cwd);
    const afterPkg = readGitFile(headSha, 'package.json', cwd);
    packageJsonVersionOnly = isVersionOnlyPackageJsonChange(beforePkg, afterPkg);
  }

  const scope = classifyChangedPaths(files, { packageJsonVersionOnly });
  return { ...scope, reason: 'diff', filesCount: files.length };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const baseSha = process.env.CI_BASE_SHA ?? '';
  const headSha = process.env.CI_HEAD_SHA || 'HEAD';
  const result = detectCiChangeScope({ baseSha, headSha });
  console.log(`[ci-change-scope] speech=${result.speech} renderer=${result.renderer} (${result.reason})`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `speech=${result.speech}\nrenderer=${result.renderer}\n`,
    );
  }
}
