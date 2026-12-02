import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemsV2, sourceSqlite, turnsOf, type MessageV2 } from "../core";
import { messages, row } from "./fixtures";

// The assistant message of the fixture, to vary.
const answer = () => structuredClone(messages[1]) as Extract<MessageV2, { type: "assistant" }>;

const seqs = (turns: ReturnType<typeof turnsOf>) => turns.map(t => [t.turn_uuid, t.seq]);

test("a finished message becomes one turn of the funes turns format", () => {
  expect(turnsOf(row, itemsV2(messages))).toEqual([
    { format: 1, session_id: "ses_one", cwd: "/work/project", turn_uuid: "msg_001", seq: 0, ts: "1970-01-01T00:00:01.000Z", role: "user",
      blocks: [{ block_type: "text", text: "Explain this project" }], harness: "opencode" },
    { format: 1, session_id: "ses_one", cwd: "/work/project", turn_uuid: "msg_002", parent_uuid: "msg_001", seq: 1, ts: "1970-01-01T00:00:02.000Z", role: "assistant",
      blocks: [
        { block_type: "thinking", text: "Inspect first" },
        { block_type: "tool_use", text: '{"path":"README.md"}', tool_name: "read", tool_use_id: "call_one" },
        { block_type: "tool_result", text: "A memory tool", tool_name: "read", tool_use_id: "call_one" },
        { block_type: "tool_use", text: '{"command":"false"}', tool_name: "bash", tool_use_id: "call_two" },
        { block_type: "tool_result", text: "exit 1", tool_name: "bash", tool_use_id: "call_two" },
        { block_type: "text", text: "It stores memories." },
      ], harness: "opencode" },
  ]);
});

test("synthetic text is the user's, unfinished answers and tools wait, the rest is skipped", () => {
  const input: MessageV2[] = [
    ...messages,
    { type: "synthetic", id: "msg_003", text: "Injected", time: { created: 3500 } },
    { type: "idle", id: "msg_004", time: { created: 3600 } },
    { type: "assistant", id: "msg_005", time: { created: 4000 }, content: [{ type: "text", text: "still streaming" }] },
    { type: "assistant", id: "msg_006", time: { created: 5000, completed: 5100 }, content: [{ type: "tool", id: "call_three", name: "read", state: { status: "running" } }] },
    { type: "assistant", id: "msg_007", time: { created: 6000 }, error: { type: "aborted", message: "cancelled" }, content: [{ type: "text", text: "partial" }] },
  ];
  const turns = turnsOf(row, itemsV2(input));
  expect(turns.map(t => [t.turn_uuid, t.role, t.seq, t.parent_uuid])).toEqual([
    ["msg_001", "user", 0, undefined], ["msg_002", "assistant", 1, "msg_001"], ["msg_003", "user", 2, undefined], ["msg_007", "assistant", 3, "msg_001"],
  ]);
  expect(turns[2].blocks).toEqual([{ block_type: "text", text: "Injected" }]);
});

test("unfinished and empty messages take no seq, so the counter stays dense", () => {
  const [user, done] = structuredClone(messages);
  const incomplete = answer();
  incomplete.id = "msg_000";
  delete incomplete.time.completed;
  const empty: MessageV2 = { type: "user", id: "msg_empty", time: { created: 1500 } };
  expect(seqs(turnsOf(row, itemsV2([user, incomplete, empty, done])))).toEqual([["msg_001", 0], ["msg_002", 1]]);
  const running = answer();
  running.content[1] = { type: "tool", id: "call_one", name: "read", state: { status: "running" } };
  expect(turnsOf(row, itemsV2([user, running]))).toHaveLength(1);
  running.content[1] = { type: "tool", id: "call_one", name: "read", state: { status: "streaming" } };
  expect(turnsOf(row, itemsV2([user, running]))).toHaveLength(1);
});

test("a message that finishes late takes the next seq, and the turns already emitted keep theirs", () => {
  const [user, done] = structuredClone(messages);
  const late = answer();
  late.id = "msg_000";
  delete late.time.completed;
  const order: string[] = [];
  expect(seqs(turnsOf(row, itemsV2([user, late, done]), order))).toEqual([["msg_001", 0], ["msg_002", 1]]);
  late.time.completed = 5000;
  expect(seqs(turnsOf(row, itemsV2([user, late, done]), order))).toEqual([["msg_001", 0], ["msg_000", 2], ["msg_002", 1]]);
});

test("a message that replaces a reverted one never reuses its seq", () => {
  const [user, done] = structuredClone(messages);
  const order: string[] = [];
  turnsOf(row, itemsV2([user, done]), order);
  const retried = answer();
  retried.id = "msg_003";
  expect(seqs(turnsOf(row, itemsV2([user, retried]), order))).toEqual([["msg_001", 0], ["msg_003", 2]]);
  expect(order).toEqual(["msg_001", "msg_002", "msg_003"]);
});

test("terminal assistant errors retain their final text", () => {
  const failed = answer();
  delete failed.time.completed;
  failed.error = { type: "aborted", message: "cancelled" };
  expect(turnsOf(row, itemsV2([messages[0], failed]))).toHaveLength(2);
});

test("empty text and empty thinking produce no turn", () => {
  const blank = answer();
  blank.content = [{ type: "text", text: "" }, { type: "reasoning", text: "" }];
  expect(turnsOf(row, itemsV2([messages[0], blank]))).toHaveLength(1);
});

test("a shell command is a tool call named shell, and one still running waits", () => {
  const input: MessageV2[] = [
    { type: "user", id: "msg_001", text: "look", time: { created: 1000 } },
    { type: "shell", id: "msg_sh", shellID: "sh_1", command: "printf hello", status: "running", time: { created: 1500 } },
    { type: "shell", id: "msg_sh", shellID: "sh_1", command: "printf hello", status: "exited", exit: 0, output: { output: "hello", truncated: false }, time: { created: 1500, completed: 1600 } },
    { type: "shell", id: "msg_bad", shellID: "sh_2", command: "false", status: "exited", exit: 1, output: { output: "no", truncated: true }, time: { created: 1700, completed: 1800 } },
    { type: "assistant", id: "msg_002", time: { created: 2000, completed: 2100 }, content: [{ type: "text", text: "done" }] },
  ];
  const turns = turnsOf(row, itemsV2(input));
  expect(turns.map(t => [t.turn_uuid, t.role, t.parent_uuid])).toEqual([
    ["msg_001", "user", undefined], ["msg_sh", "user", undefined], ["msg_bad", "user", undefined], ["msg_002", "assistant", "msg_bad"],
  ]);
  expect(turns[1].blocks).toEqual([
    { block_type: "tool_use", text: '{"command":"printf hello"}', tool_name: "shell", tool_use_id: "sh_1" },
    { block_type: "tool_result", text: "hello", tool_name: "shell", tool_use_id: "sh_1" },
  ]);
  expect(turns[2].blocks[1].text).toBe("no\n[output truncated]\n(exit 1)");
});

test("a finished compaction summary is the user's turn and tagged, and one unfinished is not a turn", () => {
  const input: MessageV2[] = [
    { type: "compaction", id: "msg_run", status: "running", reason: "auto", summary: "partial", time: { created: 1000 } },
    { type: "compaction", id: "msg_fail", status: "failed", reason: "auto", time: { created: 1100 } },
    { type: "compaction", id: "msg_sum", status: "completed", reason: "manual", summary: "Kept the plan.", time: { created: 1200 } },
    { type: "assistant", id: "msg_002", time: { created: 2000, completed: 2100 }, content: [{ type: "text", text: "next" }] },
  ];
  const turns = turnsOf(row, itemsV2(input));
  expect(turns.map(t => [t.turn_uuid, t.role, t.parent_uuid])).toEqual([
    ["msg_sum", "user", undefined], ["msg_002", "assistant", "msg_sum"],
  ]);
  expect(turns[0].blocks).toEqual([{ block_type: "text", text: "[compaction manual]\nKept the plan." }]);
});

test("an attachment is named, and only a small text file keeps its contents", () => {
  const hello = Buffer.from("hello\n").toString("base64");
  const huge = Buffer.alloc(32 * 1024 + 1, 0x61).toString("base64");
  const binary = Buffer.from([0, 1, 2, 3]).toString("base64");
  const input: MessageV2[] = [{
    type: "user", id: "msg_001", text: "see these", time: { created: 1000 },
    files: [
      { mime: "text/plain", name: "note.txt", data: hello },
      { mime: "text/plain", name: "big.txt", data: huge },
      { mime: "image/png", name: "shot.png", data: hello },
      { mime: "text/plain", name: "blob.txt", data: binary },
      { mime: "application/pdf", name: "spec.pdf" },
    ],
  }];
  expect(turnsOf(row, itemsV2(input))[0].blocks.map(b => b.text)).toEqual([
    "see these",
    "[attachment] note.txt (text/plain)", "hello\n",
    "[attachment] big.txt (text/plain)",
    "[attachment] shot.png (image/png)",
    "[attachment] blob.txt (text/plain)",
    "[attachment] spec.pdf (application/pdf)",
  ]);
});

test("OpenCode's database is read as the turns its API would serve", async () => {
  const dir = await mkdtemp(join(tmpdir(), "opencode-funes-db-"));
  try {
    const db = new Database(join(dir, "opencode.db"));
    db.run("CREATE TABLE session_v2 (id TEXT, directory TEXT, time_updated INTEGER)");
    db.run("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)");
    db.run("INSERT INTO session_v2 (id, directory, time_updated) VALUES (?, ?, ?)", ["ses_one", "/work/project", 1000]);
    db.run("INSERT INTO session_message (id, session_id, type, seq, data) VALUES (?, ?, ?, ?, ?)",
      ["msg_001", "ses_one", "user", 0, JSON.stringify({ text: "Explain this project", time: { created: 1000 }, files: [] })]);
    db.run("INSERT INTO session_message (id, session_id, type, seq, data) VALUES (?, ?, ?, ?, ?)",
      ["msg_sum", "ses_one", "compaction", 1, JSON.stringify({ status: "completed", reason: "auto", summary: "Kept the plan.", time: { created: 1500 } })]);
    db.close();
    const source = await sourceSqlite(join(dir, "opencode.db"));
    const { session, messages: stored } = await source.read("ses_one");
    expect(await source.list()).toEqual([session]);
    expect(turnsOf(session, stored).map(t => t.blocks[0].text)).toEqual(["Explain this project", "[compaction auto]\nKept the plan."]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a tool call recorded without its input or output still makes two blocks funes can read", () => {
  const bare = answer();
  bare.content[1] = { type: "tool", id: "call_one", name: "read", state: { status: "completed", content: [] } as unknown as { status: "completed"; input: unknown; content: [] } };
  bare.content[2] = { type: "tool", id: "call_two", name: "bash", state: { status: "error" } as unknown as { status: "error"; input: unknown; error: { message: string } } };
  expect(turnsOf(row, itemsV2([messages[0], bare]))[1].blocks.slice(1, 5)).toEqual([
    { block_type: "tool_use", text: "{}", tool_name: "read", tool_use_id: "call_one" },
    { block_type: "tool_result", text: "", tool_name: "read", tool_use_id: "call_one" },
    { block_type: "tool_use", text: "{}", tool_name: "bash", tool_use_id: "call_two" },
    { block_type: "tool_result", text: "", tool_name: "bash", tool_use_id: "call_two" },
  ]);
});
