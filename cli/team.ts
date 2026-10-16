import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { writeFile } from "node:fs/promises";
import { buildTeamRequest, engineerReviewer, parseTeamPreset } from "./team-preset.ts";

const usage = [
  "multiagents team save <preset.json>",
  "multiagents team preview <preset.json|engineer-reviewer> --project <folder>",
  "multiagents team launch <preset.json|engineer-reviewer> --project <folder> [--launch-key <name>] [--yes]",
].join("\n");

export async function teamCommand(args: string[]): Promise<void> {
  try {
    const { positionals: [action, source, ...extra], values } = parseArgs({
      args, allowPositionals: true,
      options: { project: { type: "string" }, "launch-key": { type: "string" }, yes: { type: "boolean" } },
    });
    if (!action || action === "help") { console.log(usage); return; }
    if (!source || extra.length) throw new Error(usage);
    if (action === "save") {
      await writeFile(source, JSON.stringify(engineerReviewer, null, 2) + "\n", { flag: "wx" });
      console.log("Saved editable preset to " + source);
      return;
    }
    if ((action !== "preview" && action !== "launch") || !values.project) throw new Error(usage);
    const preset = source === "engineer-reviewer" ? engineerReviewer : parseTeamPreset(await Bun.file(source).json());
    const team = buildTeamRequest(preset, values.project);
    console.log(team.session_name + "\nProject: " + team.project_dir);
    for (const agent of team.agents) console.log(agent.role + " (" + agent.agent_type + "): " + agent.initial_task);
    for (const item of team.plan) console.log("  " + item.agent_name + " — " + item.label);
    if (action === "preview") return;
    if (!values.yes) {
      if (!process.stdin.isTTY) throw new Error("Review the preview, then use --yes for a non-interactive launch.");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if ((await prompt.question("Launch these agents in this folder? [y/N] ")).trim().toLowerCase() !== "y") return;
      } finally { prompt.close(); }
    }
    const { launchPresetTeam } = await import("../orchestrator/orchestrator-server.ts");
    await launchPresetTeam({ ...team, launch_key: values["launch-key"]?.trim() || "default" });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
