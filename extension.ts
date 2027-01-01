import { describe, fold, parseWindow, isCallLimit, TURN_LIMIT_PARAM } from './folding.mjs';
import { createRescue } from './rescue.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only the desktop plugin can carry worker routes to the replacement session.
// Installed packages live at plugins/installed/<id>, beside plugins/data/<id>.
async function requestContinue(ctx) {
  if (!ctx.isIdle() || ctx.hasPendingMessages()) return ctx.ui.notify('请等待当前任务和排队消息结束。','warning');
  const id=ctx.sessionManager.getSessionId();
  const root=dirname(fileURLToPath(import.meta.url));
  const fallback=()=>ctx.ui.notify('请在命令面板选择「Turnflow · 新建会话并引用当前会话继续」。','info');
  if (typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || basename(dirname(root))!=='installed' ||
      basename(root)!=='local.pi-desktop-turnflow') return fallback();
  const dir=join(dirname(dirname(root)),'data',basename(root));
  const request=join(dir,`continue.${Date.now()}.${id}.${randomUUID()}`);
  try { mkdirSync(request,{mode:0o700}); }
  catch { return fallback(); }
  // Claim and timeout both use rmdir: only one can win, including on unload.
  for (const ms of [40,100,250,500]) {
    await new Promise(resolve=>setTimeout(resolve,ms));
    if (!existsSync(request)) return;
  }
  try { rmdirSync(request); }
  catch (err) {
    if (err.code==='ENOENT') return;
    return ctx.ui.notify('续接状态未确认，请先查看 Turnflow 交接记录。','warning');
  }
  return fallback();
}

export default function turnflow(pi) {
  const windows = new Map();
  const recent = new Map();
  const rescue = createRescue(pi, {
    async resize(bytes, mime) {
      const { resizeImage } = await import('@earendil-works/pi-coding-agent');
      return resizeImage(bytes, mime, { maxWidth: 1024, maxHeight: 1024, maxBytes: 512 * 1024, jpegQuality: 72 });
    },
    send: content => pi.sendMessage({ customType: 'turnflow:rescue', display: false, content }, { triggerTurn: true }),
    fresh: ctx => ctx.ui.notify('请在命令面板选择「Turnflow · 轻量救援到新会话」，保留任务去向。', 'info'),
  });
  pi.on('session_start', rescue.reset);
  pi.on('session_tree', rescue.reset);
  pi.on('session_shutdown', rescue.reset);
  pi.registerCommand('turnflow', {
    description:'折叠历史：on | light | 上限 保留 | off | status | new | continue · rescue 处理超大请求',
    async handler(args,ctx) {
      const provider = ctx.model?.provider;
      const arg = args.trim();
      if (/^rescue(?:\s|$)/.test(arg)) return rescue.command(arg.slice(6).trim(), ctx);
      if (!provider) return ctx.ui.notify('请先选择模型。','warning');
      if (arg === 'new') {
        if (!ctx.isIdle()) return ctx.ui.notify('请等待当前会话空闲。','warning');
        const {cancelled} = await ctx.newSession();
        return ctx.ui.notify(cancelled?'未能创建会话。':'已请求新建空白会话，未转移原会话历史。',cancelled?'error':'info');
      }
      if (arg === 'continue') return requestContinue(ctx);
      if (arg && arg !== 'status') {
        if (arg === 'off') windows.delete(provider);
        else {
          const rule = parseWindow(arg);
          if (!rule) return ctx.ui.notify('使用 on、light、off 或两个正整数：上限大于保留轮数。','warning');
          windows.set(provider,rule);
        }
        recent.delete(provider);
      }
      ctx.ui.notify(`${provider} · ${describe(windows.get(provider))}${recent.has(provider)?' · '+recent.get(provider):''}`,'info');
    }
  });
  pi.on('context',({messages},ctx) => {
    const provider = ctx.model?.provider;
    const rule = windows.get(provider);
    const input = rescue.context(messages, ctx.sessionManager);
    const restored = input === messages ? undefined : {messages:input};
    if (!rule) return restored;
    const result = fold(input,rule);
    if (result.folded && !result.messages) {
      if (recent.get(provider) !== '跳过折叠') ctx.ui.notify('工具调用和结果无法配对，保留原历史。','warning');
      recent.set(provider,'跳过折叠');
      return restored;
    }
    recent.set(provider,`${result.total} → ${result.total-(result.folded || 0)+(result.folded?1:0)} 轮`);
    return result.messages ? {messages:result.messages} : restored;
  });
  pi.on('session_compact', () => { recent.clear(); rescue.reset(); });
  pi.on('message_end', ({message},ctx) => rescue.message(message,ctx));
  pi.on('turn_end',({message}) => {
    if (message?.role==='assistant' && message.stopReason==='error' &&
        (isCallLimit(message) || TURN_LIMIT_PARAM.test(message.errorMessage || ''))) {
      // No follow-up or compaction request on a hard provider limit.
      limited=true;
    } else limited=false;
  });
  let limited=false;
  pi.on('agent_settled',(event,ctx) => {
    if (!limited) return rescue.settle(event,ctx);
    if (limited) ctx.ui.notify('已触顶，请查看 Turnflow 交接状态，勿向原会话重发。','warning');
    limited=false;
  });
}
