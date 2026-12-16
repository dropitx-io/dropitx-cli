// Runs before every test file. A test that forgot to point the CLI at its stub would
// fall back to the real API address, so no test may fetch beyond this machine.
const loopback = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!loopback.has(new URL(target).hostname)) {
    throw new Error(`Tests are network-free and never reach the real API: refused a request to ${new URL(target).origin}.`);
  }
  return realFetch(input, init);
}) as typeof fetch;
