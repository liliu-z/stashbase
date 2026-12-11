import '../__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';

import { mount } from './preferences.ts';
import { readAppConfigStrict, writeAppConfigStrict, normalizeAppearancePreferences } from '../app-config.ts';
import { DEFAULT_APPEARANCE_PREFERENCES } from '../../shared/protocols/http/appearance.ts';

async function withRoute<T>(read: (url: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    return await read(`http://127.0.0.1:${port}/api/appearance`);
  } finally {
    server.close();
  }
}

function put(body: unknown): Promise<number> {
  return withRoute(async (url) => {
    const res = await fetch(url, {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method: 'PUT',
    });
    return res.status;
  });
}

function get(): Promise<{ body: unknown; status: number }> {
  return withRoute(async (url) => {
    const res = await fetch(url);
    return { body: await res.json(), status: res.status };
  });
}

test('partial appearance writes persist through the real route and preserve other configuration', async () => {
  writeAppConfigStrict({ appearance: { readingTextSize: 5 }, updates: { autoCheck: false } });
  assert.equal(
    await put({ readingFont: 'sans', wordCount: true }),
    200,
  );
  assert.deepEqual((await get()).body, {
    ...DEFAULT_APPEARANCE_PREFERENCES,
    readingFont: 'sans',
    readingTextSize: 5,
    wordCount: true,
  });
  const saved = readAppConfigStrict();
  assert.deepEqual(saved.updates, { autoCheck: false });
  for (const value of [[], { unknown: true }, { readingFont: 'serif', unknown: true }]) {
    assert.equal(await put(value), 400);
    assert.deepEqual(readAppConfigStrict(), saved);
  }
});

test('values outside a preference are refused rather than written', async () => {
  const invalid = [
    { readingFont: 'custom' },
    { readingTextSize: 0 },
    { readingTextSize: 9 },
    { theme: 'dark' },
    { spellcheck: 'yes' },
    { spellcheckLanguage: 'english please' },
  ];
  for (const body of invalid) assert.equal(await put(body), 400, JSON.stringify(body));
});

test('a stored or retired value this build cannot read falls back alone', () => {
  assert.deepEqual(
    normalizeAppearancePreferences({
      readingFont: 'custom',
      readingTextSize: 5,
      theme: 'dark',
      lightTheme: 'paper-light',
      pageTexture: 'grain',
    }),
    { ...DEFAULT_APPEARANCE_PREFERENCES, readingTextSize: 5 },
  );
});
