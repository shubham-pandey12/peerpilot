import { beforeAll, afterAll, expect, test } from "bun:test";
import { isolatedBroker } from "./helpers/isolated-broker.ts";

const broker = isolatedBroker("peerpilot locks ");
beforeAll(broker.start);
afterAll(broker.dispose);

test("two agents contend for one file, then reacquire it after release and expiry", async () => {
  const session_id = "lock-smoke";
  const post = async (route: string, body: Record<string, unknown>) => {
    const result = await broker.request(route, { session_id, ...body });
    expect(result.ok).toBe(true);
    return result.json() as Promise<any>;
  };
  await post("/sessions/create", { id: session_id, name: "Lock smoke", project_dir: broker.directory });
  const agent = async (display_name: string) => {
    const slot = await post("/slots/create", { agent_type: "custom", display_name });
    const peer = await post("/register", { agent_type: "custom", pid: process.pid, cwd: broker.directory, summary: "", git_root: null, tty: null, slot_id: slot.id });
    return { slot_id: slot.id, peer_id: peer.id };
  };
  const first = await agent("Owner");
  const second = await agent("Reviewer");
  const file_path = "src/greeting.ts";
  const alias = process.platform === "win32" ? "SRC\\Greeting.ts" : "./src/greeting.ts";
  const acquire = (actor: typeof first, file: string, timeout_ms?: number) =>
    post("/files/acquire", { ...actor, file_path: file, timeout_ms });
  expect((await acquire(first, file_path)).status).toBe("acquired");
  expect(await acquire(second, alias)).toMatchObject({ status: "locked", held_by: "Owner" });
  await post("/files/release", { ...second, file_path: alias });
  expect((await acquire(second, alias)).status).toBe("locked");
  await post("/files/release", { ...first, file_path: alias });
  const short = await acquire(second, alias, 100);
  expect(short.status).toBe("acquired");
  await Bun.sleep(Math.max(0, short.expires_at - Date.now()) + 15);
  expect((await acquire(first, file_path)).status).toBe("acquired");
  expect(await post("/files/locks", {})).toMatchObject([{ held_by_slot: first.slot_id }]);
});
