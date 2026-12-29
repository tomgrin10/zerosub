// A lookup Paseo couldn't answer says nothing. It must never be read as "none" where that decides something.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import { FamilyResolver } from "./families";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore, findAccount } from "./state";
import { preferences } from "../shared/preferences";

const CLOSED = "Caller-scoped context.paseo cannot be used after its handler returned";
const MAIN = "codex-main";
const WORK = "codex-aaaaaaaaaaaa";
const AT = "2026-10-01T00:00:00Z";
const CUSTOM = { "codex-team": { extends: "codex" } };

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-lookup-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Paseo's config with a custom provider that runs Codex. `down`: it can't be read. */
function config() {
  const state = { down: false };
  return {
    state,
    get: async () => {
      if (state.down) throw new Error(CLOSED);
      return { config: { providers: CUSTOM } };
    },
  };
}

describe("which providers ZeroSub routes, when Paseo's config can't be read", () => {
  it("are read again on the next call, not remembered as the built-in ones", async () => {
    const source = config();
    const families = new FamilyResolver();
    source.state.down = true;
    expect((await families.resolve({ config: source } as never))["codex-team"]).toBeUndefined();
    source.state.down = false;
    expect((await families.resolve({ config: source } as never))["codex-team"]).toBe("codex");
  });

  it("are the ones read last, once they're due to be read again", async () => {
    const source = config();
    const families = new FamilyResolver();
    await families.resolve({ config: source } as never);
    source.state.down = true;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    expect((await families.resolve({ config: source } as never))["codex-team"]).toBe("codex");
  });

  it("are an error for a caller that can't go by a guess", async () => {
    const source = config();
    const families = new FamilyResolver();
    source.state.down = true;
    await expect(families.resolve({ config: source } as never, { sure: true })).rejects.toThrow("Couldn't read Paseo's provider settings");
    source.state.down = false;
    expect((await families.resolve({ config: source } as never, { sure: true }))["codex-team"]).toBe("codex");
  });
});

describe("a conversation on a custom Codex provider, when Paseo's config can't be read", () => {
  async function setUp() {
    const store = new StateStore(join(root, "zerosub", "state.json"));
    await store.update((draft) => {
      draft.accounts = [
        { id: MAIN, family: "codex", label: "CLI", kind: "main", home: null, createdAt: AT, signedIn: true },
        { id: WORK, family: "codex", label: "work", kind: "managed", home: join(root, "zerosub", "homes", WORK), createdAt: AT, signedIn: true },
      ] as never;
      draft.defaults.codex = MAIN;
    });
    const source = config();
    const agent = { id: "thread-1", provider: "codex-team", status: "idle", title: "Fix the build", labels: {}, archivedAt: null, lastUserMessageAt: AT, updatedAt: AT };
    const paseo = {
      config: source,
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({ refresh: async () => ({ agent }), timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) } }),
      },
    } as never;
    const service = new Service(
      { claude: { ...absentPi(), family: "claude" }, codex: { ...absentPi(), family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
      store,
      new FamilyResolver(),
      { locate: async () => null, reopen: async () => ({ ok: false, error: "no reloads in this test", timedOut: false }) } as unknown as Reopener,
    );
    services.push(service);
    return { store, service, source, paseo };
  }

  it("still keeps its account from being removed", async () => {
    const { store, service, source, paseo } = await setUp();
    await store.update((draft) => void (draft.bindings["thread-1"] = { accountId: WORK, source: "thread", at: AT }));
    source.state.down = true;
    await expect(service.remove(paseo, WORK)).rejects.toThrow("Couldn't read Paseo's provider settings");
    await expect(service.heldConversations(paseo, WORK)).rejects.toThrow("Couldn't read Paseo's provider settings");
    const state = await store.read();
    expect(findAccount(state, WORK)).toBeDefined();
    expect(state.bindings["thread-1"]?.accountId).toBe(WORK);
    expect(state.cleanup).toEqual({});

    source.state.down = false;
    await expect(service.remove(paseo, WORK)).rejects.toThrow("Fix the build");
  });

  it("isn't left out when the default changes, which would send it to an account without its history", async () => {
    const { store, service, source, paseo } = await setUp();
    source.state.down = true;
    await expect(service.setDefault(paseo, WORK)).rejects.toThrow("Couldn't read Paseo's provider settings");
    expect((await store.read()).defaults.codex).toBe(MAIN);

    source.state.down = false;
    await service.setDefault(paseo, WORK);
    const state = await store.read();
    expect(state.defaults.codex).toBe(WORK);
    expect(state.bindings["thread-1"]?.accountId).toBe(MAIN);
  });
});

describe("a move nobody asked for that waited for the agent's turn", () => {
  const CLAUDE = "claude-main";
  const OTHER = "claude-bbbbbbbbbbbb";
  const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

  it("waits on while Paseo can't say how the agent is, and is dropped once its account works again", async () => {
    const store = new StateStore(join(root, "zerosub", "state.json"));
    await store.update((draft) => {
      draft.accounts = [
        { id: CLAUDE, family: "claude", label: "main", kind: "main", home: null, createdAt: AT, signedIn: true, limitedUntil: inAnHour() },
        { id: OTHER, family: "claude", label: "other", kind: "managed", home: join(root, "zerosub", "homes", OTHER), createdAt: AT, signedIn: true },
      ] as never;
      draft.defaults.claude = OTHER;
      draft.sessions["agent-1"] = { accountId: CLAUDE, family: "claude", openedAt: AT } as never;
    });
    const agent = { id: "agent-1", provider: "claude", status: "running", labels: {}, archivedAt: null as string | null, lastUserMessageAt: AT, updatedAt: AT };
    let failures = 0;
    const paseo = {
      config: { get: async () => ({ config: {} }) },
      agents: {
        list: async () => ({ entries: [{ agent: { ...agent } }], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          refresh: async () => {
            if (failures > 0) {
              failures -= 1;
              throw new Error("No response to fetch_agent_request after 60000ms");
            }
            return { agent: { ...agent } };
          },
          timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
        }),
      },
    } as never;
    const reopened: string[] = [];
    const claude = { ...absentPi(), family: "claude", portable: true, detectLimit: () => null, detectSignOut: () => null } as FamilyAdapter;
    const service = new Service(
      { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
      store,
      new FamilyResolver(),
      { locate: async () => "/usr/local/bin/paseo", reopen: async (id: string) => (reopened.push(id), { ok: true as const }) } as unknown as Reopener,
    );
    services.push(service);
    service.setPreferences(preferences.schema.parse({ autoSwitch: true }));
    expect((await service.alignSessions(paseo)).deferred).toEqual(["agent-1"]);

    // The account came back during the turn, so there's no reason to reload the agent any more.
    await store.update((draft) => void (findAccount(draft, CLAUDE)!.limitedUntil = null));
    agent.status = "idle";
    const ended = { agent: { id: "agent-1", provider: "claude" }, turnId: null, outcome: { kind: "completed" }, timeline: [] } as never;
    const waiting = () => (service as unknown as { deferred: Map<string, unknown> }).deferred.has("agent-1");
    failures = 1;
    await service.onTurnEnded(ended, { paseo } as never);
    expect(reopened).toEqual([]);
    expect(waiting()).toBe(true);

    await service.onTurnEnded(ended, { paseo } as never);
    expect(reopened).toEqual([]);
    expect(waiting()).toBe(false);
  });
});
