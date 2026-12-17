/**
 * The web app's own crypto module, vendored unchanged under tests/interop/web-crypto/
 * (dropitx-io/dropitx at 7b9eaef) and used as the independent reference in the
 * interop proof. It keeps the web's `.ts` import specifiers: vitest resolves them,
 * `tsc` under NodeNext rejects them, so the folder is excluded in tsconfig.json and
 * the module is loaded here at run time only. Never edit the vendored files.
 */
const vendored = "./web-crypto/index.js";

/** The vendored web module, typed like the CLI's copy: the two must behave the same. */
export const web: typeof import("../../src/crypto/index.js") = await import(vendored);
