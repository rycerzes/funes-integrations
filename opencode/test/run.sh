#!/bin/sh
# Every test of the OpenCode bundle: the converter, `setup`, and the plugin against a fake OpenCode
# server and a fake funes. They run on bun, the runtime OpenCode itself runs on and loads the
# plugin with.
#
#   sh opencode/test/run.sh
#
# The smoke test against a real OpenCode binary is skipped here; `sh opencode/scripts/smoke`
# fetches one and runs it.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
command -v bun >/dev/null 2>&1 || { echo "opencode tests: bun is not on PATH" >&2; exit 1; }
cd "$HERE/.."
bun test
