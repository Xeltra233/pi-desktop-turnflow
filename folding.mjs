// Ported from pi-turnflow 0.1.0: no session-file writes or CLI settings.
// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

// A generic code isn't enough. Match the session quota and the suggested remedy,
// not the model, numeric limit, exact wording or trailing provider notes.
function isCallLimit(message) {
  if (message?.role !== "assistant" || message.stopReason !== "error" || typeof message.errorMessage !== "string") return false;
  let text = message.errorMessage.trim().replace(/^[✘✖×\s]+/u, "");
  if (TURN_LIMIT_PARAM.test(text)) return false;
  const http = /^(?:(?:Request failed:|HTTP)\s*|[^\r\n]+? API error \()?(\d{3})\b\)?[:：]?\s*/i.exec(text);
  if (http) {
    if (http[1] !== "400") return false;
    text = text.slice(http[0].length);
  }
  if (/^(?:log|日志|引用|example|示例)\s*[:：]|[:：]\s*(?:Request failed:|400\b)/i.test(text)) return false;
  if (text.startsWith("{")) {
    let body;
    try { body = JSON.parse(text); } catch { return false; }
    const error = body.error ?? body;
    if (typeof error.message !== "string" || (error.type && error.type !== "invalid_request_error") ||
        (error.param && error.param !== "invalid_request_error")) return false;
    text = error.message;
  }
  const code = /\bError\s+Code\s+([\w-]+)/i.exec(text);
  if (code && code[1].toLowerCase() !== "invalid_request_error") return false;
  const notice = text.split(/\s+raw-http-request=/i, 1)[0].replace(/\s+/g, "");
  if (/请求(?:体|大小|长度)|每(?:秒|分钟|小时)|上下文长度|(?:未|没有)(?:达到?|超出)|(?:无需|不必|不要|禁止)(?:新开|另开|新建|开启|创建)/.test(notice)) return false;
  return /(?:会话|对话)[^。；]{0,24}(?:调用|请求)[^。；]{0,32}(?:上限|限额|耗尽|用尽|用完|超限)/.test(notice) &&
    /(?:(?:新开|另开|新建|重开)(?:一?个)?新?|(?:开|开启|开始|创建|打开|切换到|换到|换|使用)(?:一?个)?新)(?:会话|对话)/.test(notice);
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
