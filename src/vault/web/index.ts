/**
 * The vault item format, version 1.
 * Spec: docs/vault-item-format.md. Pure functions only: no DOM, no network,
 * no storage, no crypto — those live in later modules. An error or a result
 * carries a code and a position, never note text.
 */

export * from "./text.js";
export * from "./fold.js";
export * from "./path.js";
export * from "./frontmatter.js";
export * from "./note.js";
export * from "./tags.js";
export * from "./links.js";
export * from "./savecount.js";
export * from "./container.js";
export { scanBody } from "./text-scan.js";
export type { BodyScan, BacktickRun, Range as ScanRange } from "./text-scan.js";
