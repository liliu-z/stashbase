import { CrepeBuilder } from '@milkdown/crepe/builder';
import { editorViewCtx } from '@milkdown/kit/core';
import { DOMParser } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { resolveDocumentAsset } from '@/features/documents/domain/link-target';

import { localImages } from './images';

const editors: CrepeBuilder[] = [];

afterEach(async () => {
  for (const editor of editors.splice(0)) await editor.destroy();
  document.body.innerHTML = '';
});

async function mountEditor(markdown: string, path = 'guides/current.md') {
  const root = document.createElement('div');
  document.body.append(root);
  const owner = { folderPath: '/project', path };
  const editor = new CrepeBuilder({ root, defaultValue: markdown }).addFeature(
    localImages((rawSrc) => {
      const target = resolveDocumentAsset(rawSrc, owner);
      return target ? `http://127.0.0.1:8090/asset/__folder/%252Fproject/${target.path}` : null;
    }),
  );
  editors.push(editor);
  await editor.create();
  return { editor, root };
}

describe('Markdown local image resolution', () => {
  it('rewrites relative project image URLs in the DOM without mutating Markdown serialization', async () => {
    const markdown = [
      '[![Website](../assets/badge.svg)](https://stashbase.ai)',
      '',
      '![Diagram](./chart.png "System diagram")',
      '',
      '![Remote](https://img.shields.io/badge/release.svg)',
      '',
      '![Escape](../../outside.png)',
      '',
    ].join('\n');

    const { editor, root } = await mountEditor(markdown);
    const images = [...root.querySelectorAll<HTMLImageElement>('img')];
    const byAlt = new Map(images.map((image) => [image.alt, image]));

    expect(byAlt.get('Website')?.getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/assets/badge.svg',
    );
    expect(byAlt.get('Website')?.getAttribute('data-markdown-src')).toBe('../assets/badge.svg');

    expect(byAlt.get('Diagram')?.getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/guides/chart.png',
    );
    expect(byAlt.get('Diagram')?.getAttribute('data-markdown-src')).toBe('./chart.png');
    expect(byAlt.get('Diagram')?.getAttribute('title')).toBe('System diagram');

    // Remote image renders as an inline placeholder pill instead of a broken <img>.
    expect(byAlt.has('Remote')).toBe(false);
    const remote = root.querySelector<HTMLElement>('span[data-markdown-image="remote"]');
    expect(remote?.textContent).toBe('Remote');
    expect(remote?.getAttribute('data-markdown-src')).toBe(
      'https://img.shields.io/badge/release.svg',
    );
    expect(remote?.getAttribute('role')).toBe('img');
    expect(remote?.getAttribute('aria-label')).toBe('Remote');

    expect(byAlt.get('Escape')?.getAttribute('src')).toBe('../../outside.png');
    expect(byAlt.get('Escape')?.hasAttribute('data-markdown-src')).toBe(false);

    // Underlying Markdown source must stay untouched.
    const serialized = editor.getMarkdown();
    expect(serialized).toContain('![Website](../assets/badge.svg)');
    expect(serialized).toContain('![Diagram](./chart.png "System diagram")');
    expect(serialized).toContain('![Remote](https://img.shields.io/badge/release.svg)');
    expect(serialized).not.toContain('127.0.0.1:8090');
  });

  it('restores original relative and remote Markdown paths when rendered images are parsed back on paste', async () => {
    const { editor, root } = await mountEditor(
      '![Diagram](./chart.png "System diagram")\n\n![Release](https://img.shields.io/badge/release.svg "Latest")\n',
    );
    const view = editor.editor.action((ctx) => ctx.get(editorViewCtx));
    const rendered = root.querySelector('img'); // dom-contract: the image element's own attributes are what copy and paste reads back.
    const remote = root.querySelector('span[data-markdown-image="remote"]'); // dom-contract: the editor publishes this attribute on remote placeholders.
    expect(rendered).not.toBeNull();
    expect(remote).not.toBeNull();
    if (!rendered || !remote) throw new Error('Expected rendered images');

    const wrapper = document.createElement('div');
    wrapper.append(rendered.cloneNode(true), remote.cloneNode(true));
    const parsed = DOMParser.fromSchema(view.state.schema).parse(wrapper);

    const parsedImages: Array<{ src: string; alt: string; title: string }> = [];
    parsed.descendants((node) => {
      if (node.type.name === 'image') {
        parsedImages.push({
          src: String(node.attrs.src),
          alt: String(node.attrs.alt),
          title: String(node.attrs.title),
        });
      }
    });
    expect(parsedImages).toEqual([
      { src: './chart.png', alt: 'Diagram', title: 'System diagram' },
      { src: 'https://img.shields.io/badge/release.svg', alt: 'Release', title: 'Latest' },
    ]);
  });

  it('renders local HTML <picture> and <img> blocks losslessly with theme sources and copy/paste preservation', async () => {
    const pictureBlock = [
      '<picture>',
      '  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/product-preview-dark.png" />',
      '  <source media="(prefers-color-scheme: light)" srcset="assets/readme/product-preview.png" />',
      '  <img alt="StashBase workspace" src="assets/readme/product-preview.png" />',
      '</picture>',
    ].join('\n');
    const imgBlock =
      '<img src="assets/readme/diagram.svg" alt="Diagram" width="480" onerror="alert(1)" />';
    const markdown = `${pictureBlock}\n\n${imgBlock}\n`;

    const { editor, root } = await mountEditor(markdown, 'README.md');

    const picture = root.querySelector('picture'); // dom-contract: <picture> has no role; the browser picks a theme source from this element.
    expect(picture).not.toBeNull();
    const sources = [...(picture?.querySelectorAll('source') ?? [])]; // dom-contract: <source> has no role; its media and srcset choose the theme image.
    expect(sources).toHaveLength(2);
    expect(sources[0]?.getAttribute('media')).toBe('(prefers-color-scheme: dark)');
    expect(sources[0]?.getAttribute('srcset')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/assets/readme/product-preview-dark.png',
    );
    expect(sources[1]?.getAttribute('media')).toBe('(prefers-color-scheme: light)');
    expect(sources[1]?.getAttribute('srcset')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/assets/readme/product-preview.png',
    );
    const pictureImg = picture?.querySelector('img'); // dom-contract: the fallback image must stay inside its <picture>.
    expect(pictureImg?.getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/assets/readme/product-preview.png',
    );
    expect(pictureImg?.getAttribute('alt')).toBe('StashBase workspace');

    const standaloneImg = [...root.querySelectorAll('img')].find((el) => el.alt === 'Diagram'); // dom-contract: the rendered element shows which source attributes survive.
    expect(standaloneImg?.getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%252Fproject/assets/readme/diagram.svg',
    );
    expect(standaloneImg?.getAttribute('width')).toBe('480');
    expect(standaloneImg?.hasAttribute('onerror')).toBe(false);

    // Markdown round-trip preserves the exact raw HTML markup.
    const serialized = editor.getMarkdown();
    expect(serialized).toContain(pictureBlock);
    expect(serialized).toContain(imgBlock);
    expect(serialized).not.toContain('127.0.0.1:8090');

    // Parsing the rendered wrapper back on paste restores verbatim raw HTML.
    const view = editor.editor.action((ctx) => ctx.get(editorViewCtx));
    const htmlSpan = picture?.closest<HTMLElement>('span[data-type="html"]');
    expect(htmlSpan).not.toBeNull();
    if (!htmlSpan) throw new Error('Expected html wrapper');
    const wrapper = document.createElement('div');
    wrapper.append(htmlSpan.cloneNode(true));
    const parsed = DOMParser.fromSchema(view.state.schema).parse(wrapper);
    let parsedHtml: string | null = null;
    parsed.descendants((node) => {
      if (node.type.name === 'html') parsedHtml = String(node.attrs.value);
    });
    expect(parsedHtml).toBe(pictureBlock);
  });

  it('renders remote HTML <picture> and <img> blocks as placeholder pills while keeping unsafe or escaping HTML as plain text', async () => {
    const remotePicture = [
      '<picture>',
      '  <img src="https://example.com/remote.png" alt="Remote banner" />',
      '</picture>',
    ].join('\n');
    const remoteImg = '<img src="https://cdn.example.com/demo.png" width="400" />';
    const markdown = [
      remotePicture,
      '',
      remoteImg,
      '',
      '<picture>',
      '  <script>alert(1)</script>',
      '  <img src="assets/a.png" alt="Unsafe" />',
      '</picture>',
      '',
      '<img src="../../escape.png" alt="Escape" />',
      '',
    ].join('\n');

    const { editor, root } = await mountEditor(markdown, 'README.md');
    expect(root.querySelector('picture')).toBeNull(); // dom-contract: no <picture> element may be created from remote or unsafe HTML.
    expect(root.querySelector('img')).toBeNull(); // dom-contract: an <img> element would load the remote or escaping file.
    expect(root.querySelector('script')).toBeNull(); // dom-contract: script elements have no role and must never reach the page.

    const pills = [...root.querySelectorAll<HTMLElement>('.stashbase-remote-image')];
    expect(pills.map((pill) => pill.textContent)).toEqual(['Remote banner', 'cdn.example.com']);
    expect(root.textContent).toContain('../../escape.png');

    // Original HTML markup survives serialization and paste round-trips verbatim.
    const serialized = editor.getMarkdown();
    expect(serialized).toContain(remotePicture);
    expect(serialized).toContain(remoteImg);

    const view = editor.editor.action((ctx) => ctx.get(editorViewCtx));
    const htmlSpan = pills[0]?.closest<HTMLElement>('span[data-type="html"]');
    expect(htmlSpan).not.toBeNull();
    if (!htmlSpan) throw new Error('Expected html wrapper');
    const wrapper = document.createElement('div');
    wrapper.append(htmlSpan.cloneNode(true));
    const parsed = DOMParser.fromSchema(view.state.schema).parse(wrapper);
    let parsedHtml: string | null = null;
    parsed.descendants((node) => {
      if (node.type.name === 'html') parsedHtml = String(node.attrs.value);
    });
    expect(parsedHtml).toBe(remotePicture);
  });
});
