#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const root = process.env.TC_INSTALLED_STUB_ROOT;
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);

function record(name, value) {
  fs.appendFileSync(path.join(root, name), value + "\n");
}

record(command + "-args.log", JSON.stringify(args));

// Claude's tool loop, answered on the pipe the turn came in on; synchronous, so stalls are real.
if (command === "claude" && args.includes("--permission-prompt-tool")) {
  claudeToolLoop();
  process.exit(0);
}

// Antigravity's persistent stream-json session across Oz tool-loop rounds.
if (command === "agy" && args.includes("--json-schema")) {
  antigravityToolLoop();
  process.exit(0);
}

function antigravityToolLoop() {
  const emit = (message) => fs.writeSync(1, JSON.stringify(message) + "\n");
  const agentName = args[args.indexOf("--agent") + 1];
  const agent = path.join(process.cwd(), ".agents/agents", agentName + ".md");
  const agentText = fs.readFileSync(agent, "utf8");
  record("agy-agent.log", agentText);
  record("agy-agent-mode.log", (fs.statSync(agent).mode & 0o777).toString(8));
  record("agy-workspace.log", process.cwd());
  record("agy-autoupdate.log", process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "");
  const modelIndex = args.indexOf("--model");
  const model = modelIndex >= 0 ? args[modelIndex + 1] : "";

  for (const line of lines()) {
    const request = JSON.parse(line);
    const content = request.message.content;
    record("agy-content.log", content);
    if (agentText.includes("search_web")) {
      for (const state of ["ACTIVE", "DONE"]) {
        emit({ event: "step_update", step_update: {
          step_type: "tool", state, tool_name: "search_web", tool_info: { parameters: { query: "Oz search" } }
        }});
      }
    }
    let result = null;
    if (content.includes("Tool results (continue with structured JSON text and calls):\n")) {
      const items = JSON.parse(
        content.split("Tool results (continue with structured JSON text and calls):\n")[1]);
      result = items.find(item => item.tool_result);
    } else if (content.includes("Conversation:\n")) {
      const conversation = JSON.parse(content.split("Conversation:\n")[1]);
      result = conversation.find(message => message.tool_result);
    }
    const output = result && model !== "repeat"
      ? { text: "Tool returned: " + result.tool_result.content, calls: [] }
      : { text: "", calls: [{ name: model === "unoffered" ? "native_shell" : "safe_echo",
          arguments: model === "malformed" ? "[]" : JSON.stringify({ message: "one" }) }] };
    emit({ event: "step_update", step_update: {
      step_type: "agent_response", state: "DONE", text_delta: JSON.stringify(output)
    }});
    emit({ event: "result", result: {
      status: "SUCCESS", response: JSON.stringify(output), structured_output: output,
      usage: { input_tokens: 20, output_tokens: 4 }
    }});
  }
}

function claudeToolLoop() {
  const configPath = args[args.indexOf("--mcp-config") + 1];
  record("claude-mcp-config.log", fs.readFileSync(configPath, "utf8"));
  record("claude-mcp-mode.log", (fs.statSync(configPath).mode & 0o777).toString(8));

  const read = lines();
  const first = read.next().value;
  const opening = first ? JSON.parse(first) : {};
  record("claude-prompt.log", opening.message ? opening.message.content : "");

  const emit = (message) => fs.writeSync(1, JSON.stringify(message) + "\n");
  const modelIndex = args.indexOf("--model");
  if (modelIndex >= 0 && args[modelIndex + 1] === "round-cap") {
    emit({ type: "result", subtype: "error_max_turns", is_error: true, result: "" });
    return;
  }
  if (modelIndex >= 0 && args[modelIndex + 1] === "pair") {
    claudeParallelCalls(read, emit);
    return;
  }

  emit({ type: "control_request", request_id: "req_unknown", request: { subtype: "unknown" } });
  record("claude-unknown.log", read.next().value ?? "{}");

  const id = "toolu_stub";
  emit({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id, name: "mcp__probe__safe_echo", input: { message: "one" } },
      ],
    },
  });
  emit({
    type: "control_request",
    request_id: "req_1",
    request: {
      subtype: "can_use_tool",
      tool_name: "mcp__probe__safe_echo",
      input: { message: "one" },
    },
  });
  const answer = JSON.parse(read.next().value ?? "{}");
  record("claude-control.log", JSON.stringify(answer));
  const allowed = answer.response && answer.response.response
    && answer.response.response.behavior === "allow";
  emit({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: !allowed,
          content: allowed ? "echoed" : "declined",
        },
      ],
    },
  });
  emit({
    type: "stream_event",
    event: { delta: { type: "text_delta", text: "Claude reply" } },
  });
  emit({
    type: "result",
    is_error: false,
    usage: { input_tokens: 8, output_tokens: 2 },
  });
}

/** Two calls in one assistant turn, both held open before either is answered. */
function claudeParallelCalls(read, emit) {
  const calls = [["toolu_a", "first_tool"], ["toolu_b", "second_tool"]];
  emit({
    type: "assistant",
    message: {
      content: calls.map(([id, tool]) => ({
        type: "tool_use", id, name: "mcp__probe__" + tool, input: {},
      })),
    },
  });
  calls.forEach(([, tool], index) => emit({
    type: "control_request",
    request_id: "req_" + index,
    request: { subtype: "can_use_tool", tool_name: "mcp__probe__" + tool, input: {} },
  }));
  for (const _ of calls) record("claude-control.log", read.next().value ?? "{}");
  emit({
    type: "user",
    message: {
      content: calls.map(([id]) => ({ type: "tool_result", tool_use_id: id, content: "ok" })),
    },
  });
  emit({ type: "result", is_error: false, usage: { input_tokens: 8, output_tokens: 2 } });
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** One line at a time off fd 0, so a reply is read the moment it is written. */
function* lines() {
  const chunk = Buffer.alloc(65_536);
  let pending = "";
  for (;;) {
    let read = 0;
    try {
      read = fs.readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code === "EAGAIN") { sleep(5); continue; }
      if (error.code === "EOF") break;
      throw error;
    }
    if (read === 0) break;
    pending += chunk.toString("utf8", 0, read);
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      yield pending.slice(0, newline);
      pending = pending.slice(newline + 1);
    }
  }
}

if (command === "opencode" && args.slice(0, 2).join(" ") === "session delete") {
  record("deleted.log", args[2]);
  process.exit(0);
}

if (command === "agy" && args[0] === "models") {
  console.log("gemini-test-high\tGemini Test (High)\ngemini-test-low\tGemini Test (Low)\nclaude-test-low\tClaude Test (Low)");
  process.exit(0);
}

if (command === "agent") {
  if (args.includes("--version")) {
    console.log("2026.1.0");
    process.exit(0);
  }
  if (args[0] === "status") {
    console.log(JSON.stringify({ isAuthenticated: true }));
    process.exit(0);
  }
  if (args.includes("--list-models")) {
    console.log(`Available models

auto - Auto (current, default)
composer-2.5 - Composer 2.5
`);
    process.exit(0);
  }
}

if (command === "grok" && args.slice(0, 2).join(" ") === "sessions delete") {
  record("grok-deleted.log", args[2]);
  process.exit(0);
}

const promptFile = args.indexOf("--prompt-file");
const prompt = promptFile >= 0 && args[promptFile + 1]
  ? fs.readFileSync(args[promptFile + 1], "utf8")
  : fs.readFileSync(0, "utf8");
record(command + "-prompt.log", prompt);
record(command + "-environment.log", process.env.OPENCODE_CONFIG_CONTENT ?? "");
record(command + "-grok-environment.log", process.env.GROK_DISABLE_AUTOUPDATER ?? "");

const modelIndex = args.indexOf("--model");
const model = modelIndex >= 0 ? args[modelIndex + 1] : "";
if (model === "oversized-frame") {
  const limit = Number(process.env.TC_INSTALLED_MAX_LINE_BYTES || 8 * 1_048_576);
  // One byte past the runner's complete-frame limit, terminated so the
  // partial-line guard never sees it.
  process.stdout.write("x".repeat(limit + 1) + "\n");
  process.exit(0);
}

if (command === "agy") {
  const emit = (message) => console.log(JSON.stringify(message));
  const agentName = args[args.indexOf("--agent") + 1];
  const agent = path.join(process.cwd(), ".agents/agents", agentName + ".md");
  record("agy-agent.log", fs.readFileSync(agent, "utf8"));
  record("agy-agent-mode.log", (fs.statSync(agent).mode & 0o777).toString(8));
  record("agy-workspace.log", process.cwd());
  record("agy-autoupdate.log", process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "");
  const request = JSON.parse(prompt);
  record("agy-content.log", request.message.content);
  if (model === "waiting") {
    setInterval(() => {}, 1000);
    return;
  }
  if (model === "failed") {
    emit({ event: "result", result: { status: "ERROR", error: "authentication required" } });
    process.exit(1);
  }
  if (fs.readFileSync(agent, "utf8").includes("search_web")) {
    for (const state of ["ACTIVE", "DONE"]) {
      emit({ event: "step_update", step_update: {
        step_type: "tool", state, tool_name: "search_web", tool_info: { parameters: { query: "Oz search" } }
      }});
    }
  }
  if (args.includes("--json-schema")) {
    const conversation = JSON.parse(request.message.content.split("Conversation:\n")[1]);
    const result = conversation.find(message => message.tool_result);
    const output = result && model !== "repeat"
      ? { text: "Tool returned: " + result.tool_result.content, calls: [] }
      : { text: "", calls: [{ name: model === "unoffered" ? "native_shell" : "safe_echo",
          arguments: model === "malformed" ? "[]" : JSON.stringify({ message: "one" }) }] };
    emit({ event: "step_update", step_update: {
      step_type: "agent_response", state: "DONE", text_delta: JSON.stringify(output)
    }});
    emit({ event: "result", result: {
      status: "SUCCESS", response: JSON.stringify(output), structured_output: output,
      usage: { input_tokens: 20, output_tokens: 4 }
    }});
    return;
  }
  if (model !== "final-only") {
    emit({ event: "step_update", step_update: {
      step_type: "agent_response", state: "ACTIVE", text_delta: "Antigravity "
    }});
    emit({ event: "step_update", step_update: {
      step_type: "agent_response", state: "DONE", text_delta: "reply"
    }});
  }
  emit({ event: "result", result: {
    status: "SUCCESS", response: "Antigravity reply",
    usage: { input_tokens: 20, output_tokens: 4, thinking_tokens: 2, cache_read_tokens: 10 }
  }});
} else if (command === "opencode") {
  console.log(JSON.stringify({ type: "step_start", sessionID: "ses_stub", part: {} }));
  console.log(JSON.stringify({
    type: "text", sessionID: "ses_stub", part: { text: "OpenCode reply" }
  }));
  console.log(JSON.stringify({
    type: "step_finish", sessionID: "ses_stub",
    part: { tokens: { input: 9, output: 2 } }
  }));
} else if (command === "agent") {
  const chatsRoot = process.env.TC_CURSOR_CHATS_ROOT;
  if (chatsRoot) {
    fs.mkdirSync(path.join(chatsRoot, "ws", "ses_cursor"), { recursive: true });
  }
  console.log(JSON.stringify({
    type: "system", subtype: "init", session_id: "ses_cursor"
  }));
  console.log(JSON.stringify({
    type: "assistant",
    timestamp_ms: 1,
    message: { content: [{ type: "text", text: "Cursor " }] }
  }));
  console.log(JSON.stringify({
    type: "assistant",
    model_call_id: "call_1",
    message: { content: [{ type: "text", text: "Cursor reply" }] }
  }));
  console.log(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "Cursor reply" }] }
  }));
  console.log(JSON.stringify({
    type: "result", subtype: "success", result: "Cursor reply"
  }));
} else if (command === "grok") {
  console.log(JSON.stringify({
    type: "system", subtype: "init", session_id: "ses_stub"
  }));
  console.log(JSON.stringify({
    type: "stream_event", session_id: "ses_stub",
    event: { delta: { type: "text_delta", text: "Grok reply" } }
  }));
  console.log(JSON.stringify({
    type: "result", is_error: false, session_id: "ses_stub",
    usage: { input_tokens: 8, output_tokens: 2 }
  }));
} else {
  console.log(JSON.stringify({
    type: "stream_event", event: { delta: { type: "text_delta", text: "Claude reply" } }
  }));
  console.log(JSON.stringify({
    type: "result", is_error: false, usage: { input_tokens: 8, output_tokens: 2 }
  }));
}
