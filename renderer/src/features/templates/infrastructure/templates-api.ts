/**
 * The Templates index transport.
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
import type { TemplatesPort } from '@/features/templates/application/ports';
import type { TemplateEntry } from '@/features/templates/domain/entry';
import type { HttpClient } from '@/platform/http/client';
import { templateIndexSchema, type TemplateModuleWire } from '@/protocols/http/templates';

const TEMPLATES_INDEX_PATH = '/api/templates/index';
const TEMPLATES_IMAGE_PATH = '/api/templates/image';

/** Published cover URLs are absolute CDN links the renderer may not load.
 *  Local daemon cover routes resolve against the server origin; other relative
 *  assets pass through unchanged. */
function proxied(url: string, serverOrigin: string): string {
  if (/^https?:\/\//iu.test(url)) {
    return new URL(`${TEMPLATES_IMAGE_PATH}?src=${encodeURIComponent(url)}`, serverOrigin).href;
  }
  if (url.startsWith('/api/templates/')) {
    return new URL(url, serverOrigin).href;
  }
  return url;
}

function toEntry(wire: TemplateModuleWire, serverOrigin: string): TemplateEntry {
  return {
    about: wire.about ?? null,
    author: wire.author ?? null,
    authorUrl: wire.authorUrl ?? null,
    category: wire.category,
    dashboard: wire.dashboard ?? null,
    description: wire.description,
    dir: wire.dir,
    id: wire.id,
    name: wire.name,
    ...(wire.onboarding ? { onboarding: wire.onboarding } : {}),
    ...(wire.placement ? { placement: wire.placement } : {}),
    screenshot: wire.screenshot ? proxied(wire.screenshot, serverOrigin) : null,
    sourceUrl: wire.sourceUrl ?? null,
  };
}

export function createTemplatesIndexAdapter(
  client: HttpClient,
  serverOrigin: string,
): Pick<TemplatesPort, 'loadIndex'> {
  return {
    async loadIndex(signal) {
      try {
        const response = await client.request({ path: TEMPLATES_INDEX_PATH, signal });
        if (response.status < 200 || response.status >= 300) return null;
        const index = templateIndexSchema.safeParse(response.body);
        if (!index.success) return null;
        const focusOptions = index.data.onboarding?.focusOptions;
        return {
          ...(focusOptions?.length ? { focusOptions } : {}),
          modules: index.data.modules.map((entry) => toEntry(entry, serverOrigin)),
        };
      } catch {
        return null;
      }
    },
  };
}
