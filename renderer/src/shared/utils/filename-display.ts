/**
 * Split a long filename or folder name into a truncatable head and a fixed
 * tail so narrow surfaces keep both the start and the distinguishing ending
 * (such as `-2026-v2.pdf`) visible without removing characters from the DOM.
 *
 * Returns `null` when the name is short enough that standard end truncation
 * already keeps its identity clear.
 */
export function splitFilenameTail(name: string): { head: string; tail: string } | null {
  const chars = Array.from(name);
  if (chars.length <= 16) return null;

  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0) {
    const ext = name.slice(lastDot);
    const extChars = Array.from(ext);
    if (extChars.length <= 12) {
      const stemChars = Array.from(name.slice(0, lastDot));
      if (stemChars.length <= 8) return null;
      const keepStem = Math.min(8, Math.max(4, Math.floor(stemChars.length / 4)));
      const head = stemChars.slice(0, stemChars.length - keepStem).join('');
      const tail = stemChars.slice(stemChars.length - keepStem).join('') + ext;
      return head && tail ? { head, tail } : null;
    }
  }

  const keep = 6;
  const head = chars.slice(0, chars.length - keep).join('');
  const tail = chars.slice(chars.length - keep).join('');
  return head && tail ? { head, tail } : null;
}
