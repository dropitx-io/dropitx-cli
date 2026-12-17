/**
 * The MCP server over real stdio: the compiled `dropitx mcp` runs as a child process and
 * the SDK's stdio client talks to it. The four vault tools work there, the ten page
 * tools are still listed, and nothing the child writes to stderr holds a secret.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeApi, PASSPHRASE, spellings, startFakeApi } from "../fake-api.js";
import { useIsolatedHome } from "../helpers.js";

useIsolatedHome();

let api: FakeApi;
afterEach(async () => {
  await api?.close();
});

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

/**
 * Compiles src/ into a fresh package folder outside the working tree, laid out as an
 * installed package: the real package.json (the compiled code reads its version from
 * there, and it says the modules are ESM), node_modules to import from, and dist/.
 * The repo's own dist/ is never touched.
 */
function compile(): string {
  const pkg = mkdtempSync(join(tmpdir(), "dropitx-stdio-"));
  const dist = join(pkg, "dist");
  execFileSync(process.execPath, [join(process.cwd(), "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json", "--outDir", dist], { stdio: "pipe" });
  copyFileSync(join(process.cwd(), "package.json"), join(pkg, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(pkg, "node_modules"), "dir");
  return dist;
}

describe("dropitx mcp over stdio", () => {
  it(
    "lists the fourteen tools and runs the four vault tools",
    async () => {
      api = await startFakeApi();
      const dist = compile();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(dist, "cli.js"), "mcp"],
        env: {
          HOME: process.env.HOME as string,
          PATH: process.env.PATH as string,
          DROPITX_API_URL: api.stub.url,
          DROPITX_API_KEY: "shk_test",
          DROPITX_PASSPHRASE: PASSPHRASE,
        },
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const client = new Client({ name: "test", version: "0" });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual(
          ["add_comment", "get_page", "get_revision", "list_comments", "list_pages", "list_revisions", "publish_page", "restore_revision", "update_page", "delete_page", "vault_backlinks", "vault_read", "vault_search", "vault_write"].sort(),
        );

        const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => (await client.callTool({ name, arguments: args })) as ToolResult;
        const parsed = (result: ToolResult): Record<string, unknown> => JSON.parse(result.content[0]!.text) as Record<string, unknown>;

        const written = await call("vault_write", { path: "stdio/plan.md", body: "Written over stdio.", title: "Stdio plan", tags: ["work"] });
        expect(written.isError).toBeUndefined();
        expect(parsed(written)).toMatchObject({ path: "stdio/plan.md", revision: 1, pushed: true });
        expect(parsed(await call("vault_write", { path: "stdio/link.md", body: "See [[stdio/plan]]." }))).toMatchObject({ pushed: true });

        const found = parsed(await call("vault_search", { query: "stdio" }));
        expect((found.results as { path: string }[]).map((note) => note.path)).toEqual(["stdio/link.md", "stdio/plan.md"]);
        const read = parsed(await call("vault_read", { path: "stdio/plan.md" }));
        expect(read).toMatchObject({ title: "Stdio plan", tags: ["work"], body: "Written over stdio.", revision: 1 });
        // Every vault tool result carries the push-backs of its call: none here.
        expect([found.pushed_back, read.pushed_back]).toEqual([[], []]);
        expect(parsed(await call("vault_backlinks", { path: "stdio/plan.md" }))).toEqual({
          path: "stdio/plan.md",
          pushed_back: [],
          // Line 5 of the stored text: four lines of front matter (the save count included) come first.
          backlinks: [{ from_path: "stdio/link.md", from_title: "link", line: 5, text: "See [[stdio/plan]]." }],
        });

        for (const secret of [PASSPHRASE, ...spellings(api.state.account!.masterKey), ...[...api.state.vaults.values()].flatMap((vault) => [...vault.items.values()].map((item) => item.dekWrapped ?? ""))]) {
          expect(stderr.includes(secret), "a secret on stderr").toBe(false);
        }
        expect(stderr).toBe("");
      } finally {
        await client.close();
        rmSync(join(dist, ".."), { recursive: true, force: true });
      }
    },
    120_000,
  );
});
