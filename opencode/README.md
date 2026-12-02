# funes-opencode

An [OpenCode](https://github.com/anomalyco/opencode) plugin that gives OpenCode the funes read
tools, keeps the memory current by converting each session into funes's
[turns format](https://github.com/huggingface/funes/blob/main/docs/funes-jsonl.md) as you work,
and, with a memory bound, publishes it at the session boundaries.

OpenCode runs plugins in a long-lived server process, so the automation is a plugin rather than
hooks: it sweeps every project's changed sessions when it starts and again after each session goes
idle, converts them, and runs `funes index --harness opencode`. The plugin registers `funes mcp`
as OpenCode's MCP server; the agent discovers the tools from funes itself. Unlike the other
bundles here, it does not push from a turn once the last push is an hour old: it publishes only at
the boundaries below.

## Platforms

Officially supported on macOS and Linux, with OpenCode 2. There is no `setup.ps1` yet, so funes
does not install it on Windows.

## Install

From a checkout of this repository:

```sh
funes add opencode --from ./opencode
funes add opencode <user|org>/funes-memory --from ./opencode
```

funes asks you to confirm before it runs files it did not publish, once until they change. The
second form binds a host that is bound to no memory yet, as `funes bind` does, and does the first
push there; on a host already bound, it takes only the memory the host is bound to, and
`funes bind <memory>` is the one command that changes it. An install named with `--from` stays as
it is through `funes update`; run `funes add opencode --from …` again to take a newer checkout.

What the install puts on the machine:

| Where | What |
| --- | --- |
| `~/.funes/agents/opencode/` | The bundle, with the records and state it keeps beside it. |
| `~/.config/opencode/plugins/funes.ts` | One file that loads the plugin from the bundle; under `$XDG_CONFIG_HOME` when that is set. A file of that name funes did not write is left alone, and the install stops. |
| `~/.funes/spool/opencode/` | Where the plugin writes turns files, and funes drains them. |

Nothing in your `opencode.json` is edited. The plugin registers the MCP server through OpenCode's
MCP domain, and only when none named `funes` is configured, disabled or custom ones included:

```json
{ "type": "local", "command": ["/path/to/funes", "mcp"], "environment": { "HF_HUB_USER_AGENT_ORIGIN": "funes; agent/opencode" } }
```

A bound memory follows `mcp` in that command. The environment has funes name itself and OpenCode
in its Hub requests, as the other bundles do; an origin OpenCode was started with is kept in front,
and `funes index` and `funes push` run with the same.

Each run of `setup add` also imports every project's history, from a running OpenCode or from its
database when none is, and forgets what it had swept, which is how a memory is rebuilt; funes drops
the turns it holds already. Importing needs `bun` on `PATH`; without it, the plugin's next start
sweeps every project the same way.

## Remove

```sh
funes remove opencode
```

Takes the plugin file, the spool and the bundle away. Your memory and OpenCode's own sessions are
untouched.

## Requirements

- OpenCode 2. Developed against **2.2.6**.
- funes **1.4.0** or newer, which has the integration contract. Developed against **1.14.0**.
- [TruffleHog](https://github.com/trufflesecurity/trufflehog) on `PATH` to publish, as
  `funes push` needs it.

The plugin declares no dependencies: it reads sessions through OpenCode's HTTP API with `fetch`
and talks to funes through its CLI.

## What is indexed, and when

When OpenCode starts, and again after each session goes idle, the plugin lists every project's
sessions, child sessions included, and converts those changed since its last sweep: all of them
the first time. A session whose own idle never fired is caught at the next turn, not only at the
next start. Every conversion writes the session whole, as
`~/.funes/spool/opencode/<session id>.funes.jsonl`, then runs `funes index --harness opencode`
once for everything written. funes stores the turns it does not hold and drops the rest.

One message is one turn. Reasoning, text, and tool inputs, outputs and errors are kept. User and
synthetic text are the user's turns, and an assistant turn's parent is the user message before it.
A `!` shell command is a tool call named `shell` plus the output OpenCode stored on it. A finished
compaction is the user's turn, tagged `[compaction]` and `auto` or `manual`, so recall can tell the
summary from something the user typed. An attachment is a line naming the file; a text file of at
most 32KiB also has its contents, and an image or other binary never does. Agent, model and
location switches and idle markers are not turns, and a message left with nothing is not a turn.
Unfinished assistant messages, tools still running, and a shell command or compaction that has not
finished wait for a later idle or sweep. Each turn keeps the session's directory as `cwd`, from
which funes derives the repo.

OpenCode hands a plugin no client, so the plugin reads sessions through the background service it
runs in, whose URL and password the service registers in `~/.local/state/opencode/service.json`
(under `$XDG_STATE_HOME` when set). A standalone server (`opencode serve` in the foreground, an
embedded server) writes no registration: the plugin then uses the loopback port this process is
listening on and the password OpenCode was started with. It looks again for two minutes, because
the server may not be listening yet; if none answers it logs that, and still registers recall. A
session has gone idle when OpenCode reports its execution ended. The service loads one plugin
instance per project it serves and hands each the whole event stream; any instance may convert any
session, and funes drops a turn it already holds.

funes is append-only, and OpenCode's history is not. A turn's `seq` is given once, in the order
turns are first converted, and the plugin remembers it beside the bundle: a message that replaces a
reverted one takes the next number, never the reverted one's. Later edits, reverts and deletions in
OpenCode do not replace or remove what funes already holds.

One conversion or index runs at a time. Repeated idle events coalesce, and those arriving during a
run stay queued. Errors are logged beside the bundle, in `funes-sync.log`, and retried after 1, 2,
4, … seconds, capped at 60. A session OpenCode still fails to read after 5 attempts is left until
it changes, so it does not hold the sweep back. When another funes holds the memory, `funes index`
exits 75: that is no failure, the turns stay in the spool, and only the index is tried again. The
queue is in memory; a restart sweeps again. Disposal cancels active requests, processes and timers.

With a memory bound, the plugin publishes at the boundaries OpenCode gives it, as
`funes push <memory>`: after the startup sweep has been indexed, which catches up whatever an
earlier shutdown left behind, and when OpenCode's service unloads or reloads the plugin or shuts
down. The push runs detached, so it outlives OpenCode, and writes what funes says to
`funes-sync.log`. The first push to a freshly bound memory is `funes add`'s or `funes bind`'s to
make, at a terminal; until one has, funes refuses the plugin's and the log says so (the
[wrong-memory guard](https://github.com/huggingface/funes/blob/main/docs/push.md)). Without a
memory, nothing is published.

## Converting by hand

To convert sessions from a running OpenCode server without the plugin, write them to a directory of
your own and index that:

```sh
bun opencode/src/cli.ts backfill --url http://127.0.0.1:4096 --all --out /absolute/path/to/turns
funes index /absolute/path/to/turns
```

`--url` and `--out` are required, with `--all` for every project or an absolute `--directory` for
one. `OPENCODE_SERVER_PASSWORD` and optional `OPENCODE_SERVER_USERNAME` (default `opencode`) give
Basic auth; for the background service the password is the one in its `service.json`. It exits
nonzero on failure, and a re-run is safe. The turns carry the ids the plugin gives them, so a
session converted this way and one captured live are one session in the memory; they are numbered
as the session stands, without the plugin's record.

## Develop

```sh
sh opencode/test/run.sh                         # the bundle's tests, on bun
FUNES_BIN=$(command -v funes) sh opencode/test/run.sh   # also has funes check the turns files
sh opencode/scripts/smoke                       # against a real OpenCode, fetched into .smoke/
(cd opencode && bun install && bun run typecheck)
```

The tests run the bundle as funes installs it, copied into a temporary home with its `setup` run
under the contract's environment, against a local server speaking OpenCode's API, a stand-in for
the plugin context and service registration, and an executable standing in for funes. The smoke
test drives a real OpenCode binary with a fake model through one prompt, until funes is handed the
session and the `funes` MCP server is listed. `OPENCODE_VERSION` picks the version it fetches,
`OPENCODE_BIN` names a binary of your own, and `SMOKE_KEEP=1` leaves the temporary home behind.

## Credits

This bundle started as [balcsida/opencode-funes](https://github.com/balcsida/opencode-funes) by
Dávid Balatoni, imported here with its history. The converter, the plugin, the setup and most of
the tests are his work.
