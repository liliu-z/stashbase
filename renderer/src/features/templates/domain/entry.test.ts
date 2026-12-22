/** What the shop knows about a module that the published index has not said yet. */
import { describe, expect, it } from 'vite-plus/test';

import { enrichedFromSnapshot, type TemplateEntry } from './entry';

const published: TemplateEntry = {
  about: null,
  author: null,
  authorUrl: null,
  category: 'writing',
  description: 'Draft LinkedIn posts.',
  dir: 'linkedin-posts',
  id: 'linkedin-posts',
  name: 'LinkedIn Posts',
  screenshot: null,
  sourceUrl: null,
};

const bundled: TemplateEntry = {
  ...published,
  about: 'Why it was made.',
  author: 'Alex Chen',
  authorUrl: 'https://github.com/alexchen',
  screenshot: '/api/templates/image?src=bundled',
  sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
};

describe('enrichedFromSnapshot', () => {
  it('fills only the slots the published module left empty', () => {
    expect(enrichedFromSnapshot(published, [bundled])).toMatchObject({
      about: 'Why it was made.',
      author: 'Alex Chen',
      authorUrl: 'https://github.com/alexchen',
      screenshot: '/api/templates/image?src=bundled',
      sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
    });
  });

  it('never overwrites a published value with a bundled one', () => {
    const fresh = { ...published, about: 'A fresh introduction.' };
    expect(enrichedFromSnapshot(fresh, [bundled]).about).toBe('A fresh introduction.');
  });

  it('leaves a module the snapshot has never heard of alone', () => {
    expect(enrichedFromSnapshot({ ...published, id: 'new-module' }, [bundled]).about).toBeNull();
  });

  it('does not backfill bundled onboarding rules when the published module omits them', () => {
    const withOnboarding: TemplateEntry = {
      ...bundled,
      onboarding: { primary: ['building-in-public'] },
    };
    expect(enrichedFromSnapshot(published, [withOnboarding]).onboarding).toBeUndefined();
  });
});
