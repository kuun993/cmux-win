import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {handle} from './handlers.ts';
import {Team} from './team.ts';
import {parseReply, runner, targets, type Execute, type Target} from './team-runner.ts';

const service = {port:12345, dataDir:process.cwd(), call:async () => { throw new Error('Unexpected IPC'); }};
const local = {key:'codex',directory:process.cwd(),role:'local'};
const kimi = {...local,key:'kimi',role:'review'};
const remote = {key:'remote:api',directory:'/work',role:'lead',binding:[]};
const available:Target[] = [
  {...local,agent:'codex',name:'Codex'}, {...kimi,agent:'kimi',name:'Kimi Code'},
  {...remote,agent:'codex',name:'Remote Codex',remote:{profile_id:'api',binding:[]}},
];
const start = {op:'start',goal:'private lead context',lead:remote,workers:[local,kimi],confirm:false,allowKimiAuto:true};
const plan = {session:'lead-1',text:JSON.stringify({assignments:[
  {worker:'W2',task:'verify'}, {worker:'W1',task:'inspect'},
]})};
function team(run:Execute) {return new Team(service,run,async () => available);}
function finish(summary:string, status='done') {
  return {session:'lead-1',text:JSON.stringify({action:'finish',status,summary})};
}
function assign(worker:string,task:string) {
  return {session:'lead-1',text:JSON.stringify({action:'dispatch',objective:task,assignments:[{worker,task}]})};
}

test('mixed locations require both approvals, run in parallel and resume the same lead', async () => {
  const calls:string[] = [];
  let release!:()=>void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const group = team(async (target,prompt,_,session) => {
    calls.push(target.key);
    if (target.remote) {
      if (!session) return plan;
      assert.equal(session,plan.session);
      assert.match(prompt,/redacted/);
      assert.doesNotMatch(prompt,/private report/);
      return finish('summary');
    }
    assert.doesNotMatch(prompt,/private lead context/);
    assert.equal(prompt.split('\n').at(-1),target.key==='kimi'?'verify':'edited');
    await gate;
    return {text:'private report'};
  });
  const run = (await group.handle(start)).run!;
  await tick();
  assert.equal(run.phase,'dispatch');
  assert.deepEqual(calls,[remote.key]);
  assert.deepEqual(run.workers.map(w=>w.task),['inspect','verify']);
  const approve = {op:'approve',id:run.id,phase:'dispatch',round:1,values:['edited','verify']};
  await group.handle(approve);
  await assert.rejects(group.handle(approve),{status:409});
  assert.deepEqual(calls,[remote.key,'codex','kimi']);
  release();
  await tick();
  assert.equal(run.phase,'review');
  assert.equal(calls.length,3);
  await group.handle({...approve,phase:'review',values:['redacted','OK']});
  await tick();
  assert.equal(run.phase,'done');
  assert.equal(run.summary,'summary');
  assert.equal(calls.length,4);
  await group.handle({op:'clear',id:run.id});
  assert.equal((await group.handle({op:'status'})).run,null);
});

test('cancelling a team prevents late worker replies from advancing the round', async () => {
  let signal:AbortSignal | undefined;
  let release!:()=>void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  let calls=0;
  const group = team(async (_,__,s) => {
    if (++calls===1) return plan;
    signal=s;
    await gate;
    return {text:'late'};
  });
  const run = (await group.handle({...start,lead:local})).run!;
  await tick();
  assert.equal(run.phase,'working');
  await group.handle({op:'cancel',id:run.id});
  assert.ok(signal?.aborted);
  release();
  await tick();
  assert.equal(run.phase,'cancelled');
  assert.ok(run.workers.every(w=>w.state==='cancelled' && !w.result));
  assert.equal(calls,3);
});

test('a malformed plan pauses even in automatic mode and a missing lead ID stops dispatch', async () => {
  for (const session of [undefined,'lead-1']) {
    let calls = 0;
    const group = team(async () => {calls++; return {session,text:'no assignments'};});
    const run = (await group.handle({...start,lead:local})).run!;
    await tick();
    assert.equal(run.phase,session?'dispatch':'failed');
    assert.equal(calls,1);
  }
});

test('automatic teams report failures to the coordinator and never declare all-failed runs successful', async () => {
  for (const failAll of [true,false]) {
    let calls=0;
    const group = team(async (target,prompt,_,session) => {
      if (++calls===1) return plan;
      if (session) {
        assert.match(prompt,/"status":"failed"/);
        return finish('partial report');
      }
      if (failAll || target.key==='kimi') throw new Error('failed');
      return {text:'OK'};
    });
    const run = (await group.handle({...start,lead:local})).run!;
    await tick();
    assert.equal(run.phase,failAll?'failed':'partial');
    assert.equal(calls,4);
  }
});

test('team endpoint refuses cross-origin and non-JSON requests and validates members',async () => {
  const host = '127.0.0.1:'+service.port;
  const headers = {host,origin:'http://'+host,'content-type':'application/json','x-cmux-team':'1'};
  const req = {method:'POST',path:'/api/team',body:start,headers};
  for (const patch of [{method:'GET'},{headers:{...headers,origin:'https://example.org'}},
      {headers:{...headers,'x-cmux-team':''}},{headers:{...headers,'content-type':'text/plain'}}]) {
    assert.equal((await handle({...req,...patch},service)).status,403);
  }
  const group = team(async () => {throw new Error('unexpected');});
  await assert.rejects(group.handle({...start,allowKimiAuto:false}),{status:403});
  for (const patch of [{workers:[]},{workers:Array(5).fill(local)},{goal:'\x1b'},
      {lead:{...remote,directory:'relative'}},{lead:{...local,key:'unknown'}}]) {
    await assert.rejects(group.handle({...start,...patch}));
  }
  assert.equal((await group.handle({op:'status'})).run,null);
});

test('team reply extraction omits tools, reasoning and unsuccessful Codex turns', () => {
  const lines = (...events:object[]) => events.map(e=>JSON.stringify(e)).join('\n');
  const codex = lines({type:'thread.started',thread_id:'id-1'},
    {type:'item.completed',item:{type:'agent_message',text:'answer'}},
    {type:'item.completed',item:{type:'reasoning',text:'hidden'}});
  assert.throws(()=>parseReply(codex,false));
  assert.throws(()=>parseReply(codex+'\n{"type":"turn.failed"}',false));
  assert.deepEqual(parseReply(codex+'\n{"type":"turn.completed"}',false),{session:'id-1',text:'answer'});
  assert.deepEqual(parseReply(lines({role:'assistant',content:'hidden',tool_calls:[{}]},
    {role:'tool',content:'sensitive'}, {role:'assistant',content:'reply'},
    {role:'meta',type:'session.resume_hint',session_id:'session_1'}),true),{session:'session_1',text:'reply'});
});

test('autonomous mixed team follows up selectively and reuses each CLI session after a skipped round', async () => {
  const calls:string[]=[];
  const group=team(async (target,prompt,_,session)=>{
    calls.push(target.key+':'+(session||'new'));
    if (!target.remote) {
      assert.doesNotMatch(prompt,/private lead context/);
      return {session:target.key+'-session',text:'report-'+target.key};
    }
    if (!session) return plan;
    if (calls.length===4) {
      assert.match(prompt,/report-kimi/);
      return assign('W2','check once more');
    }
    if (calls.length===6) {
      assert.doesNotMatch(prompt,/report-codex/);
      return assign('W1','correct the issue');
    }
    return finish('verified');
  });
  const run=(await group.handle({...start,limit:5,allowCrossMachine:true})).run!;
  await tick();
  assert.equal(run.phase,'done');
  assert.equal(run.round,3);
  assert.deepEqual(calls,[
    'remote:api:new','codex:new','kimi:new','remote:api:lead-1','kimi:kimi-session',
    'remote:api:lead-1','codex:codex-session','remote:api:lead-1',
  ]);
  assert.deepEqual(run.history.map(h=>h.assignments.map(a=>a.id)),[['W1','W2'],['W2']]);
  assert.equal(run.workers[1].state,'idle');
  assert.equal(run.summary,'verified');
});

test('the coordinator can reassign after all active workers fail', async () => {
  const group=team(async (target,prompt,_,session)=>{
    if (target.key==='kimi') throw new Error('fixture error');
    if (!target.remote) return {text:'verified'};
    if (!session) return assign('W2','inspect');
    if (prompt.includes('fixture error')) return assign('W1','take over');
    return finish('recovered');
  });
  const run=(await group.handle({...start,allowCrossMachine:true})).run!;
  await tick();
  assert.equal(run.phase,'done');
  assert.equal(run.round,2);
  assert.equal(run.history[0].assignments[0].state,'failed');
  assert.equal(run.workers[0].result,'verified');
});

test('round limit and malformed decisions cannot trigger extra CLI calls', async () => {
  for (const decision of [assign('W1','again'),assign('W0','invalid'),{session:'lead-1',text:'no decision'},
      {session:'lead-1',text:'{"action":"dispatch","assignments":[{"worker":"W1","task":"a"},{"worker":"W1","task":"b"}]}'}]) {
    let calls=0;
    const group=team(async (target,_,__,session)=>{
      calls++;
      if (!target.remote) return {text:'work'};
      return session ? decision : assign('W1','first');
    });
    const run=(await group.handle({...start,limit:decision.text.includes('again')?1:3,allowCrossMachine:true})).run!;
    await tick();
    assert.equal(calls,3);
    assert.equal(run.phase,'partial');
    assert.ok(run.error);
    assert.equal(run.workers[0].result,'work');
  }
  const group=team(async ()=>plan);
  for (const limit of [0,-1,1.2,9,'2',null]) await assert.rejects(group.handle({...start,limit}));
  await assert.rejects(group.handle({...start,allowCrossMachine:true,lead:{...remote,binding:['changed']}}),{status:409});
});

test('a delayed approval from the previous round cannot dispatch a different task',async ()=>{
  let leadCalls=0, jobs=0;
  const group=team(async target=>{
    if (target.remote) return ++leadCalls===1 ? assign('W1','first') : assign('W2','second');
    jobs++;
    return {text:'report'};
  });
  const run=(await group.handle(start)).run!;
  await tick();
  const approve = {op:'approve',id:run.id,phase:'dispatch',round:1,values:['accepted']};
  await group.handle(approve);
  await tick();
  await group.handle({...approve,phase:'review'});
  await tick();
  assert.equal(run.round,2);
  assert.equal(run.phase,'dispatch');
  await assert.rejects(group.handle(approve),{status:409});
  assert.equal(jobs,1);
  assert.equal(run.workers[1].task,'second');
});

test('cancellation during a follow-up decision ignores late instructions', async ()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let calls=0;
  const group=team(async (target,_,__,session)=>{
    calls++;
    if (!target.remote) return {text:'report'};
    if (session) await gate;
    return assign('W1','inspect');
  });
  const run=(await group.handle({...start,allowCrossMachine:true})).run!;
  await tick();
  assert.equal(run.phase,'deciding');
  await group.handle({op:'cancel',id:run.id});
  release();
  await tick();
  assert.equal(run.phase,'cancelled');
  assert.equal(calls,3);
});

test('existing remote Codex and Kimi sessions retain their identity and consent across handoffs', async () => {
  const original:Target = {...available[2],key:'session:remote',
    existing:{id:'lead-1',workspace:'app',title:'Design'}};
  const previous:Target = {...available[1],key:'session:local',
    existing:{id:'session_1',workspace:'app',title:'Verify'}};
  const calls:string[] = [];
  const list = [original,previous,{...previous,key:'session:other-tab'}];
  const group = new Team(service,async (target,prompt,_,session)=>{
    calls.push(target.key+'/'+session);
    if(!target.remote) return {text:'checked',session};
    assert.match(prompt,/Kimi Code/);
    return calls.length===1 ? assign('W1','check') : finish('verified');
  },async()=>list);
  const request = {...start,lead:{...remote,key:original.key},workers:[{...kimi,key:previous.key}]};
  await assert.rejects(group.handle({...request,workers:[{...request.workers[0],source:'claude'}]}),/不可用/);
  await assert.rejects(group.handle({...request,allowKimiAuto:false}),/Kimi/);
  await assert.rejects(group.handle({...request,workers:[...request.workers,{...kimi,key:'session:other-tab'}]}),/重复/);
  await assert.rejects(group.handle({...request,lead:{...request.lead,directory:'/other'}}),/目录/);
  await assert.rejects(group.handle({...request,lead:{...request.lead,binding:['changed']}}),/服务器/);
  previous.existing!.unavailable='busy';
  await assert.rejects(group.handle(request),/不可用/);
  delete previous.existing!.unavailable;
  assert.deepEqual(calls,[]);
  const run = (await group.handle(request)).run!;
  await tick();
  assert.equal(run.phase,'dispatch');
  assert.equal(run.confirm,true);
  const advance = async (value:string) => {
    await group.handle({op:'approve',phase:run.phase,round:run.round,id:run.id,values:[value]});
    await tick();
  };
  await advance('check');
  await advance('checked');
  assert.equal(run.phase,'done');
  assert.deepEqual(calls,['session:remote/lead-1','session:local/session_1','session:remote/lead-1']);
});

test('a team can supply missing tab directories but must still identify the original tabs', async () => {
  const lead = {...available[2],key:'session:remote',directory:'',
    existing:{id:'lead-1',workspace:'app',title:'Design'}};
  const worker = {...available[0],key:'session:local',directory:'',
    existing:{id:'worker-1',workspace:'app',title:'Inspect'}};
  const group = new Team(service,async () => assign('W1','inspect'),async()=>[lead,worker]);
  const request = {...start,lead:{...remote,key:lead.key,sessionDirectory:'',directory:'C:\\Project A'},
    workers:[{...local,key:worker.key,sessionDirectory:''}]};
  for (const directory of ['C:relative','relative','1:/app','/bad\npath','']) {
    await assert.rejects(group.handle({...request,lead:{...request.lead,directory}}));
  }
  await assert.rejects(group.handle({...request,lead:{...request.lead,sessionDirectory:'/changed'}}),{status:409});
  await assert.rejects(group.handle({...request,workers:[{...request.workers[0],directory:'relative'}]}),/本机/);
  const run=(await group.handle(request)).run!;
  assert.equal(run.lead.target.directory,'C:\\Project A');
  assert.equal(run.lead.target.existing?.originalDirectory,'');
  assert.equal(run.workers[0].target.directory,process.cwd());
  assert.equal(run.workers[0].target.existing?.originalDirectory,'');
  assert.equal(lead.directory,'');
  assert.equal(worker.directory,'');
});

test('resuming an existing lead without a matching session ID never dispatches a worker', async () => {
  const existing:Target = {...available[0],key:'session:lead',
    existing:{id:'original',workspace:'app',title:'Review'}};
  for (const session of [undefined,'other']) {
    let calls=0;
    const group = new Team(service, async () => {
      calls++;
      return {...assign('W1','inspect'),session};
    }, async()=>[...available,existing]);
    const run=(await group.handle({...start,lead:{...local,key:existing.key},workers:[local]})).run!;
    await tick();
    assert.equal(run.phase,'failed');
    assert.equal(calls,1);
  }
});

test('the remote CLI resumes the selected thread and refuses a changed or busy tab before launch', async t => {
  const dir=await mkdtemp(join(tmpdir(),'cmux-remote-team-'));
  const old=process.env.CMUX_WIN_CODEX_JS;
  t.after(async()=>{
    if(old===undefined) delete process.env.CMUX_WIN_CODEX_JS;
    else process.env.CMUX_WIN_CODEX_JS=old;
    await rm(dir,{recursive:true,force:true});
  });
  const session='1365dff2-9a4a-4014-8fef-61624a863d0d';
  const script=join(dir,'fixture.cjs');
  await writeFile(script,[
    'const args=process.argv;',
    'if(args[args.indexOf("--remote")+1]!=="ws://127.0.0.1:13579" || process.env.CMUX_WIN_CODEX_ROUTE!=="test-route") process.exit(1);',
    'if(args[args.indexOf("resume")+1]!=="'+session+'") process.exit(2);',
    'if(require("node:fs").readFileSync(0,"utf8")!=="review") process.exit(3);',
    'console.log(JSON.stringify({type:"thread.started",thread_id:"'+session+'"}));',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok"}}));',
    'console.log(JSON.stringify({type:"turn.completed"}));',
  ].join('\n'));
  process.env.CMUX_WIN_CODEX_JS=script;
  const row={terminal:'t1',agent:'remote',profile:'a',session,workspace:'work',title:'chat',
    binding:['example.invalid',443,'example.invalid',true],directory:'/project',busy:false};
  const routes:unknown[]=[];
  const sessions=[row];
  const bridge={...service,call:async(method:string,body?:unknown)=>{
    if(method==='team-profiles') return [{id:'a',name:'dev',remote_host:'example.invalid',remote_port:443,remote_ingress_host:'example.invalid',tls:true}];
    if(method==='team-sessions') return sessions;
    assert.equal(method,'team-route');
    routes.push(body);
    return {lease:'lease',route:'test-route',port:13579};
  }};
  row.directory='';
  const list=await targets(bridge);
  const target=list.find(item=>item.existing)!;
  assert.equal(list.find(item=>item.remote && !item.existing)?.directory,'');
  assert.equal(target.existing!.unavailable,undefined);
  target.existing!.originalDirectory=target.directory;
  target.directory='D:\\Projects\\review';
  const turn=()=>runner(bridge)(target,'review',new AbortController().signal,session);
  assert.deepEqual(await turn(),{session,text:'ok'});
  assert.deepEqual(routes,[{profile_id:'a',binding:row.binding,cwd:'D:\\Projects\\review'},{release:'lease'}]);
  row.directory='/different';
  await assert.rejects(turn(),/停止续接/);
  row.directory='';
  sessions.push({...row,terminal:'t2',busy:true});
  await assert.rejects(turn(),/停止续接/);
  sessions.pop();
  row.busy=true;
  await assert.rejects(turn(),/停止续接/);
  row.busy=false;
  row.session='79712469-a6e7-4869-813c-f74d288228ef';
  await assert.rejects(turn(),/停止续接/);
  assert.equal(routes.length,2);
});

test('task list separates coordinators, approvals, cancellation and clearing by id',async ()=>{
  let leads=0;
  const group=team(async (target,_,signal,session)=>{
    if (target.remote) {
      if (session) return {...finish('summary '+session),session};
      return {...assign('W1','check'),session:'lead-'+(++leads)};
    }
    return {text:'ok'};
  });
  const a=(await group.handle({...start,goal:'A'})).run!;
  const b=(await group.handle({...start,goal:'B'})).run!;
  await tick();
  assert.deepEqual(group.entries().map(row=>row.title),['B','A']);
  assert.deepEqual(group.entries().map(row=>row.kind),['team','team']);
  assert.equal((await group.handle({op:'status',id:a.id})).run!.goal,'A');
  assert.equal((await group.handle({op:'status',id:null})).targets!.length,3);
  await group.handle({op:'cancel',id:a.id});
  await group.handle({op:'clear',id:a.id});
  await assert.rejects(group.handle({op:'status',id:a.id}),{status:404});
  assert.equal(b.phase,'dispatch');
  for (const text of ['verify','ok']) {
    await group.handle({op:'approve',id:b.id,phase:b.phase,round:1,values:[text]});
    await tick();
  }
  assert.equal(b.summary,'summary lead-2');
  assert.equal(group.entries().length,1);
  assert.equal(a.phase,'cancelled');
});

test('two tabs claiming one conversation race atomically, including while a cancelled process drains',async ()=>{
  const existing = {id:'lead-1',workspace:'project',title:'A'};
  const sessions = ['tab-a','tab-b'].map(key=>({...available[0],key,existing}));
  let release!:()=>void;
  const done = new Promise<void>(resolve=>{release=resolve;});
  const group = new Team(service,async (_,__,___,session)=>{await done;return {text:'ok',session};},async()=>sessions);
  const launch = (key:string)=>group.handle({op:'start',solo:true,goal:'go',lead:{...local,key},workers:[]});
  const results=await Promise.allSettled(sessions.map(t=>launch(t.key)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const locked=async ()=>(await group.handle({op:'status',id:null})).targets!.map(t=>t.existing?.unavailable);
  assert.deepEqual(await locked(),['busy','busy']);
  const id=group.entries()[0].id;
  await group.handle({op:'cancel',id});
  await group.handle({op:'clear',id});
  await assert.rejects(launch('tab-a'),{status:409});
  release();
  await tick();
  assert.deepEqual(await locked(),[undefined,undefined]);
  const run=(await launch('tab-b')).run!;
  await tick();
  assert.equal(run.summary,'ok');
});

test('follow-up resumes only the chosen coordinator and rejects duplicate sends', async ()=>{
  const calls:string[]=[];
  const group=team(async (target,prompt,_,session)=>{
    calls.push(target.key);
    if (target.remote) {
      if (!session) return assign('W1','check');
      if (prompt.startsWith('Evaluate')) return finish('approved');
      assert.equal(session,'lead-1');
      assert.match(prompt,/why/);
      return {session,text:'because'};
    }
    return {text:'report'};
  });
  const run=(await group.handle({...start,allowCrossMachine:true})).run!;
  await tick();
  const question={op:'reply',id:run.id,turn:0,question:'why'};
  await group.handle(question);
  await tick();
  await assert.rejects(group.handle(question),{status:409});
  assert.deepEqual(calls,[remote.key,local.key,remote.key,remote.key]);
  assert.deepEqual(run.turns,[{question:'why',answer:'because'}]);
  assert.equal(run.summary,'approved');
});

test('a user can resume the same task after a question with a fresh bounded dispatch to one member', async ()=>{
  const prompts:string[]=[];
  const calls:string[]=[];
  const group=team(async (target,prompt,_,session)=>{
    calls.push(target.key+':'+(session??'new'));
    if (!target.remote) return {session:target.key+'-id',text:'result '+target.key};
    if (!session) return plan;
    if (prompt.startsWith('Answer')) return {session,text:'previous answer'};
    const payload=JSON.parse(prompt.split('\n').at(-1)!);
    if (payload.goal===start.goal) return finish('initial report','partial');
    prompts.push(prompt);
    return payload.completedRounds===0 ? assign('W2','check D:/notes.md') : finish('new report');
  });
  const run=(await group.handle({...start,limit:1,allowCrossMachine:true})).run!;
  await tick();
  assert.equal(run.phase,'partial');
  await group.handle({op:'reply',id:run.id,turn:0,question:'explain'});
  await tick();
  const more={op:'continue',id:run.id,turn:1,round:1,worker:'W2',question:'read D:/notes.md'};
  await assert.rejects(group.handle({...more,worker:'W9'}),/成员/);
  await assert.rejects(group.handle(more),{status:403});
  await assert.rejects(group.handle({...more,allowKimiAuto:true}),{status:403});
  assert.equal(run.turns.length,1);
  const approved={...more,allowCrossMachine:true,allowKimiAuto:true};
  await group.handle(approved);
  await tick();
  await assert.rejects(group.handle(approved),{status:409});
  assert.equal(run.phase,'done');
  assert.equal(run.round,2);
  assert.equal(run.summary,'initial report');
  assert.deepEqual(run.turns.map(turn=>turn.answer),['previous answer','new report']);
  assert.equal(run.history[0].assignments.length,2);
  assert.equal(run.workers[0].state,'idle');
  assert.deepEqual(calls.slice(-3),['remote:api:lead-1','kimi:kimi-id','remote:api:lead-1']);
  const decisions=prompts.map(p=>JSON.parse(p.split('\n').at(-1)!));
  assert.deepEqual(decisions.map(d=>d.remainingRounds),[1,0]);
  assert.deepEqual(decisions[0].reports,[]);
  assert.equal(decisions[0].workers.length,1);
  assert.equal(decisions[0].workers[0].worker,'W2');
  assert.notEqual(decisions[0].workers[0].machine,decisions[0].coordinator.machine);
  assert.equal(decisions[1].goal,more.question);
  assert.equal(decisions[1].reports[0].result,'result kimi');
});

test('unselected workers stay excluded even if the coordinator returns an invalid assignment',async ()=>{
  const calls:string[]=[];
  const group=team(async (target,prompt,_,session)=>{
    calls.push(target.key);
    if (!target.remote) return {text:'ok',session:'local-id'};
    if (!session) return assign('W1','initial');
    if (prompt.startsWith('Evaluate')) return finish('finished');
    return assign('W2','out of scope');
  });
  const run=(await group.handle({...start,allowCrossMachine:true})).run!;
  await tick();
  await group.handle({op:'continue',id:run.id,round:1,turn:0,question:'second',worker:'W1',allowCrossMachine:true});
  await tick();
  assert.equal(run.phase,'dispatch');
  assert.equal(run.workers[0].state,'waiting');
  assert.equal(run.workers[1].state,'idle');
  const approve={op:'approve',id:run.id,phase:'dispatch',round:1,values:['second']};
  await assert.rejects(group.handle(approve),{status:409});
  await group.handle({...approve,round:2});
  await tick();
  assert.equal(run.phase,'done');
  assert.ok(!calls.includes('kimi'));
});

test('continuation reserves the worker during planning; previous results cannot mask a failed continuation',async ()=>{
  const existing:Target={...available[0],key:'tab',existing:{id:'worker-id',workspace:'test',title:'worker'}};
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const group=new Team(service,async(target,prompt,_,session)=>{
    if (!target.remote) {
      if (prompt.endsWith('second')) throw new Error('failed read');
      return {session,text:'ok'};
    }
    if (!session) return assign('W1','first');
    if (prompt.startsWith('Evaluate')) return finish('done');
    await gate;
    return assign('W1','second');
  },async()=>[...available,existing]);
  const run=(await group.handle({...start,workers:[{...local,key:'tab'}],allowCrossMachine:true})).run!;
  await tick();
  assert.equal(run.phase,'done');
  await group.handle({op:'continue',id:run.id,round:1,turn:0,question:'second',allowCrossMachine:true});
  assert.equal(run.phase,'planning');
  await assert.rejects(group.handle({op:'start',solo:true,goal:'other',lead:{...local,key:'tab'},workers:[]}),{status:409});
  release();
  await tick();
  assert.equal(run.phase,'failed');
  assert.equal(run.workers[0].state,'failed');
});
