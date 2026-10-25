import { test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedBroker } from "./helpers/isolated-broker.ts";

const broker = isolatedBroker("peerpilot export ");
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
beforeAll(broker.start);
afterAll(broker.dispose);

test("exports only the chosen session and never reads private project configuration", async () => {
  const secret = "synthetic-secret-only-for-export-test";
  for (const id of ["selected", "unrelated-session"]) {
    await broker.request("/sessions/create", {
      id, name: secret, project_dir: broker.directory, config: { token: secret },
    });
    const slotResponse = await broker.request("/slots/create", {
      session_id: id, agent_type: "custom", display_name: secret, role: secret,
    });
    expect(slotResponse.ok).toBe(true);
    const slot = await slotResponse.json() as { id: number };
    await broker.request("/plan/create", {
      session_id: id, title: secret, items: [{ label: secret, assigned_to_slot: slot.id }],
    });
    await broker.request("/send-message", { session_id: id, from_id: "orchestrator", to_slot_id: slot.id, text: secret });
    await broker.request("/knowledge/put", { session_id: id, key: secret, value: secret, category: "decision" });
  }
  await Bun.write(join(broker.directory, ".env"), "TOKEN=" + secret);
  await Bun.write(join(broker.directory, ".mcp.json"), JSON.stringify({ token: secret }));
  const run = (args: string[]) => Bun.spawnSync([process.execPath, cli, "session", "export", ...args], {
    cwd: broker.directory, env: broker.env,
  });
  const filename = join(broker.directory, "report.json");
  const result = run(["selected", "--format", "json", "--output", filename]);
  expect(result.exitCode).toBe(0);
  const contents = await Bun.file(filename).text();
  const report = JSON.parse(contents);
  expect(report.session.id).toBe("selected");
  expect(report.version).toBe(1);
  for (const key of ["agents", "messages", "knowledge"]) expect(report[key]).toHaveLength(1);
  expect(report.plan.tasks).toHaveLength(1);
  expect(contents).not.toContain(secret);
  expect(contents).not.toContain(broker.directory);
  expect(contents).not.toContain("unrelated-session");
  expect(run(["selected", "--format", "json", "--output", filename]).exitCode).toBe(1);
  expect(await Bun.file(filename).text()).toBe(contents);
  expect(run(["selected"]).exitCode).toBe(0);
  const markdown = await Bun.file(join(broker.directory, "session-selected-export.md")).text();
  expect(markdown).toContain("## Message Log");
  expect(markdown).not.toContain(secret);
  expect(run(["missing"]).exitCode).toBe(1);
});
