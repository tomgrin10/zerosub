// Paseo 0.22 hides an agent in a workspace without a project from a plugin's own client: lists leave it out, and
// looking it up answers none, the same as for one that's gone. Only its command-line tool can tell the two apart.
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import { absentPi } from "./fakes.test-support";
import { FamilyResolver } from "./families";
import type { InspectedAgent, Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore, findAccount } from "./state";

const MAIN = "codex-main";
const WORK = "codex-aaaaaaaaaaaa";
const CLAUDE = "claude-bbbbbbbbbbbb";
const AT = "2026-10-01T00:00:00Z";
const HIDDEN = "hidden-1";

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-projectless-"));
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

const home = (id: string) => join(root, "zerosub", "homes", id);
const exists = (path: string) => stat(path).then(() => true, () => false);

type Answer = InspectedAgent | null | undefined;

/** Paseo's plugin client knows no agent at all; `cli` is what its command-line tool says of each (undefined: no answer). */
async function setUp(provider: "codex" | "claude", cli: Record<string, Answer>) {
  const store = new StateStore(join(root, "zerosub", "state.json"));
  await store.update((draft) => {
    draft.accounts = [
      { id: MAIN, family: "codex", label: "CLI", kind: "main", home: null, createdAt: AT, signedIn: true },
      { id: WORK, family: "codex", label: "work", kind: "managed", home: home(WORK), createdAt: AT, signedIn: true },
      { id: CLAUDE, family: "claude", label: "other", kind: "managed", home: home(CLAUDE), createdAt: AT, signedIn: true },
    ] as never;
    draft.defaults.codex = MAIN;
  });
  const archived: string[] = [];
  const asked: string[] = [];
  const paseo = {
    config: { get: async () => ({ config: {} }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string) => ({
        refresh: async () => null,
        archive: async () => void archived.push(id),
        timeline: { append: async () => undefined, refetch: async () => ({ entries: [] }) },
      }),
    },
  } as never;
  const claude = { ...absentPi(), family: "claude", portable: true } as FamilyAdapter;
  const service = new Service(
    { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
    store,
    new FamilyResolver(),
    {
      locate: async () => "/usr/local/bin/paseo",
      reopen: async () => ({ ok: false, error: "no reloads in this test", timedOut: false }),
      inspect: async (id: string) => (asked.push(id), cli[id]),
    } as unknown as Reopener,
  );
  services.push(service);
  return { store, service, paseo, archived, asked, provider };
}

const running = (provider: string, more: Partial<InspectedAgent> = {}): InspectedAgent =>
  ({ id: HIDDEN, provider, status: "running", archived: false, title: "Fix the build", ...more });
const session = (accountId: string, family: "codex" | "claude") => ({ accountId, family, openedAt: AT }) as never;

describe("a removed account's folder, with an agent on it that Paseo hides from plugins", () => {
  async function removed(answer: Answer) {
    const t = await setUp("claude", { [HIDDEN]: answer });
    await mkdir(home("claude-cccccccccccc"), { recursive: true });
    await t.store.update((draft) => {
      draft.cleanup[home("claude-cccccccccccc")] = { family: "claude", accountId: "claude-cccccccccccc", why: "removed", at: AT };
      draft.sessions[HIDDEN] = session("claude-cccccccccccc", "claude");
    });
    await t.service.cleanUpHomes(t.paseo);
    return exists(home("claude-cccccccccccc"));
  }

  it("stays while the agent is open", async () => expect(await removed(running("claude"))).toBe(true));
  it("stays while nobody can say whether the agent is gone", async () => expect(await removed(undefined)).toBe(true));
  it("goes once the agent is archived", async () => expect(await removed(running("claude", { status: "closed", archived: true }))).toBe(false));
  it("goes once the agent is gone", async () => expect(await removed(null)).toBe(false));
});

describe("removing an account that a hidden conversation runs on", () => {
  async function held(answer: Answer) {
    const t = await setUp("codex", { [HIDDEN]: answer });
    await t.store.update((draft) => void (draft.bindings[HIDDEN] = { accountId: WORK, source: "thread", at: AT }));
    return t;
  }

  it("is refused, naming the conversation", async () => {
    const { service, store, paseo } = await held(running("codex", { status: "idle" }));
    await expect(service.remove(paseo, WORK)).rejects.toThrow("Fix the build");
    expect(await service.heldConversations(paseo, WORK)).toEqual([{ agentId: HIDDEN, title: "Fix the build" }]);
    const state = await store.read();
    expect(findAccount(state, WORK)).toBeDefined();
    expect(state.bindings[HIDDEN]?.accountId).toBe(WORK);
  });

  it("is refused while nobody can say whether it's gone", async () => {
    const { service, store, paseo } = await held(undefined);
    await expect(service.remove(paseo, WORK)).rejects.toThrow("couldn't check");
    expect(findAccount(await store.read(), WORK)).toBeDefined();
  });

  it("never archives it, as its sub-agents can't be seen either", async () => {
    const { service, paseo, archived } = await held(running("codex", { status: "idle" }));
    await expect(service.remove(paseo, WORK, false, [HIDDEN])).rejects.toThrow("workspace without a project");
    expect(archived).toEqual([]);
  });

  it.each([["gone", null], ["archived", running("codex", { status: "closed", archived: true })]] as const)("goes ahead once it's %s", async (_, answer) => {
    const { service, store, paseo } = await held(answer);
    await service.remove(paseo, WORK);
    expect(findAccount(await store.read(), WORK)).toBeUndefined();
  });
});

describe("changing the default account", () => {
  it("pins a hidden conversation to the account its history is on", async () => {
    const { service, store, paseo } = await setUp("codex", { [HIDDEN]: running("codex", { status: "idle" }) });
    await store.update((draft) => void (draft.sessions[HIDDEN] = session(MAIN, "codex")));
    await service.setDefault(paseo, WORK);
    expect((await store.read()).bindings[HIDDEN]?.accountId).toBe(MAIN);
  });
});

describe("pruning", () => {
  const prune = (t: Awaited<ReturnType<typeof setUp>>) => (t.service as unknown as { prune(paseo: unknown): Promise<void> }).prune(t.paseo);

  it("keeps a hidden agent's records and one's nobody can say about, and forgets a gone one's", async () => {
    const t = await setUp("claude", { [HIDDEN]: running("claude"), gone: null });
    await t.store.update((draft) => {
      for (const id of ["gone", HIDDEN, "unsure"]) {
        draft.sessions[id] = session(CLAUDE, "claude");
        draft.bindings[id] = { accountId: CLAUDE, source: "user", at: AT };
      }
    });
    await prune(t);
    const { sessions, bindings } = await t.store.read();
    expect(Object.keys(sessions).sort()).toEqual([HIDDEN, "unsure"]);
    expect(Object.keys(bindings).sort()).toEqual([HIDDEN, "unsure"]);
  });

  it.each([["open", running("codex", { status: "idle" }), true], ["unknown", undefined, true], ["archived", running("codex", { archived: true }), false], ["gone", null, false]] as const)(
    "of a task whose only tab is hidden and %s",
    async (_, answer, kept) => {
      const t = await setUp("codex", { [HIDDEN]: answer });
      await t.store.update((draft) => void (draft.continuations[HIDDEN] = { activeAgentId: HIDDEN, members: { [HIDDEN]: { accountId: WORK, identity: null, email: null, seen: {} } } } as never));
      await prune(t);
      expect(HIDDEN in (await t.store.read()).continuations).toBe(kept);
    },
  );
});
