import { describe, expect, it } from 'vite-plus/test';

import { isReadingFont, READING_FONT_CHOICES, spellcheckLanguageLabel } from './appearance';

describe('isReadingFont', () => {
  it('accepts shipped reading fonts and refuses unknown values', () => {
    for (const choice of READING_FONT_CHOICES) {
      expect(isReadingFont(choice.value)).toBe(true);
    }
    expect(isReadingFont('custom')).toBe(false);
    expect(isReadingFont('')).toBe(false);
  });
});

describe('spellcheckLanguageLabel', () => {
  it('names a language and keeps a code it cannot name', () => {
    expect(spellcheckLanguageLabel('en-US')).toBe('English (United States)');
    expect(spellcheckLanguageLabel('zz-invalid-!')).toBe('zz-invalid-!');
  });
});
