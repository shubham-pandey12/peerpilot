import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTeamRequest, engineerReviewer, parseTeamPreset } from "../cli/team-preset.ts";
import { isolatedBroker } from "./helpers/isolated-broker.ts";
import { McpStdioClient } from "./helpers/mcp-stdio-client.ts";

const broker = isolatedBroker("peerpilot launch ");
const bin = join(broker.directory, "bin");
const home = join(broker.directory, "home");
const project = join(broker.directory, "sample");
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const orchestrator = fileURLToPath(new URL("../orchestrator/orchestrator-server.ts", import.meta.url));
const executable = join(bin, process.platform === "win32" ? "claude.exe" : "claude");
const fake = fileURLToPath(new URL("./fakes/fake-claude.ts", import.meta.url));

beforeAll(async () => {
  await Promise.all([broker.start(), mkdir(bin), mkdir(home), mkdir(project)]);
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fake, "--outfile", executable]);
  if (!built.success) throw new Error(built.stderr.toString());
}, 30_000);
afterAll(broker.dispose);

function host(extra: Record<string, string> = {}) {
  return McpStdioClient.spawn([process.execPath, orchestrator], {
    cwd: project,
    env: { ...broker.env, PATH: bin, HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      MULTIAGENTS_NO_DASHBOARD: "1", MULTIAGENTS_CLAUDE_COMMAND: executable, ...extra },
  });
}

async function sessions(): Promise<Array<{ id: string; name: string; config: string }>> {
  return (await broker.request("/sessions/list", {})).json() as Promise<Array<{ id: string; name: string; config: string }>>;
}

test("saved preset previews do not launch agents or overwrite an existing preset", async () => {
  const preset = join(project, "saved-team.json");
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, "team", ...args], {
    cwd: project, env: broker.env,
  });
  expect(run("save", preset).exitCode).toBe(0);
  expect(run("save", preset).exitCode).toBe(1);
  expect(parseTeamPreset(await Bun.file(preset).json())).toEqual(engineerReviewer);
  const preview = run("preview", preset, "--project", project);
  expect(preview.exitCode).toBe(0);
  expect(preview.stdout.toString()).toContain("Engineer (claude)");
  expect(preview.stdout.toString()).toContain("Reviewer (claude)");
  expect(run("preview", preset, "--project", join(project, "missing")).exitCode).toBe(1);
  expect(run("launch", preset, "--project", project).exitCode).toBe(1);
  await Bun.write(preset, JSON.stringify({ ...engineerReviewer, engineer: "unsupported" }));
  expect(run("preview", preset, "--project", project).exitCode).toBe(1);
  expect(await sessions()).toEqual([]);
});

test("a failed reviewer launch rolls back, and retry creates exactly one team", async () => {
  const team = { ...buildTeamRequest(engineerReviewer, project), launch_key: "retry" };
  const failing = await host({ FAKE_CLAUDE_FAIL_ROLE: "Reviewer" });
  try {
    const result = await failing.callTool("create_team", team, 25_000);
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toMatch(/exit|closed|init/i);
    expect(await sessions()).toEqual([]);
  } finally {
    failing.kill();
    await failing.proc.exited;
  }

  const owner = await host();
  const second = await host();
  try {
    const result = await owner.callTool("create_team", team, 25_000);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("created with 2 agents");
    const [created] = await sessions();
    expect(created).toBeDefined();
    const duplicate = await second.callTool("create_team", team, 5000);
    expect(duplicate.isError).toBe(false);
    expect(duplicate.text).toContain("already launched");
    expect(await sessions()).toHaveLength(1);
    const slots = await (await broker.request("/slots/list", { session_id: created!.id })).json() as Array<{ role: string }>;
    expect(slots.map(slot => slot.role)).toEqual(["Engineer", "Reviewer"]);
    const plan = await (await broker.request("/plan/get", { session_id: created!.id })).json() as
      { items: Array<{ assigned_name: string }> };
    expect(plan.items.map(item => item.assigned_name)).toEqual(["Engineer", "Reviewer"]);
  } finally {
    for (const session of await sessions()) {
      await owner.callTool("end_session", { session_id: session.id }, 5000);
      await broker.request("/sessions/delete", { id: session.id });
    }
    owner.kill();
    second.kill();
    await Promise.all([owner.proc.exited, second.proc.exited]);
  }
}, 55_000);

test("cancelling MCP provisioning releases its session reservation", async () => {
  const owner = await host();
  const observer = await host();
  try {
    const team = { ...buildTeamRequest(engineerReviewer, project), launch_key: "cancel" };
    // Initialize is request 1 on a new fixture client. Provisioning is request 2.
    const pending = owner.callTool("create_team", team, 7000).catch(() => null);
    const deadline = Date.now() + 4000;
    while (!(await sessions()).length && Date.now() < deadline) await Bun.sleep(20);
    expect(await sessions()).toHaveLength(1);
    const duplicate = await observer.callTool("create_team", team, 2000);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.text).toContain("in progress");
    owner.notify("notifications/cancelled", { requestId: 2, reason: "Synthetic cancellation" });
    while ((await sessions()).length && Date.now() < deadline + 4000) await Bun.sleep(50);
    expect(await sessions()).toEqual([]);
    await pending;
  } finally {
    for (const session of await sessions()) {
      await owner.callTool("end_session", { session_id: session.id }, 5000);
      await broker.request("/sessions/delete", { id: session.id });
    }
    owner.kill();
    observer.kill();
    await Promise.all([owner.proc.exited, observer.proc.exited]);
  }
}, 20_000);
