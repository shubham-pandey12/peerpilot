#!/usr/bin/env bun
/**
 * Web Dashboard tests — validates the dashboard server starts, serves HTML,
 * accepts WebSocket connections, and pushes broker state to clients.
 *
 * Requires a real broker on a test port (same pattern as session-lifecycle.test.ts).
 */

import { test, expect, beforeAll, afterAll, describe } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function reservePort() {
  return Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
}

const brokerReservation = reservePort();
const dashboardReservation = reservePort();
const BROKER_PORT = brokerReservation.port;
const DASHBOARD_PORT = dashboardReservation.port;
const tempDir = mkdtempSync(join(tmpdir(), "peerpilot dashboard "));
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const DASHBOARD_URL = `http://127.0.0.1:${DASHBOARD_PORT}`;
let brokerProc: import("bun").Subprocess | null = null;
let dashboardProc: import("bun").Subprocess | null = null;
let testCounter = 0;

function uid(prefix = "test"): string {
  return `${prefix}-${Date.now()}-${++testCounter}`;
}

async function brokerPost(path: string, body: any): Promise<any> {
  const res = await fetch(`${BROKER_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

beforeAll(async () => {
  // Start broker on test port
  brokerReservation.stop();
  const brokerPath = fileURLToPath(new URL("../broker.ts", import.meta.url));
  const tmpDb = join(tempDir, "peers.db");
  brokerProc = Bun.spawn([process.execPath, brokerPath], {
    env: { ...process.env, MULTIAGENTS_PORT: String(BROKER_PORT), MULTIAGENTS_DB: tmpDb },
    stdout: "pipe",
    stderr: "inherit",
  });

  await waitForService(BROKER_URL, brokerProc);

  // Create a test session so the dashboard has data to show
  await brokerPost("/sessions/create", {
    id: "dash-test-session",
    name: "Dashboard Test",
    project_dir: "/tmp/dash-test",
  });

  await brokerPost("/slots/create", {
    session_id: "dash-test-session",
    display_name: "Test-Agent",
    agent_type: "claude",
    role: "Software Engineer",
  });

  // Start web dashboard
  dashboardReservation.stop();
  const dashPath = fileURLToPath(new URL("../dashboard/server.ts", import.meta.url));
  dashboardProc = Bun.spawn([process.execPath, dashPath, "dash-test-session"], {
    env: {
      ...process.env,
      MULTIAGENTS_PORT: String(BROKER_PORT),
      MULTIAGENTS_WEB_PORT: String(DASHBOARD_PORT),
      // Prevent auto-open browser during tests
      MULTIAGENTS_NO_OPEN: "1",
    },
    stdout: "pipe",
    stderr: "inherit",
  });

  await waitForService(DASHBOARD_URL, dashboardProc);
}, 15_000);

async function waitForService(url: string, proc: import("bun").Subprocess) {
  for (let i = 0; i < 50 && proc.exitCode === null; i++) {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(250) });
      if (res.ok) {
        const health = await res.json() as { pid?: number };
        if (health.pid === proc.pid) return;
      }
    } catch { /* not ready */ }
    await Bun.sleep(100);
  }
  throw new Error(`Service failed to start at ${url}`);
}

afterAll(async () => {
  brokerReservation.stop();
  dashboardReservation.stop();
  for (const proc of [dashboardProc, brokerProc]) {
    if (proc?.exitCode === null) proc.kill();
    if (proc) await proc.exited;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

test("the Codex MCP entry can call list_peers on the temporary broker", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../cli.ts", import.meta.url)), "mcp-server", "--agent-type", "codex"],
    cwd: tempDir,
    env: { MULTIAGENTS_PORT: String(BROKER_PORT) },
  });
  const client = new Client({ name: "peerpilot-smoke-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("list_peers");
    const result = await client.callTool({ name: "list_peers", arguments: { scope: "machine" } });
    expect(result.isError).not.toBe(true);
  } finally {
    await client.close();
  }
}, 10_000);

describe("Web Dashboard — HTTP server", () => {
  test("serves index.html on /", async () => {
    const res = await fetch(DASHBOARD_URL);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<title>PeerPilot dashboard</title>");
    expect(html).toContain("connectWs");
  });

  test("serves index.html on /index.html", async () => {
    const res = await fetch(`${DASHBOARD_URL}/index.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>PeerPilot dashboard</title>");
  });

  test("returns 404 for unknown paths", async () => {
    const res = await fetch(`${DASHBOARD_URL}/nonexistent`);
    expect(res.status).toBe(404);
  });
});

describe("Web Dashboard — API endpoints", () => {
  test("/api/sessions returns session list", async () => {
    const res = await fetch(`${DASHBOARD_URL}/api/sessions`);
    expect(res.status).toBe(200);
    const sessions = await res.json() as any[];
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(sessions.some((s: any) => s.id === "dash-test-session")).toBe(true);
  });

  test("/api/session reopens an archived session and rejects a missing session", async () => {
    const archivedId = uid("archived");
    await brokerPost("/sessions/create", {
      id: archivedId, name: "Archived Dashboard Test", project_dir: tempDir,
    });
    await brokerPost("/sessions/update", { id: archivedId, status: "archived" });
    const select = (id: string) => fetch(`${DASHBOARD_URL}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: id }),
    });
    try {
      const res = await select(archivedId);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, session_id: archivedId });
      expect((await select("missing-session")).status).toBe(404);
      const snapshot = await new Promise<any>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${DASHBOARD_PORT}/ws`);
        const timeout = setTimeout(() => { ws.close(); reject(new Error("No session snapshot")); }, 2000);
        ws.onmessage = ({ data }) => {
          clearTimeout(timeout);
          ws.close();
          resolve(JSON.parse(data));
        };
      });
      expect(snapshot.data.sessionId).toBe(archivedId);
      expect(snapshot.data.session.status).toBe("archived");
    } finally {
      await select("dash-test-session");
      await brokerPost("/sessions/delete", { id: archivedId });
    }
  });

  test("/api/guardrail records the new limit on the broker", async () => {
    const res = await fetch(`${DASHBOARD_URL}/api/guardrail`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "dash-test-session", guardrail_id: "max_restarts", value: 7, reason: "test" }),
    });
    expect(res.status).toBe(200);
    const guardrails = await brokerPost("/guardrails", { session_id: "dash-test-session" });
    const maxRestarts = guardrails.find((g: any) => g.id === "max_restarts");
    expect(maxRestarts.current_value).toBe(7);
    expect(maxRestarts.is_overridden).toBe(true);
  });

  test("/api/session rejects missing session_id", async () => {
    const res = await fetch(`${DASHBOARD_URL}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

describe("Web Dashboard — WebSocket", () => {
  test("connects and receives state", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${DASHBOARD_PORT}/ws`);

    const statePromise = new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket state timeout")), 5000);
      ws.onmessage = (e) => {
        clearTimeout(timeout);
        try {
          const msg = JSON.parse(e.data as string);
          resolve(msg);
        } catch (err) {
          reject(err);
        }
      };
      ws.onerror = (e) => { clearTimeout(timeout); reject(e); };
    });

    const msg = await statePromise;
    ws.close();

    expect(msg.type).toBe("state");
    expect(msg.data).toBeDefined();
    expect(msg.data.brokerAlive).toBe(true);
    expect(msg.data.sessionId).toBe("dash-test-session");
    expect(msg.data.slots.length).toBeGreaterThanOrEqual(1);
    expect(msg.data.session?.name).toBe("Dashboard Test");
  });

  test("responds to ping with pong", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${DASHBOARD_PORT}/ws`);

    const pongPromise = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Pong timeout")), 5000);
      ws.onmessage = (e) => {
        const data = e.data as string;
        // Skip state pushes — look for the "pong" response
        if (data === "pong") {
          clearTimeout(timeout);
          resolve(data);
        }
      };
      ws.onopen = () => {
        // Send ping after connection is established
        setTimeout(() => ws.send("ping"), 300);
      };
      ws.onerror = (e) => { clearTimeout(timeout); reject(e); };
    });

    const response = await pongPromise;
    ws.close();
    expect(response).toBe("pong");
  });

  test("state includes knowledge data", async () => {
    // Add a knowledge entry via broker
    await brokerPost("/knowledge/put", {
      session_id: "dash-test-session",
      key: "test-key",
      value: "test-value",
      category: "decision",
    });

    // The dashboard refreshes from the broker every DASHBOARD_REFRESH ms; reconnect until the entry shows up
    const firstState = () => new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${DASHBOARD_PORT}/ws`);
      const timeout = setTimeout(() => { ws.close(); reject(new Error("Timeout")); }, 5000);
      ws.onmessage = (e) => { clearTimeout(timeout); ws.close(); resolve(JSON.parse(e.data as string)); };
      ws.onerror = (e) => { clearTimeout(timeout); reject(e); };
    });
    let msg: any;
    const deadline = Date.now() + 10_000;
    while (true) {
      msg = await firstState();
      if (msg.data?.knowledge?.some((k: any) => k.key === "test-key")) break;
      if (Date.now() > deadline) throw new Error("knowledge never appeared in the dashboard state");
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(msg.data.knowledge.length).toBeGreaterThanOrEqual(1);
    const entry = msg.data.knowledge.find((k: any) => k.key === "test-key");
    expect(entry).toBeDefined();
    expect(entry.value).toBe("test-value");
    expect(entry.category).toBe("decision");
  });
});

describe("Web Dashboard — HTML content", () => {
  test("contains all 6 tab panels", async () => {
    const res = await fetch(DASHBOARD_URL);
    const html = await res.text();
    expect(html).toContain('data-tab="agents"');
    expect(html).toContain('data-tab="messages"');
    expect(html).toContain('data-tab="plan"');
    expect(html).toContain('data-tab="knowledge"');
    expect(html).toContain('data-tab="files"');
    expect(html).toContain('data-tab="stats"');
  });

  test("contains WebSocket connection logic", async () => {
    const res = await fetch(DASHBOARD_URL);
    const html = await res.text();
    expect(html).toContain("new WebSocket");
    expect(html).toContain("connectWs");
    expect(html).toContain("socket.onmessage");
  });

  test("contains CSS for dark theme", async () => {
    const res = await fetch(DASHBOARD_URL);
    const html = await res.text();
    expect(html).toContain("--bg:");
    expect(html).toContain("--surface:");
    expect(html).toContain("#0f1117");
  });
});
