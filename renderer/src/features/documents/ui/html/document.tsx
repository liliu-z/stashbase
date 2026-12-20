/**
 * HTML previews render inside a sandboxed frame: the archived page's own
 * markup never runs in the renderer, and every link it offers is routed back
 * through the workspace's navigation callbacks.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useStore } from 'zustand';

import type { HtmlDataSession } from '@/features/documents/application/html-data-session';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { DocumentAsset } from '@/features/documents/application/ports';
import { resolveDocumentLink } from '@/features/documents/domain/link-target';
import { LinkFailureNotice } from '@/features/documents/ui/link-failure-notice';
import type {
  DocumentNavigationTarget,
  HtmlVideoExport,
} from '@/features/documents/ui/source/viewer';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';

import { createHtmlFrameFindController } from './find-controller';
import { scrollPosition, usePageReady, type ScrollPosition } from './page-ready';
import { usePreviewLayers } from './preview-layers';
import { forwardHtmlTabCommand } from './tab-command';
import { PreviewUpdateStatus } from './update-status';
import { useHtmlDataBridge } from './use-data-bridge';

interface FrameLinkMessage {
  href: string;
  type: 'stashbase-nav' | 'stashbase-open-external';
}

function frameLinkMessage(value: unknown): FrameLinkMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  if (
    (message.type !== 'stashbase-nav' && message.type !== 'stashbase-open-external') ||
    typeof message.href !== 'string' ||
    message.href.length === 0 ||
    message.href.length > 8_192
  ) {
    return null;
  }
  return { href: message.href, type: message.type };
}

const MAX_EXPORT_BYTES = 25 * 1024 * 1024;
const EXPORT_ARM_WINDOW_MS = 60_000;
const ALLOWED_EXPORT_MIME = new Set(['video/mp4', 'video/webm']);
const SAFE_SUBDIR_RE = /^[a-zA-Z0-9_-]{1,40}$/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function hasExpectedVideoSignature(data: ArrayBuffer, mimeType: string): boolean {
  const bytes = new Uint8Array(data, 0, Math.min(data.byteLength, 12));
  if (mimeType === 'video/mp4') {
    // ISO BMFF box header: bytes 4..7 are ASCII "ftyp".
    return (
      bytes.byteLength >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    );
  }
  if (mimeType === 'video/webm') {
    // EBML header magic bytes: 1A 45 DF A3.
    return (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }
  return false;
}

function parseVideoExportMessage(
  message: Record<string, unknown>,
): (HtmlVideoExport & { id?: number | undefined }) | null {
  if (message.type !== 'stashbase-export-file') return null;
  const rawName = typeof message.filename === 'string' ? message.filename.trim() : '';
  const rawMime =
    typeof message.mimeType === 'string' ? (message.mimeType.split(';')[0]?.trim() ?? '') : '';
  if (!rawName || !rawMime || !ALLOWED_EXPORT_MIME.has(rawMime)) return null;
  if (!(message.data instanceof ArrayBuffer) || message.data.byteLength === 0) return null;
  if (message.data.byteLength > MAX_EXPORT_BYTES) return null;
  if (!hasExpectedVideoSignature(message.data, rawMime)) return null;
  const expectedExt = rawMime === 'video/mp4' ? '.mp4' : '.webm';
  const rawBase = rawName
    .replace(/\.[^.]+$/u, '')
    .replace(/[^a-zA-Z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
  const base = rawBase && !WINDOWS_RESERVED_NAME_RE.test(rawBase) ? rawBase : 'export';
  const rawSubdir = typeof message.subdir === 'string' ? message.subdir.trim() : '';
  const subdir =
    SAFE_SUBDIR_RE.test(rawSubdir) && !WINDOWS_RESERVED_NAME_RE.test(rawSubdir)
      ? rawSubdir
      : undefined;
  const id = Number.isSafeInteger(message.id) ? (message.id as number) : undefined;
  return {
    data: message.data,
    filename: `${base}${expectedExt}`,
    ...(id !== undefined ? { id } : {}),
    mimeType: rawMime,
    ...(subdir ? { subdir } : {}),
  };
}

function hasUserActivation(): boolean {
  return globalThis.navigator.userActivation?.isActive === true;
}

function resolvedViewerTheme(): 'dark' | 'light' {
  const root = globalThis.document.documentElement;
  if (root.classList.contains('dark')) return 'dark';
  if (root.classList.contains('light')) return 'light';
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export interface SandboxedHtmlFrameProps {
  data?: HtmlDataSession | undefined;
  active: boolean;
  name: string;
  navigation: DocumentNavigationRuntime;
  onNavigate(target: DocumentNavigationTarget): void;
  onOpenExternal(href: string): Promise<boolean>;
  onSaveHtmlExport?:
    | ((source: SourceReference, file: HtmlVideoExport) => Promise<string | null>)
    | undefined;
  /** Called once a page loading behind another is ready to replace it. */
  onReady?: (() => void) | undefined;
  /** The reading position: the active page records it, a replacement restores it. */
  scrollRef?: RefObject<ScrollPosition | null> | undefined;
  source: SourceReference;
  tabId: string;
  trustedLinks?: boolean;
  url: string;
}

/**
 * Compatibility HTML runs with an opaque origin. Its scripts can render the
 * document but receive no same-origin access, preload bridge, navigation,
 * popup, form, download, or permission capability.
 */
export function SandboxedHtmlFrame({
  active,
  data,
  name,
  navigation,
  onNavigate,
  onOpenExternal,
  onSaveHtmlExport,
  onReady,
  scrollRef,
  source,
  tabId,
  trustedLinks = false,
  url,
}: SandboxedHtmlFrameProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const ready = usePageReady(frameRef, onReady, scrollRef);
  useHtmlDataBridge(frameRef, data, url, active, ready.requests);
  const activeRef = useRef(active);
  activeRef.current = active;
  const loadedRef = useRef(false);
  const ownerRef = useRef(Symbol(tabId));
  const exportArmedUntilRef = useRef(0);
  const [prevUrl, setPrevUrl] = useState(url);
  const [linkFailed, setLinkFailed] = useState(false);
  if (prevUrl !== url) {
    setPrevUrl(url);
    setLinkFailed(false);
  }
  const pendingAnchor = useStore(navigation.store, (state) =>
    state.pendingAnchor?.tabId === tabId ? state.pendingAnchor.id : null,
  );

  useEffect(() => {
    loadedRef.current = false;
  }, [url]);

  useEffect(() => {
    if (!active) return;
    const postTheme = () => {
      frameRef.current?.contentWindow?.postMessage(
        { theme: resolvedViewerTheme(), type: 'stashbase-theme' },
        '*',
      );
    };
    const preference = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    preference?.addEventListener('change', postTheme);
    const observer = new MutationObserver(postTheme);
    observer.observe(globalThis.document.documentElement, {
      attributeFilter: ['class'],
      attributes: true,
    });
    postTheme();
    return () => {
      preference?.removeEventListener('change', postTheme);
      observer.disconnect();
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const exportUrls = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
    const controller = createHtmlFrameFindController(() => frameRef.current?.contentWindow ?? null);
    const release = navigation.claimFind(tabId, ownerRef.current, controller);
    const triggerBlobDownload = (file: HtmlVideoExport) => {
      const objectUrl = URL.createObjectURL(new Blob([file.data], { type: file.mimeType }));
      const anchor = globalThis.document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = file.filename;
      anchor.style.display = 'none';
      globalThis.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      const timer = globalThis.setTimeout(() => {
        exportUrls.delete(objectUrl);
        URL.revokeObjectURL(objectUrl);
      }, 10_000);
      exportUrls.set(objectUrl, timer);
    };
    const receive = (event: MessageEvent) => {
      if (!activeRef.current || event.source !== frameRef.current?.contentWindow) return;
      if (controller.accept(event.data)) return;
      if (!event.data || typeof event.data !== 'object') return;
      const message = event.data as Record<string, unknown>;
      if (forwardHtmlTabCommand(frameRef.current, message)) return;
      if (message.type === 'stashbase-open-find') {
        navigation.openFind();
        return;
      }
      if (message.type === 'stashbase-find-step') {
        if (message.dir === 'prev') navigation.findPrevious();
        else if (message.dir === 'next') navigation.findNext();
        return;
      }
      if (message.type === 'stashbase-scroll-position') {
        const position = scrollPosition(message);
        if (scrollRef && position) scrollRef.current = position;
        return;
      }
      if (message.type === 'stashbase-export-arm') {
        if (hasUserActivation()) {
          exportArmedUntilRef.current = Date.now() + EXPORT_ARM_WINDOW_MS;
        }
        return;
      }
      if (message.type === 'stashbase-export-file') {
        const videoExport = parseVideoExportMessage(message);
        const targetWindow = frameRef.current?.contentWindow ?? null;
        const rawId = Number.isSafeInteger(message.id) ? (message.id as number) : undefined;
        const replyExport = (payload: { error?: string; path?: string }) => {
          if (!disposed && targetWindow && targetWindow === frameRef.current?.contentWindow) {
            targetWindow.postMessage(
              { ...payload, id: videoExport?.id ?? rawId, type: 'stashbase-export-result' },
              '*',
            );
          }
        };
        if (!videoExport) {
          replyExport({ error: 'The exported video could not be validated.' });
          return;
        }
        const armed = Date.now() <= exportArmedUntilRef.current || hasUserActivation();
        exportArmedUntilRef.current = 0;
        if (!armed) {
          replyExport({ error: 'Click the export button to save the video.' });
          return;
        }
        if (onSaveHtmlExport) {
          void onSaveHtmlExport(source, videoExport)
            .then((savedPath) => {
              if (disposed) return;
              if (savedPath) {
                replyExport({ path: savedPath });
              } else {
                triggerBlobDownload(videoExport);
                replyExport({});
              }
            })
            .catch(() => {
              replyExport({ error: 'Could not save the video.' });
            });
        } else {
          triggerBlobDownload(videoExport);
          replyExport({});
        }
        return;
      }

      const link = frameLinkMessage(message);
      if (!link || (!trustedLinks && !hasUserActivation())) return;
      if (link.type === 'stashbase-nav') {
        const target = resolveDocumentLink(link.href, source);
        if (target.kind === 'anchor') onNavigate({ anchor: target.id, source });
        else if (target.kind === 'phrase') onNavigate({ phrase: target.phrase, source });
        else if (target.kind === 'source') {
          onNavigate({ anchor: target.anchor, phrase: target.phrase, source: target.source });
        }
        return;
      }

      let external: URL;
      try {
        external = new URL(link.href);
      } catch {
        // swallowed: a link the document authored that is not a URL at all is
        // not ours to open, and there is nothing to tell the reader about it.
        return;
      }
      if (
        (external.protocol !== 'http:' && external.protocol !== 'https:') ||
        external.origin === new URL(url).origin
      ) {
        return;
      }
      setLinkFailed(false);
      void onOpenExternal(external.href)
        .then((opened) => setLinkFailed(!opened))
        .catch(() => setLinkFailed(true));
    };
    globalThis.addEventListener('message', receive);
    return () => {
      disposed = true;
      exportArmedUntilRef.current = 0;
      globalThis.removeEventListener('message', receive);
      for (const [objectUrl, timer] of exportUrls) {
        globalThis.clearTimeout(timer);
        URL.revokeObjectURL(objectUrl);
      }
      exportUrls.clear();
      release();
      controller.dispose();
    };
  }, [
    active,
    navigation,
    onNavigate,
    onOpenExternal,
    onSaveHtmlExport,
    scrollRef,
    source,
    tabId,
    trustedLinks,
    url,
  ]);

  useEffect(() => {
    if (!active || !loadedRef.current || !pendingAnchor) return;
    frameRef.current?.contentWindow?.postMessage(
      { id: pendingAnchor, type: 'stashbase-scroll' },
      '*',
    );
    navigation.consumeAnchor(tabId, pendingAnchor);
  }, [active, navigation, pendingAnchor, tabId]);

  const loaded = () => {
    loadedRef.current = true;
    if (data) frameRef.current?.contentWindow?.postMessage({ type: 'stashbase-data-ready' }, '*');
    frameRef.current?.contentWindow?.postMessage(
      { theme: resolvedViewerTheme(), type: 'stashbase-theme' },
      '*',
    );
    ready.loaded();
    // A replacement loading behind the shown page takes anchors and Find
    // once it is shown.
    if (!activeRef.current) return;
    const state = navigation.store.getState();
    if (state.pendingAnchor?.tabId === tabId) {
      frameRef.current?.contentWindow?.postMessage(
        { id: state.pendingAnchor.id, type: 'stashbase-scroll' },
        '*',
      );
      navigation.consumeAnchor(tabId, state.pendingAnchor.id);
    }
    if (state.find.open && state.find.query) navigation.setFindQuery(state.find.query);
  };

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <LinkFailureNotice failed={linkFailed} onDismiss={() => setLinkFailed(false)} />
      <iframe
        className="block size-full border-0 bg-white"
        onLoad={loaded}
        ref={frameRef}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts"
        src={url}
        title={`${name} HTML preview`}
      />
    </div>
  );
}

export function HtmlDocument({
  active,
  data,
  name,
  navigation,
  onNavigate,
  onOpenExternal,
  onSaveHtmlExport,
  resource,
  revision = 0,
  source,
  tabId,
}: Omit<SandboxedHtmlFrameProps, 'onReady' | 'scrollRef' | 'trustedLinks' | 'url'> & {
  resource: DocumentAsset;
  /** Counts data changes made outside the page; each one loads it again. */
  revision?: number | undefined;
}) {
  // The URL carries the source version and path; a renamed page loads again too.
  const preview = usePreviewLayers(`${resource.url}#${revision}`, resource.url, active);
  const scrollRef = useRef<ScrollPosition | null>(null);
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden border-t border-border">
      {preview.layers.map((layer) => (
        <div
          className={cn(
            'absolute inset-0 flex flex-col transition-opacity duration-base',
            layer.state === 'loading' && 'pointer-events-none opacity-0',
          )}
          // The page being replaced takes no input, so nothing typed into it
          // is missing from the page that replaces it.
          inert={layer.state !== 'shown' || preview.replacing}
          key={layer.id}
        >
          <SandboxedHtmlFrame
            active={active && layer.state === 'shown'}
            data={data}
            name={name}
            navigation={navigation}
            onNavigate={onNavigate}
            onOpenExternal={onOpenExternal}
            onSaveHtmlExport={onSaveHtmlExport}
            onReady={() => preview.reveal(layer.id)}
            scrollRef={scrollRef}
            source={source}
            tabId={tabId}
            url={layer.url}
          />
        </div>
      ))}
      <PreviewUpdateStatus status={preview.status} />
    </div>
  );
}
