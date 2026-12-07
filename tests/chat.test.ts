/**
 * chat.ts — WebSocket ↔ `pi --mode rpc` pipe.
 *
 * The server no longer runs an in-process Agent; it spawns `pi` as a
 * child process and forwards its NDJSON. These tests verify the
 * pipe works end-to-end by pointing PI_BIN at a fake-pi script that
 * emits canned NDJSON. No real LLM key needed.
 *
 * Each test gets its own fake-pi script in a temp file. The
 * server's config is mutated via process.env.PI_BIN before the
 * chat module is imported.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

// Keep the suite hermetic when invoked from inside the production service,
// whose inherited environment correctly rejects Origin-less WebSockets.
process.env.AGENTCHATBOX_ALLOW_MISSING_WS_ORIGIN = "1";

type AnyMsg = { type: string; [k: string]: unknown };

function fakeSessionArg(defaultId: string): string {
	return `session="${defaultId}"
while [ $# -gt 0 ]; do
  if [ "$1" = "--session" ]; then session="$2"; shift; fi
  shift
done`;
}

const ECHO_SCRIPT = `#!/usr/bin/env bash
# Fake pi that responds to any prompt with a canned event stream.
# Reads JSONL commands from stdin, writes one NDJSON line per event.
# Responds to get_state with a canned sessionId — matches real pi
# behavior (rpc mode does NOT emit a "session" line on startup; the
# session id only comes out of get_state's response).
${fakeSessionArg("test-session-001")}
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"get_state\\",\\"success\\":true,\\"data\\":{\\"sessionId\\":\\"$session\\",\\"messageCount\\":0}}"
      ;;
    "prompt")
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"prompt\\",\\"success\\":true}"
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      echo '{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"hello"}],"timestamp":1}}'
      echo '{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"hello"}],"timestamp":1}}'
      echo '{"type":"message_start","message":{"role":"assistant","content":[],"api":"anthropic-messages","provider":"test","model":"test","usage":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":2}}'
      echo '{"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":"hi back"}],"timestamp":2}}'
      echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"hi back"}],"api":"anthropic-messages","provider":"test","model":"test","usage":{"input":1,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":2}}'
      echo '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"hi back"}],"timestamp":2},"toolResults":[]}'
      echo '{"type":"agent_end","messages":[],"willRetry":false}'
      ;;
    "")
      ;;
    *)
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"$type\\",\\"success\\":true}"
      ;;
  esac
done
`;

const ackScript = (honourResume = true) => `#!/usr/bin/env bash
# Fake pi that responds to get_state with a sessionId and acks
# everything else. Used by tests that don't need a full event
# stream (e.g. listSessions is a server-side read; pi is only
# there to satisfy the spawn).
${honourResume ? fakeSessionArg("test-session-002") : 'session="test-session-002"'}
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"get_state\\",\\"success\\":true,\\"data\\":{\\"sessionId\\":\\"$session\\",\\"messageCount\\":0}}"
      ;;
    *)
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"$type\\",\\"success\\":true}"
      ;;
  esac
done
`;

const EXIT_BEFORE_SESSION_SCRIPT = `#!/usr/bin/env bash
# Fake pi that immediately exits (simulates spawn failure or
# the binary not being found).
exit 127
`;

const MISSING_SESSION_SCRIPT = `#!/usr/bin/env bash
echo "No session found matching 'deleted-session-001'" >&2
exit 1
`;

const EXIT_AFTER_FIRST_READ_SCRIPT = `#!/usr/bin/env bash
# Fake pi that READS stdin (so the parent's write end of the pipe is
# open and the parent can keep writing) and then exits hard. This is
# the exact shape of the 2026-07-08 crash-loop trigger: pi dies after
# some interactive traffic but before its session is ready, and the
# server's requestSessionId retry timer keeps sending get_state into a
# closed pipe. With the noop Stream error listeners in pi-process.ts
# + the retry-guard (if session.pi.killed return) in
# session-registry.ts, the parent MUST NOT crash. Without those
# fixes, the async EPIPE on stdin surfaces as an unhandled 'error'
# event on the Socket and process.exit(1) takes down the entire
# agentchatbox server (which in turn triggers the orphan-pi
# crash-loop when systemd brings it back).
sleep 0.05
# Read exactly one line from stdin (the parent's first get_state) and
# exit. We use 'read' not a 'while read' loop because we want the
# process to DIE after a single read -- otherwise bash would block
# forever on subsequent reads and never exit (the parent keeps
# sending get_state every 200ms; without an exit, the script never
# reaches 'exit 1' and the crash scenario can't be reproduced).
read -r _line
exit 1
`;

const EXIT_AFTER_DELAY_SCRIPT = `#!/usr/bin/env bash
# Fake pi that exits after a delay without reading stdin. Used by the
# EPIPE regression test (Part a) to produce a dead-child pipe that the
# parent can then write to -- triggering the async EPIPE that the noop
# Stream error listeners must swallow. EXIT_AFTER_FIRST_READ_SCRIPT is
# used in Part b because the session-registry path sends get_state
# before the child exits, so reading is required to drain the pipe.
sleep 0.1
exit 1
`;

const EXIT_AFTER_READY_SCRIPT = `#!/usr/bin/env bash
# Fake pi that becomes ready, then exits naturally while its WebSocket is
# still attached. Reproduces the frozen-working UI bug: the registry used
# to delete the child silently and leave the browser bound to a dead pipe.
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  if [ "$type" = "get_state" ]; then
    echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"exit-ready-session-001","messageCount":0}}'
    sleep 0.1
    exit 23
  fi
done
`;

const DELETE_FLUSH_SCRIPT = `#!/usr/bin/env bash
# Mimic pi's graceful-shutdown persistence: overwrite the session JSONL in a
# SIGTERM trap. A server that unlinks before waiting for this process to exit
# will see the supposedly deleted transcript recreated by this final flush.
target="\${AGENTCHATBOX_FAKE_SESSION_FILE:?missing session file}"
flush_session() {
  printf '%s\n' '{"type":"session","version":3,"id":"delete-live-session-001","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}' > "$target"
  exit 0
}
trap flush_session TERM
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  if [ "$type" = "get_state" ]; then
    echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"delete-live-session-001","messageCount":0}}'
  fi
done
`;

const SWITCH_FAIL_SCRIPT = `#!/usr/bin/env bash
# First spawn becomes a normal usable session. Every later spawn exits after
# reading its first get_state, allowing a resumeSession candidate to fail while
# the original child remains alive and able to answer a subsequent prompt.
marker="\${AGENTCHATBOX_FAKE_PI_MARKER:?missing marker}"
echo "spawn" >> "$marker"
spawn_count="$(wc -l < "$marker")"
if [ "$spawn_count" -gt 1 ]; then
  read -r _line
  exit 42
fi
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"switch-safe-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo '{"type":"response","command":"prompt","success":true}'
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      echo '{"type":"turn_end","message":{"role":"assistant","content":[],"timestamp":1},"toolResults":[]}'
      echo '{"type":"agent_end","messages":[],"willRetry":false}'
      ;;
  esac
done
`;

const TRACK_SCRIPT = `#!/usr/bin/env bash
# Fake pi that records every spawn by appending its PID to the file
# named in $AGENTCHATBOX_FAKE_PI_MARKER. Used by the detach/reattach
# tests to prove a reconnect reuses the SAME child (one spawn) rather
# than respawning (two spawns) — the core guarantee of the session
# registry.
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"track-session-001","messageCount":0}}'
      ;;
    "")
      ;;
    *)
      echo '{"type":"response","command":"'"$type"'","success":true}'
      ;;
  esac
done
`;

const RUNNING_SCRIPT = `#!/usr/bin/env bash
# Fake pi that, on \`prompt\`, starts an agent run (agent_start +
# turn_start) and then stays running indefinitely — never emits
# turn_end/agent_end. Simulates a mid-run agent (a long tool call, a
# slow model stream). Used to prove the server reports isStreaming=true
# in \`ready\` on reattach, so a refreshed tab recovers the Stop button.
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"running-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo '{"type":"response","command":"prompt","success":true}'
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      # Stay mid-run — keep the child alive so the run is still in
      # flight when the test reconnects.
      ;;
    "")
      ;;
    *)
      echo '{"type":"response","command":"'"$type"'","success":true}'
      ;;
  esac
done
`;

const BETWEEN_TURNS_SCRIPT = `#!/usr/bin/env bash
# Complete one turn, pause while the overall agent run is still active, then
# complete a second turn and end the run. The detached child must survive the
# pause even though busy=false between the two turn boundaries.
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"between-turns-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"started"}}'
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      echo '{"type":"turn_end","message":{"role":"assistant","content":[],"timestamp":1},"toolResults":[]}'
      sleep 1.5
      echo '{"type":"turn_start"}'
      echo '{"type":"turn_end","message":{"role":"assistant","content":[],"timestamp":2},"toolResults":[]}'
      echo '{"type":"agent_end","messages":[],"willRetry":false}'
      ;;
  esac
done
`;

const CLAUDE_RUN_ACTIVE = JSON.stringify({
	runner: "Claude Code",
	active: "opus",
	activeLabel: "Opus · high",
	defaultLabel: "Opus · high",
	effort: "high",
	progress: "working",
	models: [],
	selectCommand: "/cc on",
	exitCommand: "/cc off",
	effortCommand: "/claude effort",
	effortLevels: ["low", "medium", "high", "xhigh", "max"],
	defaultCommand: "/cc default",
	stopCommand: "/cc stop",
});
const CLAUDE_RUN_IDLE = JSON.stringify({
	runner: "Claude Code",
	active: "opus",
	activeLabel: "Opus · high",
	defaultLabel: "Opus · high",
	effort: "high",
	progress: null,
	models: [],
	selectCommand: "/cc on",
	exitCommand: "/cc off",
	effortCommand: "/claude effort",
	effortLevels: ["low", "medium", "high", "xhigh", "max"],
	defaultCommand: "/cc default",
	stopCommand: "/cc stop",
});

const CLAUDE_RUN_SCRIPT = `#!/usr/bin/env bash
# Mimic a detached /cc run: the claude-delegate extension sets
# external-runner progress, pi itself emits no turn events (busy and streaming
# stay false), and progress is cleared to null when the run ends.
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"claude-run-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo '${JSON.stringify({ type: "extension_ui_request", id: "s1", method: "setStatus", statusKey: "external-runner", statusText: CLAUDE_RUN_ACTIVE })}'
      echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"handled"}}'
      sleep 0.8
      echo '${JSON.stringify({ type: "extension_ui_request", id: "s2", method: "setStatus", statusKey: "external-runner", statusText: CLAUDE_RUN_IDLE })}'
      ;;
  esac
done
`;

const RETRY_SCRIPT = `#!/usr/bin/env bash
# Fake pi that emits the auto_retry lifecycle on \`prompt\` and records
# every command type it receives to the marker file. Used to prove two
# transport-layer guarantees of the retry-visibility feature:
#   1. the server FORWARDS auto_retry_start/end events to the client
#      (doesn't drop them as response acks) — so the banner renders.
#   2. the client's {type:"abortRetry"} reaches pi as {type:"abort_retry"}
#      on stdin (the server forwards it, not swallowed by dispatch).
# The marker file doubles as a command log: every received command type
# is appended, so the test can assert "abort_retry" was delivered.
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ] && [ -n "$type" ]; then
    echo "cmd:$type" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
  fi
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"retry-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo '{"type":"response","command":"prompt","success":true}'
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      # The retry lifecycle: a recoverable error, then a backoff, then
      # success on the next attempt. Mirrors what real pi emits.
      echo '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":5000,"errorMessage":"rate limited (test 429)"}'
      sleep 0.3
      echo '{"type":"auto_retry_end","success":true,"attempt":1}'
      # Then a normal assistant turn.
      echo '{"type":"message_start","message":{"role":"assistant","content":[],"timestamp":1}}'
      echo '{"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"timestamp":2}}'
      echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"timestamp":2}}'
      echo '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"timestamp":2},"toolResults":[]}'
      echo '{"type":"agent_end","messages":[],"willRetry":false}'
      ;;
    "abort_retry")
      # Real pi cancels the backoff and emits auto_retry_end success:false.
      echo '{"type":"response","command":"abort_retry","success":true}'
      echo '{"type":"auto_retry_end","success":false,"attempt":1,"finalError":"Retry cancelled"}'
      ;;
    "")
      ;;
    *)
      echo '{"type":"response","command":"'"$type"'","success":true}'
      ;;
  esac
done
`;

const COMPACT_SCRIPT = `#!/usr/bin/env bash
# Fake pi that records the \`compact\` RPC it receives. The server's
# /compact transport alias must reach pi as {type:"compact"} carrying
# any custom instructions; the marker log captures the exact instructions
# so the test can assert the payload survived the round trip (not just
# that some command arrived).
if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
  echo "$$" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
fi
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"compact-session-001","messageCount":0}}'
      ;;
    "compact")
      instr="$(echo "$line" | jq -r '.customInstructions // ""')"
      if [ -n "\${AGENTCHATBOX_FAKE_PI_MARKER}" ]; then
        echo "compact:\${instr}" >> "\${AGENTCHATBOX_FAKE_PI_MARKER}"
      fi
      echo '{"type":"response","command":"compact","success":true}'
      ;;
    "")
      ;;
    *)
      echo '{"type":"response","command":"'"$type"'","success":true}'
      ;;
  esac
done
`;

const REJECT_PROMPT_SCRIPT = `#!/usr/bin/env bash
# Fake pi that REFUSES prompts (success:false). Used to verify the
# server forwards success:false responses instead of silently
# dropping them.
# Single-quoted echoes so the JSON is literal (no shell escaping).
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"race-session-001","messageCount":0}}'
      ;;
    "prompt")
      echo '{"type":"response","command":"prompt","success":false,"error":"Prompt rejected"}'
      ;;
    "")
      ;;
    *)
      echo "{"type":"response","command":"$type","success":true}"
      ;;
  esac
done
`;

const SET_MODEL_SCRIPT = `#!/usr/bin/env bash
# Fake pi that handles set_model / set_thinking_level with realistic
# data: set_model echoes back the requested model in the response
# \`data\` field (matches real pi), and set_thinking_level acks with
# success:true (no data, also matches real pi). For set_model only,
# a modelId starting with "fail" simulates the "Model not found"
# error path — the test that exercises it sets provider="p-fail" or
# modelId starting with "fail-".
# This is the canonical script for the pessimistic setModel tests
# (the bug behind the "GLM 5.2 (Venice) silently fails to switch"
# report from 2026-07-09). Both success and failure cases are driven
# from this one script; failure is opted into via the modelId prefix.
sleep 0.05
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"setmodel-session-001","messageCount":0}}'
      ;;
    "set_model")
      provider="$(echo "$line" | jq -r '.provider // ""')"
      modelId="$(echo "$line" | jq -r '.modelId // ""')"
      if [ "\${modelId#fail-}" != "$modelId" ]; then
        echo '{"type":"response","command":"set_model","success":false,"error":"Model not found: '"$provider"'/'"$modelId"'"}'
      else
        echo '{"type":"response","command":"set_model","success":true,"data":{"provider":"'"$provider"'","id":"'"$modelId"'","name":"'"$modelId"'"}}'
      fi
      ;;
    "set_thinking_level")
      level="$(echo "$line" | jq -r '.level // ""')"
      if [ "\${level#fail-}" != "$level" ] || [ "$level" = "max" ]; then
        echo '{"type":"response","command":"set_thinking_level","success":false,"error":"Unknown thinking level"}'
      else
        echo '{"type":"response","command":"set_thinking_level","success":true}'
      fi
      ;;
    "")
      ;;
    *)
      echo "{"type":"response","command":"$type","success":true}"
      ;;
  esac
done
`;

const THINKING_QUEUE_SCRIPT = `#!/usr/bin/env bash
# Probe whether a second set_thinking_level command reaches stdin before the
# first response. Real pi's response has no level/request id, so safe transport
# must wait. The first (high) succeeds; the second (low) fails.
marker="\${AGENTCHATBOX_FAKE_PI_MARKER:?missing marker}"
sleep 0.05
first_thinking=1
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"thinking-queue-session-001","messageCount":0}}'
      ;;
    "set_thinking_level")
      level="$(echo "$line" | jq -r '.level // ""')"
      echo "cmd:$level" >> "$marker"
      if [ "$first_thinking" = "1" ]; then
        first_thinking=0
        early=""
        if IFS= read -r -t 0.25 early; then
          echo "early" >> "$marker"
          early_level="$(echo "$early" | jq -r '.level // ""')"
          echo "cmd:$early_level" >> "$marker"
        else
          echo "serialized" >> "$marker"
        fi
        echo '{"type":"response","command":"set_thinking_level","success":true}'
        if [ -n "$early" ]; then
          echo '{"type":"response","command":"set_thinking_level","success":false,"error":"thinking level rejected"}'
        fi
      elif [ "$level" = "low" ]; then
        echo '{"type":"response","command":"set_thinking_level","success":false,"error":"thinking level rejected"}'
      else
        echo '{"type":"response","command":"set_thinking_level","success":true}'
      fi
      ;;
  esac
done
`;

const MODEL_SWITCH_THINKING_SCRIPT = `#!/usr/bin/env bash
# Fake pi for the model-switch thinking restore. Like real pi, set_model resets
# the level to the settings default ("off" here), and the new model tops out at
# "medium", so set_thinking_level clamps high. Thinking changes are logged to the
# marker file; get_state reports the clamped level once a switch has happened.
marker="\${AGENTCHATBOX_FAKE_PI_MARKER:?missing marker}"
sleep 0.05
switched=0
current=off
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    "get_state")
      if [ "$switched" = "1" ]; then
        echo "{\\"type\\":\\"response\\",\\"command\\":\\"get_state\\",\\"success\\":true,\\"data\\":{\\"sessionId\\":\\"model-switch-session-001\\",\\"messageCount\\":0,\\"model\\":{\\"provider\\":\\"p2\\",\\"id\\":\\"m2\\"},\\"thinkingLevel\\":\\"$current\\"}}"
      else
        echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"model-switch-session-001","messageCount":0}}'
      fi
      ;;
    "set_model")
      switched=1
      current=off
      echo "default:off" >> "$marker"
      echo '{"type":"response","command":"set_model","success":true,"data":{"provider":"p2","id":"m2","name":"m2"}}'
      ;;
    "set_thinking_level")
      level="$(echo "$line" | jq -r '.level // ""')"
      echo "level:$level" >> "$marker"
      case "$level" in
        high|max) current=medium ;;
        *) current="$level" ;;
      esac
      echo '{"type":"response","command":"set_thinking_level","success":true}'
      ;;
    "")
      ;;
    *)
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"$type\\",\\"success\\":true}"
      ;;
  esac
done
`;

/** Write a fake-pi shell script to a temp file and return its path. */
function makeFakePi(
	behavior:
		| "echo"
		| "ack"
		| "exit-before-session"
		| "exit-after-read"
		| "exit-after-delay"
		| "exit-after-ready"
		| "delete-flush"
		| "switch-fail"
		| "reject-prompt"
		| "track"
		| "retry"
		| "running"
		| "between-turns"
		| "claude-run"
		| "set-model"
		| "thinking-queue"
		| "model-switch-thinking"
		| "compact",
): string {
	const dir = mkdtempSync(join(tmpdir(), "fake-pi-"));
	const script = join(dir, "pi");
	const body =
		behavior === "echo"
			? ECHO_SCRIPT
			: behavior === "ack"
				? ackScript()
				: behavior === "reject-prompt"
					? REJECT_PROMPT_SCRIPT
					: behavior === "track"
						? TRACK_SCRIPT
						: behavior === "delete-flush"
							? DELETE_FLUSH_SCRIPT
							: behavior === "switch-fail"
								? SWITCH_FAIL_SCRIPT
								: behavior === "retry"
									? RETRY_SCRIPT
									: behavior === "compact"
										? COMPACT_SCRIPT
										: behavior === "running"
											? RUNNING_SCRIPT
											: behavior === "between-turns"
												? BETWEEN_TURNS_SCRIPT
												: behavior === "claude-run"
													? CLAUDE_RUN_SCRIPT
													: behavior === "set-model"
														? SET_MODEL_SCRIPT
														: behavior === "thinking-queue"
															? THINKING_QUEUE_SCRIPT
															: behavior === "exit-after-read"
																? EXIT_AFTER_FIRST_READ_SCRIPT
																: behavior === "exit-after-delay"
																	? EXIT_AFTER_DELAY_SCRIPT
																	: behavior === "exit-after-ready"
																		? EXIT_AFTER_READY_SCRIPT
																		: behavior === "model-switch-thinking"
																			? MODEL_SWITCH_THINKING_SCRIPT
																			: EXIT_BEFORE_SESSION_SCRIPT;
	writeFileSync(script, body, { mode: 0o755 });
	return script;
}

let fakePiPath: string | null = null;
let authFile: string | null = null;
let projectsFile: string | null = null;
let sessionsRoot: string | null = null;
let settingsFile: string | null = null;
let server: HttpServer | null = null;
let port = 0;

beforeEach(async () => {
	// Each test gets a unique fake-pi behavior. Default to "echo".
	fakePiPath = makeFakePi("echo");
	process.env.PI_BIN = fakePiPath;
	process.env.PI_CWD = "/tmp";
	// The server's spawn gate calls getServerApiKey(provider), which reads
	// pi's auth.json — NOT process.env. Point it at a temp auth file with a
	// known provider so the gate passes without depending on the operator's
	// real ~/.pi/agent/auth.json (which previously made the whole suite
	// break the moment the user logged `deepseek` out of `pi`).
	authFile = join(tmpdir(), `acb-chat-auth-${process.pid}-${Date.now()}.json`);
	writeFileSync(authFile, JSON.stringify({ deepseek: { key: "test-dummy" } }));
	process.env.AGENTCHATBOX_PI_AUTH_FILE = authFile;
	// Isolate the projects store too: resolveInitDefaults() reads the
	// Global project's default model from data/projects.json, so without
	// this the suite would pick up the OPERATOR's real default model
	// (set via the model picker) and override every test's spawn — every
	// test that sent init without a sessionId would suddenly use the
	// operator's model/provider instead of the one the test set up a key
	// for. Point at a temp path that doesn't exist yet; readStore()
	// synthesizes a Global-only store (no defaults), making
	// resolveInitDefaults a no-op and restoring the pre-feature behavior.
	projectsFile = join(tmpdir(), `acb-chat-projects-${process.pid}-${Date.now()}.json`);
	process.env.AGENTCHATBOX_PROJECTS_FILE = projectsFile;
	// Never let chat control tests inspect or mutate the operator's real pi
	// transcripts. Individual tests can create exact JSONL fixtures here.
	sessionsRoot = mkdtempSync(join(tmpdir(), "acb-chat-sessions-"));
	process.env.PI_CODING_AGENT_SESSION_DIR = sessionsRoot;
	// Remembered per-model thinking levels live in pi's settings.json; keep each
	// test on its own empty copy.
	settingsFile = join(mkdtempSync(join(tmpdir(), "acb-chat-settings-")), "settings.json");
	process.env.AGENTCHATBOX_PI_SETTINGS_FILE = settingsFile;
	// Reset the module cache so each test re-reads config (and sees the
	// current PI_BIN / PI_CWD / AGENTCHATBOX_PI_AUTH_FILE env vars). Without
	// this, vitest's default module cache makes every test after the first
	// spawn `pi` with the env vars from the first test.
	vi.resetModules();

	server = createServer();
	await new Promise<void>((resolve, reject) => {
		server?.listen(0, "127.0.0.1", () => resolve());
		server?.once("error", reject);
	});
	port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
	if (server) {
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = null;
	}
	if (fakePiPath) {
		try {
			rmSync(join(fakePiPath, ".."), { recursive: true, force: true });
		} catch {
			/* ignore */
		}
		fakePiPath = null;
	}
	if (authFile) {
		try {
			rmSync(authFile, { force: true });
		} catch {
			/* ignore */
		}
		authFile = null;
	}
	if (projectsFile) {
		try {
			rmSync(projectsFile, { force: true });
		} catch {
			/* ignore */
		}
		projectsFile = null;
	}
	if (sessionsRoot) {
		rmSync(sessionsRoot, { recursive: true, force: true });
		sessionsRoot = null;
	}
	if (settingsFile) {
		rmSync(join(settingsFile, ".."), { recursive: true, force: true });
		settingsFile = null;
	}
	delete process.env.AGENTCHATBOX_PI_SETTINGS_FILE;
	delete process.env.AGENTCHATBOX_PI_AUTH_FILE;
	delete process.env.AGENTCHATBOX_PROJECTS_FILE;
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	delete process.env.AGENTCHATBOX_FAKE_SESSION_FILE;
});

/** Connect a WS, register the inbox listener before `open`, return helpers. */
async function connectClient(): Promise<{
	ws: WebSocket;
	inbox: Inbox;
	close: () => void;
}> {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/api/chat`);
	const inbox = new Inbox(ws);
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
	});
	return { ws, inbox, close: () => ws.close() };
}

class Inbox {
	private readonly out: AnyMsg[] = [];
	constructor(ws: WebSocket) {
		ws.on("message", (raw) => {
			const text = (raw as { toString(): string }).toString();
			try {
				this.out.push(JSON.parse(text) as AnyMsg);
			} catch {
				/* drop */
			}
		});
		ws.on("error", (err) => {
			console.error("TEST ws error:", err.message);
		});
		ws.on("close", (code, reason) => {
			console.error("TEST ws close:", code, reason.toString());
		});
	}
	all(): AnyMsg[] {
		return this.out.slice();
	}
	async waitFor(n: number, timeoutMs = 3000): Promise<AnyMsg[]> {
		const deadline = Date.now() + timeoutMs;
		while (this.out.length < n && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 20));
		}
		return this.out.slice();
	}
}

/**
 * Wait until the inbox has accumulated at least `n` messages of
 * `type`, or the timeout fires. Returns whatever messages are in the
 * inbox at that point (caller filters). Distinct from Inbox.waitFor
 * which counts ALL messages regardless of type — useful when the
 * server emits noise (other events, response acks) between the frames
 * we care about.
 */
async function waitForType(
	inbox: Inbox,
	type: string,
	n: number,
	timeoutMs = 3000,
): Promise<AnyMsg[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const matches = inbox.all().filter((m) => m.type === type);
		if (matches.length >= n) return matches;
		await new Promise((r) => setTimeout(r, 20));
	}
	return inbox.all().filter((m) => m.type === type);
}

function installGatedSwitchPi(): string {
	fakePiPath = makeFakePi("track");
	const marker = join(fakePiPath, "..", "switch-gate");
	process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
	writeFileSync(
		fakePiPath,
		`#!/usr/bin/env bash
session="source-session-001"
while [ $# -gt 0 ]; do
  if [ "$1" = "--session" ]; then session="$2"; shift; fi
  shift
done
printf '%s:%s\\n' "$session" "$$" >> "$AGENTCHATBOX_FAKE_PI_MARKER.pids"
if [ "$session" = "target-session-001" ]; then
  touch "$AGENTCHATBOX_FAKE_PI_MARKER.waiting"
  while [ ! -f "$AGENTCHATBOX_FAKE_PI_MARKER.release" ]; do sleep 0.02; done
fi
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    get_state) printf '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"%s","messageCount":0}}\\n' "$session" ;;
    prompt) printf '%s:%s\\n' "$session" "$type" >> "$AGENTCHATBOX_FAKE_PI_MARKER.prompts" ;;
    abort) printf '%s:%s\\n' "$session" "$type" >> "$AGENTCHATBOX_FAKE_PI_MARKER.controls" ;;
  esac
done
`,
		{ mode: 0o755 },
	);
	process.env.PI_BIN = fakePiPath;
	return marker;
}

describe("mountChatWs — pi subprocess pipe", () => {
	it("emits ready after the first session line, then forwards pi events", async () => {
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const ready = await inbox.waitFor(1);
			expect(ready[0]?.type).toBe("ready");
			expect((ready[0] as { modelId?: string }).modelId).toBe("m1");
			expect((ready[0] as { provider?: string }).provider).toBe("deepseek");

			ws.send(JSON.stringify({ type: "prompt", text: "hello" }));
			// Wait for: ready + agent_start + turn_start + user
			// start/end + assistant start/update/end + turn_end + agent_end.
			const msgs = await inbox.waitFor(9, 5000);
			const innerTypes = msgs
				.filter((m) => m.type === "event")
				.map((m) => (m.event as { type?: string })?.type)
				.filter(Boolean);
			expect(innerTypes).toEqual(
				expect.arrayContaining(["agent_start", "turn_start", "turn_end", "agent_end"]),
			);
		} finally {
			close();
		}
	}, 30_000); // First test to import chat.js; under a full parallel run that import has timed out at 5s.

	it("relays Pi-owned dialogs and returns answers with their original IDs", async () => {
		const dialogs = [
			{
				type: "extension_ui_request",
				id: "select-1",
				method: "select",
				title: "Pick",
				options: ["A", "B"],
			},
			{
				type: "extension_ui_request",
				id: "confirm-1",
				method: "confirm",
				title: "Confirm",
				message: "Continue?",
			},
			{ type: "extension_ui_request", id: "input-1", method: "input", title: "Name" },
		];
		const answers = [
			{ id: "select-1", value: "B" },
			{ id: "confirm-1", confirmed: false },
			{ id: "input-1", cancelled: true },
		];
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'dialog-session-001' } }));
  } else if (msg.type === 'prompt') {
    console.log(JSON.stringify({ type: 'response', command: 'prompt', success: true }));
    for (const dialog of ${JSON.stringify(dialogs)}) console.log(JSON.stringify(dialog));
  } else if (msg.type === 'extension_ui_response') {
    console.log(JSON.stringify({ type: 'extension_ui_request', method: 'notify', message: JSON.stringify(msg) }));
  }
});
`,
			{ mode: 0o755 },
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForType(inbox, "ready", 1)).toHaveLength(1);
			ws.send(JSON.stringify({ type: "prompt", text: "/choose" }));
			expect((await waitForType(inbox, "event", 3)).map((frame) => frame.event)).toEqual(dialogs);
			for (const answer of answers) {
				ws.send(JSON.stringify({ type: "extensionUiResponse", ...answer }));
			}
			const events = await waitForType(inbox, "event", 6);
			const received = events
				.slice(3)
				.map((frame) => JSON.parse((frame.event as { message: string }).message));
			expect(received).toEqual(answers.map((answer) => ({ type: "extension_ui_response", ...answer })));
		} finally {
			close();
		}
	});

	it("handles sidebar requests in the same network burst as init", async () => {
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			// Cork the TCP stream so all three frames can reach the server in one read.
			const tcp = (ws as unknown as { _socket: import("node:net").Socket })._socket;
			tcp.cork();
			try {
				ws.send(
					JSON.stringify({
						type: "init",
						provider: "deepseek",
						modelId: "m1",
						thinkingLevel: "off",
					}),
				);
				ws.send(JSON.stringify({ type: "listSessions" }));
				ws.send(JSON.stringify({ type: "listProjects" }));
			} finally {
				tcp.uncork();
			}
			const [sessions, projects, ready] = await Promise.all(
				["sessions", "projects", "ready"].map((type) => waitForType(inbox, type, 1)),
			);
			expect(sessions).toHaveLength(1);
			expect(projects).toHaveLength(1);
			expect(ready).toHaveLength(1);
		} finally {
			close();
		}
	});

	it("compresses the large sidebar list on the wire", async () => {
		const { mountChatWs } = await import("../src/server/chat.js");
		const { config } = await import("../src/server/config.js");
		const { sessionsDirFor } = await import("../src/server/session-list.js");
		const dir = sessionsDirFor(config.piCwd);
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 300; i++) {
			const id = `compress-session-${String(i).padStart(4, "0")}`;
			writeFileSync(
				join(dir, `2026-11-18T00-00-00-000Z_${id}.jsonl`),
				`${JSON.stringify({ type: "session", version: 3, id, cwd: config.piCwd })}\n`,
			);
		}
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			expect(ws.extensions).toContain("permessage-deflate");
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			await waitForType(inbox, "ready", 1);
			const tcp = (ws as unknown as { _socket: import("node:net").Socket })._socket;
			const earlier = inbox.all().filter((m) => m.type === "sessions").length;
			const wireBefore = tcp.bytesRead;
			ws.send(JSON.stringify({ type: "listSessions" }));
			const sessions = (await waitForType(inbox, "sessions", earlier + 1)).at(-1);
			expect((sessions as { sessions: unknown[] }).sessions.length).toBeGreaterThanOrEqual(300);
			const jsonBytes = Buffer.byteLength(JSON.stringify(sessions));
			expect(jsonBytes).toBeGreaterThan(16 * 1024);
			expect(tcp.bytesRead - wireBefore).toBeLessThan(jsonBytes / 2);
		} finally {
			close();
		}
	});

	it("strips image payloads and replays each in-flight user prompt only once", async () => {
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "image-projection-session.jsonl");
		writeFileSync(
			fakePiPath!,
			`#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (event) => console.log(JSON.stringify(event));
const image = { type: 'image', data: 'PRIVATE_IMAGE_BYTES', mimeType: 'image/png' };
const text = { type: 'text', text: '[photo](/uploads/photo.png)' };
const user = { role: 'user', content: [text, image], timestamp: 1 };
const result = { content: [text, image], details: { raw: 'PRIVATE_PROVIDER_DATA' } };
const tool = { role: 'toolResult', toolCallId: 'call-1', ...result };
const assistant = { role: 'assistant', content: [{ type: 'text', text: 'done' }] };
const file = ${JSON.stringify(file)};
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'image-projection-session', messageCount: 0 } });
  } else if (command.type === 'prompt') {
    send({ type: 'agent_start' });
    send({ type: 'turn_start' });
    send({ type: 'message_start', message: user });
    send({ type: 'message_end', message: user });
    require('node:fs').writeFileSync(file, [
      { type: 'session', version: 3, id: 'image-projection-session', cwd: '/tmp' },
      { type: 'message', id: 'saved-user', parentId: null, message: user },
    ].map((row) => JSON.stringify(row)).join('\\n') + '\\n');
    send({ type: 'message_start', message: user }); // same timestamp and text, not yet saved
    send({ type: 'tool_execution_update', toolCallId: 'call-1', partialResult: result });
    send({ type: 'tool_execution_end', toolCallId: 'call-1', result });
  } else if (command.type === 'abort') {
    send({ type: 'turn_end', message: assistant, toolResults: [tool] });
    send({ type: 'agent_end', messages: [user, assistant, tool] });
  }
});
`,
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		try {
			const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
			first.ws.send(JSON.stringify(init));
			expect(await waitForType(first.inbox, "ready", 1)).toHaveLength(1);
			first.ws.send(JSON.stringify({ type: "prompt", text: "test" }));
			expect(await waitForEventOfType(first.inbox, "tool_execution_end", 0, 3000)).toHaveLength(1);
			const closed = new Promise<void>((resolve) => first.ws.once("close", () => resolve()));
			first.close();
			await closed;
			second = await connectClient();
			second.ws.send(JSON.stringify({ ...init, sessionId: "image-projection-session" }));
			expect(await waitForEventOfType(second.inbox, "tool_execution_end", 0, 3000)).toHaveLength(1);
			const starts = (inbox: Inbox) =>
				inbox
					.all()
					.filter((m) => m.type === "event" && (m.event as AnyMsg).type === "message_start");
			expect(starts(first.inbox)).toHaveLength(2);
			expect(starts(second.inbox)).toHaveLength(1);
			expect(second.inbox.all().find((m) => m.type === "transcript")?.messages).toMatchObject([
				{ _acbEntryId: "saved-user" },
			]);
			for (const inbox of [first.inbox, second.inbox]) {
				const events = inbox.all().filter((m) => m.type === "event");
				const encoded = JSON.stringify(events);
				expect(encoded).not.toContain("PRIVATE_");
				expect(encoded).toContain("/uploads/photo.png");
				expect(
					events.find((m) => (m.event as AnyMsg).type === "tool_execution_end")?.event,
				).toEqual({
					type: "tool_execution_end",
					toolCallId: "call-1",
					result: { content: [{ type: "text", text: "[photo](/uploads/photo.png)" }] },
				});
			}
			second.ws.send(JSON.stringify({ type: "abort" }));
			expect(await waitForEventOfType(second.inbox, "agent_end", 0, 3000)).toHaveLength(1);
			const completed = JSON.stringify(second.inbox.all());
			expect(completed).not.toContain("PRIVATE_");
			expect(completed).toContain('"toolResults"');
			expect(second.inbox.all().filter((m) => m.type === "error")).toHaveLength(0);
			expect(second.ws.readyState).toBe(WebSocket.OPEN);
		} finally {
			first.close();
			second?.close();
		}
	});

	it("rebuilds a long in-flight reply on reattach and skips messages already on disk", async () => {
		// Pi's RPC message_update carries only the new fragment. A replay that
		// drops the oldest events loses message_start, and with it the whole
		// reply (the 06/12/2026 phone incident: 2,000-event window, ~2,250
		// fragments). Stream far more than that, then reconnect.
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "long-reply-session.jsonl");
		writeFileSync(
			fakePiPath!,
			`#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (event) => console.log(JSON.stringify(event));
const user = { role: 'user', content: [{ type: 'text', text: 'question' }], timestamp: 400 };
const thinking = 't'.repeat(3000);
const text = 'w'.repeat(2500);
const assistant = {
  role: 'assistant',
  content: [{ type: 'thinking', thinking }, { type: 'text', text }, { type: 'toolCall', id: 'call-9', name: 'bash', arguments: {} }],
  stopReason: 'toolUse',
  timestamp: 500,
};
const file = ${JSON.stringify(file)};
let aborts = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'long-reply-session', messageCount: 0 } });
  } else if (command.type === 'prompt') {
    send({ type: 'agent_start' });
    send({ type: 'turn_start' });
    send({ type: 'message_start', message: user });
    send({ type: 'message_end', message: user });
    send({ type: 'message_start', message: { ...assistant, content: [] } });
    send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
    for (const ch of thinking) send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: ch } });
    send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } });
    for (const ch of text) send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: ch } });
  } else if (command.type === 'abort' && ++aborts === 1) {
    send({ type: 'message_end', message: assistant });
    require('node:fs').writeFileSync(file, [
      { type: 'session', version: 3, id: 'long-reply-session', cwd: '/tmp' },
      { type: 'message', id: 'u', parentId: null, message: user },
      { type: 'message', id: 'a', parentId: 'u', message: assistant },
    ].map((row) => JSON.stringify(row)).join('\\n') + '\\n');
    send({ type: 'tool_execution_start', toolCallId: 'call-9', toolName: 'bash', args: {} });
    send({ type: 'tool_execution_update', toolCallId: 'call-9', partialResult: { content: [{ type: 'text', text: 'a' }] } });
    send({ type: 'tool_execution_update', toolCallId: 'call-9', partialResult: { content: [{ type: 'text', text: 'ab' }] } });
  } else if (command.type === 'abort') {
    send({ type: 'turn_end', message: assistant, toolResults: [] });
    send({ type: 'agent_end', messages: [user, assistant] });
  }
});
`,
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
		const events = (inbox: Inbox) =>
			inbox
				.all()
				.filter((m) => m.type === "event")
				.map((m) => m.event as AnyMsg);
		const reattach = async () => {
			const client = await connectClient();
			client.ws.send(JSON.stringify({ ...init, sessionId: "long-reply-session" }));
			expect(await waitForType(client.inbox, "ready", 1)).toHaveLength(1);
			return client;
		};
		const closeClient = async (client: Awaited<ReturnType<typeof connectClient>>) => {
			const closed = new Promise<void>((resolve) => client.ws.once("close", () => resolve()));
			client.close();
			await closed;
		};
		const first = await connectClient();
		const clients = [first];
		try {
			first.ws.send(JSON.stringify(init));
			expect(await waitForType(first.inbox, "ready", 1)).toHaveLength(1);
			first.ws.send(JSON.stringify({ type: "prompt", text: "question" }));
			await expect
				.poll(() => events(first.inbox).filter((e) => e.type === "message_update").length, {
					timeout: 10_000,
				})
				.toBe(5502);
			await closeClient(first);

			// Mid-reply: the whole partial reply comes back in a handful of frames.
			const second = await reattach();
			clients.push(second);
			await expect
				.poll(() => events(second.inbox).filter((e) => e.type === "message_update").length)
				.toBe(4);
			const replay = events(second.inbox);
			expect(
				replay.filter((e) => e.type === "message_start").map((e) => (e.message as AnyMsg).role),
			).toEqual(["user", "assistant"]); // neither is on disk yet
			const deltas = (kind: string) =>
				replay
					.filter((e) => (e.assistantMessageEvent as AnyMsg | undefined)?.type === kind)
					.map((e) => (e.assistantMessageEvent as AnyMsg).delta)
					.join("");
			expect(deltas("thinking_delta")).toBe("t".repeat(3000));
			expect(deltas("text_delta")).toBe("w".repeat(2500));

			// After the reply ended and was saved, a reattach during the tool
			// gets it from the transcript only, plus the running tool's latest state.
			second.ws.send(JSON.stringify({ type: "abort" }));
			expect(await waitForEventOfType(second.inbox, "tool_execution_update", 0, 3000)).not.toHaveLength(
				0,
			);
			await expect
				.poll(() => events(second.inbox).filter((e) => e.type === "tool_execution_update").length)
				.toBe(2);
			await closeClient(second);
			const third = await reattach();
			clients.push(third);
			expect(await waitForEventOfType(third.inbox, "tool_execution_update", 0, 3000)).toHaveLength(1);
			const afterSave = events(third.inbox);
			expect(afterSave.filter((e) => e.type === "message_start")).toHaveLength(0);
			expect(afterSave.filter((e) => e.type === "message_update")).toHaveLength(0);
			expect(afterSave.find((e) => e.type === "tool_execution_update")?.partialResult).toEqual({
				content: [{ type: "text", text: "ab" }],
			});
			expect(afterSave.filter((e) => e.type === "tool_execution_start")).toHaveLength(1);
			expect(
				(third.inbox.all().find((m) => m.type === "transcript")?.messages as AnyMsg[]).map(
					(m) => m.role,
				),
			).toEqual(["user", "assistant"]);
			third.ws.send(JSON.stringify({ type: "abort" }));
			expect(await waitForEventOfType(third.inbox, "agent_end", 0, 3000)).toHaveLength(1);
		} finally {
			for (const client of clients) client.close();
		}
	});

	it("replays an extension's latest status to a browser that reattaches", async () => {
		writeFileSync(
			fakePiPath!,
			`#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (event) => console.log(JSON.stringify(event));
const status = (statusKey, statusText) =>
  send({ type: 'extension_ui_request', id: statusKey + '-' + statusText, method: 'setStatus', statusKey, statusText });
let getStateCount = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    getStateCount += 1;
    send({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'status-replay-session', messageCount: 0 } });
  } else if (command.type === 'prompt') {
    status('external-runner', 'Opus');
    status('external-runner', 'Sonnet'); // the latest one is what a reattach should see
    status('external-runner:activity', 'reading a file'); // a one-off live step, not state
    status('model-sync', '1'); // transient model-sync pulse, triggers one get_state and is not replayed
    status('model-sync', undefined);
    status('assistant-entry', 'native-answer'); // live identity, never cached as status
    status('worker-report-entry', 'worker-answer');
    status('codex-fast', 'Enabled');
    status('codex-fast', undefined); // cleared: must not come back
    send({ type: 'agent_start' });
    setTimeout(() => status('debug-get-state-count', String(getStateCount)), 120);
  }
});
`,
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		const statuses = (inbox: Inbox) =>
			inbox
				.all()
				.filter((m) => m.type === "event")
				.map((m) => m.event as AnyMsg)
				.filter((e) => e.type === "extension_ui_request" && e.method === "setStatus");
		try {
			const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
			first.ws.send(JSON.stringify(init));
			expect(await waitForType(first.inbox, "ready", 1)).toHaveLength(1);
			first.ws.send(JSON.stringify({ type: "prompt", text: "go" }));
			expect(await waitForEventOfType(first.inbox, "agent_start", 0, 3000)).toHaveLength(1);
			await new Promise((r) => setTimeout(r, 250));
			const closed = new Promise<void>((resolve) => first.ws.once("close", () => resolve()));
			first.close();
			await closed;

			second = await connectClient();
			second.ws.send(JSON.stringify({ ...init, sessionId: "status-replay-session" }));
			expect(await waitForType(second.inbox, "ready", 1)).toHaveLength(1);
			await new Promise((r) => setTimeout(r, 300));
			const replayed = statuses(second.inbox).map((e) => [e.statusKey, e.statusText]);
			// 1 initial startup get_state + 1 from model-sync = 2 (NOT 6+ from routine setStatus calls).
			expect(replayed).toEqual([
				["external-runner", "Sonnet"],
				["debug-get-state-count", "2"],
			]);
		} finally {
			first.close();
			second?.close();
		}
	});

	it.each([
		"mid-turn",
		"between-turns",
	])("replays the latest pending queue once on a %s reconnect", async (phase) => {
		writeFileSync(
			fakePiPath!,
			`#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (event) => console.log(JSON.stringify(event));
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'queue-replay-session', messageCount: 0 } });
  } else if (command.type === 'prompt' && command.streamingBehavior === 'steer') {
    send({ type: 'queue_update', steering: [], followUp: [] });
  } else if (command.type === 'prompt') {
    send({ type: 'agent_start' });
    send({ type: 'turn_start' });
    send({ type: 'queue_update', steering: ['old queue'], followUp: [] });
    if (command.message === 'between-turns') send({ type: 'turn_end' });
    send({ type: 'queue_update', steering: ['keep this instruction', 'keep this instruction'], followUp: ['later'] });
    send({ type: 'compaction_start', reason: 'threshold' });
  }
});
`,
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		let third: Awaited<ReturnType<typeof connectClient>> | undefined;
		const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
		try {
			first.ws.send(JSON.stringify(init));
			expect(await waitForType(first.inbox, "ready", 1)).toHaveLength(1);
			first.ws.send(JSON.stringify({ type: "prompt", text: phase }));
			expect(await waitForEventOfType(first.inbox, "compaction_start", 0, 3000)).toHaveLength(1);
			const closed = new Promise<void>((resolve) => first.ws.once("close", () => resolve()));
			first.close();
			await closed;

			second = await connectClient();
			second.ws.send(JSON.stringify({ ...init, sessionId: "queue-replay-session" }));
			const replayed = await waitForEventOfType(second.inbox, "queue_update", 0, 1000);
			expect(replayed.map((message) => message.event)).toEqual([
				{
					type: "queue_update",
					steering: ["keep this instruction", "keep this instruction"],
					followUp: ["later"],
				},
			]);

			const beforeClear = second.inbox.all().length;
			second.ws.send(
				JSON.stringify({ type: "prompt", text: "clear test queue", streamingBehavior: "steer" }),
			);
			const updated = await waitForEventOfType(second.inbox, "queue_update", beforeClear, 3000);
			expect(updated.map((message) => message.event)).toEqual([
				{ type: "queue_update", steering: [], followUp: [] },
			]);
			const closedAgain = new Promise<void>((resolve) => second!.ws.once("close", () => resolve()));
			second.close();
			await closedAgain;
			third = await connectClient();
			third.ws.send(JSON.stringify({ ...init, sessionId: "queue-replay-session" }));
			const cleared = await waitForEventOfType(third.inbox, "queue_update", 0, 1000);
			expect(cleared.map((message) => message.event)).toEqual([
				{ type: "queue_update", steering: [], followUp: [] },
			]);
		} finally {
			first.close();
			second?.close();
			third?.close();
		}
	});

	it("forwards setModel as a pi set_model command (no respawn)", async () => {
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);

			ws.send(JSON.stringify({ type: "setModel", modelId: "m2", provider: "p2" }));
			// The fake echoes the set_model command back as a "response" frame
			// (which the server drops). The proof of forwarding is that the
			// child stayed alive (we got the original "ready") and didn't
			// emit a SECOND "ready" — setModel is in-process in pi.
			await new Promise((r) => setTimeout(r, 300));
			const all = inbox.all();
			const readyCount = all.filter((m) => m.type === "ready").length;
			expect(readyCount).toBe(1);
		} finally {
			close();
		}
	});

	it("forwards setModel/setThinking to pi and only adopts the new model on success", async () => {
		// Pessimistic setModel/setThinking (the 2026-07-09 fix). The
		// script echoes back the requested model in set_model's
		// response data (matches real pi), and acks set_thinking_level
		// with no data. Both cases must:
		//   (a) emit a {type:"modelState"} frame to the client carrying
		//       the new provider/modelId/thinkingLevel;
		//   (b) leave session.init pointing at the new values so a
		//       later reattach (page refresh, reconnect) reports the
		//       truth, not the spawn-time default.
		fakePiPath = makeFakePi("set-model");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);

			ws.send(JSON.stringify({ type: "setModel", modelId: "m2", provider: "p2" }));
			ws.send(JSON.stringify({ type: "setThinking", level: "high" }));
			// Wait for the two modelState frames (one per RPC).
			const msgs = await waitForType(inbox, "modelState", 2, 3000);
			const stateMsgs = msgs.filter((m) => m.type === "modelState");
			expect(stateMsgs.length).toBeGreaterThanOrEqual(2);
			const last = stateMsgs[stateMsgs.length - 1] as {
				provider: string;
				modelId: string;
				thinkingLevel: string;
			};
			expect(last.provider).toBe("p2");
			expect(last.modelId).toBe("m2");
			expect(last.thinkingLevel).toBe("high");
		} finally {
			close();
		}
	});

	it("re-applies the chat's thinking level after a model switch and shows pi's clamped level", async () => {
		// pi resets the level to its settings default on every model switch. The
		// chat's level must be re-applied, and the pill must show the level pi
		// clamped it to on the new model.
		const markerDir = mkdtempSync(join(tmpdir(), "model-switch-thinking-"));
		const marker = join(markerDir, "commands");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("model-switch-thinking");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "high",
				}),
			);
			await inbox.waitFor(1);

			ws.send(JSON.stringify({ type: "setModel", modelId: "m2", provider: "p2" }));
			// Frames: the set_model response, the restored level's ack, then get_state
			// reporting the clamped level.
			const states = (await waitForType(inbox, "modelState", 3, 3000)) as Array<{
				thinkingLevel?: string;
			}>;
			expect(states.map((state) => state.thinkingLevel)).toEqual(["high", "high", "medium"]);
			expect(readFileSync(marker, "utf8").trim().split(/\n+/)).toEqual([
				"default:off",
				"level:high",
			]);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("applies the level remembered for the new model when switching models", async () => {
		writeFileSync(settingsFile!, JSON.stringify({ modelThinkingLevels: { "p2/m2": "low" } }));
		const markerDir = mkdtempSync(join(tmpdir(), "model-switch-remembered-"));
		const marker = join(markerDir, "commands");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("model-switch-thinking");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "high",
				}),
			);
			await inbox.waitFor(1);

			ws.send(JSON.stringify({ type: "setModel", modelId: "m2", provider: "p2" }));
			// The set_model response, then the ack of the remembered level. pi then
			// reports the same level, so no third frame follows.
			const states = (await waitForType(inbox, "modelState", 2, 3000)) as Array<{
				thinkingLevel?: string;
			}>;
			expect(states.map((state) => state.thinkingLevel)).toEqual(["high", "low"]);
			expect(readFileSync(marker, "utf8").trim().split(/\n+/)).toEqual([
				"default:off",
				"level:low",
			]);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("starts a fresh session at the level remembered for its model", async () => {
		writeFileSync(settingsFile!, JSON.stringify({ modelThinkingLevels: { "deepseek/m1": "max" } }));
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			const [ready] = (await waitForType(inbox, "ready", 1)) as Array<{ thinkingLevel?: string }>;
			expect(ready?.thinkingLevel).toBe("max");
		} finally {
			close();
		}
	});

	it("remembers a chosen thinking level for the current model and keeps other settings", async () => {
		writeFileSync(
			settingsFile!,
			JSON.stringify({ defaultThinkingLevel: "high", modelThinkingLevels: { "x/y": "low" } }),
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			await waitForType(inbox, "ready", 1);
			ws.send(JSON.stringify({ type: "setThinking", level: "max" }));
			await vi.waitFor(() =>
				expect(JSON.parse(readFileSync(settingsFile!, "utf8"))).toEqual({
					defaultThinkingLevel: "high",
					modelThinkingLevels: { "x/y": "low", "deepseek/m1": "max" },
				}),
			);
		} finally {
			close();
		}
	});

	it("serializes rapid thinking changes and preserves the last confirmed level on failure", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "thinking-queue-"));
		const marker = join(markerDir, "commands");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("thinking-queue");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);

			// Send both clicks without waiting. The fake waits 250 ms before
			// acknowledging high and detects whether low arrived too early.
			ws.send(JSON.stringify({ type: "setThinking", level: "high" }));
			ws.send(JSON.stringify({ type: "setThinking", level: "low" }));

			const states = (await waitForType(inbox, "modelState", 2, 3000)) as Array<{
				thinkingLevel?: string;
			}>;
			expect(states.map((state) => state.thinkingLevel)).toEqual(["high", "high"]);
			const commands = readFileSync(marker, "utf8").trim().split(/\n+/);
			expect(commands).toEqual(["cmd:high", "serialized", "cmd:low"]);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("keeps session.init on the old model when pi rejects set_model", async () => {
		// The original bug from the 2026-07-09 report: the user picks
		// "GLM 5.2 (Venice)" (a model not in pi's registry), pi's
		// set_model returns success:false, but the server's old
		// optimistic update had already painted the new model into
		// session.init. Result: the picker lied, subsequent prompts
		// kept going to the previous model. After the pessimistic
		// fix, session.init must stay on the previous model AND the
		// modelState frame sent to the client must reflect that.
		fakePiPath = makeFakePi("set-model");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);

			// A modelId starting with "fail-" triggers the fake
			// script's failure branch (which echoes success:false +
			// error). Mirrors the real-pi "Model not found" path.
			ws.send(
				JSON.stringify({
					type: "setModel",
					modelId: "fail-glm-5-2",
					provider: "venice",
				}),
			);

			// The modelState frame MUST report the previous model,
			// not the failed one. Wait up to 2s — it should arrive in
			// well under that.
			const state = (await waitForType(inbox, "modelState", 1, 2000))[0] as {
				provider: string;
				modelId: string;
				thinkingLevel: string;
			};
			expect(state.provider).toBe("deepseek");
			expect(state.modelId).toBe("m1");
			expect(state.thinkingLevel).toBe("off");
		} finally {
			close();
		}
	});

	it("keeps session.init on the old thinking level when pi rejects set_thinking_level", async () => {
		// Sibling test of the set_model failure case — same
		// pessimistic pattern, different RPC.
		fakePiPath = makeFakePi("set-model");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "high",
				}),
			);
			await inbox.waitFor(1);

			ws.send(JSON.stringify({ type: "setThinking", level: "max" }));
			const state = (await waitForType(inbox, "modelState", 1, 2000))[0] as {
				provider: string;
				modelId: string;
				thinkingLevel: string;
			};
			expect(state.thinkingLevel).toBe("high"); // unchanged
		} finally {
			close();
		}
	});

	it("drops pi's response ack frames before forwarding to the client", async () => {
		// This is the "listSessions" case — server reads the disk
		// directly, no child needed. We swap in an ack-only fake-pi
		// that just emits a session line then acks. The test asserts
		// the server's {type:"sessions"} reply comes through.
		fakePiPath = makeFakePi("ack");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);
			ws.send(JSON.stringify({ type: "listSessions" }));
			const reply = await inbox.waitFor(2);
			const sessionsMsg = reply.find((m) => m.type === "sessions");
			expect(sessionsMsg).toBeTruthy();
			expect(Array.isArray((sessionsMsg as { sessions?: unknown[] }).sessions)).toBe(true);
		} finally {
			close();
		}
	});

	it("sends an error when the child exits before emitting a session line", async () => {
		fakePiPath = makeFakePi("exit-before-session");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const msgs = await inbox.waitFor(2, 3000);
			// Expect an error message about the child exiting.
			const errMsg = msgs.find((m) => m.type === "error");
			expect(errMsg).toBeTruthy();
			expect((errMsg as { message?: string }).message ?? "").toMatch(/pi exited/);
		} finally {
			close();
		}
	});

	it("reports a stale resume as a missing session rather than a subprocess fault", async () => {
		const dir = mkdtempSync(join(tmpdir(), "fake-pi-missing-session-"));
		fakePiPath = join(dir, "pi");
		writeFileSync(fakePiPath, MISSING_SESSION_SCRIPT, { mode: 0o755 });
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "deleted-session-001",
				}),
			);
			const started = Date.now();
			const msgs = await inbox.waitFor(1, 1000);
			const errMsg = msgs.find((m) => m.type === "error");
			expect((errMsg as { message?: string }).message ?? "").toMatch(
				/requested session no longer exists/i,
			);
			expect(Date.now() - started).toBeLessThan(1000);
		} finally {
			close();
		}
	});

	it("rejects a resumed Pi which reports a different chat ID", async () => {
		writeFileSync(fakePiPath!, ackScript(false), { mode: 0o755 });
		const { mountChatWs } = await import("../src/server/chat.js");
		const { registry } = await import("../src/server/session-registry.js");
		const { sessionsDirFor } = await import("../src/server/session-list.js");
		const cwd = "/tmp";
		const dir = sessionsDirFor(cwd);
		const sessionId = "requested-session-001";
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `2026-11-18T00-00-00-000Z_${sessionId}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd })}\n`,
		);
		mountChatWs(server!);

		const original = await connectClient();
		const resumed = await connectClient();
		try {
			const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
			original.ws.send(JSON.stringify(init));
			expect((await original.inbox.waitFor(1))[0]).toMatchObject({
				type: "ready",
				sessionId: "test-session-002",
			});
			const live = registry.liveFor("test-session-002");
			resumed.ws.send(JSON.stringify({ ...init, sessionId }));
			expect((await resumed.inbox.waitFor(1))[0]).toMatchObject({
				type: "error",
				message: expect.stringContaining("different chat than requested"),
			});
			expect(registry.liveFor("test-session-002")).toBe(live);
		} finally {
			resumed.close();
			original.close();
		}
	});

	it("reports and reconnects when a ready child exits unexpectedly", async () => {
		fakePiPath = makeFakePi("exit-after-ready");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		const closed = new Promise<{ code: number; reason: string }>((resolve) => {
			ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
		});
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);

			const msgs = await inbox.waitFor(2, 3000);
			expect(msgs.some((m) => m.type === "ready")).toBe(true);
			const errMsg = msgs.find((m) => m.type === "error");
			expect(errMsg).toBeTruthy();
			expect((errMsg as { message?: string }).message ?? "").toMatch(
				/pi exited unexpectedly.*reconnecting/i,
			);

			const closeInfo = await Promise.race([
				closed,
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("socket did not close after pi exit")), 3000),
				),
			]);
			expect(closeInfo.code).toBe(1011);
			expect(closeInfo.reason).toMatch(/pi subprocess exited unexpectedly/);
		} finally {
			close();
		}
	});

	it("flags the child as killed on natural exit, so the session-registry retry short-circuits", async () => {
		// Regression test for the 2026-07-08 openrouter crash loop.
		//
		// Two-part fix in pi-process.ts + session-registry.ts:
		//
		//   (a) PiProcess: set `killed = true` in the exit handler so
		//       NATURAL exits are indistinguishable from manual
		//       kill(). Previously only manual kill() flipped the
		//       flag, so a child that exited on its own (e.g. after
		//       a set_model crash) was reported as alive to callers
		//       that read pi.killed.
		//   (b) session-registry: requestSessionId's retry loop now
		//       short-circuits on `session.pi.killed`, so it doesn't
		//       waste get_state writes on a dead pipe for the full
		//       configured retry budget (and in production, so the retry
		//       doesn't pile onto a pipe that's about to be torn
		//       down by the orphan-pi crash-loop).
		//
		// Also asserts the noop Stream error listeners in
		// pi-process.ts don't break anything (the underlying
		// streams still emit 'data' on stdout normally — the
		// listener is on 'error' only).
		fakePiPath = makeFakePi("exit-after-delay");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { spawnPi } = await import("../src/server/pi-process.js");

		// Part (a) — PiProcess.killed becomes true after natural exit.
		const pi = spawnPi({
			bin: fakePiPath,
			provider: "deepseek",
			modelId: "m1",
			apiKey: "test-dummy",
			cwd: "/tmp",
			thinkingLevel: "off",
		});
		expect(pi.killed).toBe(false); // not yet
		// Wait for the child to read-and-exit (script: sleep 0.1; exit 1)
		await new Promise((r) => setTimeout(r, 300));
		expect(pi.killed).toBe(true); // exit handler fired (the fix)

		// Part (a, cont.) — send() on a naturally-exited child must
		// not throw and must not crash. Before the fix, killed was
		// still false (exit handler didn't set it), so send() would
		// attempt to write to a dead pipe. send()'s try/catch
		// handles any synchronous throw, but this assertion pins
		// the no-crash guarantee end-to-end.
		expect(() => pi.send({ type: "get_state" })).not.toThrow();
		expect(() => pi.send({ type: "prompt", message: "hi" })).not.toThrow();

		// Part (b) — through the full session-registry path: spawn
		// pi, let the retry timer fire a few times, child dies,
		// retry loop sees killed=true and stops, error frame
		// delivered to the WS, parent process still alive.
		fakePiPath = makeFakePi("exit-after-read");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			// The exit-after-read script reads get_state, exits 1.
			// The retry timer fires every 200ms up to the configured ceiling.
			// With the killed-check fix the
			// retry stops on the next tick after the child dies
			// (sub-200ms after the exit), and the error frame
			// propagates to the WS shortly after. We assert the
			// error arrives within a few seconds (well under the
			// full retry budget) to prove the short-circuit kicked
			// in. The exact upper bound is loose because the test
			// harness has variable setup latency; the meaningful
			// guarantee is "fast + finite", not "fast".
			const msgs = await inbox.waitFor(2, 4000).catch(() => inbox.all());
			const errMsg = msgs.find((m) => m.type === "error");
			expect(errMsg).toBeTruthy();
			expect((errMsg as { message?: string }).message ?? "").toMatch(/pi exited/);
		} finally {
			close();
		}
	});

	it("keeps the WS open across a resumeSession child respawn", async () => {
		// Regression test for the bug where the old pi child's
		// `exit` handler closed the WS, making subsequent
		// client->server sends fail with "not connected to server"
		// — which is exactly what the user reported in the browser.
		// The fix: the server's pi.on("exit") and pi.on("error")
		// handlers must not auto-close the WS when ready was already
		// sent (a normal occurrence during resumeSession/newSession
		// where the handler is in the middle of respawning).
		fakePiPath = makeFakePi("ack");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1);

			// Snapshot WS state before respawn.
			expect(ws.readyState).toBe(WebSocket.OPEN);

			// Trigger a respawn. Server kills the old child, spawns
			// a new one with --session <id>. Old child's `exit`
			// fires while the new one is starting. The WS must
			// survive that.
			ws.send(
				JSON.stringify({
					type: "resumeSession",
					sessionId: "test-session-001",
				}),
			);

			// The new child should send a fresh `ready` (its
			// get_state replies with a sessionId). We wait until
			// we've seen TWO readies — the original from init, plus
			// the one from the resumed child. The interval poll
			// (200ms) gives a clear signal of "the new child is up".
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				if (inbox.all().filter((m) => m.type === "ready").length >= 2) break;
				await new Promise((r) => setTimeout(r, 50));
			}
			const readies = inbox.all().filter((m) => m.type === "ready");
			expect(readies.length).toBe(2);

			// The WS must STILL be open after the respawn —
			// critical proof that we didn't auto-close it.
			expect(ws.readyState).toBe(WebSocket.OPEN);

			// And we must still be able to send a regular
			// client message after the respawn.
			ws.send(JSON.stringify({ type: "prompt", text: "after respawn" }));
			// The fake-pi ack script will respond to `prompt` with
			// a response frame (which the server drops). The point
			// is that the send itself didn't throw.
		} finally {
			close();
		}
	});

	it("forwards pi's success:false response frames (transparent pipe)", async () => {
		// The server must NOT silently drop failure responses — a
		// success:false prompt tells the client its message wasn't
		// delivered. Success acks are still dropped (noise); only
		// failures pass through.
		fakePiPath = makeFakePi("reject-prompt");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1); // ready

			// Send a mid-run message; fake-pi refuses it with success:false.
			ws.send(
				JSON.stringify({ type: "prompt", text: "make it shorter", streamingBehavior: "steer" }),
			);

			// The failure response must reach the client as a forwarded
			// event (not silently dropped). It arrives as the 2nd message
			// (after ready).
			const msgs = await inbox.waitFor(2, 3000);
			const failure = msgs.find(
				(m) =>
					m.type === "event" &&
					(m.event as { type?: string })?.type === "response" &&
					(m.event as { success?: boolean })?.success === false,
			);
			expect(failure).toBeTruthy();
			expect((failure?.event as { command?: string }).command).toBe("prompt");
		} finally {
			close();
		}
	});

	it("does NOT kill the child on disconnect; a reconnect reattaches to the same child", async () => {
		// The core fix: backgrounding/locking the phone drops the WS,
		// but the `pi` child must keep running so work isn't interrupted.
		// On reconnect the client sends init with the sessionId it got
		// from `ready`; the registry reattaches to the still-live child
		// instead of spawning a new one. We prove "same child" by having
		// the fake-pi append its PID to a marker file on every spawn —
		// exactly one spawn across the disconnect/reconnect.
		fakePiPath = makeFakePi("track");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		// --- first connection: fresh session ---
		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const ready1 = await c1.inbox.waitFor(1);
			expect(ready1[0]?.type).toBe("ready");
			expect((ready1[0] as { sessionId?: string }).sessionId).toBe("track-session-001");
		} finally {
			c1.close();
		}

		// Let the server process the close → detach (the child must NOT die).
		await new Promise((r) => setTimeout(r, 250));
		expect(spawnCount(marker)).toBe(1); // still exactly one child

		// --- second connection: reattach by sessionId ---
		const c2 = await connectClient();
		try {
			c2.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "track-session-001",
				}),
			);
			const ready2 = await c2.inbox.waitFor(1, 3000);
			expect(ready2[0]?.type).toBe("ready");
		} finally {
			c2.close();
		}

		// Decisive: still only ONE spawn. A respawn (the old behavior)
		// would have written a second PID.
		expect(spawnCount(marker)).toBe(1);
		delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
	});

	it("reports isStreaming in `ready` on reattach so a refreshed tab recovers the Stop button", async () => {
		// Regression: a hard refresh mid-run wipes the browser's local
		// isStreaming, so the Stop button vanished and the user lost their
		// abort lever. The server observes agent_start/agent_end as a
		// transport pipe (no derivation) and reports the bit in `ready`,
		// so the reattaching tab recovers isStreaming correctly. Prove it:
		// start a run on connection 1, disconnect, reconnect to the same
		// session — the SECOND ready must carry isStreaming:true.
		fakePiPath = makeFakePi("running");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		// --- connection 1: start a run, then drop (simulates refresh) ---
		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const ready1 = await c1.inbox.waitFor(1);
			expect((ready1[0] as { isStreaming?: boolean }).isStreaming).toBe(false);
			expect((ready1[0] as { sessionId?: string }).sessionId).toBe("running-session-001");

			// Kick off a run. The fake emits agent_start + turn_start then
			// stays mid-run indefinitely.
			c1.ws.send(JSON.stringify({ type: "prompt", text: "go" }));
			// Wait until the server has seen agent_start (streaming flips true).
			await waitForEventOfType(c1.inbox, "agent_start", 0, 3000);
		} finally {
			c1.close(); // detach — child keeps running (busy, immune to reap)
		}

		// Let the server process the close → detach.
		await new Promise((r) => setTimeout(r, 250));
		expect(spawnCount(marker)).toBe(1); // still the same child, mid-run

		// --- connection 2: reattach by sessionId (the refreshed tab) ---
		const c2 = await connectClient();
		try {
			c2.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "running-session-001",
				}),
			);
			const ready2 = await c2.inbox.waitFor(1, 3000);
			expect(ready2[0]?.type).toBe("ready");
			// The decisive assertion: the server tells the refreshed tab the
			// agent is mid-run, so the client recovers isStreaming and the
			// Stop button stays visible.
			expect((ready2[0] as { isStreaming?: boolean }).isStreaming).toBe(true);
		} finally {
			c2.close();
		}

		// Clean up the lingering mid-run child so it doesn't outlive the test.
		for (const pid of readPids(marker)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* already dead */
			}
		}
		delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
	});

	it("keeps detached manual compaction alive and restores progress and cancellation on reattach", async () => {
		process.env.AGENTCHATBOX_IDLE_GRACE_MS = "100";
		vi.resetModules();
		const sessionId = "compact-reconnect-session";
		writeFileSync(
			fakePiPath!,
			`#!${process.execPath}
const send = (frame) => console.log(JSON.stringify(frame));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', success: true, data: { sessionId: '${sessionId}', messageCount: 0 } });
  } else if (command.type === 'compact') {
    send({ type: 'compaction_start', reason: 'manual' });
    send({ type: 'compaction_progress', phase: 'history', processedBytes: 20, totalBytes: 100 });
  } else if (command.type === 'abort') {
    send({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
  }
});
`,
		);
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		const init = { type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" };
		try {
			first.ws.send(JSON.stringify(init));
			await waitForType(first.inbox, "ready", 1);
			first.ws.send(JSON.stringify({ type: "compact" }));
			const [start] = await waitForEventOfType(first.inbox, "compaction_start", 0, 3000);
			expect(await waitForEventOfType(first.inbox, "compaction_progress", 0, 3000)).toHaveLength(1);
			const closed = new Promise<void>((resolve) => first.ws.once("close", () => resolve()));
			first.close();
			await closed;
			await new Promise((resolve) => setTimeout(resolve, 250));

			second = await connectClient();
			second.ws.send(JSON.stringify({ ...init, sessionId }));
			const [ready] = await waitForType(second.inbox, "ready", 1);
			expect(ready).toMatchObject({
				isStreaming: false,
				compaction: {
					reason: "manual",
					startedAt: (start.event as AnyMsg).startedAt,
					progress: { phase: "history", processedBytes: 20, totalBytes: 100 },
				},
			});
			second.ws.send(JSON.stringify({ type: "abort" }));
			const [end] = await waitForEventOfType(second.inbox, "compaction_end", 0, 3000);
			expect(end.event).toMatchObject({ aborted: true, isStreaming: false });
		} finally {
			first.close();
			second?.close();
			delete process.env.AGENTCHATBOX_IDLE_GRACE_MS;
		}
	});

	it("does not reap a detached /cc run, then reaps it once the run ends", async () => {
		fakePiPath = makeFakePi("claude-run");
		process.env.PI_BIN = fakePiPath;
		const markerDir = mkdtempSync(join(tmpdir(), "marker-"));
		const marker = join(markerDir, "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		process.env.AGENTCHATBOX_IDLE_GRACE_MS = "250";
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await c1.inbox.waitFor(1);
			c1.ws.send(JSON.stringify({ type: "prompt", text: "long cc task" }));
			await new Promise((r) => setTimeout(r, 150));
			c1.close();

			// Past the idle grace but inside the run: the child must survive.
			await new Promise((r) => setTimeout(r, 450));
			const [pid] = readPids(marker);
			expect(pid).toBeDefined();
			expect(isAlive(pid!)).toBe(true);

			// Once the run clears its status, normal detached-idle cleanup resumes.
			const deadline = Date.now() + 5000;
			while (isAlive(pid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
			expect(isAlive(pid!)).toBe(false);
		} finally {
			c1.close();
			for (const pid of readPids(marker)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
		}
		delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
	});

	it("refuses to move a session while its detached /cc run is active", async () => {
		fakePiPath = makeFakePi("claude-run");
		process.env.PI_BIN = fakePiPath;
		const markerDir = mkdtempSync(join(tmpdir(), "marker-"));
		const marker = join(markerDir, "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const project = createProject({ name: "Move target" });
		mountChatWs(server!);
		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await c1.inbox.waitFor(1);
			c1.ws.send(JSON.stringify({ type: "prompt", text: "long cc task" }));

			const deadline = Date.now() + 3000;
			while (
				Date.now() < deadline &&
				!c1.inbox
					.all()
					.some(
						(m) =>
							m.type === "event" &&
							(m.event as { statusKey?: string }).statusKey === "external-runner",
					)
			) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(
				c1.inbox
					.all()
					.some(
						(m) =>
							m.type === "event" &&
							(m.event as { statusKey?: string }).statusKey === "external-runner",
					),
			).toBe(true);

			c1.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "claude-run-session-001",
					projectId: project.id,
				}),
			);
			const deadlineForError = Date.now() + 3000;
			while (Date.now() < deadlineForError && !c1.inbox.all().some((m) => m.type === "error")) {
				await new Promise((r) => setTimeout(r, 20));
			}
			const error = c1.inbox.all().find((m) => m.type === "error");
			expect((error?.message as string) ?? "").toContain("it is still running");
			expect(spawnCount(marker)).toBe(1);
			expect(isAlive(readPids(marker)[0]!)).toBe(true);
		} finally {
			c1.close();
			for (const pid of readPids(marker)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
		delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
	});

	it("does not reap a detached agent during a between-turn gap", async () => {
		fakePiPath = makeFakePi("between-turns");
		process.env.PI_BIN = fakePiPath;
		const markerDir = mkdtempSync(join(tmpdir(), "marker-"));
		const marker = join(markerDir, "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		process.env.AGENTCHATBOX_IDLE_GRACE_MS = "250";
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await c1.inbox.waitFor(1);
			c1.ws.send(JSON.stringify({ type: "prompt", text: "two turns" }));
			await waitForEventOfType(c1.inbox, "turn_end", 0, 3000);
			c1.close();

			// This is beyond the idle grace but still inside the fake agent's
			// 1.5 s between-turn pause. The broader streaming=true state must
			// keep the detached child alive.
			await new Promise((r) => setTimeout(r, 450));
			const [pid] = readPids(marker);
			expect(pid).toBeDefined();
			expect(isAlive(pid!)).toBe(true);

			// Once agent_end arrives, normal detached-idle cleanup resumes.
			const deadline = Date.now() + 5000;
			while (isAlive(pid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
			expect(isAlive(pid!)).toBe(false);
		} finally {
			c1.close();
			for (const pid of readPids(marker)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			delete process.env.AGENTCHATBOX_IDLE_GRACE_MS;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("idle detached session is reaped after the grace period", async () => {
		// A finished + abandoned session is cleaned up so children don't
		// leak forever — but only once idle AND detached. Tiny grace via
		// env to exercise the reaping path quickly.
		fakePiPath = makeFakePi("track");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "spawns");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		process.env.AGENTCHATBOX_IDLE_GRACE_MS = "300";
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const c1 = await connectClient();
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await c1.inbox.waitFor(1); // ready
		} finally {
			c1.close(); // detach — session is idle (no turn in flight)
		}

		// After the grace period, the idle detached child is reaped.
		await new Promise((r) => setTimeout(r, 900));
		const pids = readPids(marker);
		expect(pids.length).toBe(1);
		expect(isAlive(pids[0])).toBe(false);

		delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		delete process.env.AGENTCHATBOX_IDLE_GRACE_MS;
	});

	it.each([
		"newSession",
		"resumeSession",
	])("preserves active Pi work when %s is a non-cancelling view change", async (operation) => {
		fakePiPath = makeFakePi("running");
		const marker = join(fakePiPath, "..", "view-pids");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env bash
session="view-$$"
while [ $# -gt 0 ]; do
  if [ "$1" = "--session" ]; then session="$2"; shift; fi
  shift
done
echo "$$" >> "$AGENTCHATBOX_FAKE_PI_MARKER"
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    get_state) printf '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"%s","messageCount":0}}\\n' "$session" ;;
    prompt) echo '{"type":"agent_start"}'; echo '{"type":"turn_start"}' ;;
    *) printf '{"type":"response","command":"%s","success":true}\\n' "$type" ;;
  esac
done
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);
			const sourceId = inbox.all().find((m) => m.type === "ready")!.sessionId;
			ws.send(JSON.stringify({ type: "prompt", text: "Synthetic long-running work" }));
			await waitForEventOfType(inbox, "agent_start", 0, 3000);
			const sourcePid = Number(readFileSync(marker, "utf8").trim());
			ws.send(
				JSON.stringify({
					type: operation,
					preservePrevious: true,
					...(operation === "resumeSession" ? { sessionId: "target-view" } : {}),
				}),
			);
			expect(await waitForReadyCount(inbox, 2, 3000)).toBe(true);
			expect(() => process.kill(sourcePid, 0)).not.toThrow();
			ws.send(
				JSON.stringify({ type: "resumeSession", sessionId: sourceId, preservePrevious: true }),
			);
			expect(await waitForReadyCount(inbox, 3, 3000)).toBe(true);
			const lastReady = inbox
				.all()
				.filter((m) => m.type === "ready")
				.at(-1);
			expect(lastReady).toMatchObject({ sessionId: sourceId, isStreaming: true });
			expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2); // Reused source; no restart/replay.
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("rejects prompts and steering while a replacement session is starting", async () => {
		const marker = installGatedSwitchPi();
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);
			ws.send(JSON.stringify({ type: "resumeSession", sessionId: "target-session-001" }));
			await vi.waitFor(() => expect(existsSync(`${marker}.waiting`)).toBe(true), { timeout: 3000 });
			ws.send(JSON.stringify({ type: "prompt", text: "not for the old chat" }));
			ws.send(
				JSON.stringify({
					type: "prompt",
					text: "not for the old chat either",
					streamingBehavior: "steer",
				}),
			);
			ws.send(JSON.stringify({ type: "abort" }));
			await vi.waitFor(
				() =>
					expect(readFileSync(`${marker}.controls`, "utf8").trim()).toBe(
						"source-session-001:abort",
					),
				{ timeout: 3000 },
			);
			const errors = await waitForType(inbox, "error", 2, 3000);
			expect(errors).toHaveLength(2);
			for (const error of errors) expect(String(error.message)).toMatch(/switch/i);
			expect(existsSync(`${marker}.prompts`)).toBe(false);
			writeFileSync(`${marker}.release`, "");
			expect(await waitForReadyCount(inbox, 2, 3000)).toBe(true);
			ws.send(JSON.stringify({ type: "prompt", text: "for the new chat" }));
			await vi.waitFor(
				() =>
					expect(readFileSync(`${marker}.prompts`, "utf8").trim()).toBe(
						"target-session-001:prompt",
					),
				{ timeout: 3000 },
			);
		} finally {
			writeFileSync(`${marker}.release`, "");
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("does not route a batched prompt to the old chat when a switch fails immediately", async () => {
		const marker = installGatedSwitchPi();
		process.env.AGENTCHATBOX_MAX_LIVE_SESSIONS = "1";
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);
			ws.send(JSON.stringify({ type: "newSession" }));
			ws.send(JSON.stringify({ type: "prompt", text: "intended for the new chat" }));
			const errors = await waitForType(inbox, "error", 2, 3000);
			expect(errors).toHaveLength(2);
			expect(existsSync(`${marker}.prompts`)).toBe(false);
			ws.send(
				JSON.stringify({ type: "prompt", text: "explicitly for the old chat after failure" }),
			);
			await vi.waitFor(
				() =>
					expect(readFileSync(`${marker}.prompts`, "utf8").trim()).toBe(
						"source-session-001:prompt",
					),
				{ timeout: 3000 },
			);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			delete process.env.AGENTCHATBOX_MAX_LIVE_SESSIONS;
		}
	});

	it("keeps the old child alive if the browser disconnects during a switch", async () => {
		const marker = installGatedSwitchPi();
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const client = await connectClient();
		let reconnected: Awaited<ReturnType<typeof connectClient>> | undefined;
		try {
			client.ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(client.inbox, 1, 3000)).toBe(true);
			const sourcePid = Number(readFileSync(`${marker}.pids`, "utf8").trim().split(":")[1]);
			client.ws.send(JSON.stringify({ type: "resumeSession", sessionId: "target-session-001" }));
			await vi.waitFor(() => expect(existsSync(`${marker}.waiting`)).toBe(true), { timeout: 3000 });
			const closed = new Promise<void>((resolve) => client.ws.once("close", () => resolve()));
			client.close();
			await closed;
			writeFileSync(`${marker}.release`, "");
			await new Promise((resolve) => setTimeout(resolve, 350));
			expect(() => process.kill(sourcePid, 0)).not.toThrow();
			reconnected = await connectClient();
			reconnected.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "source-session-001",
				}),
			);
			expect(await waitForReadyCount(reconnected.inbox, 1, 3000)).toBe(true);
			expect(
				readFileSync(`${marker}.pids`, "utf8")
					.trim()
					.split("\n")
					.filter((line) => line.startsWith("source-session-001:")),
			).toHaveLength(1);
		} finally {
			writeFileSync(`${marker}.release`, "");
			client.close();
			reconnected?.close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("prompts after resumeSession reach the NEW child (no stale-session hang)", async () => {
		// Regression: the ws.on("message") handler used to close over the
		// `session` captured at init time. resumeSession / newSession swap
		// the bound session via registry.attach (which updates ws._session),
		// but the captured variable still pointed at the now-killed old
		// child — whose pi.send() silently drops commands (PiProcess.killed).
		// The prompt vanished into the void and the UI hung forever. The
		// fix reads ws._session fresh on every message; this test proves a
		// prompt sent AFTER a resumeSession still produces a full event
		// stream from the live child.
		fakePiPath = makeFakePi("echo");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const ready1 = await inbox.waitFor(1);
			expect(ready1[0]?.type).toBe("ready");

			// Switch to a different session. replaceSession kills child A
			// and spawns + binds child B.
			ws.send(JSON.stringify({ type: "resumeSession", sessionId: "other-session-xyz" }));
			// Wait for B's ready (the respawn re-emits ready).
			const gotSecondReady = await waitForReadyCount(inbox, 2, 3000);
			expect(gotSecondReady).toBe(true);

			// The actual regression check: a prompt now MUST reach child B
			// and come back as a live event stream. With the bug, the prompt
			// went to killed child A and we'd time out with no new events.
			const before = inbox.all().length;
			ws.send(JSON.stringify({ type: "prompt", text: "after resume" }));
			const events = await waitForEventOfType(inbox, "agent_start", before, 3000);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "event", event: { type: "agent_start" } }),
			);
		} finally {
			close();
		}
	});

	it("renames a live session through its Pi owner rather than appending behind it", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "rename-owner-"));
		const marker = join(markerDir, "commands");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env bash
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  case "$type" in
    get_state) echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"rename-live-session-001"}}' ;;
    set_session_name)
      echo "$line" >> "$AGENTCHATBOX_FAKE_PI_MARKER"
      echo '{"type":"session_info_changed","name":"renamed"}'
      echo '{"type":"response","command":"set_session_name","success":true}' ;;
  esac
done
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const transcript = join(dir, "rename.jsonl");
		const original = `${JSON.stringify({ type: "session", version: 3, id: "rename-live-session-001", cwd: "/tmp" })}\n`;
		writeFileSync(transcript, original);
		vi.resetModules();
		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);
			ws.send(
				JSON.stringify({
					type: "renameSessionById",
					sessionId: "rename-live-session-001",
					name: "renamed",
				}),
			);
			await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
			expect(JSON.parse(readFileSync(marker, "utf8").trim())).toMatchObject({
				type: "set_session_name",
				name: "renamed",
			});
			expect(readFileSync(transcript, "utf8")).toBe(original);
			ws.send(
				JSON.stringify({
					type: "renameSessionById",
					sessionId: "rename-live-session-001",
					name: "",
				}),
			);
			const errors = await waitForType(inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("close the chat before clearing");
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("fences concurrent resumes until a live move has reattached in its new folder", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "move-fence-"));
		const marker = join(markerDir, "events");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'spawn ' + process.cwd() + '\\n');
setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'term\\n');
  setTimeout(() => process.exit(0), 500);
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'move-fence-session-001' } }));
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "move.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "move-fence-session-001", cwd: "/tmp" })}\n`,
		);
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const project = createProject({ name: "Move fence target" });
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		try {
			const init = {
				type: "init",
				provider: "deepseek",
				modelId: "m1",
				thinkingLevel: "off",
				sessionId: "move-fence-session-001",
			};
			first.ws.send(JSON.stringify(init));
			expect(await waitForReadyCount(first.inbox, 1, 3000)).toBe(true);
			first.ws.send(
				JSON.stringify({ type: "moveSession", sessionId: init.sessionId, projectId: project.id }),
			);
			await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toContain("term"));
			const moving = await waitForType(first.inbox, "sessionMoving", 1, 3000);
			expect(moving[0]).toMatchObject({ sessionId: init.sessionId });
			first.ws.send(JSON.stringify({ type: "prompt", text: "during move" }));
			const moveErrors = await waitForType(first.inbox, "error", 1, 3000);
			expect(String(moveErrors[0]?.message)).toContain("session is switching");
			first.ws.send(
				JSON.stringify({ type: "prompt", text: "keep draft", requestId: "draft-request-001" }),
			);
			const results = await waitForType(first.inbox, "sendResult", 1, 3000);
			expect(results[0]).toMatchObject({ requestId: "draft-request-001", accepted: false });
			second = await connectClient();
			second.ws.send(JSON.stringify(init));
			const errors = await waitForType(second.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("session is being moved or deleted");
			expect(await waitForReadyCount(first.inbox, 2, 3000)).toBe(true);
			const spawns = readFileSync(marker, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("spawn "));
			expect(spawns).toEqual(["spawn /tmp", `spawn ${project.cwd}`]);
		} finally {
			first.close();
			second?.close();
			shutdownChatWs();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("refuses to move a session while an upload-delayed prompt is being prepared", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "move-upload-race-"));
		const marker = join(markerDir, "events");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const index = process.argv.indexOf('--session');
const id = index >= 0 ? process.argv[index + 1] : 'move-race-controller';
setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'term ' + id + '\\n');
  setTimeout(() => process.exit(0), 500);
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: id } }));
  if (msg.type === 'prompt') {
    fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'prompt ' + id + '\\n');
    console.log(JSON.stringify(msg.message === 'reject preflight'
      ? { type: 'response', command: 'prompt', success: false, id: msg.id, error: 'preflight rejected' }
      : { type: 'response', command: 'prompt', success: true, id: msg.id, data: { disposition: 'handled' } }));
  }
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "upload-race.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "move-upload-race-001", cwd: "/tmp" })}\n`,
		);
		let release!: () => void;
		let started!: () => void;
		const waiting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const imageStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		vi.resetModules();
		vi.doMock("../src/server/prompt-images.js", () => ({
			resolvePromptImages: async () => {
				started();
				await waiting;
				return undefined;
			},
		}));
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const project = createProject({ name: "Move upload race target" });
		mountChatWs(server!);
		const owner = await connectClient();
		const controller = await connectClient();
		try {
			owner.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "move-upload-race-001",
				}),
			);
			controller.ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(owner.inbox, 1, 3000)).toBe(true);
			expect(await waitForReadyCount(controller.inbox, 1, 3000)).toBe(true);
			owner.ws.send(JSON.stringify({ type: "prompt", text: "delayed upload" }));
			await imageStarted;
			controller.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-upload-race-001",
					projectId: project.id,
				}),
			);
			const errors = await waitForType(controller.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("still running");
			release();
			await vi.waitFor(() =>
				expect(readFileSync(marker, "utf8")).toContain("prompt move-upload-race-001"),
			);
			expect(readFileSync(marker, "utf8")).not.toContain("term move-upload-race-001");
			const { registry } = await import("../src/server/session-registry.js");
			await vi.waitFor(() =>
				expect(registry.liveFor("move-upload-race-001")?.pendingInstructions.size).toBe(0),
			);
			controller.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-upload-race-001",
					projectId: project.id,
				}),
			);
			const moving = await waitForType(owner.inbox, "sessionMoving", 1, 3000);
			expect(moving[0]).toMatchObject({ sessionId: "move-upload-race-001" });
			expect(await waitForReadyCount(owner.inbox, 2, 3000)).toBe(true);
			owner.ws.send(
				JSON.stringify({ type: "prompt", text: "reject preflight", requestId: "rejected-by-pi" }),
			);
			const rejected = await waitForType(owner.inbox, "sendResult", 1, 3000);
			expect(rejected[0]).toMatchObject({
				requestId: "rejected-by-pi",
				accepted: false,
				message: "preflight rejected",
			});
		} finally {
			release();
			owner.close();
			controller.close();
			shutdownChatWs();
			vi.doUnmock("../src/server/prompt-images.js");
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("will not move an owner until Pi acknowledges a previously forwarded prompt", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "move-preflight-"));
		const marker = join(markerDir, "events");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const index = process.argv.indexOf('--session');
const id = index >= 0 ? process.argv[index + 1] : 'preflight-controller';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: id } }));
  if (msg.type === 'prompt') {
    fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'received\\n');
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'response', command: 'prompt', success: true, id: msg.id, data: { disposition: 'handled' } }));
      fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'acknowledged\\n');
    }, 500);
  }
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "preflight.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "move-preflight-001", cwd: "/tmp" })}\n`,
		);
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const project = createProject({ name: "Move preflight target" });
		mountChatWs(server!);
		const owner = await connectClient();
		const controller = await connectClient();
		try {
			owner.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "move-preflight-001",
				}),
			);
			controller.ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			expect(await waitForReadyCount(owner.inbox, 1, 3000)).toBe(true);
			expect(await waitForReadyCount(controller.inbox, 1, 3000)).toBe(true);
			owner.ws.send(
				JSON.stringify({
					type: "prompt",
					text: "pending preflight",
					requestId: "preflight-request",
				}),
			);
			await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toContain("received"));
			expect(owner.inbox.all().filter((item) => item.type === "sendResult")).toHaveLength(0);
			controller.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-preflight-001",
					projectId: project.id,
				}),
			);
			const errors = await waitForType(controller.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("still running");
			await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toContain("acknowledged"));
			const confirmations = await waitForType(owner.inbox, "sendResult", 1, 3000);
			expect(confirmations[0]).toMatchObject({ requestId: "preflight-request", accepted: true });
			const { registry } = await import("../src/server/session-registry.js");
			await vi.waitFor(() =>
				expect(registry.liveFor("move-preflight-001")?.pendingInstructions.size).toBe(0),
			);
			controller.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-preflight-001",
					projectId: project.id,
				}),
			);
			expect(await waitForReadyCount(owner.inbox, 2, 3000)).toBe(true);
		} finally {
			owner.close();
			controller.close();
			shutdownChatWs();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("fences concurrent resumes while a deleted owner flushes its transcript", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "delete-fence-"));
		const marker = join(markerDir, "events");
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const transcript = join(dir, "delete-fence.jsonl");
		writeFileSync(
			transcript,
			`${JSON.stringify({ type: "session", version: 3, id: "delete-fence-session-001", cwd: "/tmp" })}\n`,
		);
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		process.env.AGENTCHATBOX_FAKE_SESSION_FILE = transcript;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'spawn\\n');
setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_SESSION_FILE, '{"type":"custom","id":"final-flush"}\\n');
  fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'term\\n');
  setTimeout(() => process.exit(0), 500);
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'delete-fence-session-001' } }));
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const first = await connectClient();
		let second: Awaited<ReturnType<typeof connectClient>> | undefined;
		try {
			const init = {
				type: "init",
				provider: "deepseek",
				modelId: "m1",
				thinkingLevel: "off",
				sessionId: "delete-fence-session-001",
			};
			first.ws.send(JSON.stringify(init));
			expect(await waitForReadyCount(first.inbox, 1, 3000)).toBe(true);
			first.ws.send(JSON.stringify({ type: "deleteSession", sessionId: init.sessionId }));
			await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toContain("term"));
			second = await connectClient();
			second.ws.send(JSON.stringify(init));
			const errors = await waitForType(second.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("session is being moved or deleted");
			await vi.waitFor(() => expect(existsSync(transcript)).toBe(false));
			expect(
				readFileSync(marker, "utf8")
					.split("\n")
					.filter((line) => line === "spawn"),
			).toHaveLength(1);
		} finally {
			first.close();
			second?.close();
			shutdownChatWs();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("reattaches the original owner when a move fails due to a target conflict", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "move-conflict-"));
		const marker = join(markerDir, "prompts");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'move-conflict-session-001' } }));
  if (msg.type === 'prompt') fs.appendFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, msg.message + '\\n');
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const source = join(dir, "conflict.jsonl");
		const original = `${JSON.stringify({ type: "session", version: 3, id: "move-conflict-session-001", cwd: "/tmp" })}\n`;
		writeFileSync(source, original);
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const { sessionsDirFor } = await import("../src/server/session-list.js");
		const project = createProject({ name: "Move conflict target" });
		const targetDir = sessionsDirFor(project.cwd);
		mkdirSync(targetDir, { recursive: true });
		const target = join(targetDir, "conflict.jsonl");
		writeFileSync(target, "existing target\n");
		mountChatWs(server!);
		const client = await connectClient();
		try {
			client.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "move-conflict-session-001",
				}),
			);
			expect(await waitForReadyCount(client.inbox, 1, 3000)).toBe(true);
			client.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-conflict-session-001",
					projectId: project.id,
				}),
			);
			expect(await waitForReadyCount(client.inbox, 2, 3000)).toBe(true);
			const errors = await waitForType(client.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("already has a session");
			expect(readFileSync(source, "utf8")).toBe(original);
			expect(readFileSync(target, "utf8")).toBe("existing target\n");
			client.ws.send(JSON.stringify({ type: "prompt", text: "still usable" }));
			await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toContain("still usable"));
		} finally {
			client.close();
			shutdownChatWs();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("closes the view if reopening the original session after a failed move also fails", async () => {
		const markerDir = mkdtempSync(join(tmpdir(), "move-conflict-restart-"));
		const marker = join(markerDir, "started");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (fs.existsSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER)) process.exit(42);
fs.writeFileSync(process.env.AGENTCHATBOX_FAKE_PI_MARKER, 'started');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'move-conflict-restart-001' } }));
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const source = join(dir, "restart-conflict.jsonl");
		const original = `${JSON.stringify({ type: "session", version: 3, id: "move-conflict-restart-001", cwd: "/tmp" })}\n`;
		writeFileSync(source, original);
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const { sessionsDirFor } = await import("../src/server/session-list.js");
		const project = createProject({ name: "Move conflict restart target" });
		const targetDir = sessionsDirFor(project.cwd);
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "restart-conflict.jsonl"), "existing target\n");
		mountChatWs(server!);
		const client = await connectClient();
		try {
			client.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "move-conflict-restart-001",
				}),
			);
			expect(await waitForReadyCount(client.inbox, 1, 3000)).toBe(true);
			const closed = new Promise<number>((resolve) => client.ws.once("close", resolve));
			client.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-conflict-restart-001",
					projectId: project.id,
				}),
			);
			const errors = await waitForType(client.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("could not reopen session after move");
			expect(String(errors[0]?.message)).not.toContain("current session is still active");
			expect(await closed).toBe(1011);
			expect(readFileSync(source, "utf8")).toBe(original);
		} finally {
			client.close();
			shutdownChatWs();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(project.cwd, { recursive: true, force: true });
			rmSync(markerDir, { recursive: true, force: true });
		}
	});

	it("closes the view for reconnect if a moved session cannot restart", async () => {
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const readline = require('node:readline');
if (process.cwd() !== '/tmp') process.exit(42);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'move-failure-session-001' } }));
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "failure.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "move-failure-session-001", cwd: "/tmp" })}\n`,
		);
		vi.resetModules();
		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const { createProject } = await import("../src/server/projects.js");
		const project = createProject({ name: "Move failure target" });
		mountChatWs(server!);
		const client = await connectClient();
		try {
			client.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: "move-failure-session-001",
				}),
			);
			expect(await waitForReadyCount(client.inbox, 1, 3000)).toBe(true);
			const closed = new Promise<number>((resolve) => client.ws.once("close", resolve));
			client.ws.send(
				JSON.stringify({
					type: "moveSession",
					sessionId: "move-failure-session-001",
					projectId: project.id,
				}),
			);
			const errors = await waitForType(client.inbox, "error", 1, 3000);
			expect(String(errors[0]?.message)).toContain("could not reopen session after move");
			expect(String(errors[0]?.message)).not.toContain("current session is still active");
			expect(await closed).toBe(1011);
		} finally {
			client.close();
			shutdownChatWs();
			rmSync(project.cwd, { recursive: true, force: true });
		}
	});

	it("waits for a live child's final flush before deleting its transcript", async () => {
		// Deletion also writes the pins sidecar. The test must never use the
		// checkout's live data/pins.json, even when run by the deployer.
		const pinsFile = process.env.AGENTCHATBOX_PINS_FILE;
		expect(pinsFile).toBeTruthy();
		writeFileSync(
			pinsFile!,
			JSON.stringify({ "unrelated-pin": true, "delete-live-session-001": true }),
		);
		expect(sessionsRoot).not.toBeNull();
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const transcript = join(dir, "2026-01-01T00-00-00_delete-live-session-001.jsonl");
		writeFileSync(
			transcript,
			'{"type":"session","version":3,"id":"delete-live-session-001","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}\n',
		);
		process.env.AGENTCHATBOX_FAKE_SESSION_FILE = transcript;
		fakePiPath = makeFakePi("delete-flush");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);

			ws.send(JSON.stringify({ type: "deleteSession", sessionId: "delete-live-session-001" }));
			expect((await waitForType(inbox, "sessions", 1, 5000)).length).toBe(1);
			expect(existsSync(transcript)).toBe(false);
			expect(JSON.parse(readFileSync(pinsFile!, "utf8"))).toEqual({ "unrelated-pin": true });
			expect(inbox.all().filter((m) => m.type === "error")).toHaveLength(0);
		} finally {
			close();
		}
	});

	it("notifies and unbinds a tab when another tab deletes its open session", async () => {
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');
let session = null;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--session') session = process.argv[++i];
}
if (!session) session = 'fresh-' + randomUUID().slice(0, 8);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: session } }));
  } else if (msg.type === 'prompt') {
    console.log(JSON.stringify({ type: 'response', command: 'prompt', success: true, id: msg.id, data: { disposition: 'started' } }));
    console.log(JSON.stringify({ type: 'agent_start' }));
    console.log(JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }));
  }
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		const victimId = "deleted-while-open-001";
		const otherId = "other-tab-session-002";
		const victimFile = join(dir, `2026-01-01T00-00-00_${victimId}.jsonl`);
		writeFileSync(
			victimFile,
			`${JSON.stringify({ type: "session", version: 3, id: victimId, cwd: "/tmp" })}\n`,
		);
		writeFileSync(
			join(dir, `2026-01-01T00-00-01_${otherId}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: otherId, cwd: "/tmp" })}\n`,
		);
		vi.resetModules();

		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const tabA = await connectClient();
		const tabB = await connectClient();
		try {
			tabA.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: victimId,
				}),
			);
			tabB.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: otherId,
				}),
			);
			expect(await waitForReadyCount(tabA.inbox, 1, 3000)).toBe(true);
			expect(await waitForReadyCount(tabB.inbox, 1, 3000)).toBe(true);

			// Tab B deletes the session that Tab A currently has open.
			tabB.ws.send(JSON.stringify({ type: "deleteSession", sessionId: victimId }));
			const deleted = await waitForType(tabA.inbox, "sessionDeleted", 1, 3000);
			expect(deleted).toEqual([{ type: "sessionDeleted", sessionId: victimId }]);
			expect(existsSync(victimFile)).toBe(false);

			// A late prompt from Tab A before switching fails cleanly as unbound,
			// never with a stuck "session is switching" error.
			tabA.ws.send(JSON.stringify({ type: "prompt", text: "too late", requestId: "req-late-1" }));
			const sendResults = await waitForType(tabA.inbox, "sendResult", 1, 3000);
			expect(sendResults[0]).toMatchObject({
				type: "sendResult",
				requestId: "req-late-1",
				accepted: false,
				message: "no active session",
			});

			// Tab A recovers by starting a fresh session on the same socket.
			tabA.ws.send(JSON.stringify({ type: "newSession" }));
			expect(await waitForReadyCount(tabA.inbox, 2, 3000)).toBe(true);
			const readies = tabA.inbox.all().filter((m) => m.type === "ready");
			const newSessionId = (readies[1] as { sessionId?: string }).sessionId;
			expect(newSessionId).toBeTruthy();
			expect(newSessionId).not.toBe(victimId);

			const before = tabA.inbox.all().length;
			tabA.ws.send(JSON.stringify({ type: "prompt", text: "hello fresh", requestId: "req-ok-2" }));
			const events = await waitForEventOfType(tabA.inbox, "agent_start", before, 3000);
			expect(events).toHaveLength(1);
		} finally {
			tabA.close();
			tabB.close();
			shutdownChatWs();
		}
	});

	it("triggers single-worker recovery on unexpected worker exit and does not mask working as stopped", async () => {
		const delDir = mkdtempSync(join(tmpdir(), "acb-del-crash-"));
		process.env.ACB_DELEGATIONS_DIR = delDir;
		const workerId = "delegated-worker-crash-001";
		const dir = join(sessionsRoot!, "--tmp--");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `2026-01-01T00-00-00_${workerId}.jsonl`),
			`${JSON.stringify({ type: "session", version: 3, id: workerId, cwd: "/tmp" })}\n`,
		);
		writeFileSync(
			join(delDir, `${workerId}.json`),
			JSON.stringify({
				id: workerId,
				parentSessionId: "parent-001",
				status: "working",
			}),
		);
		const pidFile = join(delDir, "worker.pid");
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    console.log(JSON.stringify({ type: 'response', command: 'get_state', success: true, data: { sessionId: ${JSON.stringify(workerId)} } }));
  }
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs, shutdownChatWs } = await import("../src/server/chat.js");
		const recovered: string[] = [];
		(
			mountChatWs as unknown as (
				s: typeof server,
				opts?: { recoverCrashedWorker?: (id: string, done: () => void) => void },
			) => void
		)(server!, {
			recoverCrashedWorker: (id, done) => {
				recovered.push(id);
				done();
			},
		});
		const viewer = await connectClient();
		try {
			// Before spawning the worker, sidebar must report the durable "working"
			// status honestly rather than masking it as "stopped".
			viewer.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
					sessionId: workerId,
				}),
			);
			expect(await waitForReadyCount(viewer.inbox, 1, 3000)).toBe(true);
			const workerPid = Number(readFileSync(pidFile, "utf8").trim());
			expect(workerPid).toBeGreaterThan(0);

			// Crash the live worker unexpectedly (SIGKILL, not an intentional stop).
			process.kill(workerPid, "SIGKILL");
			await vi.waitFor(() => expect(recovered).toEqual([workerId]), { timeout: 3000 });

			// Connect a second viewer and inspect listSessions while worker is dead
			// and still marked "working" on disk: it must NOT be rewritten to "stopped".
			const other = await connectClient();
			try {
				other.ws.send(
					JSON.stringify({
						type: "init",
						provider: "deepseek",
						modelId: "m1",
						thinkingLevel: "off",
					}),
				);
				expect(await waitForReadyCount(other.inbox, 1, 3000)).toBe(true);
				other.ws.send(JSON.stringify({ type: "listSessions" }));
				const lists = await waitForType(other.inbox, "sessions", 1, 3000);
				const summary = (
					lists[0]?.sessions as Array<{ id: string; delegation?: { status: string } }>
				)?.find((s) => s.id === workerId);
				expect(summary?.delegation?.status).toBe("working");
			} finally {
				other.close();
			}
		} finally {
			viewer.close();
			shutdownChatWs();
			delete process.env.ACB_DELEGATIONS_DIR;
			rmSync(delDir, { recursive: true, force: true });
		}
	});

	it("keeps the current session usable when a replacement exits before ready", async () => {
		const marker = join(tmpdir(), `acb-switch-fail-${process.pid}-${Date.now()}.txt`);
		writeFileSync(marker, "");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		fakePiPath = makeFakePi("switch-fail");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			expect(await waitForReadyCount(inbox, 1, 3000)).toBe(true);

			ws.send(JSON.stringify({ type: "resumeSession", sessionId: "candidate-that-fails" }));
			const errors = await waitForType(inbox, "error", 1, 3000);
			expect(errors.length).toBe(1);
			expect(String((errors[0] as { message?: string }).message ?? "")).toMatch(
				/current session is still active/i,
			);
			expect(ws.readyState).toBe(WebSocket.OPEN);
			expect(inbox.all().filter((m) => m.type === "ready").length).toBe(1);

			// The decisive assertion: a prompt after the failed switch reaches
			// the original child and produces a live event instead of vanishing
			// into the failed candidate's dead stdin.
			const before = inbox.all().length;
			ws.send(JSON.stringify({ type: "prompt", text: "still here" }));
			const events = await waitForEventOfType(inbox, "agent_start", before, 3000);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "event", event: { type: "agent_start" } }),
			);
			expect(readFileSync(marker, "utf8").trim().split(/\n+/)).toHaveLength(2);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
			rmSync(marker, { force: true });
		}
	});

	it("a second tab attaching to a live session ejects the first (error + 4001), no silent orphan", async () => {
		// Regression: attach() used to silently overwrite session.ws,
		// leaving the displaced tab deaf forever (no error, just no
		// events). The fix ejects the prior view: delivers an error frame
		// and closes with code 4001 ("session taken over"), which the
		// client treats as terminal so the two tabs don't reconnect-war.
		fakePiPath = makeFakePi("track");
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		// --- tab A: fresh connect, acquires session track-session-001 ---
		const c1 = await connectClient();
		const c1Close: { code?: number; reason?: string } = {};
		c1.ws.on("close", (code, reason) => {
			c1Close.code = code;
			c1Close.reason = reason.toString();
		});
		try {
			c1.ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			const ready1 = await c1.inbox.waitFor(1);
			expect(ready1[0]?.type).toBe("ready");
			expect((ready1[0] as { sessionId?: string }).sessionId).toBe("track-session-001");

			// --- tab B: reconnect by the SAME sessionId → reattach → ejects A ---
			const c2 = await connectClient();
			try {
				c2.ws.send(
					JSON.stringify({
						type: "init",
						provider: "deepseek",
						modelId: "m1",
						thinkingLevel: "off",
						sessionId: "track-session-001",
					}),
				);
				const ready2 = await c2.inbox.waitFor(1, 3000);
				expect(ready2[0]?.type).toBe("ready");

				// Tab A must have been closed with code 4001 AND received an
				// error frame explaining why (the readable reason lives in
				// the error message, not the close reason, so the UI can
				// show it).
				await new Promise((r) => setTimeout(r, 400));
				expect(c1Close.code).toBe(4001);
				const errs = c1.inbox.all().filter((m) => m.type === "error");
				expect(errs.length).toBe(1);
				expect(String((errs[0] as { message?: string }).message ?? "")).toMatch(/another tab/i);
				// (Prompt routing from the winning tab is covered by the
				// stale-closure test above; success acks from this fake-pi
				// are dropped as noise by the server, so we don't re-check.)
			} finally {
				c2.close();
			}
		} finally {
			// c1 may already be closed by the ejection; close() is idempotent.
			c1.close();
		}
	});

	it("forwards pi's auto_retry events to the client (retry banner has a signal)", async () => {
		// The retry-visibility feature hinges on the server NOT dropping
		// auto_retry_start/end events. They're plain events (not response
		// acks), so they must reach the client WS for the banner to render.
		// This test proves the transport pipe is open for them.
		fakePiPath = makeFakePi("retry");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "log");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1); // ready

			ws.send(JSON.stringify({ type: "prompt", text: "go" }));
			// Wait long enough for: agent_start, turn_start, auto_retry_start,
			// auto_retry_end, message_*, turn_end, agent_end.
			const msgs = await inbox.waitFor(10, 5000);
			const inner = msgs
				.filter((m) => m.type === "event")
				.map((m) => (m.event as { type?: string })?.type);
			expect(inner).toContain("auto_retry_start");
			expect(inner).toContain("auto_retry_end");
			// And the start event carries the fields the client renders from.
			const retryStart = msgs.find(
				(m) => m.type === "event" && (m.event as { type?: string })?.type === "auto_retry_start",
			) as { event?: Record<string, unknown> } | undefined;
			expect(retryStart?.event).toMatchObject({
				attempt: 1,
				maxAttempts: 3,
				errorMessage: expect.stringMatching(/429/),
			});
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("client abortRetry reaches pi as abort_retry on stdin", async () => {
		// The Stop-during-retry affordance sends {type:"abortRetry"}; the
		// server must forward it to pi as {type:"abort_retry"} (the rpc
		// command). Prove the dispatch isn't swallowed and the wire name
		// is translated correctly. The fake-pi logs every command type it
		// receives to the marker file.
		fakePiPath = makeFakePi("retry");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "log");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1); // ready

			// Fire abortRetry directly (the client does this when Stop is
			// clicked during a retry backoff).
			ws.send(JSON.stringify({ type: "abortRetry" }));

			// The fake-pi appends "cmd:<type>" for every command it reads.
			// Wait for abort_retry to show up on its stdin.
			const deadline = Date.now() + 3000;
			let saw = false;
			while (Date.now() < deadline) {
				const log = readMarkerLog(marker);
				if (log.includes("cmd:abort_retry")) {
					saw = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 30));
			}
			expect(saw).toBe(true);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("client compact reaches pi as the compact rpc with custom instructions", async () => {
		// /compact is a thin transport alias for pi's native compact RPC:
		// the server must forward {type:"compact"} (abort-in-flight is pi's
		// job) and carry customInstructions through. The fake-pi logs the
		// exact instructions it received to the marker file.
		fakePiPath = makeFakePi("compact");
		process.env.PI_BIN = fakePiPath;
		const marker = join(mkdtempSync(join(tmpdir(), "marker-")), "log");
		process.env.AGENTCHATBOX_FAKE_PI_MARKER = marker;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);

		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({
					type: "init",
					provider: "deepseek",
					modelId: "m1",
					thinkingLevel: "off",
				}),
			);
			await inbox.waitFor(1); // ready

			ws.send(JSON.stringify({ type: "compact", customInstructions: "keep error details" }));

			const deadline = Date.now() + 3000;
			let saw = false;
			while (Date.now() < deadline) {
				if (readMarkerLog(marker).includes("compact:keep error details")) {
					saw = true;
					break;
				}
				await new Promise((r) => setTimeout(r, 30));
			}
			expect(saw).toBe(true);
		} finally {
			close();
			delete process.env.AGENTCHATBOX_FAKE_PI_MARKER;
		}
	});

	it("syncs initial get_state model/thinking into ready and refreshes modelState on a model-sync pulse", async () => {
		fakePiPath = makeFakePi("ack");
		writeFileSync(
			fakePiPath,
			`#!/usr/bin/env node
const readline = require('node:readline');
let provider = 'anthropic';
let id = 'claude-opus-4-6';
let thinkingLevel = 'medium';
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    console.log(JSON.stringify({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { sessionId: 'relay-sync-001', model: { provider, id }, thinkingLevel },
    }));
  } else if (msg.type === 'prompt' && msg.message === '/relay start') {
    provider = 'venice';
    id = 'deepseek-v4-1-flash-1017';
    thinkingLevel = 'off';
    // acb-workflows forwards pi's model_select as a model-sync status pulse.
    for (const statusText of ['1', undefined]) {
      console.log(JSON.stringify({
        type: 'extension_ui_request',
        id: 'sync-' + String(statusText),
        method: 'setStatus',
        statusKey: 'model-sync',
        statusText,
      }));
    }
  }
});
`,
			{ mode: 0o755 },
		);
		process.env.PI_BIN = fakePiPath;
		vi.resetModules();

		const { mountChatWs } = await import("../src/server/chat.js");
		mountChatWs(server!);
		const { ws, inbox, close } = await connectClient();
		try {
			ws.send(
				JSON.stringify({ type: "init", provider: "deepseek", modelId: "m1", thinkingLevel: "off" }),
			);
			const [ready] = (await waitForType(inbox, "ready", 1, 3000)) as Array<{
				provider?: string;
				modelId?: string;
				thinkingLevel?: string;
			}>;
			expect(ready).toMatchObject({
				provider: "anthropic",
				modelId: "claude-opus-4-6",
				thinkingLevel: "medium",
			});

			ws.send(JSON.stringify({ type: "prompt", text: "/relay start" }));
			const [modelState] = (await waitForType(inbox, "modelState", 1, 3000)) as Array<{
				provider?: string;
				modelId?: string;
				thinkingLevel?: string;
			}>;
			expect(modelState).toEqual({
				type: "modelState",
				provider: "venice",
				modelId: "deepseek-v4-1-flash-1017",
				thinkingLevel: "off",
			});
		} finally {
			close();
		}
	});
});
async function waitForReadyCount(inbox: Inbox, count: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const readies = inbox.all().filter((m) => m.type === "ready");
		if (readies.length >= count) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return false;
}

/** Poll the inbox until an `event` wrapper whose inner event has the
 * given type arrives after index `afterIndex`. Returns matching msgs. */
async function waitForEventOfType(
	inbox: Inbox,
	innerType: string,
	afterIndex: number,
	timeoutMs: number,
): Promise<AnyMsg[]> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const recent = inbox.all().slice(afterIndex);
		const hit = recent.filter(
			(m) => m.type === "event" && (m.event as { type?: string } | undefined)?.type === innerType,
		);
		if (hit.length > 0) return hit;
		await new Promise((r) => setTimeout(r, 20));
	}
	return [];
}

/** Number of fake-pi spawns recorded in the marker file. */
function spawnCount(marker: string): number {
	return readPids(marker).length;
}

/** Read the recorded spawn PIDs from the marker file. */
function readPids(marker: string): number[] {
	try {
		const raw = readFileSync(marker, "utf8") as string;
		return raw
			.split("\n")
			.map((l) => Number.parseInt(l.trim(), 10))
			.filter((n) => Number.isFinite(n));
	} catch {
		return [];
	}
}

/** Raw contents of the fake-pi marker/log file (PIDs + "cmd:<type>" lines). */
function readMarkerLog(marker: string): string {
	try {
		return readFileSync(marker, "utf8") as string;
	} catch {
		return "";
	}
}

/** Whether a process with the given pid is currently alive. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
