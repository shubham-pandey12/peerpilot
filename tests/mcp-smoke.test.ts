import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedBroker } from "./helpers/isolated-broker.ts";
import { McpStdioClient } from "./helpers/mcp-stdio-client.ts";
import type { Peer } from "../shared/types.ts";

const broker = isolatedBroker("peerpilot MCP ");
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
beforeAll(broker.start);
afterAll(broker.dispose);

for (const type of ["codex", "claude", "antigravity"] as const) {
  test(type + " standalone adapter initializes, discovers tools and registers with the broker", async () => {
    const cwd = await mkdtemp(join(broker.directory, type + "-"));
    const client = await McpStdioClient.spawn([process.execPath, cli, "mcp-server", "--agent-type", type], {
      cwd, env: { MULTIAGENTS_PORT: broker.env.MULTIAGENTS_PORT, PATH: process.env.PATH },
    });
    try {
      const list = await client.request("tools/list", {}) as { tools: { name: string }[] };
      expect(list.tools.map(tool => tool.name)).toContain("list_peers");
      expect(list.tools.map(tool => tool.name)).toContain("set_summary");
      const result = await client.callTool("list_peers", { scope: "machine" });
      expect(result.isError).toBe(false);
      const deadline = Date.now() + 4000;
      let peer: Peer | undefined;
      while (!peer && Date.now() < deadline) {
        const response = await broker.request("/list-peers", { scope: "machine", cwd, git_root: null });
        const peers = await response.json() as Peer[];
        peer = peers.find(candidate => candidate.pid === client.pid);
        if (!peer) await Bun.sleep(25);
      }
      expect(peer).toMatchObject({ agent_type: type, cwd });
    } finally {
      client.kill();
      await client.proc.exited;
    }
  }, 12_000);
}
