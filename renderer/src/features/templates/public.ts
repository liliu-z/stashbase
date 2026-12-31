/**
 * The Templates feature's whole surface to `renderer/src/app`.
 *
 * The shop is composed rather than routed: the band is a slot the bare
 * window's welcome screen renders, and the overlay is opened by the workspace
 * sidebar. Both take the same entries and the same open handler, so there is
 * one shop with two frames rather than two shops.
 */
export type { TemplatesIndex, TemplatesPort } from './application/ports';
export { splitTemplateShelf, type TemplateEntry } from './domain/entry';
export { createTemplatesIndexAdapter } from './infrastructure/templates-api';
export { useTemplates } from './hooks/use-templates';
export { CustomTemplateAction } from './ui/custom-action';
export { TemplatesOverlay } from './ui/overlay';
export type { TemplateTargetProject } from './ui/detail';
export { TemplatesShop } from './ui/shop';
