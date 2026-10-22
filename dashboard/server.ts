#!/usr/bin/env bun
// ============================================================================
// multiagents — Web Dashboard Server
// ============================================================================
// Standalone Bun.serve() on port 7900. Fetches state from broker (7899) and
// pushes live updates to connected browsers via WebSocket.
//
// Usage:
//   bun dashboard/server.ts [session-id]
//   multiagents web [session-id]
// ============================================================================

import { fileURLToPath } from "node:url";
import { BrokerClient } from "../shared/broker-client.ts";
import { DASHBOARD_REFRESH } from "../shared/constants.ts";
import { resolveBrokerPort, brokerUrl } from "../shared/broker-url.ts";
import type { Session, Slot, Peer, Message, GuardrailState, FileLock, FileOwnership } from "../shared/types.ts";
import type { PlanState } from "../shared/broker-client.ts";

// --- Configuration ---

const WEB_DASHBOARD_PORT = parseInt(process.env.MULTIAGENTS_WEB_PORT ?? "7900", 10);
const BROKER_PORT = resolveBrokerPort();
const BROKER_URL = brokerUrl();
const broker = new BrokerClient(BROKER_URL);

// --- Session resolution (same logic as TUI) ---

async function resolveSessionId(explicit?: string): Promise<string | null> {
  if (explicit) return explicit;

  // Try local session file
  try {
    const path = require("node:path");
    const fs = require("node:fs");
    const sessionPath = path.resolve(process.cwd(), ".multiagents", "session.json");
    const data = JSON.parse(fs.readFileSync(sessionPath, "utf-8"));
    if (data.session_id) return data.session_id;
  } catch { /* no local session */ }

  // Try broker — find most recent active session
  try {
    const sessions = await broker.listSessions();
    const active = sessions
      .filter((s: Session) => s.status === "active" || s.status === "paused")
      .sort((a: Session, b: Session) => (b.last_active_at ?? 0) - (a.last_active_at ?? 0));
    return active[0]?.id ?? null;
  } catch { /* broker down */ }

  return null;
}

// --- Dashboard state (mirrors TUI DashboardState) ---

interface DashboardState {
  sessionId: string | null;
  session: Session | null;
  slots: Slot[];
  peers: Peer[];
  messages: Message[];
  guardrails: GuardrailState[];
  fileLocks: FileLock[];
  fileOwnership: FileOwnership[];
  plan: PlanState | null;
  knowledge: Array<{ key: string; value: string; category: string; created_by_name: string | null; updated_at: number }>;
  brokerAlive: boolean;
  timestamp: number;
}

async function fetchState(sessionId: string | null): Promise<DashboardState> {
  const state: DashboardState = {
    sessionId,
    session: null,
    slots: [],
    peers: [],
    messages: [],
    guardrails: [],
    fileLocks: [],
    fileOwnership: [],
    plan: null,
    knowledge: [],
    brokerAlive: false,
    timestamp: Date.now(),
  };

  try {
    state.brokerAlive = await broker.isAlive();
  } catch {
    return state;
  }

  if (!state.brokerAlive || !sessionId) return state;

  try {
    const [session, slots, messages, guardrails, fileLocks, fileOwnership, plan, knowledge] = await Promise.all([
      broker.getSession(sessionId).catch(() => null),
      broker.listSlots(sessionId).catch(() => []),
      broker.getMessageLog(sessionId, { limit: 200 }).catch(() => []),
      broker.getGuardrails(sessionId).catch(() => []),
      broker.listFileLocks(sessionId).catch(() => []),
      broker.listFileOwnership(sessionId).catch(() => []),
      broker.getPlan(sessionId).catch(() => null),
      broker.listKnowledge(sessionId).catch(() => []),
    ]);

    // Get peers for slot enrichment
    const peers = await broker.listPeers({
      scope: "machine",
      cwd: process.cwd(),
      git_root: null,
    }).catch(() => []);

    state.session = session;
    state.slots = slots;
    state.peers = peers;
    state.messages = messages;
    state.guardrails = guardrails;
    state.fileLocks = fileLocks;
    state.fileOwnership = fileOwnership;
    state.plan = plan;
    state.knowledge = knowledge;
  } catch (e) {
    console.error(`[web-dashboard] Fetch error: ${e}`);
  }

  return state;
}

// --- WebSocket management ---

const wsClients = new Set<any>();
let currentState: DashboardState | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollGeneration = 0; // Incremented on session switch to kill stale poll loops
let userPinnedSession = false; // True when user explicitly selected a session — disables auto-switch

function broadcastState(state: DashboardState) {
  const json = JSON.stringify({ type: "state", data: state });
  for (const ws of wsClients) {
    try {
      ws.send(json);
    } catch {
      wsClients.delete(ws);
    }
  }
}

/** Check if a session is effectively complete (all agents done + disconnected) */
function isSessionComplete(state: DashboardState): boolean {
  if (!state.slots.length) return false;
  const allDisconnected = state.slots.every(s => s.status === "disconnected");
  if (!allDisconnected) return false;
  const allDone = state.slots.every(s =>
    s.task_state === "approved" || s.task_state === "released" || s.task_state === "done_pending_review"
  );
  return allDone;
}

async function startPolling() {
  // Cancel any existing poll loop
  if (pollTimer) clearTimeout(pollTimer);
  const gen = ++pollGeneration;

  // Initial fetch
  const initialState = await fetchState(sessionId);
  if (gen !== pollGeneration) return;
  currentState = initialState;
  broadcastState(currentState);

  // Recursive tick — reads the global `sessionId` each cycle
  async function tick() {
    // If a new startPolling() was called, this stale loop must die
    if (gen !== pollGeneration) return;

    const complete = currentState ? isSessionComplete(currentState) : false;
    const status = currentState?.session?.status;

    // For completed or archived sessions: auto-switch to newer active session (unless user pinned)
    if (!userPinnedSession && (complete || status === "archived") && sessionId) {
      try {
        const sessions = await broker.listSessions();
        if (gen !== pollGeneration) return;
        const newer = sessions.find((s: any) =>
          s.status === "active" && s.id !== sessionId &&
          (s.created_at ?? 0) > (currentState?.session?.created_at ?? 0)
        );
        if (newer) {
          sessionId = newer.id;
          console.error(`[web-dashboard] Auto-switched to new session: ${newer.id}`);
        }
      } catch { /* broker down */ }
    }

    const nextState = await fetchState(sessionId);
    if (gen !== pollGeneration) return;
    currentState = nextState;
    broadcastState(currentState);

    // Schedule next tick: slow for completed/archived, fast for active
    const nextComplete = isSessionComplete(currentState);
    const nextStatus = currentState?.session?.status;
    const delay = (nextComplete || nextStatus === "archived") ? 3000
      : nextStatus === "paused" ? 2000
      : DASHBOARD_REFRESH;
    pollTimer = setTimeout(tick, delay);
  }

  pollTimer = setTimeout(tick, DASHBOARD_REFRESH);
}

// --- Resolve session and start ---

const sessionArg = process.argv[2];
let sessionId = await resolveSessionId(sessionArg);

// --- HTML serving ---

const DASHBOARD_DIR = fileURLToPath(new URL(".", import.meta.url));
const indexHtml = Bun.file(`${DASHBOARD_DIR}index.html`);

const server = Bun.serve({
  port: WEB_DASHBOARD_PORT,
  hostname: "127.0.0.1",

  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/health") {
      return Response.json({ service: "peerpilot-dashboard", pid: process.pid, status: "ok" });
    }

    // WebSocket upgrade
    if (url.pathname === "/ws") {
      const upgraded = server.upgrade(req);
      if (!upgraded) {
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return undefined as any;
    }

    // API: switch session
    if (url.pathname === "/api/session" && req.method === "POST") {
      const body = await req.json().catch(() => null) as { session_id?: string } | null;
      const requestedId = body?.session_id;
      if (typeof requestedId !== "string" || !requestedId) {
        return Response.json({ error: "session_id required" }, { status: 400 });
      }
      try {
        if (!(await broker.listSessions()).some(session => session.id === requestedId)) {
          return Response.json({ error: "Session no longer exists" }, { status: 404 });
        }
      } catch {
        return Response.json({ error: "Broker is unavailable" }, { status: 503 });
      }
      sessionId = requestedId;
      userPinnedSession = true;
      await startPolling();
      if (sessionId !== requestedId) {
        return Response.json({ error: "Another session was selected" }, { status: 409 });
      }
      return Response.json({ ok: true, session_id: requestedId });
    }

    // API: list sessions
    if (url.pathname === "/api/sessions") {
      try {
        const sessions = await broker.listSessions();
        return Response.json(sessions);
      } catch {
        return Response.json({ error: "Broker is unavailable" }, { status: 503 });
      }
    }

    // Keep mutation responses scoped to the session explicitly shown in the browser.
    if (req.method === "POST" && ["/api/plan/assign-item", "/api/plan/update-item", "/api/knowledge/note"].includes(url.pathname)) {
      const body = await req.json().catch(() => null) as { session_id?: unknown } | null;
      if (typeof body?.session_id !== "string" || !body.session_id) {
        return Response.json({ error: "Session id required" }, { status: 400 });
      }
      try {
        return await fetch(BROKER_URL + url.pathname.slice(4), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
        });
      } catch {
        return Response.json({ error: "Broker is unavailable" }, { status: 503 });
      }
    }

    // API: guardrail adjust
    if (url.pathname === "/api/guardrail" && req.method === "POST") {
      const body = await req.json() as { session_id: string; guardrail_id: string; value: number; reason?: string };
      try {
        const result = await broker.updateGuardrail({
          session_id: body.session_id,
          guardrail_id: body.guardrail_id,
          new_value: body.value,
          reason: body.reason ?? "Adjusted via web dashboard",
          changed_by: "web-dashboard",
        });
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 500 });
      }
    }

    // API: pause/resume session
    if (url.pathname === "/api/session/control" && req.method === "POST") {
      const body = await req.json() as { session_id: string; action: "pause" | "resume" };
      try {
        const result = await broker.updateSession({
          id: body.session_id,
          status: body.action === "pause" ? "paused" : "active",
          pause_reason: body.action === "pause" ? "Paused via web dashboard" : undefined,
          paused_at: body.action === "pause" ? Date.now() : undefined,
        });
        return Response.json(result);
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 500 });
      }
    }

    // Serve index.html for root
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(indexHtml, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },

  websocket: {
    open(ws) {
      wsClients.add(ws);
      // Send current state immediately on connect
      if (currentState) {
        ws.send(JSON.stringify({ type: "state", data: currentState }));
      }
    },
    message(ws, msg) {
      // Handle ping/pong for keepalive
      if (msg === "ping") {
        ws.send("pong");
      }
    },
    close(ws) {
      wsClients.delete(ws);
    },
  },
});

// Start polling
await startPolling();

console.error(`[web-dashboard] Listening on http://127.0.0.1:${WEB_DASHBOARD_PORT}`);
console.error(`[web-dashboard] Session: ${sessionId ?? "(none — waiting for session)"}`);

// Auto-open in browser (skip in test mode)
if (!process.env.MULTIAGENTS_NO_OPEN) {
  try {
    const platform = process.platform;
    const url = `http://127.0.0.1:${WEB_DASHBOARD_PORT}`;
    if (platform === "darwin") {
      Bun.spawn(["open", url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
    } else if (platform === "linux") {
      Bun.spawn(["xdg-open", url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
    }
  } catch { /* non-critical */ }
}
