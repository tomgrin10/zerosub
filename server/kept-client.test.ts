// Paseo 0.23 gives every RPC a client of its own and closes it when the handler returns. Hooks and the
// plugin's own `server.paseo` keep theirs. Before 0.23 there is one client, and it's never closed.
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FamilyAdapter } from "./adapter";
import type { FamilyResolver } from "./families";
import { absentPi } from "./fakes.test-support";
import type { Reopener } from "./reopen";
import { Reopener } from "./reopen";
import { Service } from "./service";
import { StateStore } from "./state";
import { preferences } from "../shared/preferences";

const CLOSED = "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";
const MAIN = "claude-main";
const WORK = "claude-aaaaaaaaaaaa";
const EARLIER = "2026-10-01T00:00:00Z";

type Version = "0.22.4" | "0.23.0";
const VERSIONS: Version[] = ["0.22.4", "0.23.0"];

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-kept-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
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
const removed = { family: "claude" as const, accountId: WORK, why: "removed" as const, at: "x" };

interface FakeAgent { id: string; provider: string; status: string; archivedAt: string | null }

/** A daemon with these agents. Every client it hands out reads the same agents. */
function daemon(version: Version, agents: FakeAgent[]) {
  const reloaded: string[] = [];
  const sent: string[] = [];
  const rows: string[] = [];
  /** Set by a test: runs while a reload is under way. */
  const during = { reload: async (): Promise<void> => undefined, reopen: async (_id: string): Promise<unknown> => undefined, lookup: async (_id: string): Promise<void> => undefined };
  const client = () => {
    let open = true;
    const check = async () => {
      if (version === "0.23.0" && !open) throw new Error(CLOSED);
    };
    const paseo = {
      config: { get: async () => (await check(), { config: {} }) },
      providers: { listAvailable: async () => (await check(), { providers: [] }) },
      agents: {
        list: async () => {
          await check();
          return { entries: agents.map((agent) => ({ agent: { ...agent } })), pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref: (id: string) => ({
          refresh: async () => {
            await check();
            await during.lookup(id);
            await check();
            const agent = agents.find((entry) => entry.id === id);
            return agent ? { agent: { ...agent } } : null;
          },
          reload: async () => {
            await check();
            await during.reload();
            await check();
            await during.reopen(id);
            reloaded.push(id);
          },
          send: async (prompt: string) => (await check(), void sent.push(prompt)),
          timeline: {
            append: async (item: { data: { outcome: string } }) => (await check(), void rows.push(item.data.outcome)),
            refetch: async () => (await check(), { entries: [] }),
          },
        }),
      },
    };
    return { paseo: paseo as never, close: () => void (open = false) };
  };
  const own = client().paseo;
  return {
    agents, reloaded, sent, rows, during,
    /** The plugin's own client: hooks get it on every version, and 0.23 offers it as `server.paseo`. */
    own,
    /** Runs an RPC handler as this version does. */
    async rpc<T>(handler: (paseo: never, giveUp: () => void) => Promise<T>): Promise<T> {
      if (version === "0.22.4") return handler(own, () => undefined);
      const scoped = client();
      try {
        return await handler(scoped.paseo, scoped.close);
      } finally {
        scoped.close();
      }
    },
  };
}

async function setUp(version: Version, options: { status?: string; attached?: boolean } = {}) {
  await mkdir(home(WORK), { recursive: true });
  const host = daemon(version, [{ id: "agent-1", provider: "claude", status: options.status ?? "idle", archivedAt: null }]);
  const store = new StateStore(join(root, "zerosub", "state.json"));
  const account = (id: string, kind: "main" | "managed") => ({ id, family: "claude", label: id, kind, home: kind === "main" ? null : home(id), createdAt: EARLIER, signedIn: true });
  await store.update((draft) => {
    draft.accounts = [account(MAIN, "main"), account(WORK, "managed")] as never;
    draft.defaults.claude = MAIN;
    draft.bindings["agent-1"] = { accountId: WORK, source: "user", at: EARLIER };
    draft.sessions["agent-1"] = { accountId: WORK, family: "claude", openedAt: EARLIER } as never;
  });
  const loggedOut: string[] = [];
  const claude = {
    family: "claude",
    portable: true,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    prepareHome: async () => undefined,
    env: async () => ({}),
    identity: async () => ({ signedIn: true, email: null, plan: null, organization: null, identity: null }),
    usage: async () => ({ fetchedAt: new Date().toISOString(), windows: [{ id: "weekly", label: "Weekly", minutes: 10_080, usedPercent: 50, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }], error: null, cached: false, resets: null }),
    redeemReset: async () => ({ outcome: "none", message: "none", left: 0 }),
    login: async () => Promise.reject(new Error("not in tests")),
    logout: async (path: string) => void loggedOut.push(path),
    detectLimit: () => null,
    detectSignOut: () => null,
  } as unknown as FamilyAdapter;
  const service = new Service(
    { claude, codex: { ...claude, family: "codex", portable: false } as FamilyAdapter, pi: absentPi() },
    store,
    { resolve: async () => ({ claude: "claude" as const, codex: "codex" as const }) } as unknown as FamilyResolver,
    Object.assign(new Reopener(), { inspect: async () => null }),
  );
  services.push(service);
  host.during.reopen = (agentId) =>
    service.onSessionOpen({ agentId, provider: "claude", reason: "refresh", purpose: "interactive", env: {} } as never, { paseo: host.own } as never);
  service.setPreferences(preferences.schema.parse({}));
  // What index.server.ts does with `server.paseo`.
  if (version === "0.23.0" && options.attached !== false) service.attach(host.own);
  return { service, store, host, loggedOut, claude };
}

/** Time jumps, so an RPC stops waiting for its work and answers, as it does after 20 s. */
function waitedTooLong(): void {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => now() + 30_000);
}

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => (release = resolve));
  let arrive!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { release, reached, wait: async () => (arrive(), opened) };
}

describe("a removed account's folder", () => {
  const listed = async (version: Version, status = "idle") => {
    const t = await setUp(version, { status });
    await t.store.update((draft) => {
      draft.accounts = draft.accounts.filter((entry) => entry.id !== WORK);
      draft.bindings = {};
      draft.cleanup[home(WORK)] = removed;
    });
    return t;
  };

  it.each(VERSIONS)("stays, signed in, while Paseo %s can't say whether its agent still runs", async (version) => {
    const { service, store, host, loggedOut } = await listed(version);
    host.during.lookup = async () => Promise.reject(new Error("No response to fetch_agent_request after 60000ms"));
    await service.cleanUpHomes(host.own);
    expect(loggedOut).toEqual([]);
    expect(await exists(home(WORK))).toBe(true);
    expect(Object.keys((await store.read()).cleanup)).toEqual([home(WORK)]);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe(WORK);

    // Once Paseo answers that the agent is closed, a later pass does it.
    host.during.lookup = async () => undefined;
    host.agents[0]!.status = "closed";
    await service.cleanUpHomes(host.own);
    expect(loggedOut).toEqual([home(WORK)]);
    expect(await exists(home(WORK))).toBe(false);
  });

  it("stays, signed in, when the pass was given a closed client", async () => {
    const { service, host, loggedOut } = await listed("0.23.0", "running");
    let kept!: never;
    await host.rpc(async (paseo) => void (kept = paseo));
    await service.cleanUpHomes(kept);
    expect(loggedOut).toEqual([]);
    expect(await exists(home(WORK))).toBe(true);
  });

  it("stays, signed in, while one of Paseo's hidden helpers runs there", async () => {
    const { service, host, loggedOut } = await listed("0.23.0", "running");
    Object.assign(host.agents[0]!, { internal: true });
    await service.cleanUpHomes(host.own);
    expect(loggedOut).toEqual([]);
    expect(await exists(home(WORK))).toBe(true);
  });

  it("still goes when Paseo doesn't know the agent, as an answer or as 0.9's error", async () => {
    for (const unknown of [async () => undefined, async (id: string) => Promise.reject(new Error(`Agent not found: ${id}`))]) {
      const { service, host, loggedOut } = await listed("0.22.4");
      host.agents.length = 0;
      host.during.lookup = unknown;
      await service.cleanUpHomes(host.own);
      expect(loggedOut).toEqual([home(WORK)]);
      expect(await exists(home(WORK))).toBe(false);
    }
  });

  it.each(VERSIONS)("goes after the removal's own reply on Paseo %s, once its agent is closed", async (version) => {
    const { service, host, loggedOut } = await setUp(version, { status: "closed" });
    await host.rpc((paseo) => service.remove(paseo, WORK));
    await vi.waitFor(async () => expect(await exists(home(WORK))).toBe(false));
    expect(loggedOut).toEqual([home(WORK)]);
  });
});

describe("background work after an RPC came first", () => {
  /** Needs the client ZeroSub keeps: the agent runs on an account it's no longer routed to. */
  const upkeep = async (t: Awaited<ReturnType<typeof setUp>>) => {
    await t.store.update((draft) => {
      draft.accounts.find((entry) => entry.id === WORK)!.disabled = true;
      delete draft.bindings["agent-1"];
    });
    await t.service.setQuotaCeiling(MAIN, "weekly", 90);
  };

  it.each(VERSIONS)("goes on with a hook's client on Paseo %s", async (version) => {
    const t = await setUp(version, { attached: false });
    await t.service.refreshUsage(MAIN);
    await t.host.rpc((paseo) => t.service.view(paseo));
    t.service.onAgentCreated({ paseo: t.host.own } as never);
    await upkeep(t);
    await vi.waitFor(() => expect(t.host.reloaded).toEqual(["agent-1"]));
  });

  it("goes on with the plugin's own client on Paseo 0.23.0, with no hook yet", async () => {
    const t = await setUp("0.23.0");
    await t.service.refreshUsage(MAIN);
    await t.host.rpc((paseo) => t.service.view(paseo));
    await upkeep(t);
    await vi.waitFor(() => expect(t.host.reloaded).toEqual(["agent-1"]));
  });
});

describe("work that outlives its reply", () => {
  it.each(VERSIONS.flatMap((version) => [
    [version, "a pick", (service: Service, paseo: never) => service.setAgentAccount(paseo, "agent-1", MAIN)],
    [version, "a removal", (service: Service, paseo: never) => service.remove(paseo, WORK)],
    [version, "a disabled account", (service: Service, paseo: never) => service.setAccountEnabled(paseo, WORK, false)],
    [version, "a move before the limit", (service: Service, paseo: never) => service.moveBeforeLimit(paseo, "agent-1", MAIN)],
  ] as const))("on Paseo %s, %s finishes the move and writes it down", async (version, _, act) => {
    const { service, store, host } = await setUp(version);
    await store.update((draft) => {
      draft.bindings["agent-1"] = { accountId: WORK, source: "auto", at: EARLIER };
    });
    const held = gate();
    host.during.reload = held.wait;
    await host.rpc((paseo) => {
      const answer: Promise<unknown> = act(service, paseo);
      waitedTooLong(); // Its 20 s are up from here on.
      return answer;
    });
    await held.reached;
    expect(host.reloaded).toEqual([]); // It answered first.
    held.release();
    await vi.waitFor(() => expect(host.rows).toEqual(["switched"]));
    expect(host.reloaded).toEqual(["agent-1"]);
    expect((await store.read()).sessions["agent-1"]?.accountId).toBe(MAIN);
  });

  it.each(VERSIONS)("on Paseo %s, a reset that took long still carries the agent on", async (version) => {
    const { service, host, claude } = await setUp(version);
    const held = gate();
    claude.redeemReset = async () => {
      await held.wait();
      return { outcome: "reset", message: "Limits reset.", left: 0 };
    };
    claude.detectLimit = () => ({ resetsAt: null }) as never;
    const answer = await host.rpc((paseo) => {
      const reply = service.redeem(paseo, WORK, "agent-1");
      waitedTooLong();
      return reply;
    });
    expect(answer.outcome).toBe("pending");
    held.release();
    await vi.waitFor(() => expect(host.sent).toHaveLength(1));
    expect(host.rows).toEqual(["reset"]);
  });

  it.each(VERSIONS)("on Paseo %s, a hand-off that fails late says so in the agent's timeline", async (version) => {
    const { service, store, host } = await setUp(version);
    Object.assign(host.agents[0]!, { provider: "codex", lastUserMessageAt: EARLIER });
    await store.update((draft) => {
      for (const id of ["codex-main", "codex-aaaaaaaaaaaa"]) {
        draft.accounts.push({ ...draft.accounts[0]!, id, family: "codex", label: id, kind: id === "codex-main" ? "main" : "managed", home: id === "codex-main" ? null : home(id) } as never);
      }
      draft.bindings["agent-1"] = { accountId: "codex-main", source: "thread", at: EARLIER };
      draft.sessions["agent-1"] = { accountId: "codex-main", family: "codex", openedAt: EARLIER } as never;
    });
    const held = gate();
    const inside = service as unknown as { continueElsewhere(paseo: unknown): Promise<never> };
    vi.spyOn(inside, "continueElsewhere").mockImplementation(async () => {
      await held.wait();
      throw new Error("no such tab");
    });
    const answer = await host.rpc((paseo) => {
      const reply = service.setAgentAccount(paseo, "agent-1", "codex-aaaaaaaaaaaa");
      waitedTooLong();
      return reply;
    });
    expect(answer.pending).toEqual(["agent-1"]);
    held.release();
    await vi.waitFor(() => expect(host.rows).toEqual(["stayed"]));
  });

  it.each(VERSIONS)("on Paseo %s, continuing elsewhere finishes though Paseo gave up on the RPC", async (version) => {
    const { service, host } = await setUp(version);
    const inside = service as unknown as { forkToOtherProvider(paseo: { agents: { ref(id: string): { refresh(): Promise<unknown> } } }): Promise<unknown> };
    await host.rpc((paseo, giveUp) => {
      vi.spyOn(inside, "forkToOtherProvider").mockImplementation(async (client) => {
        giveUp();
        await client.agents.ref("agent-1").refresh();
        return { fork: { agentId: "agent-2", title: null }, to: "ChatGPT", toFamily: "codex", toProvider: null, delivery: "sent" };
      });
      return service.forkAgent(paseo, "agent-1");
    });
    expect(host.rows).toEqual(["continued"]);
  });

  it.each(VERSIONS)("on Paseo %s, a poll's pruning forgets agents that are gone", async (version) => {
    const { service, store, host } = await setUp(version);
    await store.update((draft) => {
      draft.bindings.gone = { accountId: WORK, source: "user", at: EARLIER };
    });
    const held = gate();
    host.during.lookup = async (id) => (id === "gone" ? held.wait() : undefined);
    await host.rpc((paseo) => service.view(paseo));
    await held.reached;
    held.release();
    await vi.waitFor(async () => expect((await store.read()).bindings.gone).toBeUndefined());
  });
});

describe("the plugin", () => {
  it("gives ZeroSub `server.paseo` where Paseo has it, and starts without it where it doesn't", async () => {
    vi.resetModules();
    const attach = vi.spyOn((await import("./service")).Service.prototype, "attach").mockImplementation(() => undefined);
    const { Service: Fresh } = await import("./service");
    vi.spyOn(Fresh.prototype, "start").mockResolvedValue(undefined);
    const contribute = (await import("../index.server")).default;
    const settings = { read: async () => ({ status: "loading" }), subscribe: () => () => undefined };
    const server = { registerSettings: () => settings, handle: () => undefined, on: () => undefined, before: () => undefined };
    await contribute(server as never)();
    expect(attach).not.toHaveBeenCalled();
    const paseo = { own: true };
    await contribute({ ...server, paseo } as never)();
    expect(attach).toHaveBeenCalledExactlyOnceWith(paseo);
  });

  it("keeps a client only in `attach`, called only with a hook's or the plugin's own", async () => {
    const files = (await readdir(__dirname)).filter((name) => name.endsWith(".ts") && !/\.test(-support)?\.ts$/.test(name));
    const lines = (await Promise.all(files.map(async (name) => (await readFile(join(__dirname, name), "utf8")).split("\n")))).flat();
    expect(lines.filter((line) => /this\.\w+ = (?:\w+\.)?paseo\b/.test(line)).map((line) => line.trim())).toEqual(["this.paseo = paseo;"]);
    expect(new Set(lines.filter((line) => /\.attach\(/.test(line)).map((line) => line.trim()))).toEqual(new Set(["this.attach(context.paseo);"]));
  });
});
