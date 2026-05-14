#!/usr/bin/env bash
#
# End-to-end smoke test — exercises every endpoint group against a running
# runtime. Use after `docker compose up -d` (see docs/DEPLOY.md).
#
#   bash scripts/smoke.sh [BASE_URL]
#
# BASE_URL defaults to $BASE_URL or http://localhost:8080.
# If the runtime has RUNTIME_TOKEN set, export the same value here.
#
set -eo pipefail

BASE="${1:-${BASE_URL:-http://localhost:8080}}"
TOKEN="${RUNTIME_TOKEN:-}"
AUTH=()
[ -n "$TOKEN" ] && AUTH=(-H "Authorization: Bearer $TOKEN")

SID="smoke-$(date +%s)"
pass() { echo "  ok  $1"; }
fail() { echo "  FAIL  $1"; exit 1; }

echo "smoke test → $BASE"

echo "[health]"
curl -fsS "$BASE/health" | grep -q '"status":"ok"' && pass "health" || fail "health"

echo "[sessions]"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/sessions" -H 'content-type: application/json' \
  -d "{\"id\":\"$SID\"}" | grep -q "\"$SID\"" && pass "create" || fail "session create"
curl -fsS "${AUTH[@]}" "$BASE/sessions" | grep -q "$SID" && pass "list" || fail "session list"

echo "[files]"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/files/write" -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$SID\",\"path\":\"hello.txt\",\"content\":\"smoke\"}" >/dev/null && pass "write" || fail "file write"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/files/read" -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$SID\",\"path\":\"hello.txt\"}" | grep -q '"content":"smoke"' && pass "read" || fail "file read"
curl -fsS "${AUTH[@]}" "$BASE/files/tree?sessionId=$SID" | grep -q hello.txt && pass "tree" || fail "file tree"

echo "[upload / download]"
echo -n "blob-data" >/tmp/smoke-up.bin
curl -fsS "${AUTH[@]}" -XPOST "$BASE/upload?sessionId=$SID" -F "file=@/tmp/smoke-up.bin" >/dev/null && pass "upload" || fail "upload"
curl -fsS "${AUTH[@]}" "$BASE/download/smoke-up.bin?sessionId=$SID" | grep -q blob-data && pass "download" || fail "download"
rm -f /tmp/smoke-up.bin

echo "[exec — also checks the container toolchain]"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/exec" -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$SID\",\"command\":\"echo hi && python3 --version && git --version && rg --version | head -1 && jq --version\"}" \
  | grep -q '"exitCode":0' && pass "exec + toolchain" || fail "exec"

echo "[processes]"
PID=$(curl -fsS "${AUTH[@]}" -XPOST "$BASE/process/start" -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$SID\",\"command\":\"sleep 30\"}" | sed 's/.*"processId":"\([^"]*\)".*/\1/')
[ -n "$PID" ] && pass "start ($PID)" || fail "process start"
curl -fsS "${AUTH[@]}" "$BASE/process/list?sessionId=$SID" | grep -q "$PID" && pass "list" || fail "process list"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/process/kill" -H 'content-type: application/json' \
  -d "{\"processId\":\"$PID\"}" | grep -q '"killed":true' && pass "kill" || fail "process kill"

echo "[cron]"
CID=$(curl -fsS "${AUTH[@]}" -XPOST "$BASE/cron/create" -H 'content-type: application/json' \
  -d "{\"sessionId\":\"$SID\",\"schedule\":\"0 0 * * *\",\"command\":\"true\"}" | sed 's/.*"id":"\([^"]*\)".*/\1/')
[ -n "$CID" ] && pass "create ($CID)" || fail "cron create"
curl -fsS "${AUTH[@]}" "$BASE/cron/list?sessionId=$SID" | grep -q "$CID" && pass "list" || fail "cron list"
curl -fsS "${AUTH[@]}" -XPOST "$BASE/cron/remove" -H 'content-type: application/json' \
  -d "{\"cronId\":\"$CID\"}" | grep -q '"removed":true' && pass "remove" || fail "cron remove"

echo "[events — SSE]"
SSE_OUT=$(timeout 3 curl -fsS -N "${AUTH[@]}" "$BASE/events/stream" 2>/dev/null || true)
echo "$SSE_OUT" | grep -q 'event: ' && pass "stream" || fail "events stream"

echo "[mcp — Streamable HTTP]"
MCP_STATUS=$(curl -s -o /dev/null -w '%{http_code}' "${AUTH[@]}" -XPOST "$BASE/mcp" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}')
[ "$MCP_STATUS" = "200" ] && pass "initialize (200)" || fail "mcp initialize (HTTP $MCP_STATUS)"

echo "[cleanup]"
curl -fsS "${AUTH[@]}" -XDELETE "$BASE/sessions/$SID?purge=true" >/dev/null && pass "session purged" || fail "session delete"

echo
echo "SMOKE PASSED — $BASE"
