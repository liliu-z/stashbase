import { describe, expect, it } from 'vite-plus/test';

import { splitFilenameTail } from './filename-display';

describe('splitFilenameTail', () => {
  it('leaves short names untouched', () => {
    expect(splitFilenameTail('plan.md')).toBeNull();
    expect(splitFilenameTail('notes-v2.pdf')).toBeNull();
    expect(splitFilenameTail('short.markdown')).toBeNull();
  });

  it('preserves trailing version and extension for long filenames without dropping characters', () => {
    const name =
      'Research Paper on Longitudinal Knowledge Management in Local Writing Workspaces 2026-v2.pdf';
    const parts = splitFilenameTail(name);
    expect(parts).not.toBeNull();
    expect(parts?.tail).toBe(' 2026-v2.pdf');
    expect(`${parts?.head}${parts?.tail}`).toBe(name);
  });

  it('splits extensionless names and multi-byte unicode safely without breaking surrogate pairs', () => {
    const emojiName = `项目研究报告-长前缀名称-${'🚀'.repeat(6)}-v2.md`;
    const parts = splitFilenameTail(emojiName);
    expect(parts).not.toBeNull();
    expect(`${parts?.head}${parts?.tail}`).toBe(emojiName);
    expect(parts?.tail.endsWith('-v2.md')).toBe(true);

    const folderName = 'archive-2026-long-nested-folder-name-v2';
    const folderParts = splitFilenameTail(folderName);
    expect(folderParts).not.toBeNull();
    expect(folderParts?.tail).toBe('ame-v2');
    expect(`${folderParts?.head}${folderParts?.tail}`).toBe(folderName);
  });
});
