/* Local control center. Entity scope is captured with every action; navigation never owns execution. */
(() => {
  'use strict';
  const $ = s => document.querySelector(s), esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt = n => new Date(n).toLocaleString(), money = n => '$' + Number(n || 0).toFixed(2);
  let state, online = false, stream, toastTimer, filter = '', mode = 'all', pendingG = false;
  let view = { project: '', sprint: '', tab: 'overview', page: 'projects' };
  const remembered = JSON.parse(sessionStorage.getItem('jc.views') || '{}'), drafts = {}, visited = {}, diffCache = {};
  const project = () => state?.projects.find(p => p.id === view.project), sprint = () => project()?.sprints.find(s => s.id === view.sprint);
  const badge = status => `<span class="pill ${esc(status)}">${esc(status)}</span>`;
  const btn = (label, action, attrs = '', cls = '') => `<button type="button" class="${cls}" data-action="${action}" ${attrs}>${label}</button>`;
  const need = s => ['blocked','paused','ready'].includes(s.state);
  function toast(text) { $('#toast').textContent = text; $('#toast').classList.add('visible'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.remove('visible'), 7000); }
  async function api(url, data) {
    const r = await fetch(url, data === undefined ? {} : {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    const v = await r.json(); if (!r.ok) throw new Error(v.error || 'Request failed'); return v;
  }
  async function command(type, payload = {}, p = project(), s = sprint()) {
    return api('/api/command', {commandId:crypto.randomUUID(),type,projectId:p?.id,sprintId:s?.id,revision:s?.revision,payload});
  }
  function remember() { if (view.project) remembered[view.project] = {...view,scroll:$('#main').scrollTop,drawerScroll:$('#drawer').scrollTop}; sessionStorage.setItem('jc.views',JSON.stringify(remembered)); }
  function navigate(p, s, tab) {
    const closed = s === '' ? view.sprint : '';
    remember(); view = p ? {...(remembered[p] || {project:p,sprint:'',tab:'overview',page:'projects'}),project:p} : {project:'',sprint:'',tab:'overview',page:'projects'};
    if (s !== undefined) view.sprint = s; if (tab) view.tab = tab;
    location.hash = new URLSearchParams({project:view.project,sprint:view.sprint,tab:view.tab,page:view.page}).toString(); render();
    $('#drawer').scrollTop = remembered[p]?.drawerScroll || 0;
    if (closed) document.querySelector(`[data-action="sprint"][data-id="${closed}"]`)?.focus();
    const pr = project(); if (pr && visited[p] === undefined) { visited[p] = pr.lastVisited; void command('project.visit',{sequence:state.sequence},pr,undefined).catch(e=>toast(e.message)); }
  }
  function parseHash() { const h = new URLSearchParams(location.hash.slice(1)); if (h.has('project')) view = {project:h.get('project')||'',sprint:h.get('sprint')||'',tab:h.get('tab')||'overview',page:h.get('page')||'projects'}; }
  function preserve() {
    const a = document.activeElement;
    for (const e of document.querySelectorAll('#main input[id], #main select[id], #drawer textarea[id], #drawer input[id]')) drafts[e.id] = e.value;
    return a?.id ? {id:a.id,start:a.selectionStart,end:a.selectionEnd} : null;
  }
  function restore(focus) {
    for (const [id,value] of Object.entries(drafts)) { const e=document.getElementById(id); if(e && e.matches('input,textarea,select')) e.value=value; }
    const e=focus && document.getElementById(focus.id); if(e){e.focus({preventScroll:true});try{e.setSelectionRange(focus.start,focus.end);}catch{}}
  }
  function render() {
    if (!state) return;
    const focus=preserve(), scroll=$('#drawer').scrollTop, p=project(), s=sprint();
    const waiting=state.projects.reduce((n,p)=>n+p.sprints.filter(need).length,0)+state.live.reduce((n,x)=>n+x.asks.length,0);
    $('#sidebar').innerHTML=`<div class="brand"><span>◆</span> JustCode</div><nav>${btn('All projects','home','','nav '+(!p&&view.page==='projects'?'selected':''))}${btn(`Needs you <span class="pill">${waiting}</span>`,'inbox','','nav '+(view.page==='inbox'?'selected':''))}<div class="nav-label">Your workspace</div>${[...state.projects].sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.lastVisited-a.lastVisited).map(x=>btn(`<span class="name">${x.pinned?'★ ':''}${esc(x.name)}</span><span class="pill">${x.sprints.filter(y=>y.state==='running').length || x.sprints.filter(need).length || ''}</span>`,'project',`data-id="${x.id}" aria-current="${x.id===view.project?'page':'false'}"`,'nav '+(x.id===view.project?'selected':''))).join('')}${btn('+ Add project','add-project','','nav')}</nav><div class="service"><span class="dot ${online?'':'off'}"></span>${online?'Local service connected':'Reconnecting…'}<p>Work continues when you close this tab.</p></div>`;
    if (view.page==='inbox') renderInbox(); else if (p) renderProject(p); else renderPortfolio();
    $('#drawer').hidden=!s;
    if(s){renderDrawer(p,s);$('#drawer').scrollTop=scroll;}
    restore(focus);
    const waitingAsk=state.live.some(x=>x.asks.length);
    document.title=(waitingAsk?'● ':'')+[s?.name,p?.name,view.page==='inbox'?'Needs you':'','JustCode'].filter(Boolean).join(' · ');
  }
  function renderPortfolio() {
    const all=state.projects.flatMap(p=>p.sprints), running=all.filter(s=>s.state==='running').length, waiting=all.filter(need).length;
    const selected=state.projects.filter(p=>p.name.toLowerCase().includes(filter.toLowerCase())&&(mode==='all'||p.sprints.some(s=>mode==='needs'?need(s):s.state==='running'||s.state==='queued')));
    $('#main').innerHTML=`<header class="page-head"><div><div class="eyebrow">Your development workspace</div><h1>Every project, in view.</h1><p class="muted">Give work a direction. Return when a decision needs you.</p></div>${btn('+ Add project','add-project','','primary')}</header><div class="metrics"><div class="metric"><strong>${state.projects.length}</strong><small>Projects</small></div><div class="metric"><strong>${running}</strong><small>Sprints running</small></div><div class="metric"><strong>${waiting}</strong><small>Need your attention</small></div></div><div class="toolbar"><input id="project-search" aria-label="Search projects" placeholder="Search your projects…" value="${esc(filter)}"><select id="project-filter" aria-label="Filter projects"><option value="all">All projects</option><option value="active">Active work</option><option value="needs">Needs you</option></select></div><div class="grid">${selected.map(p=>{const active=p.sprints.find(s=>s.state==='running')||p.sprints.find(need)||p.sprints[p.sprints.length-1]; const events=state.events.filter(e=>e.projectId===p.id);return `<article class="card"><div class="row between">${btn(esc(p.name),'project',`data-id="${p.id}"`,'card-title')}${btn(p.pinned?'★':'☆','pin',`data-project="${p.id}"`,'quiet')}</div><p class="mono">${esc(p.root)}</p>${!p.available?'<p class="warning">Folder unavailable</p>':active?`<p>${esc(active.goal.slice(0,160))}</p>${badge(active.state)}<p>${esc(active.phase||active.name)}</p>`:'<p>No sprints yet. Start with an outcome.</p>'}<footer>${esc(events[events.length-1]?.text||'Project ready')}</footer></article>`;}).join('')}</div>${!selected.length?`<div class="empty"><h2>${state.projects.length?'No matching projects':'Your projects belong here'}</h2><p>Register an existing Git repository, then plan a sprint with Claude.</p>${btn('+ Add project','add-project','','primary')}</div>`:''}`;
    $('#project-filter').value=mode;
  }
  function renderProject(p) {
    const since=visited[p.id]??p.lastVisited, events=state.events.filter(e=>e.projectId===p.id&&e.sequence>since).slice(-5);
    const lanes=[['draft','Planned'],['queued','Queued'],['running','Working'],['attention','Needs you'],['merged','Complete']];
    $('#main').innerHTML=`<header class="page-head"><div><div class="eyebrow">Project workspace</div><h1>${esc(p.name)}</h1><div class="mono muted">${esc(p.root)}</div></div><div class="row wrap">${btn('Notes','project-notes')}${btn('Settings','settings')}${btn('Import legacy','legacy')}${btn('+ Sprint','new-sprint','','primary')}</div></header>${!p.available?`<div class="error">Project folder is unavailable. ${btn('Relocate','relocate')}</div>`:''}<div class="links">${p.links.map(l=>`<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label)} ↗</a>`).join('')}</div>${events.length?`<section class="brief"><div class="row between"><b>Since you last visited</b>${btn('Mark read','mark-read','','quiet')}</div>${events.map(e=>`<p>${esc(e.text)}</p>`).join('')}</section>`:''}<div class="row between"><h2>Sprints</h2><small>One isolated branch · one final merge approval</small></div><div class="board">${lanes.map(([key,title])=>{const items=p.sprints.filter(s=>key==='attention'?need(s):s.state===key);return `<section class="lane"><h3>${title} · ${items.length}</h3>${items.map(s=>{const done=s.tasks.filter(t=>t.state==='verified').length;return `<article class="card">${btn(esc(s.name),'sprint',`data-id="${s.id}"`,'card-title')}<p>${esc(s.goal.slice(0,130))}</p><progress max="${s.tasks.length||1}" value="${done}" aria-label="Verified tasks"></progress><div class="row between"><small>${done}/${s.tasks.length} verified</small>${badge(s.state)}</div><footer>${esc(s.error||s.phase||'Ready to plan')}</footer></article>`;}).join('')}${!items.length?'<small class="muted">Nothing here yet</small>':''}</section>`;}).join('')}</div>${!p.sprints.length?`<div class="empty"><h2>What should this project accomplish next?</h2><p>Create a sprint, describe the goal, and ask Claude for a plan.</p>${btn('Create your first sprint','new-sprint','','primary')}</div>`:''}`;
  }
  function renderInbox(){
    const items=state.projects.flatMap(p=>p.sprints.filter(s=>need(s)||state.live.some(x=>x.id.startsWith(s.id+':')&&x.asks.length)).map(s=>({p,s})));
    $('#main').innerHTML=`<header class="page-head"><div><div class="eyebrow">Decisions, not noise</div><h1>Needs you</h1><p class="muted">Review a result, answer a question, or unblock the next step.</p></div></header><div class="stack">${items.map(({p,s})=>`<article class="card"><div class="row between"><div><small>${esc(p.name)}</small><h3>${esc(s.name)}</h3></div>${badge(s.state)}</div><p>${esc(s.error||s.phase||'A session needs your reply')}</p>${btn('Open sprint','open-scoped',`data-project="${p.id}" data-sprint="${s.id}"`,'primary')}</article>`).join('')||'<div class="empty">Nothing needs your attention.</div>'}</div>`;
  }
  function notesHtml(p,s) {
    const items=p.notes.filter(n=>!n.archived&&(!s||!n.sprintId||n.sprintId===s.id));
    return `<div class="row between"><h3>Notes & decisions</h3>${btn('+ Note','new-note')}</div><p class="muted">Confirmed constraints and relevant pinned notes inform Claude. Suggestions require your review.</p><input id="note-search" placeholder="Search notes…" aria-label="Search notes"><div id="note-list">${items.map(n=>`<article class="card note ${n.confirmed?'':'suggestion'}" data-note-search="${esc((n.title+' '+n.body).toLowerCase())}"><div class="row between"><h3>${esc(n.title)}</h3>${badge(n.confirmed?'confirmed':'suggestion')}</div><small>${esc(n.kind)} · ${n.sprintId?'Sprint':'Project'}${n.pinned?' · Pinned':''} · revision ${n.revision}</small><p class="prose">${esc(n.body)}</p>${n.head?`<p class="mono muted">Recorded at ${esc(n.head.slice(0,10))} — recheck code facts after changes</p>`:''}<div class="row wrap">${btn('Edit / confirm','edit-note',`data-id="${n.id}"`)}${s?btn('Make a task','note-task',`data-id="${n.id}"`):''}${btn('Archive','archive-note',`data-id="${n.id}"`,'quiet')}</div></article>`).join('')||'<p class="muted">No notes yet.</p>'}</div>`;
  }
  function renderDrawer(p,s){
    const tabs=['overview','tasks','chat','changes','memory','activity'];
    $('#drawer').innerHTML=`<header class="drawer-head"><div class="row between"><div class="grow"><div class="current-scope">${esc(p.name)} / ${esc(s.name)}</div><h2>${esc(s.name)}</h2></div>${badge(s.state)}${btn('×','close-drawer','aria-label="Close sprint drawer"','drawer-close quiet')}</div><small>Target: ${esc(s.target)} · ${money(s.costUsd)} estimated / ${money(s.budgetUsd)} budget</small></header><nav class="tabbar" aria-label="Sprint sections">${tabs.map(t=>btn(t[0].toUpperCase()+t.slice(1),'tab',`data-tab="${t}" aria-current="${view.tab===t?'page':'false'}"`,view.tab===t?'selected':'')).join('')}</nav><div class="drawer-body">${s.error?`<div class="error">${esc(s.error)}</div><div class="spacer"></div>`:''}${drawerContent(p,s)}</div>`;
  }
  function drawerContent(p,s){
    const run=state.live.filter(x=>x.id.startsWith(s.id+':'));
    const asks=run.flatMap(x=>x.asks.map(a=>`<article class="card"><h3>${a.kind==='question'?'Claude has a question':'Permission needed'}</h3><p class="prose">${esc(a.questions?.map(q=>q.question+'\n'+q.options.map(o=>o.label+': '+o.description).join('\n')).join('\n\n')||a.detail)}</p><textarea id="answer-${a.id}" placeholder="Your answer or instructions" aria-label="Answer Claude"></textarea><div class="row">${btn(a.kind==='question'?'Send answer':'Allow once','answer',`data-key="${x.id}" data-id="${a.id}" data-choice="allow"`,'primary')}${btn('Deny','answer',`data-key="${x.id}" data-id="${a.id}" data-choice="deny"`)}</div></article>`)).join('');
    if(view.tab==='chat'){
      const live=run.find(x=>x.id.endsWith(':chat'));
      return `${asks}<div class="row wrap">${btn('Ask Claude to plan','plan-chat')}${btn('Use proposed plan','use-plan')}${btn('Save suggested notes','suggested-notes')}${btn('Preview context','context')}</div>${s.chat.messages.map(m=>`<div class="message ${m.role}"><small>${m.role} · ${fmt(m.at)}</small>${esc(m.text)}</div>`).join('')}${live?`<div class="message"><small>Claude is working</small>${esc(live.steps.filter(x=>x.kind==='say'||x.kind==='tool').slice(-8).map(x=>x.text).join('\n'))}</div>`:''}<form id="chat-form" class="composer"><textarea id="draft-${s.id}" placeholder="Discuss this sprint. Important decisions can be saved as notes." aria-label="Message for this sprint"></textarea><div class="row between"><small>Conversation belongs to this sprint.</small><button class="primary" ${live?'disabled':''}>Send</button></div></form>`;
    }
    if(view.tab==='tasks'){
      const lanes=[['todo','Planned'],['working','Working'],['verified','Verified']];
      const card=(t,i)=>`<article class="task"><div class="row between"><b>${i+1}. ${esc(t.title)}</b>${badge(t.state)}</div>${t.dependsOn.length?`<small class="muted">runs after #${s.tasks.findIndex(x=>x.id===t.dependsOn[0])+1}</small>`:''}<p class="prose">${esc(t.acceptance)}</p>${t.startHead?`<small class="mono">${esc(t.startHead.slice(0,10))} → ${esc(t.endHead?.slice(0,10)||'in progress')}</small>`:''}${t.handoff?`<details><summary>Checkpoint handoff</summary><p class="prose">${esc(t.handoff)}</p></details>`:''}</article>`;
      return `<div class="row wrap">${btn('+ Task','add-task')}${btn('Edit draft plan','edit-plan')}${btn('Use Claude’s plan','use-plan')}</div><div class="spacer"></div>${s.tasks.length?`<div class="board lanes-3">${lanes.map(([key,title])=>`<section class="lane"><h3>${title} · ${s.tasks.filter(t=>t.state===key).length}</h3>${s.tasks.map((t,i)=>t.state===key?card(t,i):'').join('')}</section>`).join('')}</div>`:'<p class="muted">Ask Claude for a plan or add tasks yourself.</p>'}`;
    }
    if(view.tab==='memory')return `${btn('Preview what Claude receives','context')}<div class="spacer"></div>${notesHtml(p,s)}`;
    if(view.tab==='activity')return `${asks}${run.map(x=>`<h3>${esc(x.id.split(':').pop())}</h3><pre>${esc(x.steps.slice(-30).map(t=>t.text).join('\n'))}</pre>`).join('')}<ul class="timeline">${state.events.filter(e=>e.sprintId===s.id).reverse().map(e=>`<li><time>${fmt(e.at)}</time>${esc(e.text)}</li>`).join('')}</ul>`;
    if(view.tab==='changes')return `${asks}<div class="row wrap">${btn('Load diff','diff')}${s.state==='ready'?btn('Review & merge sprint','merge','','primary'):''}</div><p class="mono">${esc(s.verifiedTarget?.slice(0,12)||s.baseHead?.slice(0,12)||'No base yet')} → ${esc(s.verifiedHead?.slice(0,12)||'Not verified')}</p><h3>Checks</h3>${s.checks.map(c=>`<div class="check ${c.ok?'pass':'fail'}">${c.ok?'✓':'×'} ${esc(c.cmd)} · ${Math.round(c.ms/1000)}s${c.tail?`<pre>${esc(c.tail)}</pre>`:''}</div>`).join('')||'<p class="muted">Checks have not run.</p>'}<h3>Review</h3><pre>${esc(s.review||'Review has not run.')}</pre>${diffCache[s.id]?`<h3>Diff</h3><pre>${esc(diffCache[s.id])}</pre>`:''}`;
    return `${asks}<h3>Goal</h3><p class="prose">${esc(s.goal)}</p><h3>Acceptance criteria</h3><p class="prose">${esc(s.acceptance)}</p><p>${s.tasks.filter(t=>t.state==='verified').length} / ${s.tasks.length} tasks verified · Plan revision ${s.revision}</p><div class="row wrap">${['running','queued'].includes(s.state)?btn('Pause sprint','pause','','danger'):s.state==='ready'?btn('Review & merge sprint','merge','','primary'):s.state!=='merged'?`${s.approvedRevision===s.revision?btn('Resume sprint','resume','','primary'):btn('Approve plan & run','approve','','primary')}${btn('Plan with Claude','goto-chat')}`:''}</div><div class="spacer"></div><p class="muted">Tasks run sequentially in an isolated sprint worktree. Verified checkpoints stay there until you approve the final merge.</p>${s.worktree?`<p class="mono">${esc(s.worktree)}</p>`:''}${s.phase?`<p>${esc(s.phase)}</p>`:''}`;
  }
  function dialog(title, fields, submit, label='Save') {
    const d=$('#dialog'); d.innerHTML=`<form><h2>${esc(title)}</h2>${fields}<p class="error" id="form-error" hidden></p><div class="row between"><button type="button" data-action="cancel-dialog">Cancel</button><button class="primary">${esc(label)}</button></div></form>`;
    if(!d.open)d.showModal();
    d.querySelector('form').onsubmit=async e=>{e.preventDefault();const b=d.querySelector('button.primary');b.disabled=true;try{await submit(new FormData(e.target));d.close();}catch(err){$('#form-error').hidden=false;$('#form-error').textContent=err.message;b.disabled=false;}};
  }
  const field=(name,label,value='',area=false)=>`<label for="form-${name}">${label}</label>${area?`<textarea id="form-${name}" name="${name}" required>${esc(value)}</textarea>`:`<input id="form-${name}" name="${name}" value="${esc(value)}" required>`}`;
  function noteDialog(p,s,n){dialog(n?'Edit note':'New note',`${field('title','Title',n?.title)}${field('body','Note',n?.body,true)}<label>Kind</label><select name="kind">${['decision','constraint','fact','question','discovery','next'].map(k=>`<option ${n?.kind===k?'selected':''}>${k}</option>`).join('')}</select><label><input type="checkbox" name="confirmed" ${n?.confirmed?'checked':''}> Confirm this as authoritative context</label><label><input type="checkbox" name="pinned" ${n?.pinned?'checked':''}> Pin to project context</label>`,f=>command('note.save',{id:n?.id,revision:n?.revision,title:f.get('title'),body:f.get('body'),kind:f.get('kind'),sprintId:n?n.sprintId:s?.id,confirmed:f.has('confirmed'),pinned:f.has('pinned')},p,s));}
  document.addEventListener('click',async event=>{
    const b=event.target.closest('[data-action]');if(!b)return;
    const p=project(),s=sprint(),a=b.dataset.action;
    try{
      if(a==='home'){navigate('');return;}
      if(a==='inbox'){remember();view={project:'',sprint:'',tab:'overview',page:'inbox'};location.hash='project=&page=inbox';render();return;}
      if(a==='project'){navigate(b.dataset.id);return;}
      if(a==='open-scoped'){navigate(b.dataset.project,b.dataset.sprint,'activity');return;}
      if(a==='sprint'){navigate(p.id,b.dataset.id,'overview');$('#drawer').querySelector('button').focus();return;}
      if(a==='tab'){navigate(p.id,s.id,b.dataset.tab);return;}
      if(a==='close-drawer'){navigate(p.id,'');return;}
      if(a==='cancel-dialog'){$('#dialog').close();return;}
      if(a==='add-project'){dialog('Add a local project',field('root','Absolute repository folder',''),async f=>{const r=await command('project.add',{root:f.get('root')});state=await api('/api/state');navigate(r.projectId,'');},'Add project');return;}
      if(a==='pin'){await command('project.pin',{},state.projects.find(x=>x.id===b.dataset.project),undefined);return;}
      if(a==='mark-read'){visited[p.id]=state.sequence;await command('project.visit',{sequence:state.sequence});render();return;}
      if(a==='relocate'){dialog('Relocate project',field('root','New folder',p.root),f=>command('project.relocate',{root:f.get('root')},p,undefined));return;}
      if(a==='new-sprint'){dialog('Start a sprint',field('name','Sprint name')+field('goal','What should be accomplished?','',true)+field('acceptance','How will you know it is done?','',true)+field('target','Target branch','main'),async f=>{const r=await command('sprint.create',Object.fromEntries(f),p,undefined);state=await api('/api/state');navigate(p.id,r.sprintId,'chat');},'Create sprint');return;}
      if(a==='settings'){dialog('Project settings',field('name','Project name',p.name)+field('model','Claude model alias or ID (must be available to your account)',p.model)+`<label>Effort</label><select name="effort">${['low','medium','high','xhigh','max'].map(x=>`<option ${p.effort===x?'selected':''}>${x}</option>`).join('')}</select>`+field('checks','Verification: auto or one command per line',p.checks,true)+`<label>Links: one “label | https://…” per line</label><textarea name="links">${esc(p.links.map(l=>l.label+' | '+l.url).join('\n'))}</textarea>`,f=>command('project.settings',{...Object.fromEntries(f),links:String(f.get('links')).split('\n').filter(x=>x.trim()).map(x=>{const i=x.indexOf('|');return {label:x.slice(0,i).trim(),url:x.slice(i+1).trim()};})},p,undefined));return;}
      if(a==='project-notes'){dialog('Project notes',notesHtml(p),async()=>{},'Close');return;}
      if(a==='legacy'){const r=await command('legacy.list',{},p,undefined);if(!r.sprints.length){toast('No legacy board sprints in this project.');return;}dialog('Import a legacy sprint',`<p class="muted">Copies open tasks as an unapproved draft. The legacy board is not changed.</p><label>Sprint</label><select name="id">${r.sprints.map(x=>`<option value="${esc(x.id)}">${esc(x.name)} (${x.open} open)</option>`).join('')}</select>`,async f=>{const out=await command('legacy.import',{id:f.get('id')},p,undefined);state=await api('/api/state');navigate(p.id,out.sprintId,'tasks');},'Import');return;}
      if(a==='new-note'){noteDialog(p,s);return;}
      if(a==='edit-note'){noteDialog(p,s,p.notes.find(n=>n.id===b.dataset.id));return;}
      if(a==='archive-note'){const n=p.notes.find(n=>n.id===b.dataset.id);await command('note.archive',{id:n.id,revision:n.revision});return;}
      if(a==='note-task'){const n=p.notes.find(n=>n.id===b.dataset.id);dialog('Turn note into a draft task',field('title','Task title',n.title)+field('acceptance','Acceptance criteria',n.body,true),f=>command('sprint.task.add',Object.fromEntries(f),p,s));return;}
      if(a==='goto-chat'){navigate(p.id,s.id,'chat');return;}
      if(a==='plan-chat'){await command('sprint.chat',{text:'Read this project and the sprint goal. Propose a small ordered implementation plan with acceptance criteria in a justcode-plan block. Ask only material unresolved questions. Do not implement yet.'},p,s);return;}
      if(a==='suggested-notes'){await command('sprint.notes.import',{},p,s);navigate(p.id,s.id,'memory');return;}
      if(a==='use-plan'){await command('sprint.plan',{fromChat:true},p,s);navigate(p.id,s.id,'tasks');return;}
      if(a==='add-task'){dialog('Add a task',field('title','Title')+field('acceptance','Acceptance criteria','',true),f=>command('sprint.task.add',Object.fromEntries(f),p,s));return;}
      if(a==='edit-plan'){dialog('Edit draft tasks',field('tasks','One task per line: title | acceptance criteria',s.tasks.map(t=>t.title+' | '+t.acceptance).join('\n'),true),f=>command('sprint.plan',{tasks:String(f.get('tasks')).split('\n').filter(x=>x.trim()).map(x=>{const i=x.indexOf('|');if(i<0)throw new Error('Use title | acceptance on each line.');return {title:x.slice(0,i).trim(),acceptance:x.slice(i+1).trim()};})},p,s));return;}
      if(a==='approve'){dialog('Approve this sprint plan',`<p>${esc(s.goal)}</p><ol>${s.tasks.map(t=>`<li><b>${esc(t.title)}</b><p>${esc(t.acceptance)}</p></li>`).join('')}</ol><p>Claude may implement, run the configured checks, review, and create isolated checkpoints. You approve the final merge separately.</p>${field('budgetUsd','Sprint budget in estimated API-equivalent USD',s.budgetUsd)}`,f=>command('sprint.approve',{budgetUsd:Number(f.get('budgetUsd'))},p,s),'Approve & run');return;}
      if(a==='resume'){await command('sprint.resume',{},p,s);return;}
      if(a==='pause'){await command('sprint.pause',{},p,s);return;}
      if(a==='answer'){await command('sprint.answer',{key:b.dataset.key,id:b.dataset.id,choice:b.dataset.choice,message:document.getElementById('answer-'+b.dataset.id)?.value},p,s);return;}
      if(a==='context'){const r=await command('sprint.context',{},p,s);dialog('Context preview',`<p class="muted">Selected durable context; the resumed Claude conversation also retains its own history.</p><pre>${esc(r.text)}</pre>`,async()=>{},'Close');return;}
      if(a==='diff'){const r=await command('sprint.diff',{},p,s);diffCache[s.id]=r.text||'No changes.';render();return;}
      if(a==='merge'){const r=await command('sprint.diff',{},p,s);dialog('Approve final sprint merge',`<p>Merge <b>${esc(s.name)}</b> into <b>${esc(s.target)}</b>?</p><p class="mono">${esc(s.verifiedTarget)} → ${esc(s.verifiedHead)}</p><p>All tasks are checkpointed. Checks and review apply to this candidate. Changed heads or a dirty target checkout block the merge.</p><pre>${esc(r.text||'No diff')}</pre>`,()=>command('sprint.merge',{head:s.verifiedHead,target:s.verifiedTarget},p,s),'Approve & merge');return;}
    }catch(e){toast(e.message);}
  });
  document.addEventListener('submit',async e=>{if(e.target.id!=='chat-form')return;e.preventDefault();const p=project(),s=sprint(),box=document.getElementById('draft-'+s.id),text=box.value.trim();if(!text)return;try{await command('sprint.chat',{text},p,s);box.value='';drafts[box.id]='';}catch(err){toast(err.message);}});
  document.addEventListener('input',e=>{if(e.target.id==='project-search'){filter=e.target.value;render();}if(e.target.id==='note-search'){const q=e.target.value.toLowerCase();document.querySelectorAll('[data-note-search]').forEach(n=>n.hidden=!n.dataset.noteSearch.includes(q));}});
  document.addEventListener('change',e=>{if(e.target.id==='project-filter'){mode=e.target.value;render();}});
  window.addEventListener('hashchange',()=>{parseHash();render();});
  window.addEventListener('beforeunload',remember);
  document.addEventListener('keydown',e=>{
    if($('#dialog').open||e.metaKey||e.ctrlKey||e.altKey)return;
    if(e.key==='Escape'&&view.sprint){navigate(view.project,'');return;}
    if(e.target.matches('input,textarea,select'))return;
    const afterG=pendingG;pendingG=false;
    if(e.key==='/'){e.preventDefault();($('#note-search')||$('#project-search'))?.focus();}
    else if(afterG&&e.key==='h')navigate('');
    else if(afterG&&e.key==='i')document.querySelector('[data-action="inbox"]').click();
    else if(e.key==='g'){pendingG=true;setTimeout(()=>pendingG=false,800);}
  });
  async function boot(){
    const params=new URLSearchParams(location.hash.slice(1)),token=params.get('connect');
    if(token){history.replaceState(null,'','/');await api('/api/bootstrap',{token});}
    parseHash();state=await api('/api/state');online=true;render();
    stream=new EventSource('/api/events');stream.onmessage=e=>{state=JSON.parse(e.data);online=true;render();};stream.onerror=()=>{online=false;render();};
  }
  boot().catch(e=>{$('#main').innerHTML=`<div class="empty"><div class="eyebrow">JustCode local control center</div><h1>Connect to your workspace</h1><p>${esc(e.message)}</p><p>Run <code>just-code-ai open</code> for a fresh sign-in link.</p></div>`;});
})();
