import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";

export function isolatedBroker(prefix: string, options: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  const url = "http://127.0.0.1:" + port;
  const env = { ...process.env, ...options, MULTIAGENTS_PORT: String(port), MULTIAGENTS_DB: join(directory, "peers.db") };
  let processHandle: Subprocess | undefined;
  let reserved = true;
  async function start() {
    if (reserved) {
      reservation.stop();
      reserved = false;
    }
    processHandle = Bun.spawn([process.execPath, fileURLToPath(new URL("../../broker.ts", import.meta.url))], {
      env, stdout: "ignore", stderr: "inherit",
    });
    const deadline = Date.now() + 5000;
    while (processHandle.exitCode === null && Date.now() < deadline) {
      try {
        const response = await fetch(url + "/health", { signal: AbortSignal.timeout(250) });
        const health = await response.json() as { pid?: number };
        if (response.ok && health.pid === processHandle.pid) return;
      } catch { /* broker is still starting */ }
      await Bun.sleep(50);
    }
    throw new Error("Test broker did not become ready on " + url);
  }
  async function stop() {
    // Fixtures register synthetic peer PIDs. Avoid the broker shutdown handler that signals peers.
    if (processHandle?.exitCode === null) processHandle.kill("SIGKILL");
    await processHandle?.exited;
    processHandle = undefined;
  }
  async function dispose() {
    if (reserved) reservation.stop();
    await stop();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
  async function request(route: string, body: unknown) {
    return fetch(url + route, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
  }
  return { directory, env, url, start, stop, dispose, request, get pid() { return processHandle?.pid; } };
}
