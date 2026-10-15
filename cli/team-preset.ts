import { realpathSync, statSync } from "node:fs";
import type { AgentLaunchConfig } from "../shared/types.ts";

export const TEAM_AGENT_TYPES = ["claude", "codex", "antigravity", "gemini"] as const;
export type TeamAgentType = typeof TEAM_AGENT_TYPES[number];

export interface TeamPreset {
  name: string;
  task: string;
  engineer: TeamAgentType;
  reviewer: TeamAgentType;
}

export const engineerReviewer: TeamPreset = {
  name: "Engineer and reviewer",
  task: "Improve a greeting function in a sample project and add a test for an empty name.",
  engineer: "claude",
  reviewer: "claude",
};

export function isTeamAgentType(value: unknown): value is TeamAgentType {
  return TEAM_AGENT_TYPES.some(type => type === value);
}

export function parseTeamPreset(value: unknown): TeamPreset {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Preset must be a JSON object.");
  const { name, task, engineer, reviewer } = value as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error("Preset needs a name of 1 to 100 characters.");
  if (typeof task !== "string" || !task.trim() || task.length > 8000) throw new Error("Preset needs a task of 1 to 8000 characters.");
  if (!isTeamAgentType(engineer) || !isTeamAgentType(reviewer)) {
    throw new Error("Choose an engineer and reviewer CLI from " + TEAM_AGENT_TYPES.join(", ") + ".");
  }
  return { name: name.trim(), task: task.trim(), engineer, reviewer };
}

export function buildTeamRequest(preset: TeamPreset, directory: string) {
  let project_dir: string;
  try {
    project_dir = realpathSync(directory);
    if (!statSync(project_dir).isDirectory()) throw new Error();
  } catch {
    throw new Error("Choose an existing project directory: " + directory);
  }
  const agents: AgentLaunchConfig[] = [
    {
      name: "Engineer", agent_type: preset.engineer, role: "Engineer", report_to: "Reviewer",
      role_description: "Implement and test the agreed task. Submit a summary and address actionable feedback.",
      initial_task: preset.task,
    },
    {
      name: "Reviewer", agent_type: preset.reviewer, role: "Reviewer",
      role_description: "Review the engineer's changes and test evidence. Give actionable feedback or approve.",
      initial_task: "Review this task when the engineer requests review: " + preset.task,
    },
  ];
  const plan = [
    { label: "Implement and test the requested change", agent_name: "Engineer" },
    { label: "Review the change and confirm the outcome", agent_name: "Reviewer" },
  ];
  return { project_dir, session_name: preset.name, agents, plan };
}
