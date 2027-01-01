const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const manifest=require('./manifest.json');
const limit={role:'assistant',status:'error',turnId:'sourceTurn',error:{message:'400 (type=invalid_request_error param=session_turn_limit_exceeded)'}};
const ended=(sessionId,turnId,reason='completed')=>({sessionId,turnId,reason});
async function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'turnflow-'));
  const dir=path.join(root,'data',manifest.id);
  fs.mkdirSync(dir,{recursive:true});
  const s={auto:true,active:'A',calls:[],notes:[],ready:false,events:{},commands:{},sessions:{},next:0};
  const session=id=>({id,mode:'agent',source:'desktop',projectPath:'/project',providerId:'p',modelId:'m',thinkingLevel:'high',permissionMode:'ask',messages:[]});
  s.sessions.A=session('A');s.sessions.B=session('B');
  global.pi={plugin:{getDataPath:async()=>dir,getSettings:async()=>({autoHandoff:s.auto}),getManifest:()=>manifest},
    models:{list:async()=>[{key:'p/m',availableForSubagents:true,thinkingLevels:['high']}]},
    session:{getActive:async()=>({sessionId:s.active,projectPath:'/project',activeTurn:null})},
    events:{on:(name,f)=>s.events[name]=f,off:name=>delete s.events[name]},
    ui:{showToast:async text=>s.notes.push(text)},commands:{register:async c=>s.commands[c.id]=c.run,unregister:async id=>delete s.commands[id]},
    agent:{registerTool:async tool=>s.run=tool.execute,unregisterTool:async()=>delete s.run},
    desktop:{invoke:async({operation,args:[a]})=>{
      s.calls.push([operation,a]);
      switch(operation){
        case 'session/get':return {session:s.sessions[a.id]};
        case 'agent/getStatus':return {status:{sessionId:a,isRunning:s.busy===a,pendingToolConfirmations:0}};
        case 'session/create':{
          const id='N'+(++s.next);
          return {session:s.sessions[id]={...session(id),permissionMode:'inherit',messageCount:0}};
        }
        case 'agent/prompt':if(s.fail)throw Error('admission unknown');return {accepted:true,turnId:'admit'+s.calls.length};
        case 'session/collaboration/spawn':case 'session/collaboration/send':return {sessionId:a.sessionId||'B',messageId:'D',status:'queued'};
        case 'session/collaboration/result':{
          if (s.lag && --s.lag===0) s.ready=true;
          return {ready:s.ready,message:{id:'D',targetSessionId:'B',turnId:'work',status:s.ready?'completed':'running',result:s.ready?'report from B':undefined}};
        }
        case 'session/collaboration/status':return {sessionId:a.sessionId,status:'idle'};
        default:throw Error(operation);
      }
    }}};
  s.load=async()=>{delete require.cache[require.resolve('./main.js')];s.mod=require('./main.js');await s.mod.onLoad()};
  s.root=root;
  await s.load();t.after(async()=>{await s.mod.onUnload();delete global.pi;fs.rmSync(root,{recursive:true,force:true})});
  s.tool=(sessionId,action,args={})=>s.run({action,...args},{sessionId,mode:'agent',turnId:'dispatch',modelKey:'p/m',thinkingLevel:'high'});
  s.fire=event=>s.events['session:turnEnded'](event);
  s.hard=async()=>{s.sessions.A.messages=[limit];await s.fire(ended('A','sourceTurn','error'))};
  s.ops=name=>s.calls.filter(([op])=>op===name).map(([,a])=>a);
  s.prompts=()=>s.ops('agent/prompt').map(p=>p.sessionId);
  return s;
}
test('light rescue leaves an empty or busy source writable without submitting',async t=>{
  const s=await setup(t);
  await s.commands['piwork.rescue']();
  s.sessions.A.messages=[{role:'user',content:'task'}];
  s.busy='A';await s.commands['piwork.rescue']();
  assert.equal(s.next,0);assert.deepEqual(s.prompts(),[]);
});
test('light rescue is local, bounded and carries neither attachments nor raw errors',async t=>{
  const s=await setup(t);
  s.sessions.A.messages=[{role:'user',content:[{type:'text',text:'original goal'},{type:'image',data:'BINARY'}]},
    {role:'assistant',status:'complete',content:'progress '+ '中'.repeat(50000)},
    {role:'user',content:'latest correction'}, {...limit,error:{message:'413 private body'}}];
  await s.commands['piwork.rescue']();
  await s.commands['piwork.rescue']();
  assert.deepEqual(s.prompts(),['N1']);
  const [p]=s.ops('agent/prompt');
  assert.equal(p.permissionMode,'ask');
  assert.ok(Buffer.byteLength(p.content)<26000);
  assert.match(p.content,/original goal.*progress.*latest correction/s);
  assert.doesNotMatch(p.content,/BINARY|private body/);
});
const persistentCap='本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。';
const codedCap='Error Code invalid_request_error: '+persistentCap;
for(const message of [codedCap, '400: '+JSON.stringify({error:{type:'invalid_request_error',param:'invalid_request_error',message:persistentCap}}),
  '✘ '+codedCap.replace(': ',': GPT '),codedCap+' extra',codedCap.replace('100','101'),
  '当前对话请求次数已达上限，请另开一个新对话',
  'Error Code invalid_request_error: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）']) {
  test('cumulative cap hands off once: '+message,async t=>{
    const s=await setup(t);
    s.sessions.A.messages=[{...limit,error:{message}}];
    await s.fire(ended('A','sourceTurn','error'));
    await s.fire(ended('A','sourceTurn','error'));
    assert.equal(s.next,1);assert.deepEqual(s.prompts(),['N1']);
  });
}
test('incomplete, quoted and unrelated cumulative errors leave the source active',async t=>{
  const s=await setup(t);
  for(const message of ['log: '+codedCap,'400 账户累计调用已达上限，请新开会话','当前会话上下文过长，请新开会话',
    '当前会话请求体已达上限，请新开会话','本会话每分钟请求次数已达上限，请稍后重试或新开会话',
    codedCap.replace('请新开会话继续','请稍后重试'),codedCap.replace('invalid_request_error','server_error')]) {
    s.sessions.A.messages=[{...limit,error:{message}}];
    await s.fire(ended('A','sourceTurn','error'));
  }
  assert.equal(s.next,0);assert.deepEqual(s.prompts(),[]);
});
test('late completion goes only to the successor even after reload, exactly once',async t=>{
  const s=await setup(t);
  await s.tool('A','spawn',{task:'check',notifyOnCompletion:true});
  assert.equal(s.ops('session/collaboration/spawn')[0].notifyOnCompletion,false);
  await Promise.all([s.hard(),s.hard()]);
  assert.equal(s.next,1);assert.deepEqual(s.prompts(),['N1']);
  const prompt=s.ops('agent/prompt')[0].content;
  s.sessions.N1.messages=[{role:'assistant',status:'complete',turnId:'admit'+s.calls.length}];
  await s.fire(ended('N1',s.sessions.N1.messages[0].turnId));
  assert.match(prompt,/pi-desktop:\/\/session\/A/);assert.match(prompt,/B.*D/);
  await s.mod.onUnload();await s.load();s.ready=true;s.active='unrelated';
  await s.fire(ended('B','work'));await s.fire(ended('B','work'));
  assert.deepEqual(s.prompts(),['N1','N1']);
  assert.deepEqual(s.ops('agent/prompt').map(a=>a.permissionMode),['ask','ask']);
  assert.doesNotMatch(s.ops('agent/prompt')[1].content,/report from B/);
  const box=await s.tool('N1','inbox');assert.match(JSON.stringify(box),/report from B/);
  assert.ok(s.ops('session/collaboration/result').every(a=>a.sessionId==='B'&&a.messageId==='D'));
  await assert.rejects(s.tool('N1','send',{sessionId:'A',task:'again'}),/只读/);
  await assert.rejects(s.tool('A','spawn',{task:'again'}),/只读/);
  assert.equal(s.ops('session/collaboration/send').length,0);
  await s.tool('N1','status',{sessionId:'A'});
});
test('completion before transfer is picked up without pinging the source',async t=>{
  const s=await setup(t);await s.tool('A','send',{sessionId:'B',task:'work'});
  assert.equal(s.ops('session/collaboration/send')[0].notifyOnCompletion,false);
  s.ready=true;await s.fire(ended('B','work'));assert.deepEqual(s.prompts(),[]);
  await s.hard();assert.deepEqual(s.prompts(),['N1']);
  assert.match(JSON.stringify(await s.tool('N1','inbox')),/report from B/);
});
test('opt out, stale turn, tool or user text, abort, ordinary error, missing local authority',async t=>{
  const s=await setup(t);s.auto=false;await s.hard();s.auto=true;
  for(const changes of [{turnId:'other'},{role:'user'},{parentToolCallId:'nested'},{error:{message:'429 rate limit'}},{status:'complete'}]){
    s.sessions.A.messages=[{...limit,...changes}];await s.fire(ended('A','sourceTurn','error'));
  }
  s.sessions.A.messages=[limit];await s.fire(ended('A','sourceTurn','aborted'));
  s.sessions.A.source='pi-native';await s.hard();assert.equal(s.next,0);
});
test('admission failure cannot duplicate or send back, even when manually retried',async t=>{
  const s=await setup(t);s.fail=true;await s.hard();await s.hard();await s.commands['piwork.handoff']();
  assert.equal(s.next,1);assert.deepEqual(s.prompts(),['N1']);assert.match(s.notes.join(' '),/未确认/);
  await s.commands['piwork.route']();assert.match(s.notes.at(-1),/session\/A.*session\/N1/s);
});
test('another hard limit fences a successor even if the worker finishes first',async t=>{
  const s=await setup(t);await s.tool('A','spawn',{task:'check'});await s.hard();
  s.sessions.N1.messages=[limit];s.ready=true;await s.fire(ended('B','work'));
  await s.fire(ended('N1','sourceTurn','error'));assert.deepEqual(s.prompts(),['N1']);
  await assert.rejects(s.tool('B','send',{sessionId:'N1',task:'late'}),/只读/);
  s.active='N1';await s.commands['piwork.handoff']();await s.commands['piwork.handoff']();
  assert.deepEqual(s.prompts(),['N1','N2']);
  assert.match(s.ops('agent/prompt').at(-1).content,/session\/N1/);
});
test('host settlement lag and busy successor defer a single notice until idle',async t=>{
  const s=await setup(t);await s.tool('A','spawn',{task:'work'});await s.hard();
  const turnId='admit'+s.calls.length;
  s.busy='N1';s.lag=2;await s.fire(ended('B','work'));
  assert.deepEqual(s.prompts(),['N1']);
  s.sessions.N1.messages=[{role:'assistant',status:'complete',turnId}];s.busy=null;
  await s.fire(ended('N1',turnId));await s.fire(ended('N1',turnId));
  assert.deepEqual(s.prompts(),['N1','N1']);
});
test('slash continue routes only the selected idle session, even without an error or automation',async t=>{
  const s=await setup(t);s.auto=false;
  s.sessions.A.messages=[{role:'assistant',status:'complete',content:'finished'}];
  const installed=path.join(s.root,'installed',manifest.id);
  fs.mkdirSync(installed,{recursive:true});
  for(const f of ['extension.ts','folding.mjs','rescue.mjs']) fs.copyFileSync(path.join(__dirname,f),path.join(installed,f));
  const {default:extension}=await import(require('node:url').pathToFileURL(path.join(installed,'extension.ts')));
  let run;
  extension({on(){},registerCommand(name,cmd){if(name==='turnflow')run=cmd.handler;}});
  const ctx={isIdle:()=>true,hasPendingMessages:()=>false,model:{provider:'p'},sessionManager:{getSessionId:()=>'A'},
    ui:{notify:msg=>assert.fail(msg)}};
  s.active='B';await run('continue',ctx);await s.commands['piwork.route']();
  s.active='A';s.busy='A';await run('continue',ctx);await s.commands['piwork.route']();
  assert.equal(s.next,0);s.busy=null;
  await run('continue',ctx);await s.commands['piwork.route']();
  assert.deepEqual(s.prompts(),['N1']);
  assert.match(s.ops('agent/prompt')[0].content,/session\/A/);
  assert.equal(s.ops('agent/prompt')[0].permissionMode,'ask');
  assert.deepEqual(fs.readdirSync(path.join(s.root,'data',manifest.id)),['turnflow.json']);
});
test('manual handoff is explicit, not inferred from an unrelated new session',async t=>{
  const s=await setup(t);s.auto=false;await s.hard();s.active='B';
  await s.fire(ended('B','another'));assert.equal(s.next,0);
  s.active='A';await s.commands['piwork.handoff']();
  assert.deepEqual(s.prompts(),['N1']);assert.match(s.notes.at(-1),/续接已提交/);
});
