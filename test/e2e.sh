#!/bin/bash
# End-to-end test of model-fallback in an isolated OpenCode: its own XDG
# directories, a private server (--standalone) and a local mock provider. It
# never reaches a real provider or the real OpenCode data.
#
#   test/e2e.sh     (from the plugin's folder)
#
# Needs Node.js and an opencode CLI: the one OPENCODE_BIN names, else
# `opencode` on PATH, else the CLI bundled with OpenCode Desktop (Rune) on
# macOS. Takes about two minutes.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

find_opencode() {
  if [ -n "${OPENCODE_BIN:-}" ]; then command -v "$OPENCODE_BIN"; return; fi
  if command -v opencode > /dev/null 2>&1; then command -v opencode; return; fi
  # OpenCode Desktop (Rune) keeps one folder per version; take the newest.
  ls -t "$HOME/Library/Application Support/rune-opencode/cli"/*/opencode-cli 2> /dev/null | head -1
}
OPENCODE="$(find_opencode)"
if [ -z "$OPENCODE" ] || [ ! -x "$OPENCODE" ]; then
  echo "no usable opencode CLI: install one, or set OPENCODE_BIN to its path"; exit 1
fi
echo "testing with $("$OPENCODE" --version 2> /dev/null | head -1) ($OPENCODE)"

ROOT="$(mktemp -d -t model-fallback-e2e)"
PORT="${MOCK_PORT:-48911}"
CONFIG="$ROOT/config/opencode"
FALLBACK_LOG="$ROOT/data/opencode/log/model-fallback.log"
export MOCK_PORT="$PORT" MOCK_LOG="$ROOT/requests.log"

mkdir -p "$CONFIG/server-plugins/model-fallback" "$ROOT"/{data,state,cache,work}
cp "$HERE/../index.js" "$CONFIG/server-plugins/model-fallback/index.js"
[ -f "$HERE/../package.json" ] && cp "$HERE/../package.json" "$CONFIG/server-plugins/model-fallback/package.json"

node "$HERE/mock-server.mjs" > "$ROOT/mock.out" 2>&1 &
MOCK_PID=$!
trap 'kill "$MOCK_PID" 2>/dev/null; wait "$MOCK_PID" 2>/dev/null; rm -rf "$ROOT"' EXIT
sleep 1
if ! curl -s --max-time 5 "http://127.0.0.1:$PORT/v1/models" > /dev/null; then
  echo "mock provider did not start on port $PORT"; cat "$ROOT/mock.out"; exit 1
fi

write_config() { # $1 = chain as a JSON list
  cat > "$CONFIG/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "enabled_providers": ["mock"],
  "providers": {
    "mock": {
      "name": "Mock",
      "env": ["MOCK_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$PORT/v1" },
      "models": {
        "limited": {}, "down": {}, "authfail": {}, "badreq": {}, "nocredit": {},
        "good": {},
        "good2": { "variants": [{ "id": "high" }, { "id": "max" }] }
      }
    }
  },
  "plugins": [{ "package": "./server-plugins/model-fallback", "options": { "chains": { "mock": $1 } } }]
}
JSON
}

FAILED=0
check() { # name, model, chain, expected switches, expected output ("" = the run must fail)
  local name="$1" model="$2" chain="$3" want_switches="$4" want_output="$5"
  write_config "$chain"
  : > "$MOCK_LOG"; mkdir -p "$(dirname "$FALLBACK_LOG")"; : > "$FALLBACK_LOG"
  local output code
  output="$(cd "$ROOT/work" && env XDG_CONFIG_HOME="$ROOT/config" XDG_DATA_HOME="$ROOT/data" \
    XDG_STATE_HOME="$ROOT/state" XDG_CACHE_HOME="$ROOT/cache" MOCK_API_KEY=test \
    "$OPENCODE" run --standalone --auto --archived -m "mock/$model" "Reply with one word." 2> "$ROOT/stderr")"
  code=$?
  local switches
  switches="$(grep ' switch ' "$FALLBACK_LOG" | sed -E 's/.* from=mock\/([^ ]+) to=mock\/([^ ]+) .*/\1>\2/; s/#default//g' | paste -sd, -)"
  local ok=1
  [ "$switches" = "$want_switches" ] || ok=0
  if [ -n "$want_output" ]; then
    [ "$code" -eq 0 ] && [[ "$output" == *"$want_output"* ]] || ok=0
  else
    [ "$code" -ne 0 ] || ok=0
  fi
  if [ "$ok" -eq 1 ]; then
    echo "ok    $name"
  else
    FAILED=1
    echo "FAIL  $name"
    echo "      switches: '$switches' (wanted '$want_switches')"
    echo "      exit $code, output: '$(echo "$output" | tail -1)' (wanted '${want_output:-a failed run}')"
    echo "      requests: $(cut -d' ' -f1,2 "$MOCK_LOG" | paste -sd, -)"
  fi
}

CHAIN='["mock/limited", "mock/down", "mock/good", "mock/good2"]'
check "rate limit, then outage, then success"   limited  "$CHAIN" "limited>down,down>good" "OK from good"
check "sign-in error does not switch"           authfail "$CHAIN" "" ""
check "bad request does not switch"             badreq   "$CHAIN" "" ""
check "credit cap switches from outside chain"  nocredit "$CHAIN" "nocredit>limited,limited>down,down>good" "OK from good"
check "wildcard with effort"                    limited  '["mock/limited", "mock/good*#ultra", "mock/good*#max"]' "limited>good2#max" "OK from good2"

[ "$FAILED" -eq 0 ] && echo "all end-to-end checks passed"
exit "$FAILED"
