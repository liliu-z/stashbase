import { describe, expect, it } from 'vite-plus/test';

import { sanitizeDocxHtml, sanitizeDocxPages } from '@/contracts/html-sanitization';

describe('DOCX preview sanitization', () => {
  it('keeps Word layout but never loads CSS resources, external images or active content', () => {
    const html = sanitizeDocxPages(`
      <header style="font-family:Georgia;color:#155555;background:url(https://example.com)">Quote</header>
      <article><p style="text-align:right;background-image:image-set('x' 1x)">€ 1.200</p></article>
      <style>@import "x"</style><iframe src="remote"></iframe>
      <img src="track.png"><img src="https://example.com/track.png">
      <img src="data:image/svg+xml;base64,PHN2Zz4=">
      <img src="data:image/png;base64,aGVsbG8=" onerror="alert(1)">
      <a href="javascript:alert(1)">Link</a>
    `);
    expect(html).toContain('font-family:Georgia;color:#155555');
    expect(html).toContain('text-align:right');
    expect(html).toContain('data:image/png;base64,aGVsbG8=');
    expect(html).not.toMatch(/background|track|example|svg|alert|style>|iframe|@import/u);
  });

  it('keeps document structure and safe embedded images while removing executable content', () => {
    const html = sanitizeDocxHtml(`
      <h1 onclick="alert('x')">Report</h1>
      <script>globalThis.compromised = true</script>
      <a href="javascript:alert('x')">Unsafe</a>
      <img src="data:text/html;base64,PHNjcmlwdD4=" alt="bad">
      <img src="data:image/png;base64,aGVsbG8=" alt="chart">
    `);

    expect(html).toContain('<h1>Report</h1>');
    expect(html).toContain('data:image/png;base64,aGVsbG8=');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
  });
});
