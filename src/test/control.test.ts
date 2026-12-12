import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import { ControlService, promptImages, answerMap } from '../control-service';
import { ControlStore, contextFor, stableContext, pruneReceipts, uid, validateTasks, effortFor } from '../control-store';
import { controlGuard, AgentSession, settleSetup } from '../control-runtime';
import { startControlServer, openCommand } from '../control-server';
import { SessionOptions, Answer } from '../session';
import * as g from '../git';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-test-')), root = path.join(dir, 'repo'); fs.mkdirSync(root);
  await g.git(root, ['init', '-b', 'main']); await g.git(root, ['config', 'user.name', 'Test']); await g.git(root, ['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n'); await g.git(root, ['add', '.']); await g.git(root, ['commit', '-qm', 'initial']);
  return { dir, root, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
class FakeSession extends EventEmitter implements AgentSession {
  steps = []; asks = new Map(); context = 100; open = true;
  constructor(readonly options: SessionOptions, readonly hold = false) { super(); }
  async start(prompt = '') {
    if (this.hold) return;
    if (!this.options.readOnly) {
      const title = /Current task: ([^\n]+)/.exec(prompt)?.[1] ?? 'repair';
      fs.writeFileSync(path.join(this.options.cwd, title.replace(/[^a-z0-9]/gi, '-') + '.txt'), 'verified fixture work\n');
    }
    setImmediate(() => this.emit('turn', { ok: true, text: this.options.label && prompt.includes('justcode-review') ? '```justcode-review\n{"pass":true,"issues":[]}\n```' : 'Task implemented and checked.', costUsd: .01, sessionId: this.options.sessionId }));
  }
  close() { this.open = false; setImmediate(() => this.emit('exit')); }
  kill() { this.open = false; this.emit('exit'); }
  answer(_a: Answer) { return true; }
}
const waitFor = async (test: () => boolean, ms = 12000) => { const start = Date.now(); while (!test()) { if (Date.now() - start > ms) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 20)); } };
async function project(service: ControlService, root: string) {
  const id = (await service.command({ commandId: uid(), type: 'project.add', payload: { root } }) as any).projectId;
  const p = service.store.project(id); p.checks = 'node -e "process.exit(0)"'; return p;
}

test('control service registers repositories without committing, deduplicates commands and canonical checkouts', async () => {
  const f = await fixture(); const service = new ControlService(path.join(f.dir, 'state'));
  try {
    const before = await g.git(f.root, ['rev-parse', 'HEAD']); fs.writeFileSync(path.join(f.root, 'uncommitted.txt'), 'mine');
    const c = { commandId: uid(), type: 'project.add', payload: { root: f.root } };
    assert.deepEqual(await service.command(c), await service.command(c));
    await service.command({ ...c, commandId: uid() }); assert.equal(service.store.data.projects.length, 1);
    assert.equal(await g.git(f.root, ['rev-parse', 'HEAD']), before);
    assert.equal(fs.existsSync(path.join(f.root, '.justcode')), false);
    await assert.rejects(service.command({ ...c, type: 'project.pin' }), /different content/);
  } finally { await service.close(); f.clean(); }
});

test('durable context includes only confirmed scoped notes; required context is never truncated', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'));
  try {
    const p = await project(service, f.root), a = service.store.createSprint(p, 'A', 'Goal A', 'main', 'A works'), b = service.store.createSprint(p, 'B', 'Goal B', 'main', 'B works');
    for (const [s, body, confirmed] of [[a, 'keep old API', true], [b, 'secret other sprint context', true], [a, 'unconfirmed claim', false]] as const)
      await service.command({commandId:uid(),type:'note.save',projectId:p.id,payload:{title:'Decision',body,kind:'constraint',sprintId:s.id,confirmed}});
    assert.match(contextFor(p,a), /keep old API/); assert.doesNotMatch(contextFor(p,a), /secret other|unconfirmed claim/);
    const note = p.notes[0]; note.body = 'x'.repeat(49000); assert.throws(()=>contextFor(p,a), /exceeds/);
  } finally { await service.close(); f.clean(); }
});

test('restart marks interrupted work paused and does not replay external operations', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jc-control-recover-'));
  try {
    const store=new ControlStore(dir);
    store.data.projects.push({id:'p',name:'P',root:'/missing',commonDir:'/missing',pinned:false,checks:'auto',model:'sonnet',effort:'medium',sprints:[],notes:[],lastVisited:0,links:[],talk:{messages:[]},jobs:[]});
    const s=store.createSprint(store.data.projects[0],'Sprint','Goal','main','works');s.state='running';
    store.data.receipts.x={fingerprint:'x',state:'pending',at:Date.now()};store.save();
    const reload=new ControlStore(dir);reload.recover();assert.equal(reload.data.projects[0].sprints[0].state,'paused');assert.equal(reload.data.receipts.x.state,'failed');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('sequential tasks checkpoint on one sprint branch and target changes only after final approval', async () => {
  const f=await fixture(), options:SessionOptions[]=[];
  const service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>{options.push(o);return new FakeSession(o);}});
  try {
    const p=await project(service,f.root),base=await g.git(f.root,['rev-parse','HEAD']);
    const s=service.store.createSprint(p,'One approval','Two tasks','main','Both files exist');
    s.tasks=[{id:'one',title:'first',acceptance:'first file',dependsOn:[],state:'todo'},{id:'two',title:'second',acceptance:'second file',dependsOn:['one'],state:'todo'}];
    await service.command({commandId:uid(),type:'sprint.approve',projectId:p.id,sprintId:s.id,revision:s.revision,payload:{budgetUsd:5}});
    await waitFor(()=>['ready','blocked'].includes(s.state));assert.equal(s.state,'ready',s.error);
    assert.equal(s.tasks[0].endHead,s.tasks[1].startHead);assert.equal(await g.git(f.root,['rev-parse','HEAD']),base);
    assert.equal(fs.existsSync(path.join(f.root,'first.txt')),false);assert.ok(s.tasks.every(t=>t.state==='verified'));
    assert.ok(options.every(o=>o.cwd===s.worktree&&o.personal&&o.chrome===!o.readOnly&&o.mode==='default'));
    const builds=options.filter(o=>!o.readOnly);assert.ok(builds.length>=2&&builds.every(o=>o.sessionId===builds[0].sessionId),'every task is built in one shared session');assert.ok(options.filter(o=>o.readOnly).every(o=>o.sessionId!==builds[0].sessionId),'reviews stay separate');
    await assert.rejects(service.runtime.merge(p,s,'wrong',base),/verified/);
    await service.runtime.merge(p,s,s.verifiedHead!,s.verifiedTarget!);
    assert.equal(s.state,'merged');assert.equal(fs.readFileSync(path.join(f.root,'second.txt'),'utf8'),'verified fixture work\n');
  } finally {await service.close();f.clean();}
});

test('stale candidate and dirty target are refused at final merge', async () => {
  const f=await fixture(),service=new ControlService(path.join(f.dir,'state'));
  try {
    const p=await project(service,f.root),s=service.store.createSprint(p,'S','G','main','works');
    s.worktree=path.join(f.dir,'wt');s.branch='candidate';await g.git(f.root,['worktree','add','-b',s.branch,s.worktree,'HEAD']);
    s.verifiedTarget=await g.git(f.root,['rev-parse','HEAD']);fs.writeFileSync(path.join(s.worktree,'new.txt'),'new');await g.commitAll(s.worktree,'new');
    s.verifiedHead=await g.git(s.worktree,['rev-parse','HEAD']);s.approvedRevision=s.revision;s.state='ready';
    await g.exclude(f.root,false);fs.writeFileSync(path.join(f.root,'new.txt'),'mine');
    await assert.rejects(service.runtime.merge(p,s,s.verifiedHead,s.verifiedTarget),/uncommitted changes touch files this sprint changes: new\.txt/);
    assert.equal(fs.readFileSync(path.join(f.root,'new.txt'),'utf8'),'mine','your file is left as it was');
    fs.unlinkSync(path.join(f.root,'new.txt'));await g.git(f.root,['commit','--allow-empty','-m','target moved']);
    await assert.rejects(service.runtime.merge(p,s,s.verifiedHead,s.verifiedTarget),/moved/);assert.equal(s.state,'blocked');
  } finally {await service.close();f.clean();}
});

test('pause survives ongoing execution and cannot advance to ready',async()=>{
  const f=await fixture(),service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new FakeSession(o,true)});
  try{const p=await project(service,f.root),s=service.store.createSprint(p,'S','G','main','works');s.tasks=[{id:'t',title:'build',acceptance:'works',dependsOn:[],state:'todo'}];s.approvedRevision=s.revision;
    service.runtime.queue(p,s);await waitFor(()=>service.runtime.live.size>0);service.runtime.pause(p,s);await waitFor(()=>!service.runtime.live.size);assert.equal(s.state,'paused');assert.equal(s.verifiedHead,undefined);
  }finally{await service.close();f.clean();}
});

test('scope guard denies outside/symlink edits, host state and git mutation; read-only chat has no shell',async()=>{
  const f=await fixture();try{const outside=path.join(f.dir,'outside');fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(f.root,'linked'));
    const guard=controlGuard(f.root,f.root,false);assert.match(guard('Write',{file_path:path.join(f.root,'linked','new.txt')})!,/outside/);
    assert.ok(guard('Edit',{file_path:'.git/config'}));assert.ok(guard('Bash',{command:'git merge main'}));assert.ok(controlGuard(f.root,f.root,true)('Bash',{command:'ls'}));
    assert.equal(guard('Edit',{file_path:'safe.txt'}),undefined);
  }finally{f.clean();}
});

test('plan dependency validation rejects missing, forward and duplicate references',()=>{
  const task={id:'t',title:'T',acceptance:'A',dependsOn:['missing'],state:'todo' as const};assert.throws(()=>validateTasks([task]),/Dependencies/);
  assert.throws(()=>validateTasks([{...task,dependsOn:[]},{...task,dependsOn:[]}]),/Duplicate/);
});

test('local HTTP requires authentication and same-origin mutations; bootstrap is single use',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jc-control-http-')),service=new ControlService(dir);
  const server=await startControlServer(service,0,path.resolve(__dirname,'../../media'),'test-secret');
  const request=(url:string,method='GET',body?:unknown,headers:Record<string,string>={})=>new Promise<{status:number;headers:http.IncomingHttpHeaders;body:string}>((resolve,reject)=>{
    const r=http.request({host:'127.0.0.1',port:server.port,path:url,method,headers:{'content-type':'application/json',...headers}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,body:b}));});r.on('error',reject);r.end(body===undefined?undefined:JSON.stringify(body));
  });
  try {
    const out=await request('/api/state');assert.equal(out.status,401);assert.ok(JSON.parse(out.body).command,'signed out: the page gets the command for a fresh link');assert.equal((await request('/')).status,200);
    const ib=await request('/inbox.js');assert.equal(ib.status,200);assert.match(String(ib.headers['content-type']),/javascript/);assert.match(ib.body,/JCInbox/);
    assert.equal((await request('/api/state','GET',undefined,{host:'evil.example'})).status,403);
    const token=new URLSearchParams(new URL(server.link()).hash.slice(1)).get('connect');
    const origin=`http://127.0.0.1:${server.port}`;
    assert.equal((await request('/api/bootstrap','POST',{token})).status,403);
    const login=await request('/api/bootstrap','POST',{token},{origin});assert.equal(login.status,200);
    assert.equal((await request('/api/bootstrap','POST',{token},{origin})).status,401);
    const cookie=login.headers['set-cookie']![0].split(';')[0];
    assert.equal((await request('/api/state','GET',undefined,{cookie})).status,200);
    assert.equal((await request('/api/command','POST',{commandId:uid(),type:'bad'},{cookie,origin:'http://evil.example'})).status,403);
    assert.equal((await request('/api/command','POST',{commandId:uid(),type:'sprint.pause',projectId:'unknown'},{cookie,origin})).status,400);
  } finally {await server.stop();fs.rmSync(dir,{recursive:true,force:true});}
});

const note = (service: ControlService, projectId: string, sprintId: string, confirmed: boolean) =>
  service.command({ commandId: uid(), type: 'note.save', projectId, payload: { title: 'N', body: 'keep API', kind: 'constraint', sprintId, confirmed } }) as Promise<any>;

test('task progress keeps the chat context key; confirmed notes change it', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'));
  try {
    const p = await project(service, f.root), s = service.store.createSprint(p, 'S', 'G', 'main', 'works');
    s.tasks = [{ id: 'a', title: 'one', acceptance: 'x', dependsOn: [], state: 'todo' }, { id: 'b', title: 'two', acceptance: 'y', dependsOn: ['a'], state: 'todo' }];
    const key = () => createHash('sha256').update(stableContext(p, s)).digest('hex'), before = key();
    s.tasks[0].state = 'verified'; s.tasks[0].handoff = 'done';
    assert.equal(key(), before); assert.match(contextFor(p, s), /verified[\s\S]*done/);
    await note(service, p.id, s.id, true); assert.notEqual(key(), before);
  } finally { await service.close(); f.clean(); }
});

test('only notes that change a sprint context void its approval', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'));
  try {
    const p = await project(service, f.root), a = service.store.createSprint(p, 'A', 'G', 'main', 'works'), b = service.store.createSprint(p, 'B', 'G', 'main', 'works');
    const approve = () => { for (const s of [a, b]) { s.state = 'ready'; s.approvedRevision = s.revision; } };
    approve(); await note(service, p.id, a.id, false);
    assert.equal(a.state, 'ready'); assert.equal(a.approvedRevision, a.revision);
    const { noteId } = await note(service, p.id, b.id, true);
    assert.equal(a.state, 'ready'); assert.equal(a.approvedRevision, a.revision);
    assert.equal(b.state, 'draft'); assert.equal(b.approvedRevision, undefined);
    approve(); await service.command({ commandId: uid(), type: 'note.archive', projectId: p.id, payload: { id: noteId, revision: 1 } });
    assert.equal(a.state, 'ready'); assert.equal(b.state, 'draft');
  } finally { await service.close(); f.clean(); }
});

test('old finished receipts are pruned; pending ones stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-prune-'));
  try {
    const store = new ControlStore(dir), day = 24 * 60 * 60_000;
    for (let i = 0; i < 600; i++) store.data.receipts[`done-${i}`] = { fingerprint: 'x', state: 'done', at: Date.now() - 3 * day };
    for (let i = 0; i < 10; i++) store.data.receipts[`pending-${i}`] = { fingerprint: 'x', state: 'pending', at: Date.now() - 2 * day };
    pruneReceipts(store.data, Date.now());
    assert.equal(Object.keys(store.data.receipts).length, 10);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot carries only the newest events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-snap-')), service = new ControlService(dir);
  try {
    service.store.data.events = Array.from({ length: 1000 }, (_, i) => ({ sequence: i + 1, at: i, projectId: i ? 'busy' : 'quiet', text: 't' }));
    const events = service.snapshot().events;
    assert.equal(events.length, 101); assert.equal(events[0].projectId, 'quiet'); assert.equal(events[100].sequence, 1000);
  } finally { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a missing project folder is reported plainly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-missing-')), service = new ControlService(dir);
  try { await assert.rejects(service.command({ commandId: uid(), type: 'project.add', payload: { root: '/nonexistent/path' } }), /Folder not found/); }
  finally { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a resumed sprint chat receives new task progress once', async () => {
  const f = await fixture(), prompts: string[] = [];
  const service = new ControlService(path.join(f.dir, 'state'), { bin: () => '/fake/claude', sessionExists: () => true,
    makeSession: o => { const s = new FakeSession(o); const start = s.start.bind(s); s.start = p => { prompts.push(p ?? ''); return start(p); }; return s; } });
  try {
    const p = await project(service, f.root), s = service.store.createSprint(p, 'S', 'G', 'main', 'works');
    s.tasks = [{ id: 'a', title: 'one', acceptance: 'x', dependsOn: [], state: 'todo' }];
    await service.runtime.chat(p, s, 'hello');
    s.tasks[0].state = 'verified'; s.tasks[0].handoff = 'built the thing';
    await service.runtime.chat(p, s, 'what is left?');
    await service.runtime.chat(p, s, 'thanks');
    assert.match(prompts[1], /built the thing/); assert.doesNotMatch(prompts[1], /sprint planning conversation/);
    assert.doesNotMatch(prompts[2], /built the thing/); assert.equal(s.chat.pastSessions.length, 0);
  } finally { await service.close(); f.clean(); }
});

test('a confirmed note saved mid-run leaves the sprint draft, not blocked', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'), { bin: () => '/fake/claude', makeSession: o => new FakeSession(o, true) });
  try {
    const p = await project(service, f.root), s = service.store.createSprint(p, 'S', 'G', 'main', 'works');
    s.tasks = [{ id: 't', title: 'build', acceptance: 'works', dependsOn: [], state: 'todo' }]; s.approvedRevision = s.revision;
    service.runtime.queue(p, s); await waitFor(() => service.runtime.live.size > 0);
    await note(service, p.id, s.id, true);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(s.state, 'draft'); assert.equal(s.error, undefined);
  } finally { await service.close(); f.clean(); }
});

test('read-only commands leave no stored result', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'));
  try {
    const p = await project(service, f.root), s = service.store.createSprint(p, 'S', 'G', 'main', 'works'), commandId = uid();
    const r = await service.command({ commandId, type: 'sprint.context', projectId: p.id, sprintId: s.id }) as any;
    assert.match(r.text, /Goal: G/); assert.equal(service.store.data.receipts[commandId], undefined);
  } finally { await service.close(); f.clean(); }
});

test('legacy sprints are listed and copied as drafts without touching the old board', async () => {
  const f = await fixture(), service = new ControlService(path.join(f.dir, 'state'));
  try {
    const p = await project(service, f.root);
    assert.deepEqual(await service.command({ commandId: uid(), type: 'legacy.list', projectId: p.id }), { sprints: [] });
    fs.mkdirSync(path.join(f.root, '.justcode'), { recursive: true });
    const file = path.join(f.root, '.justcode', 'board.json');
    const board = JSON.stringify({ sprints: [{ id: 's1', name: 'Old' }, { id: 's2', name: 'Shut', closed: true }],
      tasks: [{ id: 't1', title: 'open one', sprintId: 's1', status: 'todo' }, { id: 't2', title: 'finished', sprintId: 's1', status: 'done' }] });
    fs.writeFileSync(file, board);
    assert.deepEqual(await service.command({ commandId: uid(), type: 'legacy.list', projectId: p.id }), { sprints: [{ id: 's1', name: 'Old', open: 1 }] });
    const { sprintId } = await service.command({ commandId: uid(), type: 'legacy.import', projectId: p.id, payload: { id: 's1' } }) as any;
    const s = service.store.sprint(p, sprintId);
    assert.deepEqual(s.tasks.map(t => t.title), ['open one']); assert.equal(s.state, 'draft'); assert.equal(s.approvedRevision, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), board);
  } finally { await service.close(); f.clean(); }
});

test('the sign-in command works even when just-code-ai is not on PATH',()=>{
  assert.equal(openCommand('/x/out/cli.js',''),'node "/x/out/cli.js" open');
  const bin=fs.mkdtempSync(path.join(os.tmpdir(),'jc-bin-'));fs.writeFileSync(path.join(bin,'just-code-ai'),'');
  try{assert.equal(openCommand('/x/out/cli.js',bin),'just-code-ai open');}finally{fs.rmSync(bin,{recursive:true,force:true});}
});

test('a sprint runs without test commands or a budget, links .env, records task steps, one model with effort per step', async () => {
  const f=await fixture(), options:SessionOptions[]=[], steps:string[]=[];
  const service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>{options.push(o);const s=service.store.data.projects[0]?.sprints[0];if(s)steps.push(s.tasks.map(t=>t.step??'-').join(','));return new FakeSession(o);}});
  try {
    const p=await project(service,f.root); p.checks=''; p.model='sonnet';
    fs.writeFileSync(path.join(f.root,'.env'),'SECRET=1\n');
    const s=service.store.createSprint(p,'No tests','Goal','main','works');
    s.tasks=[{id:'one',title:'first',acceptance:'first file',dependsOn:[],state:'todo'}];
    await service.command({commandId:uid(),type:'sprint.approve',projectId:p.id,sprintId:s.id,revision:s.revision,payload:{}});
    await waitFor(()=>['ready','blocked'].includes(s.state));assert.equal(s.state,'ready',s.error);
    assert.equal(s.noChecks,true);assert.ok(s.tasks.every(t=>t.state==='verified'&&t.step===undefined));
    assert.ok(fs.lstatSync(path.join(s.worktree!,'.env')).isSymbolicLink(),'.env is linked from the real project');
    assert.ok(steps.some(x=>x.includes('build')),'build step recorded');assert.ok(steps.some(x=>x.includes('review')),'review step recorded');
    assert.ok(options.every(o=>o.model==='sonnet'),'one model for every step');
    const build=options.find(o=>!o.readOnly)!,review=options.find(o=>o.readOnly)!;
    assert.equal(build.effort,'low');assert.equal(review.effort,'low','tiny passing change gets a light review');
    assert.equal(build.maxBudgetUsd,undefined,'no sprint budget');
    assert.match(controlGuard(f.root,f.root,false)('Bash',{command:'docker compose down'})!,/Run app/);
  } finally {await service.close();f.clean();}
});

// Planning replies with a plan; build and review behave like FakeSession.
class PlanSession extends FakeSession {
  async start(prompt = '') {
    if (this.options.readOnly && !prompt.includes('justcode-review')) {
      const text = /no plan please/.test(prompt) ? 'I need to know which tiers you mean.' : 'Here is the plan.\n```justcode-plan\n[{"title":"Add tier table","acceptance":"table exists"},"Show tiers"]\n```';
      setImmediate(() => this.emit('turn', { ok: true, text, sessionId: this.options.sessionId })); return;
    }
    return super.start(prompt);
  }
}
const send = (s: ControlService, type: string, projectId: string, sprintId?: string, payload: Record<string, unknown> = {}, revision?: number) => s.command({ commandId: uid(), type, projectId, sprintId, revision, payload });

test('a new sprint is planned by Claude, edited, run and merged; deleting cleans up', async () => {
  const f=await fixture(), service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new PlanSession(o)});
  try {
    const p=await project(service,f.root), base=await g.git(f.root,['rev-parse','HEAD']);
    const { sprintId } = await send(service,'sprint.new',p.id,undefined,{goal:'Add price tiers\nwith a page'}) as any;
    const s=service.store.sprint(p,sprintId);
    assert.equal(s.name,'Add price tiers');assert.equal(s.target,'main');
    await waitFor(()=>s.tasks.length===2);
    assert.deepEqual(s.tasks.map(t=>[t.title,t.acceptance]),[['Add tier table','table exists'],['Show tiers','Show tiers']]);assert.equal(s.state,'draft');
    await send(service,'sprint.task.edit',p.id,s.id,{taskId:s.tasks[1].id,title:'Show tiers page',acceptance:'page lists tiers'},s.revision);
    assert.equal(s.tasks[1].title,'Show tiers page');
    await send(service,'sprint.task.add',p.id,s.id,{title:'Extra',acceptance:'extra'},s.revision);
    await send(service,'sprint.task.remove',p.id,s.id,{taskId:s.tasks[2].id},s.revision);assert.equal(s.tasks.length,2);
    await send(service,'sprint.run',p.id,s.id,{},s.revision);
    await waitFor(()=>['ready','blocked'].includes(s.state));assert.equal(s.state,'ready',s.error);
    await assert.rejects(send(service,'sprint.task.edit',p.id,s.id,{taskId:s.tasks[0].id,title:'x',acceptance:'y'},s.revision),/only while planning/);
    await send(service,'sprint.merge',p.id,s.id,{head:s.verifiedHead,target:s.verifiedTarget});
    assert.equal(s.state,'merged');assert.notEqual(await g.git(f.root,['rev-parse','HEAD']),base);
    const wt=s.worktree!;
    await send(service,'sprint.delete',p.id,s.id);
    assert.equal(p.sprints.length,0);assert.equal(fs.existsSync(wt),false);
    assert.equal(await g.git(f.root,['branch','--list','jc/control-*']),'');
  } finally {await service.close();f.clean();}
});

test('a reply without a plan leaves the sprint planning; a chat plan becomes a sprint', async () => {
  const f=await fixture(), service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new PlanSession(o)});
  try {
    const p=await project(service,f.root);
    const { sprintId } = await send(service,'sprint.new',p.id,undefined,{goal:'Tiers, no plan please'}) as any;
    const s=service.store.sprint(p,sprintId);
    await waitFor(()=>s.chat.messages.some(m=>m.role==='assistant'));
    assert.equal(s.tasks.length,0);assert.equal(s.state,'draft');
    p.talk.messages.push({id:uid(),role:'user',text:'Build billing',at:1},{id:uid(),role:'assistant',text:'Plan:\n```justcode-plan\n["Step one","Step two"]\n```',at:2});
    const made = await send(service,'project.sprintFromChat',p.id) as any;
    const c=service.store.sprint(p,made.sprintId);
    assert.equal(c.goal,'Build billing');assert.deepEqual(c.tasks.map(t=>t.title),['Step one','Step two']);assert.equal(c.state,'draft');
  } finally {await service.close();f.clean();}
});

test('files that dependency setup creates or changes never become part of a sprint; earlier work stays', async () => {
  const f=await fixture();
  try {
    fs.writeFileSync(path.join(f.root,'work-in-progress.txt'),'claude was here');
    fs.writeFileSync(path.join(f.root,'café.txt'),'x');await g.git(f.root,['add','café.txt']);await g.git(f.root,['commit','-qm','accent']);
    const ok=await settleSetup(f.root,async()=>{fs.writeFileSync(path.join(f.root,'package-lock.json'),'{}');fs.appendFileSync(path.join(f.root,'README.md'),'touched');fs.writeFileSync(path.join(f.root,'café.txt'),'changed');fs.writeFileSync(path.join(f.root,'naïve.lock'),'new');return true;});
    assert.equal(fs.readFileSync(path.join(f.root,'café.txt'),'utf8'),'x','accented tracked file restored');assert.equal(fs.existsSync(path.join(f.root,'naïve.lock')),false,'accented new file removed');
    assert.equal(ok,true);
    assert.equal(fs.existsSync(path.join(f.root,'package-lock.json')),false,'new lock file removed');
    assert.equal(fs.readFileSync(path.join(f.root,'README.md'),'utf8'),'fixture\n','changed tracked file restored');
    assert.equal(fs.readFileSync(path.join(f.root,'work-in-progress.txt'),'utf8'),'claude was here','work from before setup kept');
  } finally {f.clean();}
});

test('sprint turns run read-only shell commands without asking; other commands still ask', async () => {
  const f=await fixture(), options:SessionOptions[]=[];
  const service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>{options.push(o);return new FakeSession(o);}});
  try {
    const p=await project(service,f.root),s=service.store.createSprint(p,'S','G','main','works');
    s.tasks=[{id:'t',title:'build',acceptance:'works',dependsOn:[],state:'todo'}];
    await service.command({commandId:uid(),type:'sprint.run',projectId:p.id,sprintId:s.id,revision:s.revision,payload:{}});
    await waitFor(()=>['ready','blocked'].includes(s.state));
    const build=options.find(o=>!o.readOnly)!;
    for (const r of ['Bash(git status:*)','Bash(git diff:*)','Bash(ls:*)']) assert.ok(build.allowed!.includes(r),r);
    for (const r of ['Bash','Bash(cat:*)','Bash(xxd:*)','Bash(grep:*)']) assert.ok(!build.allowed!.includes(r),`${r} still asks (Read and Grep tools cover reading, and their paths are checked)`);
    const guard=controlGuard(f.root,f.root,false);
    assert.ok(guard('Bash',{command:'git diff --output=../../x'}),'git output to a file is refused');
    assert.ok(guard('Bash',{command:'git diff --no-index /etc/hosts a'}),'git diff of outside files is refused');
  } finally {await service.close();f.clean();}
});

test('a sprint cannot be deleted while Claude is still working in it; a late plan never replaces a started sprint', async () => {
  const f=await fixture(), service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new FakeSession(o,true)});
  try {
    const p=await project(service,f.root);
    const { sprintId } = await send(service,'sprint.new',p.id,undefined,{goal:'Something'}) as any;
    const s=service.store.sprint(p,sprintId);
    await waitFor(()=>service.runtime.live.size>0);
    await assert.rejects(send(service,'sprint.delete',p.id,s.id),/still working/);
    assert.equal(p.sprints.length,1);
  } finally {await service.close();f.clean();}
});

test('the control center works in a project the Devin board has open and never takes or changes its runner lock', async () => {
  const f=await fixture(), service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new FakeSession(o)});
  try {
    const p=await project(service,f.root), lock=path.join(f.root,'.justcode','runner.lock');
    fs.mkdirSync(path.dirname(lock),{recursive:true}); fs.writeFileSync(lock,'1'); // a live process (launchd) holds it
    await service.command({commandId:uid(),type:'talk.send',projectId:p.id,payload:{text:'edit the readme'}});
    await waitFor(()=>p.talk.messages.some(m=>m.role!=='user'));
    assert.notEqual(p.talk.messages.at(-1)!.role,'error',p.talk.messages.at(-1)!.text);
    const s=service.store.createSprint(p,'S','G','main','works'); s.tasks=[{id:'t',title:'build',acceptance:'works',dependsOn:[],state:'todo'}];
    await service.command({commandId:uid(),type:'sprint.run',projectId:p.id,sprintId:s.id,revision:s.revision,payload:{}});
    await waitFor(()=>['ready','blocked'].includes(s.state)); assert.equal(s.state,'ready',s.error);
    await service.command({commandId:uid(),type:'sprint.merge',projectId:p.id,sprintId:s.id,payload:{head:s.verifiedHead,target:s.verifiedTarget}});
    assert.equal(s.state,'merged'); assert.equal(fs.readFileSync(lock,'utf8'),'1','the board lock is left alone');
  } finally {await service.close();f.clean();}
});

test('sprint steps use the models set once for all projects: plan, build and review', async () => {
  const f=await fixture(), options:SessionOptions[]=[];
  const service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>{options.push(o);return new PlanSession(o);}});
  try {
    const p=await project(service,f.root);
    assert.deepEqual(service.store.data.models,{plan:'opus',build:'sonnet',review:'sonnet'},'defaults: Opus plans, Sonnet builds and reviews');
    await service.command({commandId:uid(),type:'settings.models',payload:{plan:'opus',build:'haiku',review:'sonnet'}});
    await assert.rejects(service.command({commandId:uid(),type:'settings.models',payload:{plan:'gpt-4',build:'x y',review:'sonnet'}}),/model/i);
    const { sprintId } = await send(service,'sprint.new',p.id,undefined,{goal:'Tiers'}) as any;
    const s=service.store.sprint(p,sprintId); await waitFor(()=>s.tasks.length===2);
    await send(service,'sprint.run',p.id,s.id,{},s.revision);
    await waitFor(()=>['ready','blocked'].includes(s.state)); assert.equal(s.state,'ready',s.error);
    const plan=options.find(o=>o.readOnly&&o.cwd===p.root)!, build=options.find(o=>!o.readOnly)!, review=options.filter(o=>o.readOnly&&o.cwd===s.worktree).pop()!;
    assert.deepEqual([plan.model,build.model,review.model],['opus','haiku','sonnet']);
  } finally {await service.close();f.clean();}
});

test('pasted images: PNG/JPEG/GIF/WebP in base64, at most 5, each under 5 MB', () => {
  assert.deepEqual(promptImages(undefined), []);
  assert.deepEqual(promptImages([{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }]), [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }]);
  assert.throws(() => promptImages([{ mediaType: 'image/svg+xml', data: 'AA==' }]), /PNG, JPEG/);
  assert.throws(() => promptImages([{ mediaType: 'image/png', data: 'not base64!' }]), /under 5 MB/);
  assert.throws(() => promptImages(Array(6).fill({ mediaType: 'image/png', data: 'AA==' })), /at most 5/);
});

test('answers to Claude questions: question to answer strings only', () => {
  assert.equal(answerMap(undefined), undefined);
  assert.deepEqual(answerMap({ 'Charge a fee?': 'Yes, 50 pesos' }), { 'Charge a fee?': 'Yes, 50 pesos' });
  assert.throws(() => answerMap({ q: 1 }), /Invalid answers/);
  assert.throws(() => answerMap(['x']), /Invalid answers/);
});

test('page scripts parse (a syntax error blanks the whole control center)', () => {
  const { execFileSync } = require('child_process') as typeof import('child_process');
  const dir = path.join(__dirname, '..', '..', 'media');
  for (const f of fs.readdirSync(dir).filter((x: string) => x.endsWith('.js'))) execFileSync(process.execPath, ['--check', path.join(dir, f)]);
  // Yes/no questions use the page's own dialog, which says what will happen; the browser's confirm box cannot.
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'control.js'), 'utf8'), /[^.\w]confirm\(/);
});

test('effort is clamped to what the model offers', () => {
  const list = [{ value: 'opus', efforts: ['low', 'medium', 'high', 'max'] }, { value: 'haiku', efforts: [] }];
  assert.equal(effortFor(list, 'opus', 'xhigh'), 'high');
  assert.equal(effortFor(list, 'haiku', 'low'), undefined);
  assert.equal(effortFor(undefined, 'opus', 'low'), 'low');
  assert.equal(effortFor(list, 'opus', ''), undefined);
});

test('a task that fails review three times waits for you: tries and timeline are kept; retry with a hint, or skip and undo', async () => {
  const f = await fixture(), prompts: string[] = []; let pass = false;
  class Strict extends FakeSession {
    async start(prompt = '') {
      prompts.push(prompt);
      if (prompt.includes('justcode-review')) { setImmediate(() => this.emit('turn', { ok: true, text: pass ? '```justcode-review\n{"pass":true,"issues":[]}\n```' : '```justcode-review\n{"pass":false,"issues":["Short-pay rows are still counted as driver short cash"]}\n```', costUsd: 0, sessionId: this.options.sessionId })); return; }
      return super.start(prompt);
    }
  }
  const service = new ControlService(path.join(f.dir, 'state'), { bin: () => '/fake/claude', makeSession: o => new Strict(o) });
  try {
    const p = await project(service, f.root);
    const s = service.store.createSprint(p, 'Stuck', 'One task', 'main', 'done');
    s.tasks = [{ id: 'one', title: 'first', acceptance: 'first file', dependsOn: [], state: 'todo' }];
    await service.command({ commandId: uid(), type: 'sprint.approve', projectId: p.id, sprintId: s.id, revision: s.revision, payload: {} });
    await waitFor(() => s.state === 'blocked');
    const t = s.tasks[0];
    assert.equal(t.stuck, true); assert.equal(t.tries!.length, 3);
    assert.ok(t.tries!.every(x => x.review === 'fail' && x.issues![0].includes('Short-pay') && x.files!.some(ff => ff.file === 'first.txt')));
    assert.ok(service.store.data.events.some(e => e.sprintId === s.id && /Task 1: try 3 review found 1 issue/.test(e.text)));
    await assert.rejects(service.command({ commandId: uid(), type: 'sprint.stuck', projectId: p.id, sprintId: s.id, payload: { taskId: 'nope', action: 'retry' } }), /no longer waiting/);
    pass = true;
    await service.command({ commandId: uid(), type: 'sprint.stuck', projectId: p.id, sprintId: s.id, payload: { taskId: 'one', action: 'retry', hint: 'short pay lives in payments' } });
    await waitFor(() => ['ready', 'blocked'].includes(s.state)); assert.equal(s.state, 'ready', s.error);
    assert.equal(t.tries!.length, 4); assert.equal(t.tries![3].review, 'pass'); assert.equal(t.stuck, false);
    assert.ok(prompts.some(x => x.includes('Guidance from the user: short pay lives in payments')));

    pass = false;
    const s2 = service.store.createSprint(p, 'Skip', 'One task', 'main', 'done');
    s2.tasks = [{ id: 'two', title: 'second', acceptance: 'second file', dependsOn: [], state: 'todo' }];
    await service.command({ commandId: uid(), type: 'sprint.approve', projectId: p.id, sprintId: s2.id, revision: s2.revision, payload: {} });
    await waitFor(() => s2.state === 'blocked');
    assert.ok(fs.existsSync(path.join(s2.worktree!, 'second.txt')));
    pass = true;
    await service.command({ commandId: uid(), type: 'sprint.stuck', projectId: p.id, sprintId: s2.id, payload: { taskId: 'two', action: 'skip' } });
    await waitFor(() => ['ready', 'blocked'].includes(s2.state)); assert.equal(s2.state, 'ready', s2.error);
    assert.equal(s2.tasks[0].outcome, 'skipped'); assert.equal(fs.existsSync(path.join(s2.worktree!, 'second.txt')), false);
  } finally { await service.close(); f.clean(); }
});

test('every button on the control page reaches a handler', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'control.js'), 'utf8');
  const used = new Set([...s.matchAll(/data-act="([a-z0-9-]+)"/g), ...s.matchAll(/btn\([^,]+,\s*'([a-z0-9-]+)'/g), ...s.matchAll(/opt\('([a-z0-9-]+)'/g)].map(m => m[1]));
  const handled = new Set([...s.matchAll(/act === '([a-z0-9-]+)'/g)].map(m => m[1]));
  assert.deepEqual([...used].filter(a => !handled.has(a)), [], 'buttons with no handler');
  assert.doesNotMatch(s, /viewWaiting/, 'the Waiting page is gone: the Overview has the inbox');
  // Sprint and task actions are only routed to sprintAction by their prefix.
  const start = s.indexOf('async function sprintAction('), body = s.slice(start, s.indexOf('\n  }\n', start));
  const inSprint = [...body.matchAll(/act === '([a-z0-9-]+)'/g)].map(m => m[1]);
  assert.deepEqual(inSprint.filter(a => !/^(sprint-|task-|to-sprint$)/.test(a)), [], 'sprint actions that are never routed there');
});

test('a sprint build waits for background work (a test run) before its step finishes', async () => {
  const f=await fixture(); let waited=0, closedEarly=false;
  class BgBuild extends FakeSession {
    bg:{name:string;description:string;started:number}[]=[];
    background(){return this.bg;}
    async start(prompt=''){
      if(this.options.readOnly) return super.start(prompt);
      await super.start(prompt); this.bg=[{name:'local_bash',description:'Run tests',started:Date.now()}];
      setTimeout(()=>{waited++; if(!this.open) closedEarly=true; this.bg=[]; this.emit('turn',{ok:true,text:'Tests passed.',sessionId:this.options.sessionId});},150);
    }
  }
  const service=new ControlService(path.join(f.dir,'state'),{bin:()=>'/fake/claude',makeSession:o=>new BgBuild(o)});
  try {
    const p=await project(service,f.root),s=service.store.createSprint(p,'Bg','One task','main','file exists');
    s.tasks=[{id:'one',title:'first',acceptance:'first file',dependsOn:[],state:'todo'}];
    await service.command({commandId:uid(),type:'sprint.approve',projectId:p.id,sprintId:s.id,revision:s.revision,payload:{budgetUsd:5}});
    await waitFor(()=>['ready','blocked'].includes(s.state));assert.equal(s.state,'ready',s.error);
    assert.ok(waited>=1,'the build waited for the background turn');assert.equal(closedEarly,false,'session stayed open while tests ran');
  } finally {await service.close();f.clean();}
});

test('Commit makes one commit per group with only its files; Push sends them, first push sets the upstream', async () => {
  const { changedFiles, commitGroups, unpushed, push } = await import('../control-git');
  const { execFileSync } = await import('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-git-')), root = path.join(dir, 'repo'), remote = path.join(dir, 'remote.git');
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  try {
    execFileSync('git', ['init', '--bare', '-q', remote]); fs.mkdirSync(root);
    git('init', '-q', '-b', 'dev'); git('config', 'user.email', 't@t'); git('config', 'user.name', 'T');
    fs.writeFileSync(path.join(root, 'a.txt'), 'a'); fs.writeFileSync(path.join(root, 'gone.txt'), 'x'); git('add', '.'); git('commit', '-qm', 'base');
    fs.writeFileSync(path.join(root, 'a.txt'), 'a2'); fs.rmSync(path.join(root, 'gone.txt'));
    fs.mkdirSync(path.join(root, 'docs')); fs.writeFileSync(path.join(root, 'docs', 'plan.md'), 'p');
    fs.mkdirSync(path.join(root, '.justcode')); fs.writeFileSync(path.join(root, '.justcode', 'x'), '1'); fs.writeFileSync(path.join(root, 'left.txt'), 'stay');
    const files = (await changedFiles(root)).map(f => f.path).sort();
    assert.deepEqual(files, ['a.txt', 'docs/plan.md', 'gone.txt', 'left.txt'], "JustCode's own folder is never listed");
    await assert.rejects(commitGroups(root, [{ message: 'x', files: ['a.txt'] }, { message: 'y', files: ['a.txt'] }]), /two commits/);
    await assert.rejects(commitGroups(root, [{ message: 'x', files: ['.justcode/x'] }]), /no changes/);
    await assert.rejects(commitGroups(root, [{ message: ' ', files: ['a.txt'] }]), /message/);
    const made = await commitGroups(root, [{ message: 'Docs', files: ['docs/plan.md'] }, { message: 'Code', files: ['a.txt', 'gone.txt'] }]);
    assert.equal(made.length, 2);
    assert.deepEqual(git('log', '--format=%s', '-2').split('\n'), ['Code', 'Docs']);
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['a.txt', 'gone.txt']);
    assert.deepEqual((await changedFiles(root)).map(f => f.path), ['left.txt'], 'a file left out stays changed');
    await assert.rejects(push(root), /no remote/);
    git('remote', 'add', 'origin', remote);
    assert.equal((await unpushed(root)).ahead, 3);
    assert.deepEqual(await push(root), { branch: 'dev', pushed: 3 });
    assert.deepEqual(await unpushed(root), { ahead: 0, upstream: 'origin/dev', remote: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the Commit button makes one commit of every changed file, with one compact message', async () => {
  const { oneCommit } = await import('../control-git');
  const files = ['a.ts', 'b.ts', 'docs/x.md'].map(p => ({ path: p, code: 'M' })), all = ['a.ts', 'b.ts', 'docs/x.md'];
  assert.deepEqual(oneCommit('feat: add x\n\n- docs for x\n- fix a', files), [{ message: 'feat: add x\n\n- docs for x\n- fix a', files: all }]);
  assert.deepEqual(oneCommit('```\nfix: a\n```', files), [{ message: 'fix: a', files: all }]);
  assert.deepEqual(oneCommit('[{"message":"Docs: add x","files":["docs/x.md"]},{"message":"Fix a","files":["a.ts"]}]', files), [{ message: 'Docs: add x\n\nFix a', files: all }]);
  assert.deepEqual(oneCommit('  ', files), []);
});

test('sprints in different projects run at the same time; sprints in one project take turns', async () => {
  const a = await fixture(), b = await fixture(), service = new ControlService(path.join(a.dir, 'state'), { bin: () => '/fake/claude', makeSession: o => new FakeSession(o, true) });
  try {
    const pa = await project(service, a.root), pb = await project(service, b.root);
    const mk = (p: typeof pa, name: string) => { const s = service.store.createSprint(p, name, 'G', 'main', 'works'); s.tasks = [{ id: uid(), title: 'build ' + name, acceptance: 'works', dependsOn: [], state: 'todo' }]; return s; };
    const a1 = mk(pa, 'A1'), a2 = mk(pa, 'A2'), b1 = mk(pb, 'B1');
    for (const [p, s] of [[pa, a1], [pa, a2], [pb, b1]] as const) await send(service, 'sprint.run', p.id, s.id, {}, s.revision);
    await waitFor(() => service.runtime.live.has(`${a1.id}:build`) && service.runtime.live.has(`${b1.id}:build`));
    assert.equal(a1.state, 'running'); assert.equal(b1.state, 'running');
    assert.equal(a2.state, 'queued', 'the second sprint in the same project waits its turn');
    assert.ok(service.runtime.busy(a1) && service.runtime.busy(b1) && !service.runtime.busy(a2));
    await send(service, 'sprint.pause', pa.id, a1.id);
    await waitFor(() => service.runtime.live.has(`${a2.id}:build`));
    assert.equal(a2.state, 'running', 'pausing frees the project for its next sprint'); assert.equal(b1.state, 'running');
    // Pause and run again at once, while the old run is still stopping: it runs again, never twice at the same time.
    await send(service, 'sprint.pause', pb.id, b1.id); await send(service, 'sprint.resume', pb.id, b1.id);
    await waitFor(() => b1.state === 'running' && service.runtime.live.has(`${b1.id}:build`));
    assert.equal([...service.runtime.live.keys()].filter(k => k.startsWith(b1.id + ':')).length, 1); assert.equal(b1.error, undefined);
  } finally { await service.close(); a.clean(); b.clean(); }
});

test('"Allow everything" on a project also stops permission prompts while its sprints build; review stays read-only', async () => {
  const f = await fixture(), options: SessionOptions[] = [];
  const service = new ControlService(path.join(f.dir, 'state'), { bin: () => '/fake/claude', makeSession: o => { options.push(o); return new FakeSession(o); } });
  try {
    const p = await project(service, f.root);
    const run = async (name: string) => { const s = service.store.createSprint(p, name, 'G', 'main', 'works'); s.tasks = [{ id: uid(), title: 'build ' + name, acceptance: 'works', dependsOn: [], state: 'todo' }];
      await send(service, 'sprint.run', p.id, s.id, {}, s.revision); await waitFor(() => ['ready', 'blocked'].includes(s.state)); assert.equal(s.state, 'ready', s.error); };
    await run('asks'); const ask = options.find(o => !o.readOnly)!;
    assert.ok(!ask.approveAll && !ask.allowed!.includes('Bash'), 'by default commands ask first');
    options.length = 0; await send(service, 'project.permission', p.id, undefined, { mode: 'auto' }); await run('auto');
    const build = options.find(o => !o.readOnly)!, review = options.find(o => o.readOnly)!;
    assert.ok(build.approveAll && build.allowed!.includes('Bash'));
    assert.ok(!review.approveAll && !review.allowed!.includes('Bash'));
    assert.match(build.guard!('Bash', { command: 'git commit -m x' }) ?? '', /JustCode owns Git/, 'the guard still applies');
  } finally { await service.close(); f.clean(); }
});

test('projects can be reordered and hidden, and both are kept after a restart', async () => {
  const fs3 = [await fixture(), await fixture(), await fixture()], dir = path.join(fs3[0].dir, 'state');
  let service = new ControlService(dir);
  try {
    const ps = []; for (const f of fs3) ps.push(await project(service, f.root));
    const names = () => service.snapshot().projects.map((p: any) => p.name + (p.hidden ? '*' : ''));
    const [a, b, c] = ps;
    await service.command({ commandId: uid(), type: 'project.order', payload: { ids: [c.id, a.id, b.id] } });
    assert.deepEqual(service.snapshot().projects.map((p: any) => p.id), [c.id, a.id, b.id]);
    await assert.rejects(service.command({ commandId: uid(), type: 'project.order', payload: { ids: [a.id, b.id] } }), /every project/);
    await assert.rejects(service.command({ commandId: uid(), type: 'project.order', payload: { ids: [a.id, a.id, b.id] } }), /every project/);
    await service.command({ commandId: uid(), type: 'project.hide', projectId: a.id, payload: { hidden: true } });
    assert.equal((service.snapshot().projects.find((p: any) => p.id === a.id) as any).hidden, true);
    await service.close(); service = new ControlService(dir);
    assert.deepEqual(service.snapshot().projects.map((p: any) => p.id), [c.id, a.id, b.id], 'order kept');
    assert.equal((service.snapshot().projects.find((p: any) => p.id === a.id) as any).hidden, true, 'hidden kept');
    await service.command({ commandId: uid(), type: 'project.hide', projectId: a.id, payload: { hidden: false } });
    assert.ok(!(service.snapshot().projects.find((p: any) => p.id === a.id) as any).hidden);
    void names;
  } finally { await service.close(); fs3.forEach(f => f.clean()); }
});
