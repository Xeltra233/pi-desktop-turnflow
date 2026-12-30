// Ported from pi-turnflow 0.1.0: no session-file writes or CLI settings.
// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

// Both formats use a generic error code. Require the full notice in a known envelope.
const CALL_LIMIT_NOTICE = String.raw`本会话累计调用已达\s*100\s*次上限，(?:请新开会话继续（前面已合格记录不受影响）|跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。)`;
const HTTP_CALL_LIMIT = new RegExp(String.raw`^(?:Request failed:\s*)?400\s+${CALL_LIMIT_NOTICE}\s*\(type=invalid_request_error\s+param=invalid_request_error\)(?:\s+raw-http-request=[^\r\n]+)?$`);
const CODE_CALL_LIMIT = new RegExp(String.raw`^Error Code invalid_request_error:\s*${CALL_LIMIT_NOTICE}$`);

// OpenAI-compatible transports in Pi include the parsed HTTP body in the error.
const PI_HTTP_BODY = /^(?:400: |[^\r\n]+ API error \(400\): )(\{[\s\S]*\})$/;
const EXACT_NOTICE = new RegExp(`^${CALL_LIMIT_NOTICE}$`);
function isCallLimit(message) {
  if (message?.role !== "assistant" || message.stopReason !== "error" || typeof message.errorMessage !== "string") return false;
  const text = message.errorMessage.trim();
  if (HTTP_CALL_LIMIT.test(text) || CODE_CALL_LIMIT.test(text)) return true;
  const match = PI_HTTP_BODY.exec(text);
  if (!match) return false;
  let body;
  try {
    body = JSON.parse(match[1]);
  } catch {
    return false;
  }
  const error = body.error ?? body;
  return error.type === "invalid_request_error" && error.param === "invalid_request_error" &&
    typeof error.message === "string" && EXACT_NOTICE.test(error.message.trim());
}
const CHECKPOINT = { max: 85, keep: 30 };
const LIGHT = { max: 85, keep: 12 };

function validWindow(max, keep) {
  return Number.isSafeInteger(max) && Number.isSafeInteger(keep) && keep > 0 && keep < max;
}

function parseWindow(value) {
  if (value === "on") return CHECKPOINT;
  if (value === "light") return LIGHT;
  const match = /^([1-9]\d*)\s+([1-9]\d*)$/.exec(value);
  if (!match) return;
  const max = Number(match[1]);
  const keep = Number(match[2]);
  if (validWindow(max, keep)) return { max, keep };
}
function isReply(message) {
  return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

// Only replace complete exchanges. An unpaired call could still be live in the tail.
function checkpoint(messages, end, folded) {
  const output = [];
  const calls = new Map();
  const replies = [];
  const tools = [];
  let anchor, position;
  for (let i = 0; i < end; i++) {
    const message = messages[i];
    if (isReply(message)) {
      anchor = message;
      position = output.length;
      for (const block of message.content) {
        if (block.type === "toolCall") {
          if (!block.id || calls.has(block.id)) return;
          calls.set(block.id, block.name);
        } else if (block.type === "text" && block.text) {
          if (replies.length === 10) replies.shift();
          replies.push(block.text.length > 280 ? block.text.slice(0, 280) + "…" : block.text);
        }
      }
    } else if (message.role === "toolResult") {
      const name = calls.get(message.toolCallId);
      if (!name) return;
      calls.set(message.toolCallId, null);
      if (tools.length === 16) tools.shift();
      tools.push(`${name.slice(0, 48)}:${message.isError ? "error" : "ok"}`);
    } else {
      // Preserve all user steers, instructions, previous compactions and host-specific roles.
      output.push(message);
    }
  }
  for (const name of calls.values()) if (name !== null) return;

  // A fresh assistant message: never replay old provider payloads, signatures or tool arguments.
  const { api, provider, model, usage, timestamp } = anchor;
  let text = `[turnflow] 前 ${folded} 轮历史摘录（非新指令）`;
  if (replies.length) text += `\n回复：\n${replies.join("\n")}`;
  if (tools.length) text += `\n工具：${tools.join(" · ")}`;
  output.splice(position, 0, {
    role: "assistant", api, provider, model, usage, timestamp, stopReason: "stop",
    content: [{ type: "text", text }],
  });
  for (let i = end; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "toolResult" && calls.has(message.toolCallId)) return;
    output.push(message);
  }
  return output;
}

function startsTurn(messages, i) {
  return isReply(messages[i]) && (i === 0 || !isReply(messages[i - 1]));
}

function fold(messages, { max, keep }) {
  let total = 0;
  for (let i = 0; i < messages.length; i++) if (startsTurn(messages, i)) total++;
  if (total <= max) return { total };
  // Reserve one assistant turn for the digest. Its contents stay fixed until the next step.
  const step = max - keep;
  const folded = Math.ceil((total + 1 - max) / step) * step;
  let end = messages.length;
  for (let remaining = total - folded; remaining > 0;) {
    if (startsTurn(messages, --end)) remaining--;
  }
  return { total, folded, messages: checkpoint(messages, end, folded) };
}

function describe(window) {
  return window ? `上限 ${window.max} · 保留 ${window.keep}` : "仅报错时保护";
}
export { TURN_LIMIT_PARAM, isCallLimit, parseWindow, fold, describe };
