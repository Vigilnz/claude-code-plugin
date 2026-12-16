/**
 * File: assistant-messages.js
 * Purpose: Finds the assistant text Claude Code wrote since the hook last looked — the "let me check X"
 *          narration between tool calls as well as the final reply — by reading the session transcript from a
 *          saved position. Hooks run as short-lived processes, so the position and the ids already sent are
 *          kept in a small per-session state file in the OS temp folder.
 * Author: Monesh Abinav
 * Date: 2026-12-10
 *
 * Transcript shape relied on: one JSON object per line; every content block of an assistant message is its
 * own line ({ type: "assistant", uuid, timestamp, isSidechain, message: { content: [{ type: "text", text }] } }),
 * and a message's text line is written before the tool_use line that follows it.
 */

'use strict';

const fs = typeof require === 'function' ? require('fs') : process.getBuiltinModule('fs');
const os = typeof require === 'function' ? require('os') : process.getBuiltinModule('os');
const path = typeof require === 'function' ? require('path') : process.getBuiltinModule('path');

const MAX_TEXT_CHARS = 8000;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_SENT_IDS = 500;
const STATE_DIR_NAME = 'vigilnz-runtimeguard';

function statePathFor(sessionId) {
  const safeId = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(os.tmpdir(), STATE_DIR_NAME, `${safeId}.json`);
}

function readState(sessionId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePathFor(sessionId), 'utf8'));
    return typeof parsed.offset === 'number' ? { offset: parsed.offset, sent: parsed.sent || [] } : null;
  } catch {
    return null;
  }
}

function writeState(sessionId, state) {
  try {
    const file = statePathFor(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ offset: state.offset, sent: state.sent.slice(-MAX_SENT_IDS) }));
  } catch (error) {
    process.stderr.write(`vigilnz-hook: could not save position: ${error.message}\n`);
  }
}

function fileSize(transcriptPath) {
  try {
    return fs.statSync(transcriptPath).size;
  } catch {
    return null;
  }
}

/**
 * Remembers "everything up to now is already accounted for" — used at session start and on each prompt.
 * A transcript that does not exist yet (a brand-new session) starts at position 0.
 */
function markCursorAtEnd(sessionId, transcriptPath) {
  if (!transcriptPath) return;
  writeState(sessionId, { offset: fileSize(transcriptPath) ?? 0, sent: [] });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n');
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function messageFromEntry(entry) {
  if (!entry || entry.type !== 'assistant' || entry.isSidechain || !entry.uuid) return null;
  const text = textOf(entry.message && entry.message.content).trim();
  if (!text) return null;
  return { uuid: entry.uuid, text: text.slice(0, MAX_TEXT_CHARS), timestamp: entry.timestamp };
}

/** Reads the complete lines between `offset` and the end of the file; returns the new offset too. */
function readNewLines(transcriptPath, offset) {
  const size = fileSize(transcriptPath);
  if (size === null || size <= offset) return { lines: [], nextOffset: Math.min(offset, size === null ? offset : size) };
  const start = Math.max(offset, size - MAX_READ_BYTES);
  const buffer = Buffer.alloc(size - start);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline === -1) return { lines: [], nextOffset: offset };
  const lines = buffer.subarray(0, lastNewline).toString('utf8').split('\n').filter(Boolean);
  if (start > offset) lines.shift();
  return { lines, nextOffset: start + lastNewline + 1 };
}

/**
 * Assistant messages written since the saved position, oldest first, minus any already sent.
 * Returns `null` when no position is saved yet (the caller then has nothing to compare against).
 */
function collectNewAssistantMessages(sessionId, transcriptPath) {
  const state = transcriptPath ? readState(sessionId) : null;
  if (!state) return null;
  const { lines, nextOffset } = readNewLines(transcriptPath, state.offset);
  const alreadySent = new Set(state.sent);
  const messages = lines.map((line) => messageFromEntry(parseLine(line))).filter((m) => m && !alreadySent.has(m.uuid));
  return { messages, nextOffset, state };
}

/** Saves progress: the sent ids always, and the new position only once nothing is left unsent. */
function commitProgress(sessionId, collected, sentIds, isComplete) {
  writeState(sessionId, {
    offset: isComplete ? collected.nextOffset : collected.state.offset,
    sent: collected.state.sent.concat(sentIds),
  });
}

module.exports = { markCursorAtEnd, collectNewAssistantMessages, commitProgress };
