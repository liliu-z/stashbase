'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function checkDocumentTabs(window, serverOrigin, root) {
  window.show();
  window.focus();
  await window.webContents.executeJavaScript(
    fs.readFileSync(path.join(root, 'document-tabs.js'), 'utf8') + `;
    window.tabFixture = FixtureDocumentTabs.mount(${JSON.stringify(serverOrigin + '/asset/__folder/fixture/tabs.html')});
    void 0;`);
  const deadline = Date.now() + 5000;
  let frame;
  while (Date.now() < deadline) {
    frame = window.webContents.mainFrame.frames.find(candidate => candidate.url.endsWith('/tabs.html'));
    if (frame && await frame.executeJavaScript('Boolean(document.querySelector("input"))')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(frame, 'sandboxed document loaded');
  assert.equal(await window.webContents.executeJavaScript('document.querySelector("iframe").getAttribute("sandbox")'), 'allow-scripts');
  assert.equal(await frame.executeJavaScript('typeof window.stashbase'), 'undefined');
  const snapshot = () => window.webContents.executeJavaScript('window.tabFixture.snapshot()');
  const focusPreview = async () => {
    await window.webContents.executeJavaScript('window.tabFixture.activate("tab-1")');
    await window.webContents.executeJavaScript('document.querySelector("iframe").focus()');
    await frame.executeJavaScript('document.querySelector("input").focus()');
    assert.equal(await window.webContents.executeJavaScript('document.activeElement.tagName'), 'IFRAME');
  };
  const press = (keyCode, modifiers) => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const expectActive = async expected => {
    const end = Date.now() + 2000;
    while (Date.now() < end) {
      if ((await snapshot()).active === expected) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await snapshot()).active, expected);
  };
  for (const [key, modifiers, expected] of [
    ['Tab', ['control'], 'tab-2'],
    ['Tab', ['control', 'shift'], 'tab-3'],
    ['PageDown', ['control'], 'tab-2'],
    ['PageUp', ['control'], 'tab-3'],
    ['2', ['control'], 'tab-2'],
    ['9', ['control'], 'tab-3'],
    ...(process.platform === 'darwin' ? [['2', ['meta'], 'tab-2']] : []),
  ]) {
    await focusPreview();
    press(key, modifiers);
    await expectActive(expected);
  }
  await focusPreview();
  press('Tab', ['control', 'alt']);
  press('PageDown', ['control', 'shift']);
  press('8', ['control']);
  press('0', ['control']);
  press('2', ['control', 'alt']);
  await frame.executeJavaScript(`
    document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, isComposing: true, bubbles: true }));
    parent.postMessage({ type: 'stashbase-tab-command', key: 'w' }, '*');
    parent.postMessage({ type: 'stashbase-tab-command', step: 2 }, '*');
    parent.postMessage({ type: 'stashbase-tab-command', number: 0 }, '*');
    parent.postMessage({ type: 'stashbase-tab-command', number: 10 }, '*');
    parent.postMessage({ type: 'stashbase-tab-command', number: '2' }, '*');
    parent.postMessage({ type: 'stashbase-tab-command', step: 1, number: 2 }, '*');
  `);
  await window.webContents.executeJavaScript('window.postMessage({ type: "stashbase-tab-command", step: 1 }, "*")');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(await snapshot(), { active: 'tab-1', count: 3 });
  for (const setup of [
    'document.getElementById("outside").focus()',
    'document.getElementById("tab-fixture").inert = true',
    'document.getElementById("tab-fixture").setAttribute("role", "dialog")',
    'window.tabFixture.enabled(false)',
  ]) {
    await window.webContents.executeJavaScript('document.getElementById("tab-fixture").inert = false; document.getElementById("tab-fixture").removeAttribute("role"); window.tabFixture.enabled(true)');
    await focusPreview();
    await window.webContents.executeJavaScript(setup);
    await frame.executeJavaScript('parent.postMessage({ type: "stashbase-tab-command", step: 1 }, "*")');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal((await snapshot()).active, 'tab-1', setup);
  }
  await window.webContents.executeJavaScript('window.tabFixture.dispose()');
  window.hide();
  console.log('real Electron tab shortcuts pass from a focused opaque preview and reject foreign, hidden, modal and unsupported commands');
}

module.exports = { checkDocumentTabs };
