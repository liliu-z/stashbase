/** Bundled modules render before the network answers and remain usable offline. */
import type { GalleryEntry } from './entry';

export const GALLERY_SNAPSHOT: readonly GalleryEntry[] = [
  {
    about:
      'Post on LinkedIn consistently with a ghostwriter that draws on your shared project context and learns how you write on LinkedIn.\n\n1. Set up: say "Set me up." to share your background once, then answer two quick questions about your LinkedIn audience and topics. Drop past LinkedIn posts into linkedin-posts/context/past-posts/ so it matches your voice.\n\n2. Capture ideas: say "I have an idea: …" to save a thought right away, or ask "What should I post?" to turn your recent notes in context/work/ and your inbox into post angles.\n\n3. Draft: say "Write a LinkedIn post about …" and it drafts in your voice with concrete details from your work, asking for anything missing instead of inventing it.\n\nEverything stays in ordinary Markdown files under linkedin-posts/ (ideas, drafts, and posted archive) so you can read, edit, or refine anytime.',
    author: 'liliu-z',
    category: 'writing',
    description: 'Turn work notes and ideas into LinkedIn posts that sound like you.',
    dir: 'linkedin-posts',
    id: 'linkedin-posts',
    name: 'LinkedIn Posts',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
  },
];
