#!/usr/bin/env bun
/**
 * Web Dashboard tests — validates the dashboard server starts, serves HTML,
 * accepts WebSocket connections, and pushes broker state to clients.
 *
 * Runs a temporary broker and dashboard. To include the browser regression, set
 * PEERPILOT_TEST_BROWSER to the path of a Chrome or Edge executable.
 */

import { test, expect, beforeAll, afterAll, describe } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

async function startBroker() {
  const brokerPath = fileURLToPath(new URL("../broker.ts", import.meta.url));
  const tmpDb = join(tempDir, "peers.db");
  brokerProc = Bun.spawn([process.execPath, brokerPath], {
    env: { ...process.env, MULTIAGENTS_PORT: String(BROKER_PORT), MULTIAGENTS_DB: tmpDb },
    stdout: "pipe",
    stderr: "inherit",
  });
  await waitForService(BROKER_URL, brokerProc);
}

beforeAll(async () => {
  brokerReservation.stop();
  await startBroker();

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
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 5 });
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
    expect(html).toContain("Loading dashboard…");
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
const browserPath = process.env.PEERPILOT_TEST_BROWSER;

async function waitUntil<T>(check: () => Promise<T>, description: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8000;
  do {
    const result = await check();
    if (result) return result;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + description);
}

test.skipIf(!browserPath)("browser renders live dashboard changes, reconnects and fits narrow screens", async () => {
  if (!browserPath) throw new Error("Set PEERPILOT_TEST_BROWSER to a Chrome or Edge executable.");
  const profile = join(tempDir, "browser-profile");
  const browser = Bun.spawn([browserPath, "--headless", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-gpu", "--remote-debugging-port=0",
    "--user-data-dir=" + profile, "about:blank"], { stdout: "ignore", stderr: "ignore" });
  let socket: WebSocket | undefined;
  let nextId = 0;
  function command(method: string, params: Record<string, unknown> = {}) {
    const client = socket!;
    const id = ++nextId;
    return new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => {
        client.removeEventListener("message", receive);
        reject(new Error("Browser command timed out: " + method));
      }, 3000);
      function receive(event: MessageEvent) {
        const response = JSON.parse(event.data);
        if (response.id !== id) return;
        clearTimeout(timeout);
        client.removeEventListener("message", receive);
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result);
      }
      client.addEventListener("message", receive);
      client.send(JSON.stringify({ id, method, params }));
    });
  }
  const evaluate = async (expression: string) => {
    const reply = await command("Runtime.evaluate", { expression, returnByValue: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const waitFor = (expression: string) => waitUntil(() => evaluate(expression), expression);
  const resize = (width: number) => command("Emulation.setDeviceMetricsOverride", {
    width, height: 860, deviceScaleFactor: 1, mobile: false,
  });
  const openTab = (tab: string) => evaluate('document.querySelector("[data-tab=' + tab + ']").click()');
  const click = (selector: string) => evaluate("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const choose = (id: string, value: string) => evaluate(
    "(() => { const select = document.getElementById(" + JSON.stringify(id) + "); " +
    "select.value = " + JSON.stringify(value) + "; select.dispatchEvent(new Event('change')); })()"
  );

  try {
    const port = await waitUntil(async () => {
      if (browser.exitCode !== null) throw new Error("The test browser exited before opening DevTools.");
      try { return Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); }
      catch { return undefined; }
    }, "the isolated browser");
    const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json() as
      Array<{ type: string; webSocketDebuggerUrl: string }>;
    const page = pages.find(target => target.type === "page");
    if (!page) throw new Error("The test browser has no page.");
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket!.addEventListener("open", () => resolve(), { once: true });
      socket!.addEventListener("error", () => reject(new Error("Cannot connect to test browser")), { once: true });
    });

    const sessionId = uid("recent");
    await brokerPost("/sessions/create", { id: sessionId, name: "Recent Browser Session", project_dir: tempDir });
    await brokerPost("/sessions/update", { id: sessionId, status: "paused" });
    const addAgent = (name: string, role: string) => brokerPost("/slots/create", {
      session_id: sessionId, display_name: name, role, agent_type: "codex",
    });
    const alpha = await addAgent("Alpha", "Reviewer");
    const beta = await addAgent("Beta", "Engineer");
    const gamma = await addAgent("Gamma", "Tester");
    const delta = await addAgent("Delta", "Verifier");
    await brokerPost("/slots/update", { id: alpha.id, status: "connected", task_state: "working" });
    await brokerPost("/slots/update", { id: gamma.id, status: "disconnected", task_state: "idle" });
    await brokerPost("/slots/update", { id: delta.id, status: "disconnected", task_state: "approved" });

    await resize(1280);
    await command("Page.navigate", { url: DASHBOARD_URL });
    await waitFor("document.querySelector('#ws-status')?.textContent === 'Live'");
    await click("#session-name");
    await waitFor("document.querySelector('.picker-item')?.textContent.includes('Recent Browser Session')");
    expect(await evaluate("document.querySelector('.picker-item').textContent")).toContain("Last activity");
    expect(await evaluate("document.querySelector('.picker-item .badge').textContent")).toBe("paused");
    await evaluate("document.querySelector('#picker-search').value = 'no such session'; document.querySelector('#picker-search').dispatchEvent(new Event('input'))");
    await waitFor("document.querySelector('#picker-status').textContent === 'No matching sessions'");
    await evaluate("document.querySelector('#picker-search').value = 'Recent Browser'; document.querySelector('#picker-search').dispatchEvent(new Event('input'))");
    await click(".picker-item");
    await waitFor("document.querySelector('#session-name').textContent.includes('Recent Browser Session')");
    expect(await evaluate("[...document.querySelectorAll('.agent-connection')].map(el => el.textContent)"))
      .toEqual(["Connected", "Starting", "Disconnected", "Completed"]);
    expect(await evaluate("document.querySelector('.agent-role').textContent")).toContain("Reviewer");

    await openTab("messages");
    await waitFor("document.querySelector('#message-feed').textContent.includes('No messages yet')");
    const send = async (id: number, msg_type: string, text: string) => {
      expect((await brokerPost("/send-message", {
        session_id: sessionId, from_id: "orchestrator", to_slot_id: id, msg_type, text,
      })).ok).toBe(true);
    };
    await send(alpha.id, "chat", "Alpha chat");
    await send(beta.id, "feedback", "Beta feedback");
    await waitFor("document.querySelector('#message-type option[value=feedback]')");
    await choose("message-agent", "slot:" + alpha.id);
    await choose("message-type", "feedback");
    expect(await evaluate("document.querySelector('#message-feed').textContent")).toContain("No messages match");
    await send(beta.id, "feedback", "Hidden beta update");
    await send(alpha.id, "feedback", "Visible alpha update");
    await waitFor("document.querySelector('#message-feed').textContent.includes('Visible alpha update')");
    expect(await evaluate("document.querySelector('#message-feed').textContent")).not.toContain("Hidden beta update");
    await click("#message-reset");
    expect(await evaluate("document.querySelector('#message-feed').textContent")).toContain("Hidden beta update");

    await click("#review-only");
    expect(await evaluate("document.querySelector('#message-feed').textContent")).not.toContain("Alpha chat");
    expect(await evaluate("document.querySelector('#message-feed').textContent")).toContain("orchestrator → Beta");
    await click("#message-reset");

    const usage = [
      { id: alpha.id, input_tokens: 120, output_tokens: 30, cache_read_tokens: 10 },
      { id: alpha.id, input_tokens: 50, output_tokens: 12, cache_read_tokens: 4 },
      { id: beta.id, input_tokens: 22, output_tokens: 8, cache_read_tokens: 5 },
    ];
    for (const update of usage) await brokerPost("/slots/update", update);
    await openTab("stats");
    const brokerSlots = await brokerPost("/slots/list", { session_id: sessionId });
    const dashboardTotals: Record<string, number> = {};
    for (const [label, field] of [["Input Tokens", "input_tokens"], ["Output Tokens", "output_tokens"], ["Cached Input Tokens", "cache_read_tokens"]] as const) {
      const total = brokerSlots.reduce((sum: number, slot: Record<string, number>) => sum + (slot[field] ?? 0), 0);
      dashboardTotals[label] = total;
      await waitFor("[...document.querySelectorAll('.stat-card')].some(card => card.querySelector('.stat-label').textContent === "
        + JSON.stringify(label) + " && Number(card.querySelector('.stat-value').textContent) === " + total + ")");
    }
    expect(dashboardTotals).toEqual({ "Input Tokens": 192, "Output Tokens": 50, "Cached Input Tokens": 19 });

    await openTab("plan");
    await waitFor("document.querySelector('#panel-plan').textContent.includes('No plan created')");
    const plan = await brokerPost("/plan/create", {
      session_id: sessionId, title: "Dashboard plan",
      items: [{ label: "Review the result", assigned_to_slot: alpha.id }, { label: "Follow up" }],
    });
    await brokerPost("/plan/update-item", { item_id: plan.items[1].id, status: "blocked" });
    await waitFor("document.querySelector('.plan-item.blocked')?.textContent.includes('Unassigned')");
    expect(await evaluate("document.querySelector('.plan-assignee').textContent")).toBe("Alpha");
    await click(".plan-item:first-child .plan-edit");
    await choose("task-owner", String(beta.id));
    await click("#save-task-owner");
    await waitFor("document.querySelector('.plan-assignee').textContent === 'Beta'");
    await choose("task-state", "done");
    await click("#save-task-state");
    await waitFor("document.querySelector('progress')?.value === 50");
    await click("#task-editor button:not([type])");

    await openTab("knowledge");
    await click("#open-note");
    await evaluate("document.querySelector('#note-form [name=key]').value = 'Synthetic handoff'; " +
      "document.querySelector('#note-form [name=slot_name]').value = 'Pat'; " +
      "document.querySelector('#note-form [name=value]').value = 'Resume by checking the greeting test.'; " +
      "document.querySelector('#note-form [name=category]').value = 'handoff'");
    await click("#note-form [type=submit]");
    await waitFor("document.querySelector('#note-result').textContent === 'Note saved.'");
    await click("#close-note");
    await waitFor("document.querySelector('#knowledge-entries').textContent.includes('Recorded by Pat')");
    await choose("knowledge-category", "handoff");
    await evaluate("document.querySelector('#knowledge-keyword').value = 'greeting'; document.querySelector('#knowledge-keyword').dispatchEvent(new Event('input'))");
    await waitFor("document.querySelector('#knowledge-entries').textContent.includes('Synthetic handoff')");
    await openTab("plan");

    await brokerPost("/slots/update", { id: beta.id, status: "connected", task_state: "addressing_feedback" });
    await waitFor("state.slots.some(slot => slot.display_name === 'Beta' && slot.status === 'connected')");
    expect(await evaluate("document.querySelector('.tab.active').dataset.tab")).toBe("plan");
    await openTab("agents");
    expect(await evaluate("document.querySelectorAll('.agent-card')[1].textContent")).toContain("Addressing feedback");

    for (const width of [1280, 360]) {
      await resize(width);
      for (const tab of ["agents", "messages", "knowledge", "plan"]) {
        await openTab(tab);
        expect(await evaluate("document.querySelector('#main').scrollWidth <= document.querySelector('#main').clientWidth")).toBe(true);
      }
      await click("#session-name");
      await waitFor("document.querySelector('.picker-item')");
      expect(await evaluate("document.querySelector('.picker').getBoundingClientRect().right <= innerWidth")).toBe(true);
      await click("#picker-overlay");
    }

    const oldBroker = brokerProc!;
    oldBroker.kill();
    await oldBroker.exited;
    await waitFor("document.querySelector('#dashboard-notice').textContent.includes('Broker connection lost')");
    expect((await fetch(DASHBOARD_URL + "/api/sessions")).status).toBe(503);
    expect(await evaluate("document.querySelector('progress').value")).toBe(50);
    await startBroker();
    await waitFor("document.querySelector('#ws-status').textContent === 'Live'");
    // Close the actual socket and let the page reconnect with its selected session and tab.
    await evaluate("ws.close()");
    await waitFor("document.querySelector('#ws-status').textContent === 'Reconnecting'");
    await waitFor("document.querySelector('#ws-status').textContent === 'Live'");
    expect(await evaluate("document.querySelector('.tab.active').dataset.tab")).toBe("plan");
    expect(await evaluate("document.querySelector('#session-name').textContent")).toContain("Recent Browser Session");

    for (const id of [sessionId, "dash-test-session"]) await brokerPost("/sessions/delete", { id });
    await waitFor("document.querySelector('#dashboard-notice').textContent.includes('No session selected')");
    await click("#session-name");
    await waitFor("document.querySelector('#picker-status').textContent === 'No sessions yet'");
    expect(await evaluate("document.querySelectorAll('.picker-item').length")).toBe(0);
  } finally {
    if (socket?.readyState === WebSocket.OPEN) await command("Browser.close").catch(() => {});
    socket?.close();
    if (browser.exitCode === null) browser.kill();
    await browser.exited;
  }
}, 45_000);
