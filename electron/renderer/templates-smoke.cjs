'use strict';

const assert = require('node:assert/strict');

// Controlled upstream bytes keep this a deterministic check of the built
// Templates adapter, production CSP, and native HTTP authorization together.
const screenshot = 'https://assets.stashbase.ai/cover.svg';

function serveTemplatesFixture(request, response) {
  const url = new URL(request.url, 'http://fixture');
  if (url.pathname === '/api/templates/index') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      modules: [{
        id: 'image-smoke', name: 'Template image smoke', category: 'research',
        description: 'Published screenshot fixture.',
        dir: 'image-smoke',
        archive: 'https://assets.stashbase.ai/modules/image-smoke.tar.gz',
        screenshot,
      }],
    }));
    return true;
  }
  if (url.pathname !== '/api/templates/image') return false;
  assert.ok(request.headers['x-stashbase-window-id']);
  assert.equal(url.searchParams.get('src'), screenshot);
  response.setHeader('content-type', 'image/svg+xml');
  response.end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="18"><rect width="32" height="18" fill="teal"/></svg>');
  return true;
}

async function checkTemplateImages(window, serverOrigin) {
  const images = await window.webContents.executeJavaScript(`(async () => {
    const waitFor = async (read) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const result = read();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error('Template image fixture did not render');
    };
    const card = await waitFor(() => [...document.querySelectorAll('button')]
      .find(button => button.textContent.includes('Template image smoke')));
    card.scrollIntoView();
    const cover = card.querySelector('img');
    await cover.decode();
    card.click();
    let hero = await waitFor(() => document.querySelector('img[alt="Template image smoke cover"]'));
    const dialog = hero.closest('[role="dialog"]');
    const pictures = [...dialog.querySelectorAll('img')];
    await Promise.all(pictures.map(image => image.decode()));
    return { count: pictures.length, urls: [cover.src, ...pictures.map(image => image.src)],
      widths: [cover.naturalWidth, ...pictures.map(image => image.naturalWidth)], hero: hero.src };
  })()`);
  assert.equal(images.count, 1);
  assert.ok(images.widths.every(width => width === 32));
  assert.ok(images.urls.every(url => url.startsWith(`${serverOrigin}/api/templates/image?src=`)));
  assert.equal(new URL(images.hero).searchParams.get('src'), screenshot);
  console.log('real Electron Templates single cover passed');
}

module.exports = { serveTemplatesFixture, checkTemplateImages };
