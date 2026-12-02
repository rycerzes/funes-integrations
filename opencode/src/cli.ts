#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { isAbsolute } from "node:path";
import { backfill, sourceV2 } from "../core";

try {
  const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true,
    options: { url: { type: "string" }, directory: { type: "string" }, out: { type: "string" }, all: { type: "boolean" } } });
  if (positionals.length !== 1 || positionals[0] !== "backfill" || !values.url || !values.out || (!values.all && (!values.directory || !isAbsolute(values.directory)))) {
    throw new Error("Usage: opencode-funes backfill --url http://localhost:4096 (--directory /absolute/project | --all) --out /directory/for/turns");
  }
  const url = new URL(values.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--url must use HTTP or HTTPS");
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  const username = process.env.OPENCODE_SERVER_USERNAME ?? "opencode";
  const headers = password ? { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` } : undefined;
  // OpenCode 2 serves its API under /api; an older OpenCode has nothing there.
  if (!(await fetch(new URL("/api/info", url), { headers })).ok) throw new Error(`${url} serves no OpenCode 2 API at /api/info`);
  const count = await backfill(sourceV2(url, values.all ? undefined : values.directory, headers), values.out);
  console.log(`Converted ${count} OpenCode sessions into ${values.out}. Index them with: funes index ${values.out}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
