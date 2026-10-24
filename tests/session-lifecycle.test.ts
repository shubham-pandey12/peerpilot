#!/usr/bin/env bun
/**
 * Session lifecycle tests — validates task state transitions, auto-approve
 * behavior, and session completion detection.
 *
 * These test the broker-level logic that handles:
 * - Reviewer/QA agents auto-approving on signal_done
 * - Orphaned done_pending_review agents (no remaining reviewers)
 * - peek-undelivered endpoint
 * - Session completion when all agents reach terminal state
 */

import { test, expect, beforeAll, afterAll, describe } from "bun:test";

import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { isolatedBroker } from "./helpers/isolated-broker.ts";

const broker = isolatedBroker("peerpilot session-lifecycle ");
let testCounter = 0;

function uid(prefix = "test"): string {
  return `${prefix}-${Date.now()}-${++testCounter}`;
}

async function post(path: string, body: unknown): Promise<any> {
  return (await broker.request(path, body)).json();
}

beforeAll(broker.start);
afterAll(broker.dispose);

// --- Helper: create a 3-agent session (Designer, Engineer, Reviewer) ---
async function createTestSession(projectDir = "/tmp/test-lifecycle") {
  const sessionId = uid("session");
  const session = await post("/sessions/create", {
    id: sessionId,
    name: "test-lifecycle",
    project_dir: projectDir,
  });

  const designer = await post("/slots/create", {
    session_id: session.id,
    display_name: "Designer",
    agent_type: "gemini",
    role: "UI/UX Designer",
  });

  const engineer = await post("/slots/create", {
    session_id: session.id,
    display_name: "Engineer",
    agent_type: "claude",
    role: "Software Engineer",
  });

  const reviewer = await post("/slots/create", {
    session_id: session.id,
    display_name: "Reviewer",
    agent_type: "codex",
    role: "Code Reviewer",
  });

  // Register fake peers for each slot
  const designerPeer = await post("/register", {
    agent_type: "gemini",
    pid: 10001 + testCounter,
    cwd: projectDir,
    summary: "Designer starting",
    session_id: session.id,
    slot_id: designer.id,
  });
  const engineerPeer = await post("/register", {
    agent_type: "claude",
    pid: 20001 + testCounter,
    cwd: projectDir,
    summary: "Engineer starting",
    session_id: session.id,
    slot_id: engineer.id,
  });
  const reviewerPeer = await post("/register", {
    agent_type: "codex",
    pid: 30001 + testCounter,
    cwd: projectDir,
    summary: "Reviewer starting",
    session_id: session.id,
    slot_id: reviewer.id,
  });

  return {
    session,
    designer: { slot: designer, peer: designerPeer },
    engineer: { slot: engineer, peer: engineerPeer },
    reviewer: { slot: reviewer, peer: reviewerPeer },
  };
}

describe("Reviewer auto-approve on signal_done", () => {
  test("reviewer role auto-transitions to approved", async () => {
    const { session, reviewer } = await createTestSession();

    // Reviewer signals done
    const result = await post("/lifecycle/signal-done", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      summary: "Reviewed all code, approved engineer.",
    });

    expect(result.ok).toBe(true);
    expect(result.task_state).toBe("approved"); // Auto-approved, NOT done_pending_review
  });

  test("non-reviewer role goes to done_pending_review", async () => {
    const { session, engineer } = await createTestSession();

    const result = await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Implemented the feature.",
    });

    expect(result.ok).toBe(true);
    expect(result.task_state).toBe("done_pending_review");
  });

  test("QA role also auto-approves", async () => {
    const session = await post("/sessions/create", {
      id: uid("qa-session"),
      name: "test-qa-approve",
      project_dir: "/tmp/test-qa",
    });
    const qa = await post("/slots/create", {
      session_id: session.id,
      display_name: "QA",
      agent_type: "claude",
      role: "QA Engineer",
    });
    const peer = await post("/register", {
      agent_type: "claude",
      pid: 40001 + testCounter,
      cwd: "/tmp/test-qa",
      summary: "QA starting",
      session_id: session.id,
      slot_id: qa.id,
    });

    const result = await post("/lifecycle/signal-done", {
      peer_id: peer.id,
      session_id: session.id,
      summary: "All tests pass.",
    });

    expect(result.ok).toBe(true);
    expect(result.task_state).toBe("approved");
  });
});

describe("Approval workflow", () => {
  test("reviewer approve transitions engineer to approved", async () => {
    const { session, engineer, reviewer } = await createTestSession();

    // Engineer signals done
    await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Feature implemented.",
    });

    // Reviewer approves engineer
    const result = await post("/lifecycle/approve", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      target_slot_id: engineer.slot.id,
    });

    expect(result.ok).toBe(true);
    expect(result.task_state).toBe("approved");
  });
});

describe("peek-undelivered", () => {
  test("returns count and msg_types without consuming", async () => {
    const { session, engineer, designer } = await createTestSession();

    // Send messages to engineer
    await post("/send-message", {
      from_id: designer.peer.id,
      to_id: engineer.peer.id,
      text: "Here are the design specs",
      msg_type: "chat",
      session_id: session.id,
    });
    await post("/send-message", {
      from_id: designer.peer.id,
      to_id: engineer.peer.id,
      text: "Design work complete",
      msg_type: "review_request",
      session_id: session.id,
    });

    // Peek (non-consuming)
    const peek1 = await post("/peek-undelivered", { slot_id: engineer.slot.id });
    expect(peek1.count).toBe(2);
    expect(peek1.msg_types).toContain("chat");
    expect(peek1.msg_types).toContain("review_request");
    // oldest_at should be a recent timestamp (within last 5s)
    expect(peek1.oldest_at).toBeGreaterThan(Date.now() - 5000);
    expect(peek1.oldest_at).toBeLessThanOrEqual(Date.now());

    // Peek again — should still show same count (non-consuming)
    const peek2 = await post("/peek-undelivered", { slot_id: engineer.slot.id });
    expect(peek2.count).toBe(2);

    // A plain poll consumes the messages (clients that ack explicitly pass retain: true)
    const poll = await post("/poll-by-slot", { slot_id: engineer.slot.id });
    expect(poll.messages.length).toBe(2);

    // Peek should now show 0 and oldest_at = 0
    const peek3 = await post("/peek-undelivered", { slot_id: engineer.slot.id });
    expect(peek3.count).toBe(0);
    expect(peek3.oldest_at).toBe(0);
  });
});

describe("Signal done notifications", () => {
  test("signal_done sends review_request to reviewer slots", async () => {
    const { session, engineer, reviewer } = await createTestSession();

    await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Feature done.",
    });

    // Reviewer should have a pending review_request
    const peek = await post("/peek-undelivered", { slot_id: reviewer.slot.id });
    expect(peek.count).toBeGreaterThanOrEqual(1);
    expect(peek.msg_types).toContain("review_request");
  });

  test("signal_done sends task_complete to non-reviewer slots", async () => {
    const { session, engineer, designer } = await createTestSession();

    await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Feature done.",
    });

    // Designer (non-reviewer) should get task_complete
    const peek = await post("/peek-undelivered", { slot_id: designer.slot.id });
    expect(peek.count).toBeGreaterThanOrEqual(1);
    expect(peek.msg_types).toContain("task_complete");
  });
});

describe("Full session lifecycle", () => {
  test("complete 3-agent workflow: signal_done → approve → all approved", async () => {
    const { session, designer, engineer, reviewer } = await createTestSession();

    // 1. Designer provides specs and signals done (goes to done_pending_review)
    const designerDone = await post("/lifecycle/signal-done", {
      peer_id: designer.peer.id,
      session_id: session.id,
      summary: "Design specs provided.",
    });
    expect(designerDone.task_state).toBe("done_pending_review");

    // 2. Engineer implements and signals done (goes to done_pending_review)
    const engineerDone = await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Implementation complete.",
    });
    expect(engineerDone.task_state).toBe("done_pending_review");

    // 3. Reviewer approves engineer
    const approveEng = await post("/lifecycle/approve", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      target_slot_id: engineer.slot.id,
    });
    expect(approveEng.task_state).toBe("approved");

    // 4. Reviewer approves designer
    const approveDes = await post("/lifecycle/approve", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      target_slot_id: designer.slot.id,
    });
    expect(approveDes.task_state).toBe("approved");

    // 5. Reviewer signals done → auto-approved (reviewer role)
    const reviewerDone = await post("/lifecycle/signal-done", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      summary: "All code reviewed and approved.",
    });
    expect(reviewerDone.task_state).toBe("approved");

    // Verify all slots are approved
    const slots = await post("/slots/list", { session_id: session.id });
    for (const slot of slots) {
      expect(slot.task_state).toBe("approved");
    }
  });

  test("designer stuck at done_pending_review when reviewer forgets to approve", async () => {
    const { session, designer, engineer, reviewer } = await createTestSession();

    // Designer signals done
    await post("/lifecycle/signal-done", {
      peer_id: designer.peer.id,
      session_id: session.id,
      summary: "Design specs provided.",
    });

    // Engineer signals done
    await post("/lifecycle/signal-done", {
      peer_id: engineer.peer.id,
      session_id: session.id,
      summary: "Implementation complete.",
    });

    // Reviewer approves ONLY engineer (forgets designer)
    await post("/lifecycle/approve", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      target_slot_id: engineer.slot.id,
    });

    // Reviewer signals done → auto-approved
    await post("/lifecycle/signal-done", {
      peer_id: reviewer.peer.id,
      session_id: session.id,
      summary: "Reviewed and approved engineer.",
    });

    // Check states: designer should still be stuck at done_pending_review
    const slots = await post("/slots/list", { session_id: session.id });
    const designerSlot = slots.find((s: any) => s.display_name === "Designer");
    const engineerSlot = slots.find((s: any) => s.display_name === "Engineer");
    const reviewerSlot = slots.find((s: any) => s.display_name === "Reviewer");

    expect(designerSlot.task_state).toBe("done_pending_review"); // Stuck!
    expect(engineerSlot.task_state).toBe("approved");
    expect(reviewerSlot.task_state).toBe("approved");

    // This is the exact scenario from the circle-shape-html session.
    // The orchestrator's auto-approve loop should detect this and auto-approve
    // the designer when it sees all reviewers are done.
  });
});
test("a disposable project completes request, feedback, resubmission and approval without duplicated events", async () => {
  const project = join(broker.directory, "sample");
  await mkdir(project);
  const { session, engineer, reviewer } = await createTestSession(project);
  const other = await createTestSession();
  const id = session.id;
  const plan = await post("/plan/create", {
    session_id: id, title: "Greeting improvement", items: [{ label: "Handle blank names" }],
  });
  const item = plan.items[0].id;
  const assign = (session_id: string, assigned_to_slot: number | null) =>
    broker.request("/plan/assign-item", { session_id, item_id: item, assigned_to_slot });
  expect((await assign(id, other.engineer.slot.id)).status).toBe(404);
  expect((await assign(other.session.id, engineer.slot.id)).status).toBe(404);
  expect((await assign(id, engineer.slot.id)).status).toBe(200);
  expect((await post("/plan/get", { session_id: id })).items[0].assigned_name).toBe("Engineer");
  expect((await broker.request("/plan/update-item", { session_id: other.session.id, item_id: item, status: "done" })).status).toBe(404);
  expect((await broker.request("/plan/update-item", { item_id: item, status: "in_progress" })).status).toBe(200);

  const sample = project + "/greeting.ts";
  await Bun.write(sample, 'export const greet = (name: string) => "Hello " + (name || "friend");');
  const submit = (summary: string) => post("/lifecycle/signal-done", {
    session_id: id, peer_id: engineer.peer.id, summary,
  });
  const review = { session_id: id, peer_id: reviewer.peer.id, target_slot_id: engineer.slot.id };
  const first = await Promise.all([submit("Added a fallback."), submit("Added a fallback.")]);
  expect(first.map(result => result.notified_count).reduce((sum, count) => sum + count, 0)).toBe(2);
  expect((await post("/plan/get", { session_id: id })).completion).toBe(100);

  const feedback = { ...review, actionable: true, feedback: "Trim whitespace before applying the fallback." };
  expect((await broker.request("/lifecycle/submit-feedback", { ...feedback, peer_id: other.reviewer.peer.id })).status).toBe(404);
  expect((await post("/lifecycle/submit-feedback", feedback)).task_state).toBe("addressing_feedback");
  expect((await post("/lifecycle/submit-feedback", feedback)).notified_count).toBe(0);
  expect((await broker.request("/lifecycle/approve", review)).status).toBe(409);
  expect((await post("/plan/get", { session_id: id })).items[0].status).toBe("in_progress");

  await Bun.write(sample, 'export const greet = (name: string) => "Hello " + (name.trim() || "friend");');
  const probe = Bun.spawnSync([process.execPath, "-e",
    "import { greet } from './greeting.ts'; if (greet('   ') !== 'Hello friend') process.exit(1);"], { cwd: project });
  expect(probe.exitCode).toBe(0);
  expect((await submit("Verified the whitespace case.")).task_state).toBe("done_pending_review");
  expect((await post("/lifecycle/approve", review)).task_state).toBe("approved");
  expect((await post("/lifecycle/approve", review)).task_state).toBe("approved");
  expect((await post("/plan/get", { session_id: id })).completion).toBe(100);

  const history = await post("/message-log", { session_id: id, with_slot: reviewer.slot.id });
  expect(history.map((entry: { msg_type: string }) => entry.msg_type)).toEqual(["review_request", "feedback", "review_request", "approval"]);
  expect(history[2].text).toContain("resubmitted");
});
