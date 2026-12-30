import { describe, fold, parseWindow, isCallLimit, TURN_LIMIT_PARAM } from './folding.mjs';

export default function turnflow(pi) {
  const windows = new Map();
  const recent = new Map();
  pi.registerCommand('turnflow', {
    description:'折叠当前供应商历史：on | light | 上限 保留 | off | status | new | continue',
    async handler(args,ctx) {
      const provider = ctx.model?.provider;
      if (!provider) return ctx.ui.notify('请先选择模型。','warning');
      const arg = args.trim();
      if (arg === 'new') {
        if (!ctx.isIdle()) return ctx.ui.notify('请等待当前会话空闲。','warning');
        const {cancelled} = await ctx.newSession();
        return ctx.ui.notify(cancelled?'未能创建会话。':'已请求新建空白会话，未转移原会话历史。',cancelled?'error':'info');
      }
      if (arg === 'continue') return ctx.ui.notify('请在命令面板选择「Turnflow · 新建会话并引用当前会话继续」。','info');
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
    if (!rule) return;
    const result = fold(messages,rule);
    if (result.folded && !result.messages) {
      if (recent.get(provider) !== '跳过折叠') ctx.ui.notify('工具调用和结果无法配对，保留原历史。','warning');
      recent.set(provider,'跳过折叠');
      return;
    }
    recent.set(provider,`${result.total} → ${result.total-(result.folded || 0)+(result.folded?1:0)} 轮`);
    if (result.messages) return {messages:result.messages};
  });
  pi.on('session_compact', () => recent.clear());
  pi.on('turn_end',({message}) => {
    if (message?.role==='assistant' && message.stopReason==='error' &&
        (isCallLimit(message) || TURN_LIMIT_PARAM.test(message.errorMessage || ''))) {
      // No follow-up or compaction request on a hard provider limit.
      limited=true;
    } else limited=false;
  });
  let limited=false;
  pi.on('agent_settled',(_,ctx) => {
    if (limited) ctx.ui.notify('已触顶，请查看 Turnflow 交接状态，勿向原会话重发。','warning');
    limited=false;
  });
}
