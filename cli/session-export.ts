import type { BrokerClient } from "../shared/broker-client.ts";

const allowed = (value: string, choices: readonly string[]) => choices.includes(value) ? value : "unknown";

export async function collectSessionExport(client: BrokerClient, id: string) {
  const session = await client.getSession(id);
  if (session.id !== id) throw new Error("Broker returned a different session.");
  const [slots, messages, plan, knowledge] = await Promise.all([
    client.listSlots(id), client.getMessageLog(id, { limit: 10000 }), client.getPlan(id), client.listKnowledge(id),
  ]);
  const agents = slots.filter(slot => slot.session_id === id);
  const slotIds = new Set(agents.map(slot => slot.id));
  const slotRef = (slot: number | null) => slot != null && slotIds.has(slot) ? slot : null;
  const ownPlan = plan.plan?.session_id === id ? plan.plan : null;
  return {
    version: 1,
    session: {
      id,
      status: allowed(session.status, ["active", "paused", "archived"]),
      created_at: session.created_at,
      last_active_at: session.last_active_at,
    },
    agents: agents.map(slot => ({
      id: slot.id,
      type: allowed(slot.agent_type, ["claude", "codex", "gemini", "antigravity", "custom"]),
      status: allowed(slot.status, ["connected", "disconnected"]),
      task_state: allowed(slot.task_state, ["idle", "working", "done_pending_review", "addressing_feedback", "approved", "released"]),
    })),
    plan: ownPlan ? {
      id: ownPlan.id,
      completion: plan.completion,
      tasks: plan.items.filter(item => item.plan_id === ownPlan.id).map(item => ({
        id: item.id, owner: slotRef(item.assigned_to_slot),
        status: allowed(item.status, ["pending", "in_progress", "done", "blocked"]),
      })),
    } : null,
    messages: messages.filter(message => message.session_id === id).reverse().map(message => ({
      id: message.id, from: slotRef(message.from_slot_id), to: slotRef(message.to_slot_id),
      type: allowed(message.msg_type, ["chat", "role_assignment", "rename", "broadcast", "team_change", "control",
        "system", "task_complete", "review_request", "feedback", "approval", "release"]),
      sent_at: new Date(message.sent_at).toISOString(), delivered: Boolean(message.delivered),
    })),
    knowledge: knowledge.filter(entry => entry.session_id === id).map(entry => ({
      id: entry.id, author: slotRef(entry.created_by_slot), updated_at: entry.updated_at,
      category: allowed(entry.category, ["decision", "convention", "discovery", "blocker", "context", "handoff"]),
    })),
    message_limit: 10000,
  };
}

type SessionExport = Awaited<ReturnType<typeof collectSessionExport>>;

export function formatSessionMarkdown(data: SessionExport): string {
  const slot = (id: number | null) => id == null ? "Unassigned or external" : "Slot " + id;
  return [
    "# Session export", "", "- ID: " + JSON.stringify(data.session.id), "- Status: " + data.session.status,
    "- Created: " + new Date(data.session.created_at).toISOString(), "",
    "This export contains workflow metadata. Free-form content and local configuration are omitted.", "",
    "## Agents", "",
    ...data.agents.map(agent => "- " + slot(agent.id) + " (" + agent.type + ") — " + agent.status + ", " + agent.task_state),
    "", "## Plan", "",
    ...(data.plan ? [
      "Completion: " + data.plan.completion + "%",
      ...data.plan.tasks.map(task => "- Task " + task.id + " — " + task.status + ", " + slot(task.owner)),
    ] : ["No plan recorded."]),
    "", "## Message Log", "",
    ...data.messages.map(message => "- " + message.sent_at + " — " + message.type + " (" + slot(message.from) + " → " + slot(message.to) + ")"),
    "", "## Knowledge and notes", "",
    ...data.knowledge.map(entry => "- Entry " + entry.id + " — " + entry.category + " (" + slot(entry.author) + ")"), "",
  ].join("\n");
}
