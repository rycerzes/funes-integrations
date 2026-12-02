import { afterEach, expect, test } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfill, emit, index, sourceV2, type SessionV2 } from "../core";
import type installed from "../plugin";
import { messages, session } from "./fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function until(check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 8000;
  while (!await check()) { if (Date.now() > deadline) throw new Error("Timed out"); await Bun.sleep(20); }
}
// What the plugin has funes name itself and OpenCode as in its Hub requests, behind nothing here.
delete process.env.HF_HUB_USER_AGENT_ORIGIN;
const ORIGIN = "funes; agent/opencode";
const environment = { HF_HUB_USER_AGENT_ORIGIN: ORIGIN };
const BASIC_CLI = "Basic dGVzdDp0ZXN0"; // test:test, what the CLI is given
const BASIC = "Basic b3BlbmNvZGU6dGVzdA=="; // opencode:test, from the service registration

// The bundle installed as funes installs it — copied under ~/.funes/agents, its real `setup add`
// run — against the OpenCode background service this process is registered as, serving `count`
// sessions, and a funes that drains the spool the way `funes index --harness opencode` does: each
// turns file read whole, then deleted.
async function fixture(count = 1, { memory = "", setup = true, pid = process.pid, info = true } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "opencode-funes-"));
  cleanups.push(() => rm(tmp, { recursive: true, force: true }));
  const home = join(tmp, "home");
  const directory = join(tmp, "project");
  const bundle = join(home, ".funes/agents/opencode");
  const spool = join(home, ".funes/spool/opencode");
  await cp(join(import.meta.dir, ".."), bundle, { recursive: true, filter: from => !/[/\\](node_modules|\.smoke)$/.test(from) });
  const binary = join(tmp, "fake funes");
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
const at = name => ${JSON.stringify(tmp)} + "/" + name;
const spool = ${JSON.stringify(spool)};
// A push reads the memory, not the spool, and runs detached past the test: it writes only to the
// log the plugin handed it, never into a directory being taken down.
if (process.argv[2] === "push") { console.log("pushed " + process.argv[3] + " as " + process.env.HF_HUB_USER_AGENT_ORIGIN); process.exit(0); }
appendFileSync(at("attempts"), JSON.stringify({ args: process.argv.slice(2), files: readdirSync(spool).sort(), origin: process.env.HF_HUB_USER_AGENT_ORIGIN }) + "\\n");
while (existsSync(at("hold"))) await Bun.sleep(10);
// Another funes holds the memory while the test says so: funes exits 75 and leaves the spool.
if (existsSync(at("busy"))) { console.error("another funes memory operation is in progress"); process.exit(75); }
if (existsSync(at("fail"))) { unlinkSync(at("fail")); console.error("memory busy"); process.exit(1); }
for (const name of readdirSync(spool)) {
  appendFileSync(at("imported"), readFileSync(spool + "/" + name, "utf8"));
  unlinkSync(spool + "/" + name);
}
`);
  await chmod(binary, 0o755);
  let plugin: typeof installed;
  if (setup) {
    const env = { HOME: home, PATH: "/usr/bin:/bin", FUNES_BIN: binary, FUNES_HOME: join(home, ".funes"), FUNES_AGENT_ID: "opencode" };
    const added = Bun.spawnSync([join(bundle, "setup"), "add", ...(memory ? [memory] : [])], { env, stdout: "pipe", stderr: "pipe" });
    if (added.exitCode !== 0) throw new Error(added.stderr.toString());
    plugin = (await import(join(home, ".config/opencode/plugins/funes.ts"))).default;
  } else {
    plugin = (await import(join(bundle, "plugin.ts"))).default;
  }

  const rows: SessionV2[] = Array.from({ length: count }, (_, i) => ({ ...session, id: `ses_${i}`, location: { directory } }));
  const requests: URL[] = [];
  const headers: Array<string | null> = [];
  let current: unknown = structuredClone(messages);
  let failList = 0;
  const broken = new Set<string>();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const url = new URL(req.url); requests.push(url); headers.push(req.headers.get("authorization"));
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (url.pathname === "/api/info") return info ? Response.json({ name: "opencode", version: "2.0.20" }) : new Response("no", { status: 404 });
    if (url.pathname === "/api/session") {
      if (failList-- > 0) return Response.json({ error: "offline" }, { status: 503 });
      // Offset cursors: enough to prove every page is asked for.
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({ data: rows.slice(offset, offset + limit), cursor: offset + limit < rows.length ? { next: String(offset + limit) } : {} });
    }
    const [, , id, tail] = url.pathname.split("/").slice(1);
    if (tail === "message") return broken.has(id) ? Response.json({ error: "unreadable" }, { status: 500 }) : Response.json({ data: current, cursor: {} });
    const row = rows.find(r => r.id === id);
    return row ? Response.json({ data: row }) : new Response("Not found", { status: 404 });
  } });
  cleanups.push(() => server.stop(true));
  const source = sourceV2(server.url, directory, { authorization: BASIC });
  // What OpenCode hands a plugin, as far as this one uses it: its location, the event stream,
  // and the MCP editor. The service registration it reads is written where XDG_STATE_HOME says.
  const state = join(tmp, "state");
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  cleanups.push(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous; });
  await mkdir(join(state, "opencode"), { recursive: true });
  await writeFile(join(state, "opencode/service.json"), JSON.stringify({ id: "svc", version: "2.0.20", url: server.url.toString(), pid, password: "test" }));
  const events: Array<{ type: string; data?: { sessionID?: string; status?: { type: string } } }> = [];
  let arrived: (() => void) | undefined;
  const mcp = new Map<string, object>();
  const ctx = {
    location: { directory },
    event: { async *subscribe({ signal }: { signal?: AbortSignal } = {}) {
      while (!signal?.aborted) {
        if (events.length) { yield events.shift()!; continue; }
        await new Promise<void>(resolve => { arrived = resolve; signal?.addEventListener("abort", () => resolve(), { once: true }); });
      }
    } },
    mcp: { async transform(edit: (editor: { get(name: string): object | undefined; set(name: string, config: object): void }) => void) {
      edit({ get: name => mcp.get(name), set: (name, config) => mcp.set(name, config) });
    } },
  };
  async function lines(name: string) { try { return (await readFile(join(tmp, name), "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } }
  // The plugin started as OpenCode starts it; what it returns is its cleanup, which the test's own
  // cleanup runs too, harmlessly when the test ran it first.
  async function start() {
    const cleanup = await plugin.setup(ctx);
    cleanups.push(() => cleanup?.());
    return async () => { await cleanup?.(); };
  }
  return { tmp, directory, bundle, spool, binary, url: server.url, source, requests, headers, rows, lines, start, mcp,
    hold: () => writeFile(join(tmp, "hold"), ""), release: () => rm(join(tmp, "hold")),
    busy: () => writeFile(join(tmp, "busy"), ""), free: () => rm(join(tmp, "busy")), fail: () => writeFile(join(tmp, "fail"), ""),
    setMessages(value: unknown) { current = value; }, failListing() { failList = 1; },
    breakSession(id: string) { broken.add(id); },
    // What OpenCode emits as a session runs, then ends.
    idle(sessionID: string) {
      events.push({ type: "session.execution.started", data: { sessionID } }, { type: "session.execution.succeeded", data: { sessionID } });
      arrived?.();
    } };
}

test("sessions are listed by cursor, and messages oldest first", async () => {
  const f = await fixture(250);
  expect(await backfill(f.source, join(f.tmp, "out"))).toBe(250);
  const listings = f.requests.filter(r => r.pathname === "/api/session");
  expect(listings.map(r => [r.searchParams.get("limit"), r.searchParams.get("directory"), r.searchParams.get("cursor")])).toEqual([["200", f.directory, null], ["200", null, "200"]]);
  const reads = f.requests.filter(r => r.pathname.endsWith("/message"));
  expect(reads).toHaveLength(250);
  expect(reads.every(r => r.searchParams.get("order") === "asc" && r.searchParams.get("limit") === "200")).toBe(true);
  expect(f.headers.every(h => h === BASIC)).toBe(true);
  await expect(f.source.read("ses_999")).rejects.toThrow("404");
}, 20000);

test("a listing OpenCode refuses is an error", async () => {
  const f = await fixture();
  f.failListing();
  await expect(f.source.list()).rejects.toThrow("503");
});

test("a session is one turns file named from its id, one turn a line, stamped with the session's own time", async () => {
  const f = await fixture();
  expect(await emit(f.source, "ses_0", f.spool)).toBe(true);
  expect(await readdir(f.spool)).toEqual(["ses_0.funes.jsonl"]);
  const file = join(f.spool, "ses_0.funes.jsonl");
  const body = await readFile(file, "utf8");
  expect(body.endsWith("\n")).toBe(true);
  expect(body.trim().split("\n").map(line => JSON.parse(line)).map(t => [t.session_id, t.turn_uuid, t.seq, t.harness])).toEqual([
    ["ses_0", "msg_001", 0, "opencode"], ["ses_0", "msg_002", 1, "opencode"],
  ]);
  expect((await stat(file)).mtimeMs).toBe(1000);
});

// funes's own verdict on the format, for a funes on the box: `FUNES_BIN=/path/to/funes bun test`.
test.skipIf(!process.env.FUNES_BIN)("funes index --check accepts a session as it is written", async () => {
  const f = await fixture();
  await emit(f.source, "ses_0", f.spool);
  const env = { ...process.env, FUNES_HOME: join(f.tmp, "checked") };
  const check = Bun.spawnSync([process.env.FUNES_BIN!, "index", "--check", f.spool], { env, stdout: "pipe", stderr: "pipe" });
  expect(check.exitCode).toBe(0);
});

test("a session with nothing finished writes no file", async () => {
  const f = await fixture();
  f.setMessages([]);
  expect(await emit(f.source, "ses_0", f.spool)).toBe(false);
  expect(await readdir(f.spool)).toEqual([]);
});

test("a write that cannot finish leaves nothing funes would list as a turns file", async () => {
  const f = await fixture();
  // A directory where the turns file goes: the rename over it fails, and what was written stays.
  await mkdir(join(f.spool, "ses_0.funes.jsonl", "in the way"), { recursive: true });
  await expect(emit(f.source, "ses_0", f.spool)).rejects.toThrow();
  expect((await readdir(f.spool)).filter(name => name.endsWith(".jsonl"))).toEqual(["ses_0.funes.jsonl"]);
  expect(await readdir(f.spool)).toHaveLength(2);
});

test("a session id that cannot name a file is refused before anything is asked or written", async () => {
  const f = await fixture();
  await expect(emit(f.source, "../escaped", f.spool)).rejects.toThrow("../escaped");
  expect(f.requests).toEqual([]);
  expect(existsSync(join(f.spool, "../escaped.funes.jsonl"))).toBe(false);
});

test("a failed funes index is reported with what funes said", async () => {
  const f = await fixture();
  await f.fail();
  await expect(index(f.binary)).rejects.toThrow("memory busy");
  expect((await f.lines("attempts"))[0].args).toEqual(["index", "--harness", "opencode"]);
  await expect(index(join(f.tmp, "missing"))).rejects.toThrow();
});

test("a busy memory is no failure: index says so and leaves the spool", async () => {
  const f = await fixture();
  await emit(f.source, "ses_0", f.spool);
  await f.busy();
  expect(await index(f.binary)).toBe(false);
  expect(await readdir(f.spool)).toEqual(["ses_0.funes.jsonl"]);
  await f.free();
  expect(await index(f.binary)).toBe(true);
  expect(await readdir(f.spool)).toEqual([]);
});

test("with the memory busy, the sweep is marked, the index tried again, and the push waits for it", async () => {
  const f = await fixture(1, { memory: "acme/kb" });
  await writeFile(join(f.bundle, "retry-ms"), "20");
  await f.busy();
  await f.start();
  const log = () => readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "");
  await until(async () => (await f.lines("attempts")).length >= 2);
  expect(await readdir(join(f.bundle, "swept"))).toEqual(["all"]);
  expect(await readdir(f.spool)).toEqual(["ses_0.funes.jsonl"]);
  expect(await log()).toContain("index: busy, another funes holds the memory; retry in 20ms");
  expect(await log()).not.toContain("exited");
  expect(await log()).not.toContain("push: start");
  await f.free();
  await until(async () => (await f.lines("imported")).length === 2);
  await until(async () => (await log()).includes("pushed acme/kb"));
  expect(await log()).toMatch(/index: ok[\s\S]*push: start \(acme\/kb\)/);
}, 15000);

test("setup registers the MCP server beside the others, sweeps through the service, follows idle events, and its cleanup stops the work", async () => {
  const f = await fixture(2, { memory: "acme/kb" });
  f.mcp.set("other", { type: "local", command: ["other"] });
  const cleanup = await f.start();
  expect(Object.fromEntries(f.mcp)).toEqual({ other: { type: "local", command: ["other"] }, funes: { type: "local", command: [f.binary, "mcp", "acme/kb"], environment } });
  await until(async () => (await f.lines("imported")).length === 4);
  expect(f.requests[0].searchParams.has("directory")).toBe(false);
  expect(f.requests.map(r => r.pathname)).toEqual(["/api/session", "/api/session/ses_0", "/api/session/ses_0/message", "/api/session/ses_1", "/api/session/ses_1/message"]);
  expect(f.headers.every(h => h === BASIC)).toBe(true);
  expect((await f.lines("imported")).map(t => [t.session_id, t.turn_uuid, t.seq, t.cwd]).sort()).toEqual([
    ["ses_0", "msg_001", 0, f.directory], ["ses_0", "msg_002", 1, f.directory], ["ses_1", "msg_001", 0, f.directory], ["ses_1", "msg_002", 1, f.directory],
  ]);
  const newer = structuredClone(messages);
  if (newer[0].type === "user") newer[0].text = "newer snapshot";
  f.setMessages(newer);
  // Every project's instance sees every session end, and converts it: a project with no instance
  // of its own is still indexed, and the idle lists every project again.
  f.rows.push({ ...session, id: "ses_elsewhere", location: { directory: join(f.tmp, "elsewhere") } });
  f.idle("ses_elsewhere");
  f.idle("ses_1");
  await until(async () => (await f.lines("imported")).length === 8);
  expect((await f.lines("imported")).slice(4).map(t => [t.session_id, t.blocks[0].text])).toEqual([
    ["ses_elsewhere", "newer snapshot"], ["ses_elsewhere", "Inspect first"], ["ses_1", "newer snapshot"], ["ses_1", "Inspect first"],
  ]);
  expect(f.requests.filter(r => r.pathname.includes("ses_elsewhere")).map(r => r.pathname)).toEqual(["/api/session/ses_elsewhere", "/api/session/ses_elsewhere/message"]);
  await cleanup();
  f.idle("ses_0");
  // Published after the sweep and at the cleanup, as the log says once each detached push has run.
  await until(async () => (await readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "")).split("pushed acme/kb").length === 3);
  await Bun.sleep(100);
  expect(await f.lines("attempts")).toHaveLength(2);
});

test("a funes MCP server already configured is left alone, and the sweep is marked", async () => {
  const f = await fixture();
  f.mcp.set("funes", { type: "local", command: ["custom"], disabled: true });
  await f.start();
  expect(f.mcp.get("funes")).toEqual({ type: "local", command: ["custom"], disabled: true });
  await until(async () => (await readdir(join(f.bundle, "swept")).catch(() => [])).length === 1);
});

test("the MCP server is registered on the memory the install was bound to, behind an origin already set", async () => {
  process.env.HF_HUB_USER_AGENT_ORIGIN = "acme/tool";
  cleanups.push(() => delete process.env.HF_HUB_USER_AGENT_ORIGIN);
  const f = await fixture(1, { memory: "acme/kb" });
  await f.start();
  expect(f.mcp.get("funes")).toEqual({ type: "local", command: [f.binary, "mcp", "acme/kb"], environment: { HF_HUB_USER_AGENT_ORIGIN: "acme/tool; funes; agent/opencode" } });
});

test("a plugin no setup has run for registers recall and converts nothing", async () => {
  const f = await fixture(1, { setup: false });
  await f.start();
  expect(f.mcp.get("funes")).toEqual({ type: "local", command: ["funes", "mcp"], environment });
  f.idle("ses_0");
  await Bun.sleep(100);
  expect(f.requests).toEqual([]);
  expect(await f.lines("attempts")).toEqual([]);
});

test("a failed listing and a failed index are retried, and work that arrives meanwhile is coalesced", async () => {
  const f = await fixture();
  await writeFile(join(f.bundle, "retry-ms"), "20");
  f.failListing();
  await f.hold();
  await f.fail();
  await f.start();
  await until(async () => (await f.lines("attempts")).length === 1);
  const newer = structuredClone(messages);
  if (newer[0].type === "user") newer[0].text = "newer snapshot";
  f.setMessages(newer);
  for (let i = 0; i < 5; i++) f.idle("ses_0");
  expect(await f.lines("imported")).toEqual([]);
  await f.release();
  await until(async () => (await f.lines("imported")).length === 2);
  expect((await f.lines("imported"))[0].blocks[0].text).toBe("newer snapshot");
  expect(await f.lines("attempts")).toEqual([
    { args: ["index", "--harness", "opencode"], files: ["ses_0.funes.jsonl"], origin: ORIGIN },
    { args: ["index", "--harness", "opencode"], files: ["ses_0.funes.jsonl"], origin: ORIGIN },
  ]);
  expect(await readFile(join(f.bundle, "funes-sync.log"), "utf8")).toMatch(/retry in 20ms: OpenCode answered 503[\s\S]*retry in \d+ms: funes index exited 1: memory busy/);
}, 15000);

test("the startup sweep converts every session before funes is asked once", async () => {
  const f = await fixture(3);
  await f.start();
  await until(async () => (await f.lines("imported")).length === 6);
  expect(await f.lines("attempts")).toEqual([
    { args: ["index", "--harness", "opencode"], files: ["ses_0.funes.jsonl", "ses_1.funes.jsonl", "ses_2.funes.jsonl"], origin: ORIGIN },
  ]);
});

test("a startup sweep takes only the sessions changed since the last one that finished", async () => {
  const f = await fixture(2);
  const first = await f.start();
  await until(async () => (await readdir(join(f.bundle, "swept")).catch(() => [])).length === 1);
  await first();
  expect(await f.lines("imported")).toHaveLength(4);

  let seen = f.requests.length;
  const second = await f.start();
  await until(() => f.requests.length > seen);
  await Bun.sleep(100);
  expect(f.requests.slice(seen).map(r => r.pathname)).toEqual(["/api/session"]);
  await second();

  f.rows[1] = { ...f.rows[1], time: { created: 1000, updated: Date.now() + 1000 } };
  seen = f.requests.length;
  await f.start();
  await until(async () => (await f.lines("imported")).length === 6);
  expect(f.requests.slice(seen).map(r => r.pathname).filter(path => path.endsWith("/message"))).toEqual(["/api/session/ses_1/message"]);
});

test("a session that cannot be converted does not keep the others from funes", async () => {
  const f = await fixture(3);
  f.breakSession("ses_1");
  await f.start();
  await until(async () => (await f.lines("imported")).length === 4);
  expect(new Set((await f.lines("imported")).map(t => t.session_id))).toEqual(new Set(["ses_0", "ses_2"]));
  // OpenCode shows a plugin's console nowhere, so the failure is written beside the bundle.
  await until(async () => (await readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "")).includes("ses_1"));
});

test("a session OpenCode cannot read is given up on, and the sweep can be marked", async () => {
  const f = await fixture(2);
  await writeFile(join(f.bundle, "retry-ms"), "20");
  f.breakSession("ses_0");
  await f.start();
  const swept = join(f.bundle, "swept");
  await until(async () => (await readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "")).includes("giving up") && (await readdir(swept).catch((): string[] => [])).includes("all"));
  expect((await f.lines("imported")).some(t => t.session_id === "ses_1")).toBe(true);
  expect((await f.lines("imported")).some(t => t.session_id === "ses_0")).toBe(false);
});

test("with a memory bound, the index is published after the startup sweep and again at disposal, once", async () => {
  const f = await fixture(1, { memory: "acme/kb" });
  const cleanup = await f.start();
  // The push runs detached, and what it prints goes to the log beside the bundle.
  const log = () => readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "");
  const pushed = async () => (await log()).split(`pushed acme/kb as ${ORIGIN}`).length - 1;
  await until(async () => (await pushed()) === 1);
  expect(await log()).toMatch(/index: ok[\s\S]*push: start \(acme\/kb\)/);
  await cleanup();
  await cleanup();
  await until(async () => (await pushed()) === 2);
  await Bun.sleep(100);
  expect(await pushed()).toBe(2);
  expect((await f.lines("attempts")).map(a => a.args)).toEqual([["index", "--harness", "opencode"]]);
});

test("a standalone server with no registration for this process is found on its loopback port", async () => {
  const f = await fixture(1, { pid: process.pid + 1 });
  process.env.OPENCODE_PASSWORD = "test";
  cleanups.push(() => { delete process.env.OPENCODE_PASSWORD; });
  await f.start();
  await until(async () => (await f.lines("imported")).length === 2);
  expect(f.requests.some(r => r.pathname === "/api/info")).toBe(true);
  expect(f.headers.every(h => h === BASIC)).toBe(true);
});

test("when this process is not serving, indexing waits and says so", async () => {
  const f = await fixture(1, { pid: process.pid + 1, info: false });
  expect(typeof await f.start()).toBe("function");
  await until(async () => (await readFile(join(f.bundle, "funes-sync.log"), "utf8").catch(() => "")).includes("service"));
  expect(f.requests.every(r => r.pathname === "/api/info")).toBe(true);
  expect(await f.lines("attempts")).toEqual([]);
});

test("a turn keeps its seq across restarts once the message before it is reverted", async () => {
  const f = await fixture();
  const first = await f.start();
  await until(async () => (await f.lines("imported")).length === 2);
  await first();
  const [user, answer] = structuredClone(messages);
  answer.id = "msg_003";
  f.setMessages([user, answer]);
  await f.start();
  f.idle("ses_0");
  await until(async () => (await f.lines("imported")).some(t => t.turn_uuid === "msg_003"));
  expect(new Set((await f.lines("imported")).map(t => `${t.turn_uuid}=${t.seq}`))).toEqual(new Set(["msg_001=0", "msg_002=1", "msg_003=2"]));
});

test("idle received during a successful index survives; cleanup stops future work", async () => {
  const f = await fixture();
  await f.hold();
  const cleanup = await f.start();
  await until(async () => (await f.lines("attempts")).length === 1);
  f.idle("ses_0");
  await Bun.sleep(50);
  await f.release();
  await until(async () => (await f.lines("imported")).length === 4);
  await cleanup();
  f.idle("ses_0");
  await Bun.sleep(100);
  expect((await f.lines("attempts")).length).toBe(2);
});

test("cleanup terminates an active index without importing held content", async () => {
  const f = await fixture();
  await f.hold();
  const cleanup = await f.start();
  await until(async () => (await f.lines("attempts")).length === 1);
  await cleanup();
  await f.release();
  await Bun.sleep(100);
  expect(await f.lines("imported")).toEqual([]);
});

test("CLI backfill uses Basic auth and writes each session as a turns file", async () => {
  const f = await fixture();
  const out = join(f.tmp, "out");
  const child = Bun.spawn([process.execPath, "src/cli.ts", "backfill", "--url", f.url.toString(), "--directory", f.directory, "--out", out], {
    env: { ...process.env, OPENCODE_SERVER_USERNAME: "test", OPENCODE_SERVER_PASSWORD: "test" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(await child.exited).toBe(0);
  expect(stdout).toContain("Converted 1 OpenCode sessions");
  const turns = (await readFile(join(out, "ses_0.funes.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(turns.map(t => [t.session_id, t.turn_uuid, t.seq, t.blocks.length])).toEqual([["ses_0", "msg_001", 0, 1], ["ses_0", "msg_002", 1, 6]]);
  expect(f.requests[0].pathname).toBe("/api/info");
  expect(f.requests.find(r => r.pathname === "/api/session")?.searchParams.get("directory")).toBe(f.directory);
  expect(f.headers.every(h => h === BASIC_CLI)).toBe(true);
});

test("CLI backfill --all lists every project", async () => {
  const f = await fixture();
  const out = join(f.tmp, "out");
  const child = Bun.spawn([process.execPath, "src/cli.ts", "backfill", "--all", "--url", f.url.toString(), "--out", out], {
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: "test" }, stdout: "pipe", stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  expect(stderr).toBe("");
  expect(await child.exited).toBe(0);
  expect(f.requests.find(r => r.pathname === "/api/session")?.searchParams.has("directory")).toBe(false);
  expect(await readdir(out)).toEqual(["ses_0.funes.jsonl"]);
  expect(f.headers.every(h => h === BASIC)).toBe(true);
});

test("CLI refuses a server that serves no OpenCode 2 API", async () => {
  const f = await fixture(1, { info: false });
  const child = Bun.spawn([process.execPath, "src/cli.ts", "backfill", "--all", "--url", f.url.toString(), "--out", join(f.tmp, "out")], { stdout: "ignore", stderr: "pipe" });
  expect(await new Response(child.stderr).text()).toContain("/api/info");
  expect(await child.exited).toBe(1);
  expect(f.requests.map(r => r.pathname)).toEqual(["/api/info"]);
});

test("CLI rejects missing scope and reports a failed conversion with nonzero exit", async () => {
  const missing = Bun.spawn([process.execPath, "src/cli.ts", "backfill"], { stdout: "ignore", stderr: "pipe" });
  expect(await new Response(missing.stderr).text()).toContain("--out");
  expect(await missing.exited).toBe(1);
  const f = await fixture();
  f.failListing();
  const child = Bun.spawn([process.execPath, "src/cli.ts", "backfill", "--url", f.url.toString(), "--directory", f.directory, "--out", join(f.tmp, "out")], { stdout: "ignore", stderr: "pipe" });
  expect(await new Response(child.stderr).text()).toContain("503");
  expect(await child.exited).toBe(1);
});
