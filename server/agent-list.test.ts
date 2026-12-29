// A host can keep a thousand open agents, nearly all of them closed. The app asks for the state every 20 s and
// upkeep looks every 30 s, so neither may page through the whole list each time: Paseo's answers wait behind it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import type { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore } from "./state";

const MAIN = "claude-main";
const OLD = "2026-10-01T00:00:00Z";
interface Row { id: string; provider: string; status: string; archivedAt: string | null; updatedAt: string; workspaceId: string }
interface Query { sort?: unknown; filter?: { statuses?: string[]; includeArchived?: boolean }; page?: { limit?: number; cursor?: string } }

let root: string;
let previousHome: string | undefined;
let clock: number;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-list-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  clock = Date.parse("2026-12-01T00:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A daemon with `closed` closed agents and two live ones, that pages, filters and sorts as Paseo does. */
async function setUp(closed = 1_000) {
  const stamp = (at = clock) => new Date(at).toISOString();
  const row = (id: string, status: string, updatedAt = OLD): Row => ({ id, provider: "claude", status, archivedAt: null, updatedAt, workspaceId: "w" });
  const rows = [row("busy", "running"), row("idle", "idle"), ...Array.from({ length: closed }, (_, index) => row(`closed-${index}`, "closed"))];
  const lists: Query[] = [];
  const hold: { list?: Promise<void>; providers?: Promise<void> } = {};
  const lookedUp: string[] = [];
  let probes = 0;
  let openCode = true;
  const paseo = {
    providers: { listAvailable: async () => (probes++, await hold.providers, { providers: [{ provider: "opencode", available: openCode }] }) },
    agents: {
      list: async (query: Query = {}) => {
        lists.push(query);
        const { statuses, includeArchived } = query.filter ?? {};
        const found = rows
          .filter((agent) => (includeArchived || !agent.archivedAt) && (!statuses || statuses.includes(agent.status)))
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .map((agent) => ({ agent: { ...agent } }));
        await hold.list;
        const from = Number(query.page?.cursor ?? 0);
        const to = from + (query.page?.limit ?? 200);
        return { entries: found.slice(from, to), pageInfo: { hasMore: to < found.length, nextCursor: to < found.length ? String(to) : null } };
      },
      ref: (id: string) => ({ refresh: async () => {
        lookedUp.push(id);
        const agent = rows.find((entry) => entry.id === id);
        return agent ? { agent: { ...agent } } : null;
      } }),
    },
  } as never;
  const store = new StateStore(join(root, "zerosub", "state.json"));
  await store.update((draft) => {
    draft.accounts = [{ id: MAIN, family: "claude", label: "CLI", kind: "main", home: null, createdAt: OLD, signedIn: true }] as never;
    draft.defaults.claude = MAIN;
  });
  const claude = { ...absentPi(), family: "claude", portable: true } as FamilyAdapter;
  const service = new Service(
    { claude, codex: { ...claude, family: "codex" } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" }) } as unknown as FamilyResolver,
    { locate: async () => "/usr/local/bin/paseo", reopen: async () => ({ ok: true }), inspect: async () => null } as unknown as Reopener,
  );
  services.push(service);
  const ids = async () => (await service.view(paseo)).agents.map((agent) => agent.agentId);
  /** The first view reads the whole list, and so does the prune it starts. */
  const settle = async () => {
    await ids();
    await new Promise((resolve) => setTimeout(resolve, 20));
    lists.length = lookedUp.length = 0;
    clock += 20_000;
  };
  return { service, store, paseo, rows, row, stamp, lists, lookedUp, hold, ids, settle, probes: () => probes, setOpenCode: (value: boolean) => void (openCode = value) };
}

describe("a poll on a host with a thousand open agents", () => {
  it("still shows every agent, without paging through them again", async () => {
    const t = await setUp();
    await t.settle();
    expect(await t.ids()).toHaveLength(1_002);
    // Paseo 0.23 builds every agent it has for a list with a filter (an empty one too) or without an order.
    expect(t.lists).toEqual([{ sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 50 } }]);
    expect(t.lookedUp.length).toBeLessThanOrEqual(2);
  });

  it("asks no more on upkeep's own look", async () => {
    const t = await setUp();
    await t.settle();
    await t.service.alignSessions(t.paseo);
    expect(t.lists).toHaveLength(1);
  });

  it("shows a new agent, one opened again, and one unarchived without opening", async () => {
    const t = await setUp();
    t.rows.push({ ...t.row("back", "closed"), archivedAt: OLD });
    await t.settle();
    t.rows.push(t.row("new", "initializing", t.stamp()));
    Object.assign(t.rows.find((agent) => agent.id === "back")!, { archivedAt: null, updatedAt: t.stamp() });
    const ids = await t.ids();
    expect(ids).toContain("new");
    expect(ids).toContain("back");
    expect(ids).toHaveLength(1_004);
  });

  it("sees a session open on an agent that Paseo doesn't list among the newest", async () => {
    const t = await setUp();
    await t.settle();
    t.rows.find((agent) => agent.id === "closed-900")!.status = "running";
    await t.store.update((draft) => void (draft.sessions["closed-900"] = { accountId: MAIN, family: "claude", openedAt: t.stamp() } as never));
    const live = await (t.service as unknown as { liveAgents(paseo: unknown): Promise<Array<{ id: string }>> }).liveAgents(t.paseo);
    expect(live.map((agent) => agent.id).sort()).toEqual(["busy", "closed-900", "idle"]);
  });

  it("knows an agent that closed since isn't running any more", async () => {
    const t = await setUp();
    await t.settle();
    t.rows.find((agent) => agent.id === "busy")!.status = "closed";
    expect(await t.ids()).toContain("busy");
    const live = await (t.service as unknown as { liveAgents(paseo: unknown): Promise<Array<{ id: string }>> }).liveAgents(t.paseo);
    expect(live.map((agent) => agent.id)).toEqual(["idle"]);
  });

  it("drops an archived agent at once, also when a list was on its way", async () => {
    const t = await setUp();
    await t.settle();
    let answer = () => undefined as void;
    t.hold.list = new Promise((resolve) => (answer = resolve));
    const during = t.ids();
    await vi.waitFor(() => expect(t.lists.length).toBeGreaterThan(0));
    t.rows.find((agent) => agent.id === "idle")!.archivedAt = t.stamp();
    t.rows.find((agent) => agent.id === "closed-7")!.archivedAt = t.stamp();
    await t.service.onAgentArchived("idle");
    await t.service.onAgentArchived("closed-7");
    answer();
    t.hold.list = undefined;
    await during;
    clock += 20_000;
    const ids = await t.ids();
    expect(ids).not.toContain("idle");
    expect(ids).not.toContain("closed-7");
    expect(ids).toHaveLength(1_000);
  });

  it("notices within ten minutes what no event told it about", async () => {
    const t = await setUp();
    await t.settle();
    t.rows.splice(t.rows.findIndex((agent) => agent.id === "closed-3"), 1);
    clock += 10 * 60_000;
    await t.settle();
    expect(await t.ids()).not.toContain("closed-3");
  });

  it("keeps what a whole list put right while a poll was waiting", async () => {
    const t = await setUp();
    await t.settle();
    t.rows.splice(t.rows.findIndex((agent) => agent.id === "closed-3"), 1);
    let answer = () => undefined as void;
    t.hold.list = new Promise((resolve) => (answer = resolve));
    const poll = t.ids();
    await vi.waitFor(() => expect(t.lists.length).toBeGreaterThan(0));
    t.hold.list = undefined;
    clock += 10 * 60_000;
    await (t.service as unknown as { prune(paseo: unknown): Promise<void> }).prune(t.paseo);
    answer();
    await poll;
    expect(await t.ids()).not.toContain("closed-3");
  });

  it("reads the whole list again after a read that failed", async () => {
    const t = await setUp(300);
    t.hold.list = Promise.reject(new Error("no answer"));
    t.hold.list.catch(() => undefined);
    await expect(t.ids()).rejects.toThrow("no answer");
    t.hold.list = undefined;
    expect(await t.ids()).toHaveLength(302);
  });
});

describe("records of sessions from before this run", () => {
  it("go when their agent closed meanwhile, without listing every agent", async () => {
    const t = await setUp();
    t.rows.push({ ...t.row("put-away", "closed"), archivedAt: OLD });
    await t.store.update((draft) => {
      for (const id of ["busy", "closed-5", "put-away"]) draft.sessions[id] = { accountId: MAIN, family: "claude", openedAt: OLD } as never;
    });
    const service = t.service as unknown as { startedAt: number; forgetEndedSessions(paseo: unknown): Promise<void> };
    service.startedAt = clock;
    await service.forgetEndedSessions(t.paseo);
    expect(Object.keys((await t.store.read()).sessions)).toEqual(["busy"]);
    expect(t.lists).toHaveLength(0);
  });
});

describe("pruning", () => {
  const pins = async (t: Awaited<ReturnType<typeof setUp>>, ids: string[]) => {
    await t.store.update((draft) => {
      for (const id of ids) draft.bindings[id] = { accountId: MAIN, source: "user", at: OLD };
    });
  };
  const pinned = async (t: Awaited<ReturnType<typeof setUp>>) => Object.keys((await t.store.read()).bindings);

  it("never lists archived agents, and keeps their accounts", async () => {
    const t = await setUp(3);
    for (let index = 0; index < 520; index++) t.rows.push({ ...t.row(`archived-${index}`, "closed"), archivedAt: OLD });
    await pins(t, [...t.rows.map((agent) => agent.id), "deleted"]);
    const asked = () => t.lookedUp.filter((id) => id === "deleted" || id.startsWith("archived-")).length;
    for (const sofar of [200, 400, 521, 521]) {
      await t.ids();
      await vi.waitFor(() => expect(asked()).toBe(sofar), { timeout: 4_000 });
      // The pass that finds it gone has to have written that before the next one starts.
      if (sofar === 521) await vi.waitFor(async () => expect(await pinned(t)).not.toContain("deleted"), { timeout: 4_000 });
      clock += 11 * 60_000;
    }
    expect(t.lists.some((query) => query.filter)).toBe(false);
    expect(await pinned(t)).toHaveLength(525);
    // Each was looked up once: one Paseo still has isn't asked about again for a day.
    expect(t.lookedUp.filter((id) => id.startsWith("archived-"))).toHaveLength(520);
  });

  it("looks up at most 200 a pass", async () => {
    const t = await setUp(3);
    await pins(t, Array.from({ length: 520 }, (_, index) => `deleted-${index}`));
    await t.ids();
    await vi.waitFor(async () => expect(await pinned(t)).toHaveLength(320), { timeout: 4_000 });
  });
});

describe("whether OpenCode is available", () => {
  it("is asked once in ten minutes, and a poll never waits for it again", async () => {
    const t = await setUp(3);
    expect((await t.service.view(t.paseo)).openCodeAvailable).toBe(true);
    for (let poll = 0; poll < 20; poll++) (clock += 20_000), await t.ids();
    expect(t.probes()).toBe(1);
    clock += 10 * 60_000;
    t.setOpenCode(false);
    let answer = () => undefined as void;
    t.hold.providers = new Promise((resolve) => (answer = resolve));
    expect((await t.service.view(t.paseo)).openCodeAvailable).toBe(true); // Paseo hasn't answered yet.
    await t.ids();
    expect(t.probes()).toBe(2);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await t.service.view(t.paseo)).openCodeAvailable).toBe(false);
  });
});
