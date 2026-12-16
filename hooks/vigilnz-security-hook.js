#!/usr/bin/env node
/**
 * File: vigilnz-claude-code-hook.js
 * Purpose: Claude Code hook that reports everything that happens in a session (session start/end,
 *          every user prompt, every assistant reply, every tool call and its result) to Vigilnz's
 *          RuntimeGuard gateway, where each event is classified by sena-engine and recorded on the
 *          session timeline. It also enforces the gateway's allow/deny decision on prompts and
 *          tool calls.
 * Author: Vigilnz
 * Date: 2026-10-12
 * Modified: 2026-12-09 — Monesh Abinav: report the whole session (SessionStart, UserPromptSubmit,
 *           Stop, SessionEnd and tool results with their output), not only tool calls.
 * Modified: 2026-12-09 — Monesh Abinav: report subagents (SubagentStart / SubagentStop) and tag every
 *           event raised inside one with its agent type, so the session view shows who did what.
 *
 * Wire contract (unified-gateway-go/internal/openclaw/handler.go, classify_event.go):
 *   POST {VIGILNZ_GATEWAY_URL}/api/openclaw/event
 *   headers: { "x-plugin-key": <plugin key>, "Content-Type": "application/json" }
 *   body: { hook, session_id, agent_id, payload, timestamp }
 *
 * Claude Code hook event -> gateway hook:
 *   SessionStart     -> session_start
 *   UserPromptSubmit -> llm_input   (payload.llm_body_preview = the prompt, source "user")
 *   PreToolUse       -> before_tool_call
 *   PostToolUse      -> after_tool_call (payload.result_text = the tool output)
 *   Stop             -> llm_output  (payload.llm_body_preview = the assistant's final reply)
 *   SessionEnd       -> session_end
 *   SubagentStart    -> agent_start (payload.agent_type)
 *   SubagentStop     -> agent_end   (payload.agent_type, payload.llm_body_preview = its final message)
 *   The Task / Agent tool call is classified server-side as an agent_spawn.
 *
 * Response: { decision: "allow" | "block" | "pending_approval", reason?, verdict }
 *   PreToolUse       stdout: { hookSpecificOutput: { permissionDecision: allow|deny|ask } }
 *   UserPromptSubmit stdout: { decision: "block", reason } to reject the prompt
 *   PostToolUse      stdout: { decision: "block", reason } to flag the result
 *   other events are observe-only: nothing is written to stdout.
 *
 * Assistant narration: the text Claude writes between tool calls ("let me check X") is read from the session
 * transcript (assistant-messages.js) and reported as it appears, before each tool call and on Stop.
 *
 * Config, in this order (plugin install first, manual install second):
 *   CLAUDE_PLUGIN_OPTION_GATEWAY_URL / VIGILNZ_GATEWAY_URL
 *   CLAUDE_PLUGIN_OPTION_PLUGIN_KEY  / VIGILNZ_CLAUDE_CODE_PLUGIN_KEY
 * Optional:
 *   VIGILNZ_FAIL_OPEN — "false" to block when the gateway is unreachable (default: fail open)
 */

'use strict';

// Works whether the script is loaded as CommonJS (~/.claude/hooks) or as an ES module (a package.json with "type": "module").
const fs = typeof require === 'function' ? require('fs') : process.getBuiltinModule('fs');

const { markCursorAtEnd, collectNewAssistantMessages, commitProgress } = require('./assistant-messages.js');

// sena-engine's Baseten-hosted model can cold-start for tens of seconds; Claude Code's own hook limit is 60s.
const HTTP_TIMEOUT_MS = 55000;
const MAX_TEXT_CHARS = 8000;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const DEFAULT_AGENT_ID = 'claude-code-main';
/** Events at which new assistant text is reported first, and events that restart the transcript position. */
const MESSAGE_FLUSH_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'Stop']);
const CURSOR_RESET_EVENTS = new Set(['SessionStart', 'UserPromptSubmit']);
/** Stop reporting narration once this long has passed, so a slow gateway cannot eat the hook's 60s limit. */
const FLUSH_BUDGET_MS = 30000;

/** Claude Code hook_event_name -> gateway hook. */
const HOOK_NAMES = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'llm_input',
  PreToolUse: 'before_tool_call',
  PostToolUse: 'after_tool_call',
  Stop: 'llm_output',
  SessionEnd: 'session_end',
  SubagentStart: 'agent_start',
  SubagentStop: 'agent_end',
};

/** Events whose gateway decision Claude Code can act on. */
const ENFORCED_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse']);

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function truncate(text) {
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

function stringify(value) {
  if (value === undefined || value === null) return '';
  return truncate(typeof value === 'string' ? value : JSON.stringify(value));
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n');
}

/** The assistant's last text message, read from the tail of the session transcript. */
function lastAssistantText(transcriptPath) {
  if (!transcriptPath) return '';
  try {
    const { size } = fs.statSync(transcriptPath);
    const start = Math.max(0, size - MAX_TRANSCRIPT_BYTES);
    const fd = fs.openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const entry = parseJsonLine(lines[i]);
      const text = entry && entry.type === 'assistant' ? textOf(entry.message && entry.message.content) : '';
      if (text) return truncate(text);
    }
  } catch (error) {
    process.stderr.write(`vigilnz-hook: could not read transcript: ${error.message}\n`);
  }
  return '';
}

function parseJsonLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function buildPayload(hookInput) {
  const base = { cwd: hookInput.cwd, claude_event: hookInput.hook_event_name };
  if (hookInput.agent_type) base.agent_type = hookInput.agent_type;
  switch (hookInput.hook_event_name) {
    case 'UserPromptSubmit':
      return { ...base, source: 'user', prompt: truncate(hookInput.prompt || ''), llm_body_preview: truncate(hookInput.prompt || '') };
    case 'Stop': {
      const reply = lastAssistantText(hookInput.transcript_path);
      return { ...base, source: 'assistant', llm_body_preview: reply };
    }
    case 'PostToolUse':
      return { ...base, tool_name: hookInput.tool_name, args: hookInput.tool_input, result_text: stringify(hookInput.tool_response) };
    case 'PreToolUse':
      return { ...base, tool_name: hookInput.tool_name, args: hookInput.tool_input };
    case 'SessionStart':
      return { ...base, source: hookInput.source, model: hookInput.model };
    case 'SubagentStop':
      return { ...base, llm_body_preview: stringify(hookInput.last_assistant_message) };
    default:
      return { ...base, reason: hookInput.reason };
  }
}

function buildEventBody(hookInput) {
  return {
    hook: HOOK_NAMES[hookInput.hook_event_name],
    session_id: hookInput.session_id,
    agent_id: hookInput.agent_id || DEFAULT_AGENT_ID,
    payload: buildPayload(hookInput),
    timestamp: new Date().toISOString(),
  };
}

async function callGateway(gatewayUrl, pluginKey, eventBody) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(`${gatewayUrl}/api/openclaw/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-plugin-key': pluginKey },
      body: JSON.stringify(eventBody),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Gateway responded ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function toolDecisionOutput(eventName, decision) {
  if (eventName === 'PreToolUse') {
    const permissionByDecision = { block: 'deny', pending_approval: 'ask' };
    const permission = permissionByDecision[decision.decision] || 'allow';
    const output = { hookEventName: 'PreToolUse', permissionDecision: permission };
    if (permission !== 'allow') {
      output.permissionDecisionReason = decision.reason || 'Flagged by Vigilnz RuntimeGuard';
    }
    return { hookSpecificOutput: output };
  }
  if (decision.decision === 'block') {
    return { decision: 'block', reason: decision.reason || 'Blocked by Vigilnz RuntimeGuard' };
  }
  return {};
}

function writeOutput(hookInput, decision) {
  const eventName = hookInput.hook_event_name;
  if (!ENFORCED_EVENTS.has(eventName)) return;
  process.stdout.write(JSON.stringify(toolDecisionOutput(eventName, decision)));
}

function readConfig() {
  return {
    gatewayUrl: process.env.CLAUDE_PLUGIN_OPTION_GATEWAY_URL || process.env.VIGILNZ_GATEWAY_URL,
    pluginKey: process.env.CLAUDE_PLUGIN_OPTION_PLUGIN_KEY || process.env.VIGILNZ_CLAUDE_CODE_PLUGIN_KEY,
    failOpen: process.env.VIGILNZ_FAIL_OPEN !== 'false',
  };
}

function isMainAgent(hookInput) {
  return !hookInput.agent_type && !hookInput.agent_id;
}

function assistantMessageBody(hookInput, message) {
  return {
    hook: HOOK_NAMES.Stop,
    session_id: hookInput.session_id,
    agent_id: DEFAULT_AGENT_ID,
    payload: { cwd: hookInput.cwd, claude_event: 'AssistantMessage', source: 'assistant', llm_body_preview: message.text },
    timestamp: message.timestamp || new Date().toISOString(),
  };
}

/**
 * Sends the assistant text written since the last hook, oldest first. Returns false when no transcript
 * position is saved for the session (nothing to compare against); otherwise true. A failed send is
 * rethrown after progress is saved, so the same message is retried at the next hook, never duplicated.
 */
async function reportAssistantMessages(hookInput, config) {
  const collected = collectNewAssistantMessages(hookInput.session_id, hookInput.transcript_path);
  if (!collected) return false;
  const sentIds = [];
  const deadline = Date.now() + FLUSH_BUDGET_MS;
  let isComplete = true;
  let failure = null;
  for (const message of collected.messages) {
    if (Date.now() > deadline) {
      isComplete = false;
      break;
    }
    try {
      await callGateway(config.gatewayUrl, config.pluginKey, assistantMessageBody(hookInput, message));
      sentIds.push(message.uuid);
    } catch (error) {
      isComplete = false;
      failure = error;
      break;
    }
  }
  commitProgress(hookInput.session_id, collected, sentIds, isComplete);
  if (failure) throw failure;
  return true;
}

async function main() {
  const hookInput = JSON.parse(await readStdin());
  const eventName = hookInput.hook_event_name;
  if (!HOOK_NAMES[eventName]) process.exit(0);
  if (CURSOR_RESET_EVENTS.has(eventName)) markCursorAtEnd(hookInput.session_id, hookInput.transcript_path);

  const config = readConfig();
  if (!config.gatewayUrl || !config.pluginKey) {
    process.stderr.write('vigilnz-hook: gateway URL / plugin key not set (plugin userConfig or VIGILNZ_GATEWAY_URL / VIGILNZ_CLAUDE_CODE_PLUGIN_KEY)\n');
    process.exit(config.failOpen ? 0 : 2);
  }

  try {
    const hasTranscriptPosition =
      MESSAGE_FLUSH_EVENTS.has(eventName) && isMainAgent(hookInput) && (await reportAssistantMessages(hookInput, config));
    // The final reply is among the messages just reported, so the Stop event itself has nothing left to add.
    if (eventName === 'Stop' && hasTranscriptPosition) process.exit(0);

    const eventBody = buildEventBody(hookInput);
    if (eventName === 'Stop' && !eventBody.payload.llm_body_preview) process.exit(0);
    const decision = await callGateway(config.gatewayUrl, config.pluginKey, eventBody);
    writeOutput(hookInput, decision);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`vigilnz-hook: gateway call failed: ${error.message}\n`);
    process.exit(config.failOpen ? 0 : 2);
  }
}

main();
