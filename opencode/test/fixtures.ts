import type { MessageV2, Row, SessionV2 } from "../core";

export const row: Row = { id: "ses_one", directory: "/work/project", updated: 1000 };

// One exchange as OpenCode serves it: a session, and its messages one object each.
export const session: SessionV2 = { id: "ses_one", location: { directory: "/work/project" }, time: { created: 1000, updated: 1000 } };
export const messages: MessageV2[] = [
  { type: "user", id: "msg_001", text: "Explain this project", time: { created: 1000 } },
  {
    type: "assistant", id: "msg_002", time: { created: 2000, completed: 3000 },
    content: [
      { type: "reasoning", text: "Inspect first" },
      { type: "tool", id: "call_one", name: "read", state: { status: "completed", input: { path: "README.md" }, content: [{ type: "text", text: "A memory tool" }] } },
      { type: "tool", id: "call_two", name: "bash", state: { status: "error", input: { command: "false" }, error: { message: "exit 1" } } },
      { type: "text", text: "It stores memories." },
    ],
  },
];
