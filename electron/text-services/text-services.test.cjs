'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { editableContextMenu } = require('../../dist/electron/text-services/context-menu.cjs');
const { registerTextServices } = require('../../dist/electron/text-services/ipc.cjs');

function services({ capability = 'text.services', languages = ['en-US', 'bad lang'] } = {}) {
  const handlers = new Map();
  const frame = { url: 'app://renderer/' };
  const webContents = { mainFrame: frame };
  const window = {};
  registerTextServices({
    BrowserWindow: { fromWebContents: (candidate) => (candidate === webContents ? window : null) },
    expectedOrigins: new Set(['app://renderer']),
    hasCapability: (_window, granted) => granted === capability,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isLiveWindow: (candidate) => candidate === window,
    spellcheckLanguages: () => languages,
  });
  const event = { sender: webContents, senderFrame: frame };
  return {
    languages: () => handlers.get('text-services:spellcheck-languages')(event),
  };
}

test('spellcheck languages are filtered to valid language codes', () => {
  const window = services();
  assert.deepEqual(window.languages(), { ok: true, languages: ['en-US'] });
});

test('a window without the capability learns nothing about the system', () => {
  const window = services({ capability: 'other' });
  assert.equal(window.languages().ok, false);
});

test('a misspelling offers its suggestions and the dictionary before the edit commands', () => {
  const replaced = [];
  const added = [];
  const menu = editableContextMenu(
    { dictionarySuggestions: ['their', 'there'], isEditable: true, misspelledWord: 'thier' },
    { replaceMisspelling: (word) => replaced.push(word) },
    { addWordToSpellCheckerDictionary: (word) => added.push(word) },
  );
  assert.deepEqual(menu.slice(0, 3).map((item) => item.label), ['their', 'there', 'Add to Dictionary']);
  menu[1].click();
  menu[2].click();
  assert.deepEqual(replaced, ['there']);
  assert.deepEqual(added, ['thier']);
  assert.deepEqual(menu.filter((item) => item.role).map((item) => item.role), ['cut', 'copy', 'paste', 'selectAll']);
  assert.equal(editableContextMenu({ dictionarySuggestions: [], isEditable: false, misspelledWord: '' }, {}, {}), null);
});
