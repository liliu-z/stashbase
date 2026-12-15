import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it, vi } from 'vite-plus/test';

import { layoutDocx } from './docx-layout';

it('keeps the two-page board interview, its evidence and both Word comments together', async () => {
  const path = resolve(
    import.meta.dirname,
    '../../../../../scripts/fixtures/manual-test/template/project-a/sources/interview.docx',
  );
  const source = new Uint8Array(readFileSync(path));
  // Simulate the dedicated worker's own globals, never replacing the test DOM.
  for (const key of ['document', 'Node', 'DOMParser', 'Range'] as const) {
    vi.stubGlobal(key, globalThis[key]);
  }
  try {
    const { html, css } = await layoutDocx(source.buffer);
    const [cover, figures] = html.split('<aside>')[0]?.split('</section>') ?? [];
    expect(html.match(/<section\b/gu)).toHaveLength(2);
    expect(cover).toContain('width:595.30pt');
    expect(cover).toContain('min-height:841.90pt');
    expect(cover).toContain('cut our quarterly review prep time in half');
    expect(cover).toContain('href="#comment-0"');
    expect(figures).toContain('docx-searchable-token');
    expect(figures).toContain('colspan="4"');
    expect(figures).toContain('data:image/png;base64,');
    expect(figures).toContain('href="#comment-1"');
    expect(html).toContain('Aurora operations team');
    expect(html).toContain('account-level activity log');
    expect(html).not.toContain('>402<');
    expect(css).toContain('p.docx_heading1');
    expect(html).not.toContain('<style');
  } finally {
    vi.unstubAllGlobals();
  }
});
