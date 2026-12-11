/**
 * The Gallery index transport.
 *
 * Both the published module index and covers cross the daemon's proxy. The
 * packaged app origin serves bundled files, so proxy URLs use the server origin.
 * The proxy bounds which external hosts the shop can reach.
 *
 * Nothing here throws. An unreachable index and an unreadable one are the same
 * outcome to a shop that always has the bundled snapshot to fall back to, and
 * the route already answers total failure with a success envelope carrying an
 * error envelope so an offline session prints no console error. Treating a
 * refusal as an exception would put that error back.
 */
import type { GalleryPort } from '@/features/gallery/application/ports';
import type { GalleryEntry } from '@/features/gallery/domain/entry';
import type { HttpClient } from '@/platform/http/client';
import { galleryIndexSchema, type GalleryModuleWire } from '@/protocols/http/gallery';

const GALLERY_INDEX_PATH = '/api/gallery/index';
const GALLERY_IMAGE_PATH = '/api/gallery/image';

/** Published cover URLs are absolute CDN links the renderer may not load.
 *  Local daemon cover routes resolve against the server origin; other relative
 *  assets pass through unchanged. */
function proxied(url: string, serverOrigin: string): string {
  if (/^https?:\/\//iu.test(url)) {
    return new URL(`${GALLERY_IMAGE_PATH}?src=${encodeURIComponent(url)}`, serverOrigin).href;
  }
  if (url.startsWith('/api/gallery/')) {
    return new URL(url, serverOrigin).href;
  }
  return url;
}

function toEntry(wire: GalleryModuleWire, serverOrigin: string): GalleryEntry {
  return {
    about: wire.about ?? null,
    author: wire.author ?? null,
    authorUrl: wire.authorUrl ?? null,
    category: wire.category,
    description: wire.description,
    dir: wire.dir,
    id: wire.id,
    name: wire.name,
    screenshot: wire.screenshot ? proxied(wire.screenshot, serverOrigin) : null,
    sourceUrl: wire.sourceUrl ?? null,
  };
}

export function createGalleryIndexAdapter(
  client: HttpClient,
  serverOrigin: string,
): Pick<GalleryPort, 'loadIndex'> {
  return {
    async loadIndex(signal) {
      try {
        const response = await client.request({ path: GALLERY_INDEX_PATH, signal });
        if (response.status < 200 || response.status >= 300) return null;
        const index = galleryIndexSchema.safeParse(response.body);
        if (!index.success) return null;
        return {
          modules: index.data.modules.map((entry) => toEntry(entry, serverOrigin)),
        };
      } catch {
        return null;
      }
    },
  };
}
