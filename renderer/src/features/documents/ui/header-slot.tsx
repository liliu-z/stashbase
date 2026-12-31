/**
 * Shares the workspace's 40px document header with whichever viewer sits in
 * front. A viewer renders its trailing controls through `DocumentHeaderActions`
 * so the breadcrumb and view controls share one band aligned with the Chat
 * header across the seam; rendered standalone (tests, stories), it falls back
 * to the viewer's own local header.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface DocumentHeaderSlot {
  /** The DOM container at the right end of the 40px document header bar. */
  container: HTMLElement | null;
  /** Suppress the desktop cross-project read-only notice inside published read-only workspaces. */
  hideReadOnlyBanner: boolean;
  /** True when the enclosing DocumentWorkspace owns the header bar. */
  hosted: boolean;
  /** True for the visible front tab; hidden retained tabs never portal into
   *  the shared bar. */
  isFront: boolean;
}

const UNHOSTED_SLOT: DocumentHeaderSlot = {
  container: null,
  hideReadOnlyBanner: false,
  hosted: false,
  isFront: true,
};

const DocumentHeaderContext = createContext<DocumentHeaderSlot>(UNHOSTED_SLOT);

export function DocumentHeaderSlotProvider({
  children,
  container,
  hideReadOnlyBanner = false,
  isFront,
}: {
  children: ReactNode;
  container: HTMLElement | null;
  hideReadOnlyBanner?: boolean | undefined;
  isFront: boolean;
}) {
  const value = useMemo<DocumentHeaderSlot>(
    () => ({ container, hideReadOnlyBanner, hosted: true, isFront }),
    [container, hideReadOnlyBanner, isFront],
  );
  return <DocumentHeaderContext.Provider value={value}>{children}</DocumentHeaderContext.Provider>;
}

export function useDocumentHeaderSlot(): DocumentHeaderSlot {
  return useContext(DocumentHeaderContext);
}

/** Portals trailing controls into the workspace's 40px header bar when hosted
 *  on the front tab, suppresses them on hidden retained tabs, and renders
 *  `fallback` when the viewer stands alone outside a workspace. */
export function DocumentHeaderActions({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const { container, hosted, isFront } = useDocumentHeaderSlot();
  if (!hosted) return <>{fallback ?? children}</>;
  if (!isFront || !container) return null;
  return createPortal(children, container);
}
