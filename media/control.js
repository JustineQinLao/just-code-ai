/* JustCode simple center: one chat per project, a main chat, changes with approve/undo, run app, saved prompts.
   The service owns all work; this page only renders the snapshot and sends commands. */
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let state, online = false, fresh = false, toastTimer, lastRoute = '';
  // Answers on their way (sending), risky commands waiting for a second click (confirming), the first time each
  // waiting item was seen (the server sends no time), and the Overview's inbox view.
  const sending = {}, confirming = {}, failed = {}, seenAt = {};
  let inboxAll = false, wantInbox = false, loaded = false;
  const JCI = window.JCInbox;
  const openKeep = {};
  document.addEventListener('toggle', e => { const k = e.target.dataset?.keep; if (k) openKeep[k] = e.target.open; }, true);
  const drafts = {}, picks = {}, diffs = {}, appChecked = {}, checkingApp = {};
  let route = { v: '', p: '', job: '' };
  const phone = () => matchMedia('(max-width: 760px)').matches;

  /* ---------- data helpers ---------- */
  const P = id => state.projects.find(p => p.id === id);
  const liveOf = key => state.work.live.find(x => x.id === key);
  // Plain `choices` blocks (a question line, then "* option" lines) are what some user skills make Claude write;
  // they become the same answer buttons, with a "(Recommended)" option first and picked.
  const choices = text => {
    const m = /```choices[^\n]*\n([\s\S]*?)```/.exec(text || ''); if (!m) return null; const qs = [];
    for (const raw of m[1].split('\n')) {
      const l = raw.trim(); if (!l) continue;
      const o = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(l);
      if (o) { if (!qs.length) qs.push({ q: 'Pick one', options: [] }); qs[qs.length - 1].options.push(o[1]); } else qs.push({ q: l, options: [] });
    }
    const ok = qs.filter(q => q.options.length).map(q => { const r = q.options.findIndex(x => /\((recommended|suggested)\)/i.test(x)); if (r > 0) q.options.unshift(...q.options.splice(r, 1)); return q; });
    return ok.length ? ok : null;
  };
  const block = (text, kind) => { const m = new RegExp('```justcode-' + kind + '\\s*([\\s\\S]*?)```').exec(text || ''); try { const v = JSON.parse(m?.[1] ?? 'null'); if (Array.isArray(v) && v.length) return v; } catch { /* not JSON */ } return kind === 'ask' ? choices(text) : null; };
  const lastMsg = t => t.messages[t.messages.length - 1];
  const pendingBlock = t => { const m = lastMsg(t); return m?.role === 'assistant' ? (block(m.text, 'ask') ? 'ask' : block(m.text, 'plan') ? 'plan' : '') : ''; };
  const ready = p => p.jobs.filter(j => j.state === 'ready');
  const passed = j => !j.checks || j.checks.every(c => c.ok);
  // Sprints: open = not merged. Their Claude sessions are keyed "<sprintId>:chat|build|review" in state.live.
  const openSprints = p => (p.sprints || []).filter(s => s.state !== 'merged');
  const sprintLive = s => (state.live || []).filter(x => x.id.startsWith(s.id + ':'));
  const stopped = s => s.state === 'blocked' || (s.state === 'paused' && !!s.error);
  function status(p) {
    const live = liveOf(p.id + ':talk'), app = state.work.apps[p.id];
    if (live?.asks.length) return ['need', 'Claude needs your OK'];
    if (live) return ['busy', 'Claude is working…'];
    if (bgOf(p.id + ':talk')) return ['busy', 'Running in the background…'];
    if (!p.available) return ['bad', 'Folder not found'];
    const r = ready(p).length, pend = pendingBlock(p.talk), last = lastMsg(p.talk);
    if (pend) return ['need', pend === 'ask' ? 'Question for you' : 'Plan ready: press Start'];
    if (r) return ['need', `${r} change${r > 1 ? 's' : ''} to approve`];
    const sp = openSprints(p);
    if (sp.some(s => sprintLive(s).some(x => x.asks.length))) return ['need', 'Sprint needs your OK'];
    if (sp.some(s => s.state === 'ready')) return ['need', 'Sprint ready to merge'];
    if (sp.some(s => s.state === 'running' || s.state === 'queued')) return ['busy', 'Sprint running'];
    if (sp.some(stopped)) return ['bad', 'Sprint stopped'];
    if (last?.role === 'error') return ['bad', 'Something went wrong'];
    if (app?.state === 'failed' && app.busy?.service && app.busy.mine) return ['run', 'App runs in the background'];
    if (app?.state === 'failed') return ['bad', 'App did not start'];
    if (app?.state === 'running') return ['run', 'App running'];
    return ['', 'Idle'];
  }
  // Project order and hiding are kept by the service, so every device shows the same list.
  let arrange = false;
  const visibleOnes = () => state.projects.filter(p => !p.hidden), hiddenOnes = () => state.projects.filter(p => p.hidden);
  // The moved project takes the place of the target (drag, or the neighbour for up/down).
  function reorder(id, targetId) {
    const ids = state.projects.map(p => p.id), from = ids.indexOf(id), to = ids.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return Promise.resolve();
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    return command('project.order', { ids });
  }
  const arrangeBtns = p => { const v = visibleOnes(), i = v.findIndex(x => x.id === p.id);
    return `<span class="row arr">${btn('▲', 'proj-move', `data-p="${p.id}" data-dir="up" aria-label="Move ${esc(p.name)} up"${i <= 0 ? ' disabled' : ''}`, 'g icon')}${btn('▼', 'proj-move', `data-p="${p.id}" data-dir="down" aria-label="Move ${esc(p.name)} down"${i >= v.length - 1 ? ' disabled' : ''}`, 'g icon')}${btn('Hide', 'proj-hide', `data-p="${p.id}" data-hidden="1"`, 'g sm')}</span>`; };
  // A project's chat and its sprints each get their own line, so a waiting chat never hides a running sprint.
  // Kinds: need (waiting on you), busy (working), bad (stopped or failed), '' (idle).
  function chatLine(p) {
    const k = p.id + ':talk';
    if (liveOf(k)?.asks.length) return ['need', 'Chat: Claude needs your OK'];
    if (liveOf(k)) return ['busy', 'Chat: Claude is working…'];
    if (bgOf(k)) return ['busy', 'Chat: running in the background…'];
    if (!p.available) return ['bad', 'Folder not found'];
    const r = ready(p).length, pend = pendingBlock(p.talk);
    if (pend) return ['need', pend === 'ask' ? 'Chat: question for you' : 'Chat: plan ready, press Start'];
    if (r) return ['need', `Chat: ${r} change${r > 1 ? 's' : ''} to approve`];
    if (lastMsg(p.talk)?.role === 'error') return ['bad', 'Chat: something went wrong'];
    return ['', 'Chat idle'];
  }
  const taskNo = s => { const n = s.tasks.length, done = s.tasks.filter(t => t.state === 'verified' || t.state === 'done').length; return `task ${Math.min(done + 1, n)} of ${n}`; };
  function sprintLine(p) {
    const sp = openSprints(p), name = s => s.name;
    const a = sp.find(s => sprintLive(s).some(x => x.asks.length)); if (a) return ['need', `Sprint ${name(a)}: needs your OK`];
    const r = sp.find(s => s.state === 'ready'); if (r) return ['need', `Sprint ${name(r)}: ready to merge`];
    const run = sp.find(s => s.state === 'running' || s.state === 'queued'); if (run) return ['busy', `Sprint ${name(run)}: ${run.state === 'queued' ? 'queued' : taskNo(run)}`];
    const st = sp.find(stopped); if (st) return ['bad', `Sprint ${name(st)}: stopped`];
    const pa = sp.find(s => s.state === 'paused'); if (pa) return ['', `Sprint ${name(pa)}: paused`];
    return ['', 'No sprint running'];
  }
  const RANK = { need: 0, busy: 1, bad: 2, '': 3 };
  const rankOf = p => Math.min(RANK[chatLine(p)[0]], RANK[sprintLine(p)[0]]);
  // Everything running now, across projects: chats, sprints, background tasks. Each carries its own exact key.
  function runningItems() {
    const out = [];
    for (const x of state.work.live) { const pid = x.id.split(':')[0], p = P(pid); if (x.id !== 'main' && !p) continue; out.push({ kind: 'chat', key: x.id, p, title: p ? `${p.name} · Chat` : 'Main chat', detail: x.asks.length ? 'Waiting for your OK' : (x.steps[x.steps.length - 1] || 'Working…').slice(0, 120) }); }
    for (const p of state.projects) for (const sp of openSprints(p)) {
      if (sp.state === 'running' || sp.state === 'queued') out.push({ kind: 'sprint', p, s: sp, title: `${p.name} · ${sp.name}`, detail: sp.state === 'queued' ? 'Queued' : `Building ${taskNo(sp)}` });
      else if (sp.state === 'paused' && !sp.error) out.push({ kind: 'paused', p, s: sp, title: `${p.name} · ${sp.name}`, detail: 'Paused, work kept' });
    }
    for (const b of state.work.background || []) { const p = P(b.id.split(':')[0]); if (p && b.tasks?.length) out.push({ kind: 'bg', p, title: `${p.name} · Background`, detail: b.tasks.map(t => t.description || t.name).join(', ').slice(0, 120), at: b.tasks[0].started }); }
    return out;
  }
  function waiting() {
    const out = [];
    for (const x of state.work.live) for (const a of x.asks) { const pid = x.id.split(':')[0]; out.push({ kind: 'ask', p: P(pid), key: x.id, a }); }
    for (const p of state.projects) {
      const pend = pendingBlock(p.talk); if (pend && !liveOf(p.id + ':talk')) out.push({ kind: pend === 'ask' ? 'question' : 'plan', p });
      for (const j of ready(p)) out.push({ kind: 'job', p, j });
      if (lastMsg(p.talk)?.role === 'error' && !liveOf(p.id + ':talk')) out.push({ kind: 'error', p, text: lastMsg(p.talk).text });
      for (const sp of openSprints(p)) {
        for (const x of sprintLive(sp)) for (const a of x.asks) out.push({ kind: 'sprint-ask', p, s: sp, key: x.id, a });
        if (sp.state === 'ready' || stopped(sp)) out.push({ kind: 'sprint', p, s: sp });
      }
    }
    for (const it of out) {
      const m = lastMsg(it.p?.talk || { messages: [] });
      it.id = it.a ? it.a.id : it.j ? it.j.id : it.s ? `s:${it.s.id}:${it.s.state}` : `${it.kind}:${it.p?.id}:${m?.id}`;
      if (it.kind === 'sprint') it.stopped = stopped(it.s);
      if (!(it.id in seenAt)) seenAt[it.id] = loaded ? Date.now() : 0;
      it.at = it.a?.at || it.j?.updated || it.s?.updated || (m?.at && ['error', 'question', 'plan'].includes(it.kind) ? m.at : seenAt[it.id] || undefined);
    }
    return JCI.sort(out);
  }
  const findAsk = (key, id) => [...(state.work?.live || []), ...(state.live || [])].find(x => x.id === key)?.asks.find(a => a.id === id);
  const askIds = () => new Set([...(state.work?.live || []), ...(state.live || [])].flatMap(x => x.asks.map(a => a.id)));
  // The outcome of answers and confirmations, checked on every new snapshot.
  function settle() {
    const ids = askIds();
    for (const id of Object.keys(sending)) {
      const x = sending[id];
      if (ids.has(id)) { if (x.done && Date.now() - x.at > 30_000) delete sending[id]; continue; }
      if (!x.handled) toast(x.done ? `Sent to ${x.project}` : 'Request no longer pending');
      delete sending[id];
    }
    for (const id of Object.keys(confirming)) if (!ids.has(id) || (findAskById(id)?.detail || '') !== confirming[id].detail) { delete confirming[id]; toast('This request ended before you confirmed. Nothing ran.'); }
    for (const id of Object.keys(failed)) if (!ids.has(id)) delete failed[id];
  }
  const findAskById = id => [...(state.work?.live || []), ...(state.live || [])].flatMap(x => x.asks).find(a => a.id === id);
  // One answer: the card shows Sending…, then Checking status… after 10 s without a reply. Never sent twice.
  async function sendAnswer(id, project, fn) {
    delete failed[id]; delete confirming[id];
    sending[id] = { at: Date.now(), project: project || 'the project' };
    render(); const t = setTimeout(() => render(), 10_100);
    try { await fn(); if (sending[id]) sending[id].done = true; }
    catch (err) {
      if (/expired/i.test(err.message)) { if (sending[id]) sending[id].handled = true; toast('Already handled'); }
      else { delete sending[id]; failed[id] = err.message; toast(err.message); }
    }
    clearTimeout(t); render();
  }
  const sendState = id => { const x = sending[id]; if (!x) return ''; if (x.handled) return `<div class="banner ok"><b>Already handled</b><span class="sm">This was answered somewhere else. Nothing more to do.</span></div>`; return `<span class="row sm muted sendst" role="status"><span class="spin"></span>${!x.done && Date.now() - x.at > 10_000 ? 'Checking status… No reply yet. JustCode never sends twice; this card updates on its own.' : 'Sending…'}</span>`; };
  // Allow / Deny for one permission prompt. Risky or unclear commands need a second click on "Yes, run it".
  function allowButtons(key, a, sp = '', showRisk = true) {
    const id = a.id, st = sendState(id); if (st) return st;
    const d = `${sp} data-key="${key}" data-id="${id}"`, r = a.kind === 'question' ? '' : JCI.risk(a.detail), c = confirming[id];
    const err = failed[id] ? `<div class="banner bad"><b>Couldn't send</b><span class="sm">${esc(failed[id])} Nothing was run.</span></div>` : '';
    if (c) return `<div class="banner ${r === 'risky' ? 'bad' : 'flag'} cfm" role="alertdialog" aria-label="Confirm command"><div class="col grow"><b>Run this exactly as shown?</b><span class="sm">${r === 'risky' ? 'This command can delete files or change your system.' : 'This command is hard to read at a glance.'} The check helps but is not a guarantee.</span></div><span class="row">${btn('Yes, run it', 'allow-yes', `${d} data-choice="allow"`, 'p')}${btn('Cancel', 'allow-cancel', `data-id="${id}"`, 'g')}</span></div>`;
    return `${err}${r && showRisk ? `<span class="row">${chip(r === 'risky' ? 'bad' : 'pend', r === 'risky' ? 'Risky' : 'Unclear')}</span>` : ''}${btn('Allow once', sp ? 'sprint-allow' : 'allow', `${d} data-choice="allow"`, 'p')}${btn('Deny', sp ? 'sprint-allow' : 'allow', `${d} data-choice="deny"`)}`;
  }

  /* ---------- transport ---------- */
  function toast(t) { $('#toast').textContent = t; $('#toast').classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.remove('on'), 4000); }
  async function api(url, data) {
    const r = await fetch(url, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const v = await r.json().catch(() => ({}));
    if (r.status === 401) { signedOut(v.error, v.command); throw new Error(v.error || 'Signed out.'); }
    if (!r.ok) throw new Error(v.error || 'Request failed'); return v;
  }
  let stream;
  let signedOutShown = false;
  function signedOut(why, cmd) {
    signedOutShown = true;
    stream?.close(); state = null; $('#rail').innerHTML = ''; $('#top').innerHTML = '<div class="logo"><span class="mk">{}</span>JustCode</div>';
    $('#main').innerHTML = `<div class="empty"><h1>Sign in again</h1><p class="muted">${esc(why || 'Your sign-in ended, for example because JustCode restarted.')}</p>${cmd ? `<p>Paste this in Terminal for a fresh link:</p><div class="cmdbox"><code>${esc(cmd)}</code><button type="button" class="btn p" id="copycmd">Copy</button></div><p class="sm muted">Open Terminal: press ⌘ Space, type Terminal, press Return. Paste with ⌘ V, then Return.</p>` : `<p>Scan the QR code on your computer to sign in.</p>`}</div>`;
    $('#copycmd')?.addEventListener('click', async e => { try { await navigator.clipboard.writeText(cmd); } catch { const t = document.createElement('textarea'); t.value = cmd; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); } e.target.textContent = 'Copied'; });
  }
  const command = (type, payload = {}, projectId) => api('/api/command', { commandId: crypto.randomUUID(), type, projectId, payload });
  const sprintCmd = (type, p, s, payload = {}) => api('/api/command', { commandId: crypto.randomUUID(), type, projectId: p.id, sprintId: s.id, revision: s.revision, payload });

  /* ---------- routing ---------- */
  function go(v, p = '', job = '') { if (v === 'main') { mainOpen = true; localStorage.setItem('jc-main', '1'); v = 'home'; } if (v === 'waiting' || v === 'list') { wantInbox = v === 'waiting'; v = 'home'; } if (v === 'chat') { v = 'board'; drawerOpen = true; localStorage.setItem('jc-drawer', '1'); } if (v === 'sprints') v = 'board'; route = { v, p, job }; const h = new URLSearchParams(Object.entries(route).filter(([, x]) => x)).toString(); if (location.hash.slice(1) !== h) history.pushState(null, '', '#' + h); render(true); }
  function parseHash() { const h = new URLSearchParams(location.hash.slice(1)); route = { v: h.get('v') || '', p: h.get('p') || '', job: h.get('job') || '' }; if (route.v === 'chat' || route.v === 'sprints') route.v = 'board'; if (route.v === 'main') { mainOpen = true; localStorage.setItem('jc-main', '1'); route.v = 'home'; } if (route.v === 'waiting' || route.v === 'list') { wantInbox = route.v === 'waiting'; route.v = 'home'; } }

  /* ---------- pieces ---------- */
  // Buttons that act on a running chat or sprint are off until fresh status has arrived (never answer a stale card).
  const LOCK = new Set(['allow', 'allow-yes', 'sprint-allow', 'allow-always', 'q-send', 'stop', 'sprint-pause', 'sprint-resume', 'approve', 'undo', 'start']);
  const btn = (label, act, data = '', cls = '') => `<button type="button" class="btn ${cls}" data-act="${act}" ${data}${!fresh && LOCK.has(act) ? ' disabled title="Reconnecting…"' : ''}>${label}</button>`;
  const chip = (k, t) => `<span class="chip ${k}">${esc(t)}</span>`;
  // Markdown as Claude writes it: headings, lists, tables, quotes, code, links. Everything is escaped first; only
  // these tags are produced, and links must be http(s).
  const inline = t => esc(t)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  const cells = l => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim());
  function format(text) {
    const lines = String(text || '').replace(/```(?:justcode-(?:ask|plan|sprint|commit)|choices)[\s\S]*?```/g, '').replace(/\r/g, '').split('\n'), out = [];
    for (let i = 0; i < lines.length;) {
      const l = lines[i];
      if (/^\s*```/.test(l)) { const body = []; i++; while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]); i++; out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`); continue; }
      if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
        const head = cells(l), align = cells(lines[i + 1]).map(c => /^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''); i += 2; const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
        const td = (tag, c, k) => `<${tag}${align[k] ? ` class="al-${align[k]}"` : ''}>${inline(c)}</${tag}>`;
        out.push(`<div class="tablewrap"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`); continue;
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(l); if (h) { out.push(`<h${h[1].length + 2} class="mdh">${inline(h[2])}</h${h[1].length + 2}>`); i++; continue; }
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) {
        const ordered = /^\s*\d/.test(l), items = [];
        while (i < lines.length && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) { let item = lines[i++].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''); while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) item += ' ' + lines[i++].trim(); items.push(item); }
        out.push(`<${ordered ? 'ol' : 'ul'} class="mdl">${items.map(x => `<li>${inline(x.replace(/^\[( |x)\]\s*/i, (m, c) => c.trim() ? '✓ ' : '☐ '))}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`); continue;
      }
      if (/^\s*>\s?/.test(l)) { const q = []; while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, '')); out.push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`); continue; }
      if (/^\s*(?:---+|\*\*\*+)\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
      if (!l.trim()) { i++; continue; }
      const para = []; while (i < lines.length && lines[i].trim() && !/^\s*(```|\||#{1,4}\s|>|(?:[-*+]|\d+[.)])\s)/.test(lines[i])) para.push(lines[i++]);
      if (!para.length) para.push(lines[i++]);
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
    return out.join('');
  }
  const filesTag = j => { const f = j.files || [], a = f.reduce((n, x) => n + x.add, 0), d = f.reduce((n, x) => n + x.del, 0); return `<span class="tag">${f.length} file${f.length === 1 ? '' : 's'} · +${a} −${d}</span>`; };
  function jobLine(p, j) {
    const st = j.state === 'applied' ? chip('ok', j.direct ? 'Changed in your folder' : `Added to ${j.target}`) : j.state === 'undone' ? chip('', 'Undone') : !passed(j) ? chip('bad', 'Tests failed') : chip('flag', 'Waiting for your OK');
    const tests = j.checks ? (passed(j) ? chip('ok', `Tests pass (${j.checks.length})`) : j.state !== 'ready' ? chip('bad', 'Tests failed') : '') : '';
    const acts = j.state === 'ready' ? btn('Approve', 'approve', `data-p="${p.id}" data-job="${j.id}"`, 'p') + btn('Undo', 'undo', `data-p="${p.id}" data-job="${j.id}"`, 'g')
      : j.state === 'applied' ? `<button type="button" class="lnk" data-act="undo" data-p="${p.id}" data-job="${j.id}">Undo</button>`
      : !j.reverted ? `<button type="button" class="lnk" data-act="restore" data-p="${p.id}" data-job="${j.id}">Bring it back</button>` : '';
    return `<div class="line">${st}${tests}${filesTag(j)}<button type="button" class="lnk" data-act="go" data-v="changes" data-p="${p.id}" data-job="${j.id}">See change</button>${acts}</div>${j.note ? `<div class="meta">${esc(j.note)}</div>` : ''}`;
  }
  function askCard(m, qs, scope) {
    const pick = picks[m.id] ??= qs.map(() => 0);
    return qs.map((q, i) => `<div class="qcard"><b>${i + 1}. ${esc(q.q)}</b>${(q.options || []).map((o, j) => `<button type="button" class="qopt ${pick[i] === j ? 'on' : ''}" role="radio" aria-checked="${pick[i] === j}" data-act="pick" data-m="${m.id}" data-i="${i}" data-j="${j}"><i></i><span>${esc(o)}</span></button>`).join('')}</div>`).join('')
      + `<div class="line">${btn('Send answers', 'answers', `data-m="${m.id}" data-scope="${scope}"`, 'p')}${btn('Use your suggestions', 'say', `data-scope="${scope}" data-text="Use your suggested answers."`)}</div>`;
  }
  function bubbles(talk, p) {
    const scope = p ? p.id : 'main', last = lastMsg(talk);
    return talk.messages.map(m => {
      const asks = m === last && m.role === 'assistant' ? block(m.text, 'ask') : null, plan = m === last && m.role === 'assistant' && !asks ? block(m.text, 'plan') : null;
      const job = p && m.jobId ? p.jobs.find(j => j.id === m.jobId) : null, sp = p && m.sprintId ? (p.sprints || []).find(x => x.id === m.sprintId) : null;
      return `<div class="bub ${m.role}">${m.images ? `<span class="imgtag">${svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>')} ${m.images} image${m.images === 1 ? '' : 's'}</span>` : ''}${format(m.text) || (asks ? 'A few quick questions first:' : plan ? 'Here is my plan:' : '')}${asks ? askCard(m, asks, scope) : ''}${plan ? `<ol class="steps">${plan.map(s => `<li>${esc(typeof s === 'string' ? s : s.title || JSON.stringify(s))}</li>`).join('')}</ol><div class="line">${p ? btn('Make it a sprint', 'to-sprint', `data-p="${p.id}"`, 'p') : ''}${btn(p ? 'Do it now as one job' : 'Start', 'start', `data-scope="${scope}"`, p ? 'g' : 'p')}<span class="meta">${p ? 'A sprint builds, tests and reviews each step, then you merge.' : ''}</span></div>` : ''}${job ? jobLine(p, job) : ''}${p && m.role === 'assistant' && commitsIn(m.text) ? commitCard(p, m) : ''}${sp ? `<div class="spadd"><div class="col grow"><b>${esc(sp.name)}</b><span class="sm muted">Added to the sprint board · ${sp.tasks.length} task${sp.tasks.length === 1 ? '' : 's'} · ${esc(sprintStatus(sp)[1])}</span></div>${btn('Open sprint', 'go', `data-v="board" data-p="${p.id}" data-job="${sp.id}"`, 'p sm')}</div>` : m.sprintId ? '<div class="meta">Sprint removed from the board.</div>' : ''}</div>`;
    }).join('');
  }
  // Commits the chat proposed (```justcode-commit [{message, files}]): a card that opens the Commit dialog filled in.
  function commitsIn(text) {
    const b = /```justcode-commit\s*([\s\S]*?)```/.exec(text || ''); if (!b) return null;
    try { const v = JSON.parse(b[1]); return Array.isArray(v) && v.length ? v.filter(x => x && typeof x.message === 'string' && Array.isArray(x.files)) : null; } catch { return null; }
  }
  function commitCard(p, m) {
    const gs = commitsIn(m.text);
    return `<div class="spadd"><div class="col grow"><b>${gs.length === 1 ? esc(gs[0].message.split('\n')[0]) : `${gs.length} commits proposed`}</b><span class="sm muted">${gs.length > 1 ? gs.map(x => esc(x.message.split('\n')[0])).join(' · ') : `${gs[0].files.length} file${gs[0].files.length === 1 ? '' : 's'}`}</span></div>${btn('Commit…', 'git-commit', `data-p="${p.id}" data-m="${m.id}"`, 'p sm')}</div>`;
  }
  let commitDraft = null;  // the open Commit dialog: { p, st, groups, proposed }, kept so "Add commit" keeps what was typed
  async function commitDialog(p, msgId, again) {
    const st = again ? commitDraft.st : await command('git.status', {}, p.id), files = st.files || [];
    if (!files.length) { toast('Nothing to commit: no changed files.'); return; }
    // One commit of every changed file, its message written by Haiku (cheap). You can still split with + Add commit.
    const proposed = again ? commitDraft.proposed : [];
    const groups = again ? commitDraft.groups : proposed.length ? proposed.map(x => ({ message: x.message, files: x.files })) : [{ message: '', files: files.map(f => f.path) }];
    const writing = !again && !proposed.length;
    if (!again) commitDraft = { p, st, groups, proposed, writing };
    const owner = path => groups.findIndex(gr => gr.files.some(f => f === path || path.startsWith(f.replace(/\/?$/, '/'))));
    const code = c => ({ M: 'changed', A: 'new', '??': 'new', D: 'deleted', R: 'renamed' }[c] || c);
    const opts = cur => groups.map((_, i) => `<option value="${i}" ${cur === i ? 'selected' : ''}>${groups.length === 1 ? 'Commit' : `Commit ${i + 1}`}</option>`).join('') + `<option value="-1" ${cur === -1 ? 'selected' : ''}>Leave out</option>`;
    const msgs = groups.map((gr, i) => `<label for="f-msg-${i}">${groups.length === 1 ? 'Message' : `Commit ${i + 1} message`}</label><textarea class="inp" id="f-msg-${i}" name="msg-${i}" rows="${groups.length === 1 ? 6 : 3}" placeholder="${commitDraft.writing ? 'Claude is writing the message…' : 'What changed and why'}">${esc(gr.message)}</textarea>`).join('');
    const rows = files.map((f, k) => `<div class="cfile"><span class="chip">${esc(code(f.code))}</span><span class="mono grow ell" title="${esc(f.path)}">${esc(f.path)}</span><select class="inp sel" name="file-${k}" aria-label="Commit for ${esc(f.path)}">${opts(owner(f.path))}</select></div>`).join('');
    const ahead = st.ahead ? `<p class="sm muted">${st.ahead} earlier commit${st.ahead === 1 ? '' : 's'} not pushed yet. Push after committing with the Push button.</p>` : '';
    dialog(`Commit on ${st.branch}`, `${msgs}<b class="sm">${files.length} changed file${files.length === 1 ? '' : 's'}</b><div class="cfiles">${rows}</div>${commitDraft.writing ? '<p class="sm muted"><span class="spin sm"></span> Claude is writing the message from your changes…</p>' : proposed.length ? '<p class="sm muted">Filled in by Claude. Check the messages and files.</p>' : ''}${ahead}<p class="sm muted">Only the files picked here are committed. Nothing is pushed.</p>`,
      async fd => {
        const out = groups.map((_, i) => ({ message: String(fd.get('msg-' + i) || ''), files: files.filter((f, k) => fd.get('file-' + k) === String(i)).map(f => f.path) })).filter(x => x.files.length);
        const r = await command('git.commit', { groups: out }, p.id);
        toast(`${r.commits.length} commit${r.commits.length === 1 ? '' : 's'} made on ${st.branch}.`);
      }, groups.length > 1 ? `Make ${groups.length} commits` : 'Commit', groups.length < 8 ? btn('+ Add commit', 'git-add-group', '', 'g sm') : '');
    // No proposal from the chat: Claude writes the messages (and the split) from the changes, unless you type first.
    if (writing) {
      const draft = commitDraft;
      command('git.suggest', {}, p.id).catch(() => ({ groups: [] })).then(r => {
        if (commitDraft !== draft || !$('#dialog').open) return;
        draft.writing = false;
        const typed = [...document.querySelectorAll('#dialog textarea')].some(t => t.value.trim());
        if (r.groups?.length && !typed) { draft.groups = r.groups; draft.proposed = r.groups; }
        else { readCommitForm(draft); if (!typed) toast('Claude could not write a message. Type one.'); }
        commitDialog(p, null, true);
      });
    }
  }
  // Reads the open dialog back into the draft (messages typed, files moved), adds an empty commit, and draws it again.
  function readCommitForm(d) {
    const form = $('#dialog form'); if (!form) return;
    const fd = new FormData(form), files = d.st.files;
    d.groups = d.groups.map((gr, i) => ({ message: String(fd.get('msg-' + i) ?? gr.message), files: files.filter((f, k) => fd.get('file-' + k) === String(i)).map(f => f.path) }));
  }
  function addCommitGroup() {
    const d = commitDraft; if (!d || !$('#dialog form')) return;
    readCommitForm(d); d.groups.push({ message: '', files: [] }); commitDialog(d.p, null, true);
  }
  // Background work Claude started (a test run, an agent) that outlives its reply.
  const bgOf = key => (state.work.background || []).find(x => x.id === key);
  function bgBubble(key) {
    const x = bgOf(key); if (!x) return '';
    const ago = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 1 ? 'just now' : `${m} min`; };
    const rows = x.tasks.length ? x.tasks.map(t => `<div class="meta">${esc(t.description || t.name)} · ${ago(t.started)}</div>`).join('') : '';
    return `<div class="bub assistant"><div class="working"><span class="spin"></span><div class="grow">Still running in the background. Claude will post the result here when it finishes.${rows}</div></div><div class="line">${btn('Stop', 'stop', `data-key="${key}"`)}</div></div>`;
  }
  function liveBubble(key, quiet = false) {
    const x = liveOf(key); if (!x) return bgBubble(key);
    const asks = quiet ? '' : x.asks.map(a => a.kind === 'question' && a.questions?.length ? questionCard(x.id, a) : `<div class="qcard"><b>${a.kind === 'question' ? 'Claude asks' : `Claude wants to use ${esc(String(a.tool || 'a tool').replace(/^mcp__(?:claude_ai_)?([^_]+(?:_[^_]+)*?)__/, (_, s) => s.replace(/_/g, ' ') + ': '))}`}</b><span class="mono">${esc(a.detail || (a.questions || []).map(q => q.question).join('\n'))}</span><div class="line">${allowButtons(x.id, a)}${key !== 'main' && a.kind !== 'question' && !sending[a.id] && !confirming[a.id] ? btn('Always allow in this chat', 'allow-always', `data-key="${x.id}" data-id="${a.id}"`) : ''}</div></div>`).join('');
    return `<div class="bub assistant"><div class="working"><span class="spin"></span><div class="grow">Working on it…${x.steps.length ? `<div class="meta mono">${esc(x.steps.slice(-3).join('\n').slice(-400))}</div>` : ''}</div></div>${asks}<div class="line">${btn('Stop', 'stop', `data-key="${key}"`)}</div></div>`;
  }
  // Claude's questions (AskUserQuestion), answered like in Claude Code: pick an option (or several), or type your own.
  function questionCard(key, a, sp = '') {
    const sel = picks[a.id] || (picks[a.id] = {});
    const qs = a.questions.map((q, n) => {
      const cur = sel[n] || (sel[n] = { on: [], other: '' });
      return `<div class="qq">${q.header ? `<span class="chip">${esc(q.header)}</span>` : ''}<b>${esc(q.question)}</b><span class="sm muted">${q.multiSelect ? 'Pick any.' : 'Pick one.'}</span>
        <div class="qopts">${q.options.map(o => `<button type="button" class="qopt ${cur.on.includes(o.label) ? 'on' : ''}" aria-pressed="${cur.on.includes(o.label)}" data-act="q-pick" data-ask="${a.id}" data-n="${n}" data-label="${esc(o.label)}" data-multi="${q.multiSelect ? 1 : ''}"><b>${esc(o.label)}</b>${o.description ? `<span class="sm muted">${esc(o.description)}</span>` : ''}${o.preview && cur.on.includes(o.label) ? `<pre class="qprev">${esc(o.preview)}</pre>` : ''}</button>`).join('')}</div>
        <input class="inp" id="qo-${a.id}-${n}" data-qother="${a.id}" data-n="${n}" placeholder="Or type your own answer" aria-label="Your own answer" value="${esc(cur.other)}"></div>`;
    }).join('');
    return `<div class="qcard qform"><b>Claude asks</b>${qs}${sendState(a.id) || `<div class="line">${btn('Send answers', 'q-send', `data-key="${key}" data-id="${a.id}" ${sp}`, 'p')}${btn('Skip', sp ? 'sprint-allow' : 'allow', `data-key="${key}" data-id="${a.id}" data-choice="deny" ${sp}`, 'g')}</div>`}</div>`;
  }
  function composer(scope, p) {
    const list = state.prompts.filter(x => !x.projectId || (p && x.projectId === p.id));
    const busy = !!liveOf(p ? p.id + ':talk' : 'main');
    const key = 'pr-' + scope, open = menu === key;
    const pop = open ? `<div class="popover ppop" role="menu" aria-label="Saved prompts"><b class="sm">Saved prompts</b>${list.map(x => `<button type="button" class="popt" role="menuitem" data-act="say" data-scope="${scope}" data-text="${esc(x.text)}" ${busy ? 'disabled' : ''}>★<span class="grow">${esc(x.text)}</span></button>`).join('') || '<span class="sm muted">None yet.</span>'}<button type="button" class="popt" role="menuitem" data-act="go" data-v="prompts">＋<span class="grow">Save or edit prompts</span></button></div>` : '';
    return `<div class="composer"><form class="cbox" data-form="send" data-scope="${scope}">${p ? slashMenu(p) : ''}
      <textarea class="box" id="box-${scope}" rows="1" aria-label="Message" ${p ? 'aria-autocomplete="list" aria-controls="slash"' : ''} placeholder="${p ? `Ask Claude in ${esc(p.name)}…` : 'Ask about any project…'}">${esc(drafts['box-' + scope] || '')}</textarea>${p && shots[scope]?.length ? `<div class="shots">${shots[scope].map((i, n) => `<span class="shot">${i.url ? `<img src="${i.url}" alt="Pasted image ${n + 1}">` : '<span class="spin"></span>'}<button type="button" data-act="shot-del" data-scope="${scope}" data-n="${n}" aria-label="Remove image ${n + 1}">✕</button></span>`).join('')}</div>` : ''}
      <div class="ctools">${p ? modelChip(p) : ''}${p ? `<label class="btn cbtn icon" title="Attach images" aria-label="Attach images">${svg('<path d="M21 12.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.5-8.5"/>')}<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden data-shots="${scope}"></label>` : ''}${p ? agentsChip(p) : ''}<span class="popwrap">${btn(`★<span class="cword"> Prompts</span>${list.length ? ` <span class="cnt0">${list.length}</span>` : ''}`, 'prompts-menu', `data-key="${key}" aria-haspopup="menu" aria-expanded="${open}"`, 'cbtn')}${pop}</span>${p ? contextRing(p) : ''}
        <span class="grow"></span><span class="chint">${p ? '<kbd>/</kbd> commands · <kbd>@</kbd> files · ' : ''}<kbd>↵</kbd> send</span>
        <button class="sendbtn" aria-label="Send" title="Send" ${busy ? 'disabled' : ''}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></div></form></div>`;
  }
  const svg = d => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const PERM = {
    ask: { icon: svg('<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/>'), t: 'Ask me first', d: 'Claude edits files in your folder (you can undo) and asks before running commands or using other tools.' },
    auto: { icon: svg('<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>'), t: 'Allow everything', d: 'No permission prompts, in this chat and in this project’s sprints: any command or tool, such as Chrome or artifacts. Git, JustCode files and files outside the project stay blocked.' },
    read: { icon: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'), t: 'Read only', d: 'Claude reads and answers. It never edits files or runs commands.' },
  };
  let menu = '';
  // Models as Claude Code names them. Sonnet is the everyday default; Opus thinks deeper at a higher cost.
  const MODELS = [['sonnet', 'Sonnet', 'Everyday work. Fast and capable.'], ['opus', 'Opus', 'Hard problems and planning. Uses more.'], ['haiku', 'Haiku', 'Small, simple jobs. Cheapest.'], ['fable', 'Fable', 'Newest model, if your account has it.']];
  const modelName = id => state.modelList?.find(m => m.value === id)?.name || (MODELS.find(m => id === m[0] || String(id).startsWith(m[0] + '[')) || [id, id])[1] + (/\[1m\]/.test(id) ? ' 1M' : '');
  function permButton(p) {
    const cur = p.permission || 'ask', m = PERM[cur];
    return `<span class="popwrap"><button type="button" class="btn g icon ${cur !== 'ask' ? 'hot' : ''}" data-act="perm-menu" data-p="${p.id}" aria-haspopup="menu" aria-expanded="${menu === p.id}" aria-label="Permissions: ${m.t}" title="Permissions: ${m.t}">${m.icon}</button>${menu === p.id ? `<div class="popover" role="menu" aria-label="Permissions for this chat"><b class="sm">What may Claude do here?</b>${Object.entries(PERM).map(([k, x]) => `<button type="button" class="popt ${k === cur ? 'on' : ''}" role="menuitemradio" aria-checked="${k === cur}" data-act="perm" data-p="${p.id}" data-mode="${k}">${x.icon}<span class="grow"><b>${x.t}</b><span class="sm muted">${x.d}</span></span></button>`).join('')}</div>` : ''}</span>`;
  }
  const branchTag = p => p.branch ? `<span class="tag branch" title="Current branch: quick changes land here">⎇ ${esc(p.branch)}</span>` : '';
  // The / menu: Claude Code's own commands for this project (built-in, yours, skills, plugins), plus /clear.
  let slash = null; const asked = new Set(), loading = new Set();
  const OWN = [{ name: 'clear', description: 'Start a new blank chat (the old one stays in the history)' }];
  // @ mentions: the project's files (fetched once per page load), best matches first: file name, then path.
  const files = {}, filesLoading = new Set();
  function fileList(p) {
    if (!files[p.id] && !filesLoading.has(p.id)) { filesLoading.add(p.id); command('project.files', {}, p.id).then(r => { files[p.id] = r.files; }, () => { files[p.id] = []; }).finally(() => { filesLoading.delete(p.id); render(); }); }
    const q = slash.q.toLowerCase(), base = f => f.slice(f.lastIndexOf('/') + 1).toLowerCase();
    return (files[p.id] || []).filter(f => f.toLowerCase().includes(q)).sort((a, b) => Number(!base(a).startsWith(q)) - Number(!base(b).startsWith(q)) || a.length - b.length).slice(0, 50).map(f => ({ name: f }));
  }
  function slashList(p) {
    if (slash.kind === 'file') return fileList(p);
    // Once per page load: the server answers from its cache, or refreshes it when the Claude setup changed.
    if (!asked.has(p.id)) { asked.add(p.id); loading.add(p.id); command('talk.commands', {}, p.id).then(r => { p.commands = { list: r.commands }; }, () => undefined).finally(() => { loading.delete(p.id); render(); }); }
    const seen = new Set(OWN.map(c => c.name)), all = [...OWN, ...(p.commands?.list || []).filter(c => !seen.has(c.name))];
    const q = slash.q.toLowerCase();
    return all.filter(c => c.name.toLowerCase().includes(q)).sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q))).slice(0, 50);
  }
  function slashMenu(p) {
    if (!slash || slash.scope !== p.id) return '';
    const list = slashList(p); slash.items = list; slash.idx = Math.min(slash.idx, Math.max(0, list.length - 1));
    if (slash.kind === 'file') return `<div class="slash" id="slash" role="listbox" aria-label="Files">${list.map((c, i) => { const at = c.name.lastIndexOf('/'); return `<button type="button" role="option" aria-selected="${i === slash.idx}" class="${i === slash.idx ? 'on' : ''}" data-act="slash-pick" data-name="${esc(c.name)}"><span class="nm">@${esc(c.name.slice(at + 1))}</span><span class="ds mono">${esc(at > 0 ? c.name.slice(0, at) : '')}</span></button>`; }).join('') || `<div class="hint">${filesLoading.has(p.id) || !files[p.id] ? 'Loading files…' : 'No file matches.'}</div>`}</div>`;
    return `<div class="slash" id="slash" role="listbox" aria-label="Commands">${list.map((c, i) => `<button type="button" role="option" aria-selected="${i === slash.idx}" class="${i === slash.idx ? 'on' : ''}" data-act="slash-pick" data-name="${esc(c.name)}"><span class="nm">/${esc(c.name)}</span>${c.argumentHint ? `<span class="ds mono">${esc(c.argumentHint)}</span>` : ''}<span class="ds">${esc(c.description)}</span></button>`).join('') || `<div class="hint">${loading.has(p.id) || !p.commands ? 'Loading your commands…' : 'No command matches.'}</div>`}</div>`;
  }
  // Side by side: the running app in a panel next to the chat. Built once per link, never re-rendered with the
  // page, so the app keeps its state while chats update.
  let splitUrl = sessionStorage.getItem('jc.split') || '';
  function showSplit(url) {
    splitUrl = /^https?:\/\//.test(url) ? url : ''; sessionStorage.setItem('jc.split', splitUrl);
    const pane = $('#split'), bar = $('#splitter');
    pane.hidden = bar.hidden = !splitUrl; document.body.classList.toggle('with-split', !!splitUrl);
    pane.innerHTML = splitUrl ? `<div class="splitbar"><span class="u grow mono sm" title="${esc(splitUrl)}">${esc(splitUrl)}</span><button type="button" class="btn g icon" data-act="split-reload" aria-label="Reload the app" title="Reload">⟳</button><a class="btn g icon" href="${esc(splitUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open in a new tab" title="Open in a new tab">↗</a><button type="button" class="btn g icon" data-act="split-close" aria-label="Close side by side" title="Close">✕</button></div>
      <iframe src="${esc(splitUrl)}" title="Your app" referrerpolicy="no-referrer"></iframe><p class="sm muted splitnote">Blank or refused? Some apps block being shown inside another page. Use ↗ to open it in a tab.</p>` : '';
  }
  { // Drag the divider to resize; arrow keys work too.
    const bar = $('#splitter'); let drag = false;
    const size = x => { const w = Math.min(Math.max(window.innerWidth - x, 320), window.innerWidth - 520); document.documentElement.style.setProperty('--split', w + 'px'); sessionStorage.setItem('jc.splitw', String(w)); };
    const w0 = Number(sessionStorage.getItem('jc.splitw')); if (w0) document.documentElement.style.setProperty('--split', w0 + 'px');
    bar.addEventListener('pointerdown', e => { drag = true; bar.setPointerCapture(e.pointerId); document.body.classList.add('dragging'); });
    bar.addEventListener('pointermove', e => { if (drag) size(e.clientX); });
    bar.addEventListener('pointerup', () => { drag = false; document.body.classList.remove('dragging'); });
    bar.addEventListener('keydown', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); size(bar.getBoundingClientRect().left + (e.key === 'ArrowLeft' ? -40 : 40)); } });
  }
  function slashPick(name) {
    const box = document.getElementById('box-' + slash.scope), old = box?.value ?? drafts['box-' + slash.scope] ?? '';
    // A file replaces the @word being typed and keeps the rest of the message; a command replaces the whole box.
    const head = slash.kind === 'file' ? old.slice(0, slash.at) + '@' + name + ' ' : `/${name} `, v = slash.kind === 'file' ? head + old.slice(slash.end) : head;
    drafts['box-' + slash.scope] = v; slash = null; render(); const b = document.getElementById(box?.id); if (b) { b.value = v; b.focus(); b.setSelectionRange(head.length, head.length); }
  }
  const backBtn = (v = 'home', p = '') => `<button type="button" class="btn g back" data-act="go" data-v="${v}" data-p="${p}" aria-label="Back">‹</button>`;

  /* ---------- views ---------- */
  // Main chat is about all projects, so it is a read-only drawer on every page, not a page of its own.
  let mainOpen = localStorage.getItem('jc-main') === '1';
  function setMain(on) { mainOpen = on; localStorage.setItem('jc-main', on ? '1' : '0'); render(); if (on) setTimeout(() => document.getElementById('box-main')?.focus(), 0); }
  function mainDrawer() {
    const t = state.main, q = (liveOf('main')?.asks || []).filter(a => a.kind === 'question').length;
    return `<aside class="drawer mdrawer" aria-label="Main chat"><div class="dhead"><button type="button" class="btn g back" data-act="main-close" aria-label="Back">‹</button><div class="col grow dtitle"><b>Main chat</b><span class="sm muted">Sees all your projects. Read only: it never changes files.</span></div><button type="button" class="btn g" data-act="main-close" aria-label="Close Main chat">✕</button></div>
      ${q ? `<div class="banner flag"><div class="col grow"><b>Claude asked you a question</b><span class="sm">Answer it in Needs you, with every other question.</span></div>${btn('Go to it', 'main-inbox', '', 'g')}</div>` : ''}
      <div class="msgs" id="msgs">${t.messages.length ? bubbles(t, null) : `<div class="empty"><h2>Ask about all your projects</h2><p class="muted">For example: “What's left across my projects?”</p></div>`}${liveBubble('main', true)}</div>${composer('main', null)}</aside>`;
  }
  function viewRun(p) {
    const a = state.work.apps[p.id], st = a?.state;
    let body;
    // Before offering to start it, ask whether the app already runs (from a terminal, or from before a restart).
    if ((!a || st === 'stopped') && Date.now() - (appChecked[p.id] || 0) > 15000) {
      appChecked[p.id] = Date.now(); checkingApp[p.id] = true;
      command('app.check', {}, p.id).catch(() => undefined).finally(() => { checkingApp[p.id] = false; render(); });
    }
    const plans = p.runPlans || [], pick = drafts['plan-' + p.id] || (plans.find(x => x.ready) || plans[0] || {}).id;
    const chooser = plans.length > 1 ? `<div class="col">${plans.map(x => `<button type="button" class="qopt ${x.id === pick ? 'on' : ''}" role="radio" aria-checked="${x.id === pick}" data-act="plan" data-p="${p.id}" data-plan="${x.id}"><i></i><span class="grow"><b>${esc(x.label)}</b>${x.ready ? '' : ` <span class="chip bad">needs ${esc(x.needs)}</span>`}<span class="sm muted mono plan-cmd">${esc(x.cmd)}</span></span></button>`).join('')}</div>`
      : plans.length ? `<span class="sm muted mono plan-cmd">${esc(plans[0].cmd)}</span>` : '';
    const chosen = plans.find(x => x.id === pick), chk = state.work.appChecks?.[p.id];
    // What would stop the chosen way from starting: Docker closed, or its ports held by something else.
    const taken = (chk?.taken || []).filter(x => x.plan === pick), blockers = chosen?.needs === 'docker' && chk?.dockerOff
      ? `<div class="banner flag"><div class="grow"><b>Docker is not running</b><span class="sm">Open Docker Desktop and wait until it says it is running, then press Run app.</span></div>${btn('Check again', 'app-check', `data-p="${p.id}"`)}</div>`
      : taken.length ? `<div class="banner flag"><div class="grow"><b>${taken.length === 1 ? `Port ${taken[0].port} is` : `Ports ${taken.map(x => x.port).join(', ')} are`} already in use</b><span class="sm">${taken.map(x => `${x.port}: ${esc(x.by)}`).join('<br>')}<br>Starting will likely fail. Stop ${taken.length === 1 ? 'it' : 'them'} first, or pick another way.</span></div>${btn('Check again', 'app-check', `data-p="${p.id}"`)}</div>` : '';
    if (!plans.length && (!a || st === 'stopped')) body = `<div class="card empty"><h2>JustCode couldn't tell how to start this project</h2><p class="muted">It looks for Docker Compose, a Dockerfile, package.json scripts, Django, FastAPI, Flask, Rails, Laravel, Go, Rust and Makefile targets, in the project folder and its subfolders.</p>${btn('Ask Claude how to start it', 'say', `data-scope="${p.id}" data-goto="1" data-text="How do I start this project on my computer? Only explain the steps; don't change any files."`, 'p')}</div>`;
    else if ((!a || st === 'stopped') && checkingApp[p.id]) body = `<div class="card"><div class="working"><span class="spin"></span><b>Checking whether the app is already running…</b></div></div>`;
    else if (!a || st === 'stopped') body = `<div class="card"><h3>${chk?.partial ? 'The app is partly running' : a ? 'The app is not running' : 'How to start it'}</h3>${chk?.partial && pick === 'compose' ? `<p class="sm muted">Already up: ${chk.partial.map(esc).join(', ')}. Run app starts the rest.</p>` : ''}${chooser}${blockers}<div class="row">${btn('Run app', 'app-start', `data-p="${p.id}" data-plan="${esc(pick || '')}" ${chosen && !chosen.ready ? 'disabled' : ''}`, 'p')}${chosen && !chosen.ready ? `<span class="sm muted">Install ${esc(chosen.needs)} first, or pick another way.</span>` : ''}</div></div>`;
    else if (st === 'starting') body = `<div class="card"><div class="working"><span class="spin"></span><div class="grow"><b>Starting…</b><div class="sm muted mono">${esc(a.cmd)}</div></div>${btn('Cancel', 'app-stop', `data-p="${p.id}"`)}</div></div>`;
    else if (st === 'running') body = `<div class="card"><div class="row between wrapf"><div class="row"><span class="dot run"></span><b>${a.found ? 'Already running' : 'Running'}</b><span class="sm muted mono">${esc(a.cmd)}</span></div><div class="row">${btn('Restart', 'app-restart', `data-p="${p.id}"`)}${btn('Stop', 'app-stop', `data-p="${p.id}"`)}</div></div>
      ${a.waiting?.length ? `<div class="banner flag"><div class="grow"><b>Not answering yet: ${a.waiting.map(w => `${esc(w.name)} (port ${w.port})`).join(', ')}</b><span class="sm">${a.waiting.some(w => w.port === 443 || w.port === 80) && a.domains?.length ? `Your domains (${a.domains.slice(0, 3).map(esc).join(', ')}) open here once it answers. ` : ''}If it stays like this, the port may have been busy when the app started: press Restart.</span></div></div>` : ''}
      ${[...a.urls].sort((x, y) => Number(/\/\/localhost[:/]/.test(x.url)) - Number(/\/\/localhost[:/]/.test(y.url)) || (Number(new URL(x.url).port) || 0) - (Number(new URL(y.url).port) || 0)).map(u => `<div class="linkrow"><div class="col grow"><span class="sm muted">${esc(u.label)}</span><span class="u">${esc(u.url)}</span></div>${btn('Copy', 'copy', `data-text="${esc(u.url)}"`)}${isPhone ? '' : btn('Side by side', 'split', `data-url="${esc(u.url)}"`)}<a class="btn p" href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">Open</a></div>`).join('')}</div>`;
    else if (a.busy) { const b = a.busy, url = `http://localhost:${b.port}/`, what = `<span class="mono">${esc(b.cmd.slice(0, 90))}</span>, process ${b.pid}`;
      body = b.service && b.mine
        ? `<div class="banner flag"><div class="grow"><b>This app already runs in the background</b><span class="sm">Your computer keeps it running on port ${b.port} (service <span class="mono">${esc(b.service)}</span>), so there is nothing to start. Use that one.</span></div><a class="btn p" href="${url}" target="_blank" rel="noopener noreferrer">Open</a>${phone() ? '' : btn('Side by side', 'split', `data-url="${url}"`)}</div>`
        : `<div class="banner bad"><div class="grow"><b>Port ${b.port} is already in use</b><span class="sm">${b.service ? `A background service holds it (${what}, service <span class="mono">${esc(b.service)}</span>). The system starts it again if stopped: turn that service off, then try again.` : b.mine ? `An old copy of this app is still running (${what}).` : `Another program holds it (${what}). It is not from this project, so JustCode leaves it alone: close it yourself, then try again.`}</span></div>${b.mine && !b.service ? btn('Stop old copy and start', 'app-free', `data-p="${p.id}"`, 'p') : ''}${btn('Try again', 'app-start', `data-p="${p.id}" data-plan="${esc(a.plan)}"`)}</div>`; }
    else body = `<div class="banner bad"><div class="grow"><b>The app didn't start</b><span class="sm">Read the last lines below, or let Claude fix it.</span></div>${btn('Ask Claude to fix', 'say', `data-scope="${p.id}" data-goto="1" data-text="${esc('The app did not start. Fix it. Last output:\n' + a.lines.slice(-12).join('\n'))}"`, 'p')}${btn('Try again', 'app-start', `data-p="${p.id}"`)}</div>`;
    return `<div class="phead">${backBtn('chat', p.id)}<div class="col grow"><h2>Run app</h2><span class="sm muted">${esc(p.name)} · starts in ${esc(p.root)}</span></div>${btn('Back to chat', 'go', `data-v="chat" data-p="${p.id}"`, 'g hide-m')}</div>
      <div class="page"><div class="wrap">${body}${a?.lines.length ? `<div class="card"><h3>Last lines</h3><div class="term">${esc(a.lines.join('\n'))}</div></div>` : ''}</div></div>`;
  }
  function viewChanges(p, jobId) {
    const j = p.jobs.find(x => x.id === jobId);
    const where = !j ? branchTag(p) : j.direct ? `<span class="tag branch">⎇ ${esc(j.target)}</span><span>made in your folder · not committed</span>` : `<span class="tag branch">⎇ ${esc(j.branch)}</span><span>${j.state === 'applied' ? 'added to' : 'goes into'} ⎇ ${esc(j.target)} when you approve</span>`;
    const head = `<div class="phead">${backBtn('chat', p.id)}<div class="col grow"><h2>${j ? esc(j.request.split('\n')[0].slice(0, 90)) : 'Changes'}</h2><span class="row wrapf sm muted">${esc(p.name)} ${where}</span></div>${btn('Back to chat', 'go', `data-v="chat" data-p="${p.id}"`, 'g hide-m')}</div>`;
    if (!j) {
      const list = [...p.jobs].reverse();
      return `${head}<div class="page"><div class="wrap">${list.map(x => `<div class="card"><div class="row between wrapf"><b>${esc(x.request.split('\n')[0].slice(0, 100))}</b><span class="sm muted">${new Date(x.created).toLocaleString()}</span></div>${jobLine(p, x)}</div>`).join('') || '<div class="card empty"><h2>No changes yet</h2></div>'}</div></div>`;
    }
    if (diffs[j.id] === undefined) { diffs[j.id] = null; command('job.diff', { jobId: j.id }, p.id).then(r => { diffs[j.id] = r.text; render(); }, e => { diffs[j.id] = ''; toast(e.message); }); }
    const top = j.state === 'applied' ? `<div class="banner ok"><div class="grow"><b>${j.direct ? 'Changed in your project folder' : `Added to ${esc(j.target)}`}</b><span class="sm">${j.direct ? 'Not committed: commit it when you are happy, like your own edits.' : 'Committed on your branch.'}</span></div>${btn('Undo', 'undo', `data-p="${p.id}" data-job="${j.id}"`)}</div>`
      : j.state === 'undone' ? `<div class="banner flag"><div class="grow"><b>Undone. Your code is as it was.</b><span class="sm">${j.direct ? 'Only these files were put back; your other edits stay.' : 'The work is kept 7 days.'}</span></div>${!j.reverted ? btn('Bring it back', 'restore', `data-p="${p.id}" data-job="${j.id}"`) : ''}</div>`
      : `<div class="row wrapf">${btn('Approve', 'approve', `data-p="${p.id}" data-job="${j.id}"`, 'p')}${btn('Undo', 'undo', `data-p="${p.id}" data-job="${j.id}"`)}${btn('Ask for a change', 'go', `data-v="chat" data-p="${p.id}"`, 'g')}</div>${!passed(j) ? '<div class="banner bad"><b>Tests failed on this change.</b><span class="sm">Approve only if you are sure, or ask Claude to fix it.</span></div>' : ''}`;
    const diff = diffs[j.id] == null ? '<p class="muted">Loading…</p>' : `<div class="diff">${diffs[j.id].split('\n').map(l => `<div class="${/^\+\+\+|^---|^diff |^@@/.test(l) ? 'h' : l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : ''}">${esc(l) || ' '}</div>`).join('')}</div>`;
    return `${head}<div class="page"><div class="wrap">${top}
      ${j.summary ? `<div class="card"><h3>What changed</h3><div>${format(j.summary)}</div><div class="row wrapf">${j.checks ? j.checks.map(c => chip(c.ok ? 'ok' : 'bad', `${c.name || c.cmd}: ${c.ok ? 'pass' : 'fail'}`)).join('') : chip('', 'No tests configured')}</div></div>` : ''}
      <div class="card"><h3>Files · ${(j.files || []).length}</h3>${(j.files || []).map(f => `<div class="row between"><span class="mono">${esc(f.file)}</span><span class="mono"><span class="a">+${f.add}</span> −${f.del}</span></div>`).join('')}${diff}</div>
      ${j.checks?.some(c => !c.ok) ? `<div class="card"><h3>Test output</h3><div class="term">${esc(j.checks.filter(c => !c.ok).map(c => c.cmd + '\n' + c.tail).join('\n\n'))}</div></div>` : ''}</div></div>`;
  }
  // Project page: the selected sprint as a board. Quick chat lives in a drawer on the right.
  const sprintOrder = x => ({ running: 0, queued: 1, ready: 2, blocked: 3, paused: 3, draft: 4, merged: 9 }[x.state] ?? 5);
  const sprintsOf = p => [...(p.sprints || [])].sort((a, b) => sprintOrder(a) - sprintOrder(b) || b.created - a.created);
  const pickSprint = p => (p.sprints || []).find(x => x.id === route.job);
  const seenKey = p => 'jc-seen-' + p.id;
  const unread = p => { const at = Number(localStorage.getItem(seenKey(p)) || 0); return p.talk.messages.filter(m => m.role !== 'user' && m.at > at).length; };
  const markSeen = p => { const m = lastMsg(p.talk); if (m) localStorage.setItem(seenKey(p), String(m.at)); };
  let drawerOpen = localStorage.getItem('jc-drawer') === '1';
  function setDrawer(on) { drawerOpen = on; localStorage.setItem('jc-drawer', on ? '1' : '0'); render(true); if (on) setTimeout(() => document.getElementById('box-' + route.p)?.focus(), 0); }
  const lane = (s, t) => t.state === 'verified' ? 'done' : t.stuck ? 'need' : t.state === 'working' && stopped(s) ? 'need' : t.state === 'working' ? 'working' : 'todo';
  const STEP = { build: 'Building', checks: 'Running tests', review: 'Reviewing' };
  function taskStatus(s, t) {
    const l = lane(s, t), step = STEP[t.step] || 'Working';
    if (l === 'done') return chip('ok', t.outcome === 'skipped' ? 'Skipped' : t.outcome === 'accepted' ? 'Done · accepted by you' : 'Done');
    if (t.stuck) return chip('bad', 'Needs you · 3 tries did not pass');
    if (l === 'need') return chip('bad', t.issues?.length ? 'Needs attention' : 'Stopped');
    if (l === 'working' && s.state === 'running' && sprintLive(s).some(x => x.asks.length)) return chip('flag', 'Waiting for your OK');
    if (l === 'working') return s.state === 'running' ? chip('pend', `${step}${t.round > 1 ? ` · try ${t.round} of 3` : ''}`) : chip('flag', `Paused at ${step.toLowerCase()}`);
    return chip('', s.state === 'draft' ? 'Planned' : 'To do');
  }
  function tcard(p, s, t, i) {
    const edit = s.state === 'draft' && t.state === 'todo' ? `<div class="row">${btn('Edit', 'task-edit', `data-p="${p.id}" data-s="${s.id}" data-t="${t.id}"`, 'g sm')}${btn('Remove', 'task-remove', `data-p="${p.id}" data-s="${s.id}" data-t="${t.id}"`, 'g sm')}</div>` : '';
    const live = s.state === 'running' && t.state === 'working';
    const act = live ? activity(s, t, 3) : '';
    return `<div class="tcard ${live ? 'live' : ''} ${t.stuck ? 'stuck' : ''}"><button type="button" class="tt" data-act="task-open" data-p="${p.id}" data-s="${s.id}" data-t="${t.id}">${i + 1}. ${esc(t.title)}</button>${taskStatus(s, t)}${t.issues?.length && t.state !== 'verified' ? `<span class="sm bad-t">${esc(t.issues[0].slice(0, 140))}${t.issues.length > 1 ? ` (+${t.issues.length - 1} more)` : ''}</span>` : ''}${act}${t.stuck ? `<div class="row">${btn('Choose what to do', 'task-open', `data-p="${p.id}" data-s="${s.id}" data-t="${t.id}"`, 'p sm')}</div>` : ''}${edit}</div>`;
  }
  // How long ago, in plain words.
  const ago = at => { const m = Math.floor((Date.now() - at) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  // What Claude is doing on this task right now: its step, for how long, and its latest actions and words.
  function activity(s, t, n) {
    const key = s.id + ':' + (t.step === 'review' ? 'review' : 'build'), x = (state.live || []).find(l => l.id === key);
    const steps = (x?.steps || []).filter(st => st.kind === 'tool' || st.kind === 'say').slice(-n);
    const line = st => st.kind === 'tool' ? `<li class="mono">${esc(st.text.replace(/^mcp__([^_]+)__/, '$1: ').slice(0, 140))}</li>` : `<li>${esc(st.text.replace(/\s+/g, ' ').slice(0, 200))}</li>`;
    const bg = x?.background || [], waitingYou = x?.asks?.length, head = waitingYou ? 'Waiting for your OK above' : bg.length ? `Waiting for background work: ${bg.map(b => b.description || b.name).join(', ').slice(0, 160)} (${ago(Math.min(...bg.map(b => b.started)))})` : `${STEP[t.step] || 'Working'}${t.stepAt ? ` for ${ago(t.stepAt)}` : ''}${t.step === 'checks' ? ' (running the project\'s tests)' : ''}`;
    return `<div class="act ${waitingYou ? 'wait' : ''}"><span class="sm">${waitingYou ? '⏸' : '<span class="spin"></span>'} ${head}</span>${steps.length ? `<ul class="actl">${steps.map(line).join('')}</ul>` : t.step === 'checks' ? '' : '<span class="sm muted">Starting Claude…</span>'}</div>`;
  }
  function triesList(t) {
    const tries = [...(t.tries || [])].reverse();
    if (!tries.length) return '';
    const res = tr => tr.review === 'pass' ? chip('ok', 'Passed review') : tr.review === 'fail' ? chip('bad', `Review: ${tr.issues?.length || 0} issue${tr.issues?.length === 1 ? '' : 's'}`) : tr.checks === 'fail' ? chip('bad', 'Tests failed') : chip('pend', 'In progress');
    return `<h3>Tries</h3><div class="tries">${tries.map(tr => `<details class="try" ${tr === tries[0] ? 'open' : ''}><summary><b>Try ${tr.n}</b> ${res(tr)} <span class="sm muted">${new Date(tr.at).toLocaleTimeString()}${tr.ms ? ` · ${Math.max(1, Math.round(tr.ms / 60000))} min` : ''}${tr.files?.length ? ` · ${tr.files.length} file${tr.files.length === 1 ? '' : 's'}` : ''}${tr.checks === 'none' ? ' · no tests in project' : tr.checks === 'pass' ? ' · tests passed' : ''}</span></summary>
      ${tr.issues?.length || tr.failed?.length ? `<b class="sm">What was wrong</b><ul class="mdl">${[...(tr.failed || []), ...(tr.issues || [])].map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${tr.files?.length ? `<b class="sm">Files</b><ul class="files">${tr.files.map(f => `<li class="mono sm">${esc(f.file)} <span class="muted">+${f.add} −${f.del}</span></li>`).join('')}</ul>` : ''}
      ${tr.notes ? `<b class="sm">Claude's note</b><div class="bub assistant sm">${format(tr.notes)}</div>` : ''}</details>`).join('')}</div>`;
  }
  // Why a task got stuck, in plain words, and which choice fits best.
  function stuckWhy(t) {
    const last = (t.tries || [])[t.tries?.length - 1] || {}, issues = t.issues || [];
    if (issues.some(x => /not installed|no evidence|unrun|could not run|cannot run|docker|blocked|no test/i.test(x)))
      return { why: 'Claude could not run the app\'s tests in the sprint folder (tools like Django or Docker are not available there), and the reviewer kept asking for test results. The code itself may be fine.', pick: 'retry', tip: 'JustCode now has the reviewer judge by reading the code when tests cannot run here, so trying again usually works.' };
    if (last.checks === 'fail') return { why: `The project's tests failed: ${(last.failed || issues).join(', ')}.`, pick: 'retry', tip: 'If you know why they fail, write it as a hint.' };
    return { why: 'The reviewer still found problems Claude did not fix:', pick: 'retry', tip: 'A hint about where or how to fix it helps most. If the problems look wrong to you, check See changes and accept instead.' };
  }
  function stuckPanel(p, s, t, where = 'b') {
    const d = `data-p="${p.id}" data-s="${s.id}" data-t="${t.id}"`, hid = `hint-${where}-${t.id}`, w = stuckWhy(t), n = s.tasks.indexOf(t) + 1;
    const opt = (act, label, desc, cls, extra = '') => `<div class="sopt ${w.pick === extra ? 'rec' : ''}">${btn(label, act, `${d} ${extra ? `data-action="${extra}"` : ''}`, cls)}<span class="sm">${desc}${w.pick === extra ? ' <b>Recommended.</b>' : ''}</span></div>`;
    return `<div class="banner bad stuckp"><div class="grow">
      <b>Task ${n} is waiting for you</b>
      <span class="sm">Claude tried 3 times and it did not pass review. Nothing was merged; your project is unchanged.</span>
      <b class="sm">Why it stopped</b><span class="sm">${esc(w.why)}</span>
      ${t.issues?.length ? `<ul class="mdl sm">${t.issues.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <span class="sm muted">${esc(w.tip)}</span>
      <label class="sm hintl" for="${hid}"><b>Hint for Claude</b> <span class="muted">optional, used if you try again</span></label><textarea class="inp" id="${hid}" rows="2" placeholder="For example: tests cannot run here, review by reading the code">${esc(drafts[hid] || '')}</textarea>
      <b class="sm">What should happen?</b>
      <div class="sopts">
        ${opt('sprint-stuck', 'Try 3 more times', 'Claude fixes the problems above (and follows your hint).', 'p sm', 'retry')}
        ${opt('sprint-stuck-edit', 'Edit task, then retry', 'Change what the task asks or when it counts as done.', 'sm')}
        ${opt('sprint-stuck', 'Accept as it is', 'Keep what Claude made and go on. Check See changes first; you review it again before merging.', 'sm', 'accept')}
        ${opt('sprint-stuck', 'Skip this task', 'Undo this task\'s changes and go on to the next task.', 'sm', 'skip')}
      </div>
      <span class="sm muted">Or leave it: the sprint waits here until you choose. See changes (below) shows what Claude made so far.</span>
    </div></div>`;
  }
  const howSprints = () => `<details class="card timeline" data-keep="how"><summary><b>How sprints work</b></summary><ol class="mdl sm">
    <li><b>Plan.</b> Claude splits the goal into tasks. You can edit them. Nothing runs until you press Run.</li>
    <li><b>Build.</b> Each task is built in its own copy of the project (a separate branch folder), so your folder is untouched.</li>
    <li><b>Test and review.</b> JustCode runs the project's tests if it has any, then a second Claude reviews the change. If it does not pass, Claude tries again, up to 3 times.</li>
    <li><b>Needs you.</b> If a permission or question comes up, or 3 tries do not pass, the sprint waits here and tells you why and what to do.</li>
    <li><b>Merge.</b> When every task is done you see all changes, then Merge adds them to your branch. Until then nothing in your project changes.</li>
    <li><b>Several projects.</b> Each project runs one sprint at a time; sprints in different projects run at the same time. Chats are per project too.</li></ol></details>`;
  // The sprint's story so far: tries, failures, your choices.
  function timeline(s) {
    const ev = (state.events || []).filter(e => e.sprintId === s.id).slice(-30).reverse();
    return ev.length ? `<details class="card timeline" data-keep="tl-${s.id}"><summary><b>Timeline</b> <span class="sm muted">${ev.length} events</span></summary><ul class="tl">${ev.map(e => `<li><span class="sm muted">${new Date(e.at).toLocaleTimeString()}</span> ${esc(e.text)}</li>`).join('')}</ul></details>` : '';
  }
  function askCards(p, s, live) {
    return live.flatMap(x => x.asks.map(a => a.kind === 'question' && a.questions?.length ? questionCard(x.id, a, `data-p="${p.id}" data-s="${s.id}"`) : `<div class="tcard ask"><b>${a.kind === 'question' ? 'Claude asks' : 'Claude wants to run'}</b><span class="mono sm">${esc(a.detail || (a.questions || []).map(q => q.question).join('\n'))}</span><div class="row wrapf">${allowButtons(x.id, a, `data-p="${p.id}" data-s="${s.id}"`)}</div></div>`)).join('');
  }
  function sprintDetail(p, s) {
    const done = s.tasks.filter(t => t.state === 'verified').length, n = s.tasks.length, live = sprintLive(s), planning = live.some(x => x.id.endsWith(':chat'));
    const busy = (p.sprints || []).find(x => x.state === 'running' && x.id !== s.id);
    let st = { draft: n ? ['flag', 'Plan ready'] : planning ? ['pend', 'Planning…'] : ['flag', 'Needs a plan'], queued: ['pend', busy ? 'Waiting its turn' : 'Starting…'], running: ['pend', 'Running'], paused: stopped(s) ? ['bad', 'Stopped'] : ['flag', 'Paused'], blocked: ['bad', 'Stopped'], ready: ['ok', 'Ready to merge'], merged: ['ok', 'Merged'] }[s.state];
    if (s.tasks.some(t => t.stuck) && !['running', 'queued'].includes(s.state)) st = ['bad', 'Needs you'];
    const stuckT = s.tasks.find(t => t.stuck) && !['running', 'queued'].includes(s.state) ? s.tasks.find(t => t.stuck) : null;
    const banner = s.state === 'ready' ? `<div class="banner ok"><div class="grow"><b>All ${n} tasks built${s.noChecks ? '' : ', tested'} and reviewed</b><span class="sm">Merge adds them to ⎇ ${esc(s.target)}. Your own unsaved edits stay, unless they are in the same files.</span></div></div>`
      : s.state === 'merged' ? `<div class="banner ok"><div class="grow"><b>Merged into ⎇ ${esc(s.target)}</b></div></div>`
      : stuckT ? stuckPanel(p, s, stuckT)
      : stopped(s) ? `<div class="banner bad"><div class="grow"><b>The sprint stopped</b><span class="sm">${esc(s.error || '')}</span></div></div>`
      : s.state === 'queued' && busy ? `<div class="banner flag"><div class="grow"><b>Waits for “${esc(busy.name)}”</b><span class="sm">One sprint runs at a time in each project. This one starts when that one finishes or pauses. Sprints in other projects run alongside.</span></div></div>`
      : s.state === 'running' && s.phase ? `<div class="sm muted">${esc(s.phase)}</div>` : '';
    const acts = [
      s.state === 'draft' && n ? btn('▶ Run sprint', 'sprint-run', `data-p="${p.id}" data-s="${s.id}"`, 'p') : '',
      s.state === 'draft' ? btn('Add task', 'task-add', `data-p="${p.id}" data-s="${s.id}"`) : '',
      s.state === 'running' || s.state === 'queued' ? btn('Pause', 'sprint-pause', `data-p="${p.id}" data-s="${s.id}"`) : '',
      (s.state === 'paused' || s.state === 'blocked') && !s.tasks.some(t => t.stuck) ? btn('Resume', 'sprint-resume', `data-p="${p.id}" data-s="${s.id}"`, 'p') : '',
      s.state === 'ready' ? btn('Merge', 'sprint-merge', `data-p="${p.id}" data-s="${s.id}"`, 'p') : '',
      s.branch && s.state !== 'draft' ? btn('See changes', 'sprint-diff', `data-p="${p.id}" data-s="${s.id}"`) : '',
      s.state !== 'running' && s.state !== 'queued' ? btn(s.state === 'merged' ? 'Remove from list' : 'Delete', 'sprint-delete', `data-p="${p.id}" data-s="${s.id}"`, 'g') : '',
    ].join('');
    const reply = [...s.chat.messages].reverse().find(m => m.role !== 'user');
    const plan = s.state === 'draft' ? `<div class="card">${planning ? '<div class="working"><span class="spin"></span><b>Claude is reading the project and planning the tasks…</b></div>' : reply && (!n || reply.role === 'error') ? `<div class="bub ${reply.role}">${format(reply.text)}</div>` : `<span class="sm muted">Check the tasks below. Edit them, or ask Claude to change the plan. Nothing runs until you press Run.</span>`}
      <form class="row sendrow" data-form="sprint-chat" data-p="${p.id}" data-s="${s.id}"><textarea class="box" id="sbox-${s.id}" rows="1" aria-label="Message to Claude about this plan" placeholder="${n ? 'Ask Claude to change the plan…' : 'Answer Claude, or describe the goal more…'}" ${planning ? 'disabled' : ''}>${esc(drafts['sbox-' + s.id] || '')}</textarea><button class="btn" ${planning ? 'disabled' : ''}>Send</button></form></div>` : '';
    const others = sprintsOf(p).filter(x => x !== s && sprintLive(x).some(l => l.asks.length));
    const asks = askCards(p, s, live);
    return `<div class="board detail">
      <div class="row">${btn('‹ All sprints', 'go', `data-v="board" data-p="${p.id}" data-job=""`, 'g')}</div>
      <div class="card sbar"><div class="row between wrapf"><div class="col grow"><b class="sname">${esc(s.name)}</b><span class="row wrapf sm muted"><span>${n ? `${done} of ${n} done` : 'No tasks yet'} ·</span>${s.branch ? `<span class="tag branch">⎇ ${esc(s.branch)}</span><span>→</span>` : '<span>goes into</span>'}<span class="tag branch">⎇ ${esc(s.target)}</span>${s.noChecks ? chip('', 'No tests found') : ''}</span><span class="sm muted">Plan ${esc(modelName(state.models.plan))} · build ${esc(modelName(state.models.build))} · review ${esc(modelName(state.models.review))}</span></div>${chip(st[0], st[1])}</div>
        ${n ? `<progress class="pbar" value="${done}" max="${n}" aria-label="${done} of ${n} tasks done"></progress>` : ''}${banner}<div class="row wrapf">${acts}</div></div>
      ${others.map(x => `<div class="banner flag"><div class="grow"><b>“${esc(x.name)}” needs your OK</b></div>${btn('Open it', 'go', `data-v="board" data-p="${p.id}" data-job="${x.id}"`, 'p')}</div>`).join('')}
      ${plan}
      ${asks ? `<div class="asks">${asks}</div>` : ''}
      <div class="card"><div class="row between"><h3>Tasks</h3><span class="sm muted">${done} of ${n} done</span></div>${n ? `<div class="tlist">${s.tasks.map((t, i) => tcard(p, s, t, i)).join('')}</div>` : '<span class="sm muted">No tasks yet.</span>'}</div>${timeline(s)}${howSprints()}</div>`;
  }
  // One line on where a sprint stands, for its card.
  function sprintStatus(s) {
    const n = s.tasks.length, live = sprintLive(s), at = s.tasks.findIndex(t => t.state === 'working'), busy = (state.projects.find(q => (q.sprints || []).includes(s))?.sprints || []).find(x => x.state === 'running' && x.id !== s.id);
    if (live.some(x => x.asks.length)) return ['flag', 'Needs your OK'];
    if (s.state === 'draft') return live.some(x => x.id.endsWith(':chat')) ? ['pend', 'Claude is planning…'] : n ? ['flag', 'Plan ready · press Run'] : ['flag', 'Needs a plan'];
    if (s.state === 'queued') return ['pend', busy ? `Waits for “${busy.name.slice(0, 30)}”` : 'Starting…'];
    if (s.state === 'running') return ['pend', at >= 0 ? `Task ${at + 1} of ${n} · ${STEP[s.tasks[at].step] || 'Working'}` : 'Final check'];
    if (s.tasks.some(t => t.stuck) && stopped(s)) return ['bad', `Needs you · task ${s.tasks.findIndex(t => t.stuck) + 1} did not pass`];
    if (stopped(s)) return ['bad', 'Stopped · needs a look'];
    if (s.state === 'paused') return ['flag', 'Paused'];
    if (s.state === 'ready') return ['ok', 'Ready to merge'];
    return ['ok', `Merged into ${s.target}`];
  }
  const sprintLane = s => s.state === 'merged' ? 'done' : s.state === 'ready' ? 'ready' : stopped(s) || sprintLive(s).some(x => x.asks.length) ? 'need' : s.state === 'draft' ? 'plan' : 'prog';
  function sprintCard(p, s) {
    const n = s.tasks.length, done = s.tasks.filter(t => t.state === 'verified').length, [k, t] = sprintStatus(s);
    return `<button type="button" class="scard k-${k}" data-act="go" data-v="board" data-p="${p.id}" data-job="${s.id}">
      <span class="sct">${esc(s.name)}</span><span class="scs ${k}">${esc(t)}</span>
      ${n ? `<span class="scp"><progress class="pbar" value="${done}" max="${n}" aria-label="${done} of ${n} tasks done"></progress><span class="sm muted">${done}/${n}</span></span>` : ''}
      <span class="scm sm muted"><span class="tag branch">→ ⎇ ${esc(s.target)}</span>${n ? `<span>${n} task${n === 1 ? '' : 's'}</span>` : ''}</span></button>`;
  }
  function sprintColumns(p) {
    const lanes = { plan: [], prog: [], need: [], ready: [], done: [] };
    for (const s of sprintsOf(p)) lanes[sprintLane(s)].push(s);
    const COLS = [['plan', 'Planning', 'Claude plans; you check the tasks'], ['prog', 'In progress', 'Building, testing, reviewing'], ['need', 'Needs you', 'Questions and stopped sprints'], ['ready', 'Ready to merge', 'Built, checked and reviewed'], ['done', 'Done', 'Merged into your branch']];
    return `<div class="board"><div class="cols5">${COLS.map(([k, title, hint]) => `<section class="lane l-${k}" aria-label="${title}"><h4><span class="ldot"></span>${title}<span class="cnt0">${lanes[k].length}</span></h4><span class="lhint">${hint}</span>${lanes[k].slice(0, k === 'done' ? 8 : 50).map(s => sprintCard(p, s)).join('') || `<span class="lempty">${k === 'plan' ? btn('+ New sprint', 'sprint-new', `data-p="${p.id}"`, 'g sm') : 'Nothing here'}</span>`}</section>`).join('')}</div></div>`;
  }
  // How full Claude's memory of this chat is, out of the model's window. Like Claude Code, Claude compacts by itself
  // when it gets near full; Compact does it now, New session forgets everything.
  const windowOf = p => /\[1m\]|1m$/i.test(p.model || '') ? 1_000_000 : 200_000;
  // Claude Code's own model menu for this account (falls back to the short list until it has loaded), plus effort.
  const modelMenu = () => state.modelList?.length ? state.modelList : MODELS.map(([value, name, description]) => ({ value, name, description, efforts: value === 'haiku' ? [] : ['low', 'medium', 'high'] }));
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'], effortName = e => ({ xhigh: 'Extra high' }[e] || (e ? e[0].toUpperCase() + e.slice(1) : 'Auto'));
  function modelChip(p) {
    const key = 'mdl-' + p.id, open = menu === key, list = modelMenu(), cur = list.find(m => m.value === p.model), name = cur ? cur.name.replace(/ \(.*\)$/, '') : modelName(p.model);
    const levels = (cur?.efforts?.length ? cur.efforts : []).filter(e => EFFORTS.includes(e));
    const eff = levels.length ? `<div class="effrow"><span>Effort <span class="muted">(${effortName(p.effort)})</span></span><span class="dots" role="radiogroup" aria-label="Effort">${['', ...levels].map(e => `<button type="button" class="dot ${p.effort === e ? 'on' : ''}" role="radio" aria-checked="${p.effort === e}" data-act="chat-effort" data-p="${p.id}" data-effort="${e}" title="${effortName(e)}" aria-label="${effortName(e)}"></button>`).join('')}</span></div>` : '';
    const pop = open ? `<div class="popover ppop mmenu" role="menu" aria-label="Chat model"><span class="sm muted">Select a model</span><div class="mlist">${list.map(m => `<button type="button" class="popt ${p.model === m.value ? 'on' : ''}" role="menuitemradio" aria-checked="${p.model === m.value}" data-act="chat-model" data-p="${p.id}" data-model="${esc(m.value)}"><span class="grow"><b>${esc(m.name)}</b><span class="sm muted">${esc(m.description)}</span></span>${p.model === m.value ? '<span class="chk">✓</span>' : ''}</button>`).join('')}</div>${eff}</div>` : '';
    const label = `${esc(name)}${p.effort && levels.length ? ` <span class="muted">${effortName(p.effort)}</span>` : ''}`;
    return `<span class="popwrap">${btn(`${label} ▾`, 'model-menu', `data-key="${key}" aria-haspopup="menu" aria-expanded="${open}" aria-label="Chat model: ${esc(name)}"`, 'cbtn')}${pop}</span>`;
  }
  // Agents and background tasks of the chat's session, like the agents button in Claude Code.
  function agentsChip(p) {
    const k = p.id + ':talk', list = (liveOf(k) || bgOf(k))?.agents || [], run = list.filter(a => a.status === 'running'), key = 'ag-' + p.id, open = menu === key;
    if (!list.length) return '';
    const dur = a => { const ms = a.status === 'running' ? Date.now() - a.started : a.ms; const s = Math.round((ms || 0) / 1000); return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`; };
    const kind = n => n === 'local_bash' ? 'Shell' : n === 'agent' || n === 'local_agent' ? 'Agent' : n;
    const pop = open ? `<div class="popover ppop agpop" role="menu" aria-label="Agents"><b class="sm">Agents</b>${[...list].reverse().map(a => `<div class="agrow"><span class="agdot ${a.status === 'running' ? 'run' : a.status === 'failed' ? 'bad' : 'done'}"></span><span class="grow col"><b>${esc(a.description || kind(a.name))}</b><span class="sm muted">${esc(kind(a.name))} · ${a.status === 'running' ? 'running' : a.status} · ${dur(a)}${a.tools ? ` · ${a.tools} tool${a.tools === 1 ? '' : 's'}` : ''}${a.tokens ? ` · ${a.tokens >= 1000 ? Math.round(a.tokens / 1000) + 'k' : a.tokens} tokens` : ''}</span>${a.status === 'running' && a.last ? `<span class="sm muted mono">${esc(a.last)}</span>` : a.summary ? `<span class="sm muted">${esc(a.summary)}</span>` : ''}</span></div>`).join('')}</div>` : '';
    return `<span class="popwrap">${btn(`<span class="agdot ${run.length ? 'run' : 'done'}"></span> ${run.length}<span class="cword"> agent${run.length === 1 ? '' : 's'}</span>`, 'ctx-menu', `data-key="${key}" aria-haspopup="menu" aria-expanded="${open}" title="Agents and background tasks"`, 'cbtn')}${pop}</span>`;
  }
  function contextRing(p) {
    const W = windowOf(p), used = p.talk.contextTokens || 0, f = Math.min(1, used / W), C = 2 * Math.PI * 8, k = f > .85 ? 'bad' : f > .6 ? 'flag' : 'ok', busy = !!liveOf(p.id + ':talk'), key = 'ctx-' + p.id, open = menu === key;
    const kt = n => n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
    const pop = open ? `<div class="popover ppop" role="menu" aria-label="Chat memory"><b class="sm">Chat memory</b><span class="sm muted">${used ? `${kt(used)} of ${kt(W)} used (${Math.round(f * 100)}%). Claude compacts by itself when it gets full, like Claude Code.` : 'Nothing remembered yet.'}</span>
      <button type="button" class="popt" role="menuitem" data-act="say" data-scope="${p.id}" data-text="/compact" ${busy || !used ? 'disabled' : ''}><span class="grow"><b>Compact</b><span class="sm muted">Claude keeps a short summary and frees memory.</span></span></button>
      <button type="button" class="popt" role="menuitem" data-act="say" data-scope="${p.id}" data-text="/clear" ${busy ? 'disabled' : ''}><span class="grow"><b>New session</b><span class="sm muted">A blank chat. Claude forgets this one.</span></span></button></div>` : '';
    return `<span class="popwrap"><button type="button" class="btn g icon ring ${k}" data-act="ctx-menu" data-key="${key}" aria-haspopup="menu" aria-expanded="${open}" aria-label="Chat memory ${Math.round(f * 100)}% full" title="Chat memory: ${kt(used)} of ${kt(W)}"><svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="var(--line)" stroke-width="3"/><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="${(f * C).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 10 10)"/></svg></button>${pop}</span>`;
  }
  // Past chats of this project, newest first: open one to continue it (the current chat goes to the history).
  function historyMenu(p) {
    const past = p.talk.past || [], key = 'hist-' + p.id, open = menu === key, busy = !!liveOf(p.id + ':talk');
    const pop = open ? `<div class="popover" role="menu" aria-label="Chat history"><b class="sm">Chat history</b>${past.length ? past.map(c => `<button type="button" class="popt" role="menuitem" data-act="chat-open" data-p="${p.id}" data-chat="${c.id}" ${busy ? 'disabled' : ''}><span class="grow"><b>${esc(c.title)}</b><span class="sm muted">${new Date(c.at).toLocaleString()} · ${c.count} messages</span></span></button>`).join('') : '<span class="sm muted">No past chats yet. Start a new chat and this one stays here.</span>'}</div>` : '';
    return `<span class="popwrap"><button type="button" class="btn g icon" data-act="ctx-menu" data-key="${key}" aria-haspopup="menu" aria-expanded="${open}" aria-label="Chat history" title="Chat history">${svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>')}</button>${pop}</span>`;
  }
  function drawer(p) {
    return `<aside class="drawer" aria-label="Quick chat"><div class="dhead"><div class="col grow dtitle"><b>Quick chat</b><span class="sm muted" title="Small fixes right in your folder. Undo anytime.">${p.branch ? `⎇ ${esc(p.branch)} · ` : ''}edits your folder · undo anytime</span></div><button type="button" class="btn g icon" data-act="say" data-scope="${p.id}" data-text="/clear" ${liveOf(p.id + ':talk') ? 'disabled' : ''} aria-label="New chat" title="New chat">${svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>')}</button>${historyMenu(p)}${permButton(p)}<button type="button" class="btn g" data-act="drawer-close" aria-label="Close chat">✕</button></div>
      <div class="msgs" id="msgs">${p.talk.messages.length ? bubbles(p.talk, p) : `<div class="empty"><h2>Quick fixes for ${esc(p.name)}</h2><p class="muted">Small requests are done right away in your folder and can be undone. For bigger work, start a sprint.</p></div>`}${liveBubble(p.id + ':talk')}</div>${composer(p.id, p)}</aside>`;
  }
  function viewBoard(p) {
    const app = state.work.apps[p.id], r = ready(p).length, list = sprintsOf(p), s = pickSprint(p), u = drawerOpen ? 0 : unread(p), chatBusy = !!liveOf(p.id + ':talk');
    const head = `<div class="phead">${backBtn()}<div class="col grow"><h2>${esc(p.name)}</h2><span class="row sm muted">${branchTag(p)}<span class="mono hide-m ell">${esc(p.root)}</span></span></div>
      ${btn('+ <span class="hide-m">New sprint</span>', 'sprint-new', `data-p="${p.id}" aria-label="New sprint"`, 'p')}
      ${btn(`▶<span class="hide-m">${app?.state === 'running' ? ' App running' : ' Run app'}</span>`, 'go', `data-v="run" data-p="${p.id}" aria-label="${app?.state === 'running' ? 'App running' : 'Run app'}"`)}
      ${p.git?.changed ? btn(`<span class="hide-m">Commit</span> <span class="cnt0">${p.git.changed}</span>`, 'git-commit', `data-p="${p.id}" aria-label="Commit ${p.git.changed} changed files" title="${p.git.changed} changed file${p.git.changed === 1 ? '' : 's'} not committed"`) : ''}
      ${p.git?.ahead ? btn(`↑<span class="hide-m"> Push</span> <span class="cnt0">${p.git.ahead}</span>`, 'git-push', `data-p="${p.id}" aria-label="Push ${p.git.ahead} commits" title="${p.git.ahead} commit${p.git.ahead === 1 ? '' : 's'} not pushed"`) : ''}
      ${p.jobs.length ? btn(`<span class="hide-m">Changes</span>${r ? ` <span class="cnt">${r}</span>` : ''}`, 'go', `data-v="changes" data-p="${p.id}" aria-label="Changes"`) : ''}
      <button type="button" class="btn ${drawerOpen ? 'on' : ''}" data-act="drawer" aria-expanded="${drawerOpen}" aria-label="Quick chat">💬<span class="hide-m"> Chat</span>${chatBusy ? ' <span class="spin sm"></span>' : u ? ` <span class="cnt">${u}</span>` : ''}</button>
      <button type="button" class="btn g" data-act="settings" data-p="${p.id}" aria-label="Project settings">⋯</button></div>`;
    const body = s ? sprintDetail(p, s) : list.length ? sprintColumns(p) : `<div class="wrap"><div class="card empty"><h2>No sprints yet</h2><p class="muted">A sprint is a bigger piece of work. Claude splits your goal into tasks; each task is built, tested and reviewed in its own branch, then you merge it all at once.</p>${btn('+ New sprint', 'sprint-new', `data-p="${p.id}"`, 'p')}<p class="sm muted">Quick fixes go in the chat: 💬 Chat, top right.</p></div></div>`;
    return `<div class="proj"><div class="boardpane">${head}<div class="page">${body}</div></div>${drawerOpen && !mainOpen ? drawer(p) : ''}</div>`;
  }
  function taskDetail(p, s, t) {
    const order = ['build', 'checks', 'review'], at = t.state === 'verified' ? 3 : t.state === 'working' && !t.stuck ? Math.max(0, order.indexOf(t.step)) : -1;
    const steps = ['Build', 'Tests', 'Review', 'Done'].map((x, k) => `<li class="${k < at || (k === 3 && at === 3) ? 'ok' : k === at && t.state === 'working' ? 'now' : ''}">${x}</li>`).join('');
    const dl = $('#dialog'), top = dl.open && dl.dataset.task === t.id ? dl.scrollTop : 0, opened = dl.open && dl.dataset.task === t.id ? [...dl.querySelectorAll('details.try')].map(x => x.open) : [];
    dl.dataset.task = t.id; dl.innerHTML = `<form class="wide"><h2>${esc(t.title)}</h2>${taskStatus(s, t)}<ol class="stepper">${steps}</ol>${t.round > 1 && t.state !== 'verified' && !t.stuck ? `<p class="sm muted">Try ${t.round} of 3</p>` : ''}
      ${t.stuck && !['running', 'queued'].includes(s.state) ? stuckPanel(p, s, t, 'd') : ''}${s.state === 'running' && t.state === 'working' ? `<h3>Right now</h3>${activity(s, t, 12)}` : ''}<h3>Done when</h3><p>${esc(t.acceptance)}</p>${t.issues?.length && t.state !== 'verified' ? `<h3>What to fix</h3><ul class="mdl">${t.issues.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${triesList(t)}${!t.tries?.length && t.handoff ? `<h3>Claude's notes</h3><div class="bub assistant">${format(t.handoff)}</div>` : ''}
      <div class="row"><span class="grow"></span>${s.state === 'draft' && t.state === 'todo' ? btn('Edit', 'task-edit', `data-p="${p.id}" data-s="${s.id}" data-t="${t.id}"`) : ''}${btn('Close', 'close-dialog', '', 'p')}</div></form>`;
    if (top || opened.length) { dl.querySelectorAll('details.try').forEach((x, k) => { if (k < opened.length) x.open = opened[k]; }); dl.scrollTop = top; }
    if (!dl.open) dl.showModal();
  }
  // Keeps an open task window current while the sprint runs.
  // Elapsed times on running tasks move on even when nothing else changes.
  setInterval(() => { if (state?.projects?.some(p => (p.sprints || []).some(s => s.state === 'running')) && !document.querySelector('.popover')) render(); }, 30_000);
  function refreshTask() {
    const dl = $('#dialog'); if (!dl.open || !dl.dataset.task) return;
    for (const p of state.projects) for (const s of p.sprints || []) { const t = s.tasks.find(x => x.id === dl.dataset.task); if (t && dl.querySelector('.stepper')) { if (!dl.contains(document.activeElement) || document.activeElement.id?.startsWith('hint-')) taskDetail(p, s, t); return; } }
  }
  // One card in the Overview inbox: a prompt, question, decision or problem from any project.
  function inboxCard(it) {
    const p = it.p, pn = p ? p.name : 'Main chat', pid = p?.id || '', sp = it.s ? `data-p="${pid}" data-s="${it.s.id}"` : '';
    const where = it.s ? `Sprint · ${it.s.name}` : 'Chat', ago = JCI.age(it.at);
    const open = !p ? btn('Open chat', 'go', 'data-v="main"', 'g') : it.s ? btn('Open sprint', 'go', `data-v="sprints" data-p="${pid}" data-job="${it.s.id}"`, it.kind === 'sprint' ? 'p' : 'g') : btn('Open chat', 'go', `data-v="chat" data-p="${pid}"`, 'g');
    const head = (k, t, risk) => `<div class="ihead"><div class="row wrapf">${chip(k, t)}${risk ? chip(risk === 'risky' ? 'bad' : 'pend', risk === 'risky' ? 'Risky' : 'Unclear') : ''}<b>${esc(pn)}</b></div><span class="row imeta"><span class="sm muted">${esc(where)}</span>${ago ? `<span class="sm muted" title="Waiting since you saw it">⏱ ${esc(ago)}</span>` : ''}</span></div>`;
    const card = (body, cls = '') => `<div class="card wcard ${cls}" role="group" aria-label="${esc(pn)}">${body}</div>`;
    if ((it.kind === 'ask' || it.kind === 'sprint-ask') && it.a.kind === 'question' && it.a.questions?.length) return card(`${head('flag', 'Question')}${questionCard(it.key, it.a, sp)}`);
    if (it.kind === 'ask' || it.kind === 'sprint-ask') {
      const r = it.a.kind === 'question' ? '' : JCI.risk(it.a.detail);
      return card(`<div class="ihead"><div class="row wrapf">${chip('flag', it.s ? 'Sprint needs your OK' : 'Needs your OK')}${r ? chip(r === 'risky' ? 'bad' : 'pend', r === 'risky' ? 'Risky' : 'Unclear') : ''}<b>${esc(pn)}</b></div><span class="row imeta"><span class="sm muted">${esc(where)}</span>${ago ? `<span class="sm muted">⏱ ${esc(ago)}</span>` : ''}${open}</span></div><span class="mono cmdl">${esc(it.a.detail || (it.a.questions || []).map(q => q.question).join('\n'))}</span><div class="row wrapf">${allowButtons(it.key, it.a, sp, false)}</div>`, r === 'risky' ? 'riskc' : '');
    }
    if (it.kind === 'job') return card(`<div class="ihead"><div class="row wrapf">${chip(passed(it.j) ? 'ok' : 'bad', passed(it.j) ? 'Ready to approve' : 'Tests failed')}<b>${esc(pn)}</b></div><span class="row imeta"><span class="sm muted">Chat</span>${ago ? `<span class="sm muted">⏱ ${esc(ago)}</span>` : ''}${open}</span></div><b>${esc(it.j.request.split('\n')[0].slice(0, 120))}</b><div class="row wrapf">${btn('Approve', 'approve', `data-p="${pid}" data-job="${it.j.id}"`, 'p')}${btn('See changes', 'go', `data-v="changes" data-p="${pid}" data-job="${it.j.id}"`)}${btn('Undo', 'undo', `data-p="${pid}" data-job="${it.j.id}"`, 'g')}</div>`);
    if (it.kind === 'sprint') return card(`<div class="ihead"><div class="row wrapf">${chip(it.s.state === 'ready' ? 'ok' : 'bad', it.s.state === 'ready' ? 'Sprint ready to merge' : 'Sprint stopped')}<b>${esc(pn)} · ${esc(it.s.name)}</b></div><span class="row imeta"><span class="sm muted">Sprint</span>${ago ? `<span class="sm muted">⏱ ${esc(ago)}</span>` : ''}</span></div>${it.s.state === 'ready' ? '' : `<span class="sm">${esc((it.s.error || '').slice(0, 300))}</span>`}<div class="row wrapf">${open}</div>`);
    if (it.kind === 'error') return card(`<div class="ihead"><div class="row wrapf">${chip('bad', 'Stuck')}<b>${esc(pn)}</b></div><span class="row imeta"><span class="sm muted">Chat</span>${ago ? `<span class="sm muted">⏱ ${esc(ago)}</span>` : ''}</span></div><span class="sm">${esc(it.text.slice(0, 300))}</span><div class="row wrapf">${btn('Try again', 'say', `data-scope="${pid}" data-text="Try again."`, 'p')}${btn('Open chat', 'go', `data-v="chat" data-p="${pid}"`)}</div>`);
    return card(`<div class="ihead"><div class="row wrapf">${chip('flag', it.kind === 'plan' ? 'Plan ready' : 'Question')}<b>${esc(pn)}</b></div><span class="row imeta"><span class="sm muted">Chat</span>${ago ? `<span class="sm muted">⏱ ${esc(ago)}</span>` : ''}</span></div><span class="sm">${it.kind === 'plan' ? 'Claude made a plan and waits for Start.' : 'Claude has a few quick questions before it starts.'}</span><div class="row wrapf">${btn(it.kind === 'plan' ? 'Review plan' : 'Answer', 'go', `data-v="chat" data-p="${pid}"`, 'p')}${it.kind === 'plan' ? btn('Start', 'start', `data-scope="${pid}"`) : ''}</div>`);
  }
  // The home page: everything waiting on you, across projects, then the projects.
  function viewHome() {
    const items = waiting(), shown = inboxAll ? items : items.slice(0, 6), blocked = items.filter(i => JCI.group(i) === 0).length;
    const runItems = runningItems();
    const groups = [['Claude is waiting', 0], ['Decisions', 1], ['Problems', 2]];
    const inbox = items.length ? `<section class="col" id="inbox" aria-label="Needs you"><div class="col"><h2>Needs you <span class="cnt0">${items.length}</span></h2><span class="sm muted">${blocked ? `${blocked} blocked, ` : ''}oldest first · answer here, no need to open the project</span></div>
      ${groups.map(([t, g]) => { const l = shown.filter(i => JCI.group(i) === g); return l.length ? `<div class="col igroup"><b class="sm muted">${t}</b>${l.map(inboxCard).join('')}</div>` : ''; }).join('')}
      ${items.length > 6 ? `<button type="button" class="btn ${inboxAll ? 'g' : ''}" data-act="inbox-all">${inboxAll ? 'Show fewer' : `Show all ${items.length}`}</button>` : ''}</section>`
      : `<section class="col" id="inbox" aria-label="Needs you"><h2>Needs you</h2><p class="muted">Nothing is waiting on you.</p></section>`;
    const pcard = p => {
      const wrapAttr = arrange ? `draggable="true" data-pid="${p.id}"` : '';
      const n = items.filter(i => i.p?.id === p.id).length, live = runItems.filter(r => r.p?.id === p.id && r.kind !== 'paused').length, app = state.work.apps[p.id]?.state === 'running';
      const at = Math.max(0, ...p.talk.messages.map(m => m.at || 0)), ago = at ? JCI.age(at) : '';
      const ln = ([k, t]) => `<span class="row sm pline"><span class="dot ${k}"></span><span class="${k === 'need' ? '' : 'muted'}">${esc(t)}</span></span>`;
      return `<div class="card pcard" ${wrapAttr}><div class="row between wrapf"><b class="pname">${esc(p.name)}</b>${arrange ? arrangeBtns(p) : ''}${!arrange && app ? `<span class="row sm muted"><span class="dot run"></span>App running</span>` : ''}</div>
        <span class="row wrapf sm muted">${branchTag(p)}<span class="tag">${p.permission === 'auto' ? 'Allow everything' : 'Ask first'}</span></span>${ln(chatLine(p))}${ln(sprintLine(p))}
        <span class="sm muted">${n ? `${n} waiting · ` : ''}${live ? `${live} running · ` : ''}${ago ? `last activity ${esc(ago)}${ago === 'just now' ? '' : ' ago'}` : 'no activity yet'}</span>
        <div class="row wrapf">${btn('Open', 'go', `data-v="board" data-p="${p.id}"`, 'g')}${btn('Chat', 'go', `data-v="chat" data-p="${p.id}"`, 'g')}${btn('Run app', 'go', `data-v="run" data-p="${p.id}"`, 'g')}</div></div>`;
    };
    // Needs you > working > stopped > ready > idle. With many projects the idle ones fold away.
    // Your order (Arrange) is the order. With more than 8 projects the idle ones fold away, unless you are arranging.
    const vis = visibleOnes(), fold = vis.length > 8 && !arrange, sorted = vis.map(p => ({ p, idle: fold && rankOf(p) === 3 && !items.some(x => x.p?.id === p.id) }));
    const active = sorted.filter(x => !x.idle), idle = sorted.filter(x => x.idle);
    const cards = active.map(x => pcard(x.p)).join('') + (idle.length ? `<details data-keep="idle" class="idlebox"><summary><b>Idle (${idle.length})</b></summary><div class="col">${idle.map(x => pcard(x.p)).join('')}</div></details>` : '') || '<p class="muted">No projects yet. Add one to start.</p>';
    const runRow = r => {
      const key = r.kind === 'chat' ? r.key : '', ctl = r.kind === 'chat' ? btn('Stop', 'stop', `data-key="${key}"`, 'g')
        : r.kind === 'sprint' ? btn('Pause', 'sprint-pause', `data-p="${r.p.id}" data-s="${r.s.id}"`, 'g')
        : r.kind === 'paused' ? chip('pend', 'Paused') + btn('Resume', 'sprint-resume', `data-p="${r.p.id}" data-s="${r.s.id}"`, 'g') : '';
      return `<div class="row between wrapf runrow"><div class="col grow"><b>${esc(r.title)}</b><span class="sm muted">${esc(r.detail)}${r.at ? ` · ${esc(JCI.age(r.at))}` : ''}</span></div><span class="row">${ctl}${r.p ? btn('Open', 'go', `data-v="${r.kind === 'sprint' || r.kind === 'paused' ? 'sprints' : 'chat'}" data-p="${r.p.id}"${r.s ? ` data-job="${r.s.id}"` : ''}`, 'g') : btn('Open', 'go', 'data-v="main"', 'g')}</span></div>`;
    };
    const running = `<section class="col" id="running" aria-label="Running now"><h2>Running now <span class="cnt0">${runItems.length}</span></h2>${runItems.length ? `<div class="col runlist">${runItems.map(runRow).join('')}</div><span class="sm muted">Stop keeps the chat's edits. Pause keeps the sprint's work; Resume carries on. Background tasks stop with their chat.</span>` : '<span class="muted">Nothing is running. Start a chat or a sprint in any project.</span>'}</section>`;
    return `<div class="page"><div class="wrap" style="max-width:1200px"><div class="col"><h1>Overview</h1><span class="muted">${state.projects.length} project${state.projects.length === 1 ? '' : 's'} · ${items.length} waiting on you · ${runItems.length} running</span></div>
      <div class="ovgrid"><div class="col ovcol">${inbox}</div><div class="col ovcol"><section class="col"><div class="row between"><h2>Projects</h2>${state.projects.length > 1 ? btn(arrange ? 'Done' : 'Arrange', 'arrange', `aria-pressed="${arrange}"`, arrange ? 'p sm' : 'g sm') : ''}</div>${cards}${hiddenOnes().length ? `<details data-keep="ovhid" class="idlebox"><summary><b>Hidden (${hiddenOnes().length})</b></summary><div class="col">${hiddenOnes().map(p => `<div class="card prow"><div class="col grow"><b>${esc(p.name)}</b><span class="sm muted">${esc(status(p)[1])}</span></div>${btn('Show', 'proj-hide', `data-p="${p.id}" data-hidden="0"`, 'g sm')}${btn('Open', 'go', `data-v="board" data-p="${p.id}"`, 'g sm')}</div>`).join('')}</div></details>` : ''}<div class="row wrapf">${btn('＋ Add project', 'add-project', '', 'g')}<span class="show-m row wrapf">${btn('Main chat', 'go', 'data-v="main"', 'g')}${btn('Saved prompts', 'go', 'data-v="prompts"', 'g')}</span></div></section>${running}</div></div></div></div>`;
  }
  function viewPrompts() {
    const scopeSel = (id, cur) => `<select class="inp" id="${id}" aria-label="Where it shows"><option value="">All projects</option>${state.projects.map(p => `<option value="${p.id}" ${cur === p.id ? 'selected' : ''}>Only ${esc(p.name)}</option>`).join('')}</select>`;
    return `<div class="phead">${backBtn()}<div class="col grow"><h2>Saved prompts</h2><span class="sm muted">They show as one-click buttons above the chat box.</span></div></div>
      <div class="page"><div class="wrap"><div class="card">${state.prompts.map(x => `<div class="row wrapf"><b class="grow">★ ${esc(x.text)}</b><span class="sm muted">${x.projectId ? 'Only ' + esc(P(x.projectId)?.name || '?') : 'All projects'}</span>${btn('Edit', 'prompt-edit', `data-id="${x.id}"`, 'g')}${btn('Delete', 'prompt-del', `data-id="${x.id}"`, 'g')}</div>`).join('') || '<p class="muted">No saved prompts yet.</p>'}</div>
      <form class="card" data-form="prompt"><h3>${drafts.editPrompt ? 'Edit prompt' : 'New prompt'}</h3><input class="inp" id="prompt-text" required maxlength="500" placeholder="For example: Check the app works on a phone screen" value="${esc(drafts['prompt-text'] || '')}"><div class="row wrapf">${scopeSel('prompt-scope', drafts['prompt-scope'] || '')}<button class="btn p">Save</button>${drafts.editPrompt ? btn('Cancel', 'prompt-cancel', '', 'g') : ''}</div></form></div></div>`;
  }

  /* ---------- render ---------- */
  function render(jump) {
    if (!state) return;
    settle(); loaded = true;
    if (!route.v) route.v = 'home';
    if (['board', 'run', 'changes'].includes(route.v) && !P(route.p)) route.v = 'home';
    $('#offline').hidden = fresh;
    const a = document.activeElement, focus = a?.id ? { id: a.id, s: a.selectionStart, e: a.selectionEnd } : null;
    const box = $('#msgs'), atBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 60, oldTop = box?.scrollTop;
    const w = waiting().length;
    $('#top').innerHTML = `<div class="logo"><span class="mk">{}</span>JustCode</div><span class="grow"></span>
      ${isPhone ? '' : `<button type="button" class="btn ${phoneOn ? 'on' : ''}" data-act="phone" aria-label="Phone access ${phoneOn ? 'on' : 'off'}" title="Phone access">📱<span class="wlabel">${phoneOn ? ' Phone on' : ''}</span></button>`}
      ${isPhone ? '' : '<button type="button" class="btn" data-act="settings-global" aria-label="Settings" title="Settings">⚙</button>'}
      <button type="button" class="btn ${mainOpen ? 'on' : ''}" data-act="main-toggle" aria-expanded="${mainOpen}" aria-label="Ask about all projects">💬<span class="wlabel"> Ask about all projects</span></button>
      <button type="button" class="btn" data-act="go" data-v="waiting">📥 <span class="wlabel">Waiting on you</span>${w ? ` <span class="cnt">${w}</span>` : ''}</button>
      <span class="dot ${online ? 'run' : 'bad'}" title="${online ? 'Connected to JustCode' : 'Reconnecting…'}"></span>`;
    const sel = route.v === 'home' ? 'home' : ['board', 'run', 'changes'].includes(route.v) ? route.p : '';
    $('#rail').innerHTML = `<button type="button" class="pitem ${sel === 'home' ? 'on' : ''}" data-act="go" data-v="home" aria-current="${sel === 'home'}">🏠<span class="grow"><span class="nm">Overview</span><span class="st">${w ? `${w} waiting on you` : 'All projects'}</span></span></button>
      <div class="navg row between">Projects${state.projects.length > 1 ? `<button type="button" class="lnk sm" data-act="arrange" aria-pressed="${arrange}">${arrange ? 'Done' : 'Arrange'}</button>` : ''}</div>${visibleOnes().map(p => { const [k, t] = status(p); return `<div class="prail" ${arrange ? `draggable="true" data-pid="${p.id}"` : ''}><button type="button" class="pitem ${sel === p.id ? 'on' : ''}" data-act="go" data-v="board" data-p="${p.id}" aria-current="${sel === p.id}"><span class="dot ${k}"></span><span class="grow"><span class="nm">${esc(p.name)}</span><span class="st">${esc(t)}</span></span></button>${arrange ? arrangeBtns(p) : ''}</div>`; }).join('')}
      ${hiddenOnes().length ? `<details data-keep="railhid" class="idlebox"><summary class="sm muted">Hidden (${hiddenOnes().length})</summary>${hiddenOnes().map(p => `<div class="prail"><span class="grow nm sm">${esc(p.name)}</span>${btn('Show', 'proj-hide', `data-p="${p.id}" data-hidden="0"`, 'g sm')}</div>`).join('')}</details>` : ''}
      <button type="button" class="pitem" data-act="add-project">＋<span class="nm">Add project</span></button>
      <div class="navg">More</div><button type="button" class="pitem" data-act="go" data-v="prompts">★<span class="nm">Saved prompts</span></button>`;
    const p = P(route.p);
    // Every scrolled area keeps its place when the page is redrawn (live updates arrive many times a minute).
    const here = JSON.stringify([route.v, route.p, route.job]), key = e => `${e.tagName}.${e.className}`;
    const kept = here === lastRoute ? [...$('#main').querySelectorAll('*')].filter(e => e.scrollTop > 0 && e.id !== 'msgs').map(e => { const k = key(e); return [k, [...$('#main').querySelectorAll('*')].filter(x => key(x) === k).indexOf(e), e.scrollTop]; }) : [];
    lastRoute = here;
    const view = route.v === 'run' && p ? viewRun(p) : route.v === 'changes' && p ? viewChanges(p, route.job) : route.v === 'home' ? viewHome() : route.v === 'prompts' ? viewPrompts() : p && route.v === 'board' ? viewBoard(p) : '';
    $('#main').innerHTML = mainOpen ? `<div class="mdwrap"><div class="mdbase">${view}</div>${mainDrawer()}</div>` : view;
    // Sections the user opened or closed stay that way when the page is redrawn.
    document.querySelectorAll('details[data-keep]').forEach(x => { if (x.dataset.keep in openKeep) x.open = openKeep[x.dataset.keep]; });
    if (kept.length) { const all = [...$('#main').querySelectorAll('*')]; for (const [k, i, top] of kept) { const e = all.filter(x => key(x) === k)[i]; if (e) e.scrollTop = top; } }
    if (p && route.v === 'board' && drawerOpen) markSeen(p);
    document.body.classList.add('in-view');
    if (wantInbox) { wantInbox = false; $('#inbox')?.scrollIntoView(); }
    const nb = $('#msgs'); if (nb) nb.scrollTop = jump || atBottom ? nb.scrollHeight : oldTop;
    document.querySelectorAll('textarea.box').forEach(t => { if (t.value.includes('\n') || t.scrollHeight > t.clientHeight + 2) { t.style.height = 'auto'; t.style.height = Math.min(200, t.scrollHeight) + 'px'; } });
    refreshTask();
    const f = focus && document.getElementById(focus.id); if (f) { f.focus({ preventScroll: true }); try { f.setSelectionRange(focus.s, focus.e); } catch { /* not a text field */ } }
    document.title = `${w ? `(${w}) ` : ''}${p && ['board', 'run', 'changes'].includes(route.v) ? p.name + ' · ' : ''}JustCode`;
  }

  /* ---------- actions ---------- */
  // Images waiting to be sent with the next message, per chat (pasted, dropped or picked), like the Claude Code prompt box.
  const shots = {};
  const IMG = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  function addShots(scope, files) {
    const list = [...files].filter(f => IMG.includes(f.type)); if (!list.length) return false;
    const have = shots[scope] || (shots[scope] = []);
    for (const f of list) {
      if (have.length >= 5) { toast('At most 5 images per message.'); break; }
      if (f.size > 5_000_000) { toast(`${f.name || 'Image'} is over 5 MB.`); continue; }
      const r = new FileReader(); const item = { mediaType: f.type, url: '', data: '' }; have.push(item);
      r.onload = () => { item.url = String(r.result); item.data = item.url.split(',')[1]; render(); }; r.readAsDataURL(f);
    }
    return true;
  }
  const say = (scope, text, big = false, withImages = false) => {
    if (scope === 'main') return command('main.send', { text });
    const images = withImages ? (shots[scope] || []).map(({ mediaType, data }) => ({ mediaType, data })) : [];
    return command('talk.send', { text, big, ...(images.length ? { images } : {}) }, scope).then(r => { if (withImages) delete shots[scope]; return r; });
  };
  async function send(scope, text, big, withImages = false) { await say(scope, text, big, withImages); drafts['box-' + scope] = ''; if (scope !== 'main' && (route.v !== 'board' || route.p !== scope || !drawerOpen)) go('chat', scope); }
  function dialog(title, fields, submit, label = 'Save', extra = '') {
    const d = $('#dialog'); d.innerHTML = `<form><h2>${esc(title)}</h2>${fields}<p class="sm" id="form-error" hidden></p><div class="row between">${extra}<span class="grow"></span><button type="button" class="btn g" data-act="close-dialog">Cancel</button><button class="btn p">${esc(label)}</button></div></form>`;
    if (!d.open) d.showModal();
    d.querySelector('form').onsubmit = async e => { e.preventDefault(); const b = d.querySelector('button.p'); b.disabled = true; try { await submit(new FormData(e.target)); d.close(); } catch (err) { const x = $('#form-error'); x.hidden = false; x.textContent = err.message; b.disabled = false; } };
  }
  // A yes/no question in JustCode's own style (the browser's confirm box names the address and explains nothing).
  // `body` is HTML; Escape or Cancel answers no.
  function ask(title, body, ok = 'OK', danger = false) {
    const d = $('#ask');
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${body}<div class="row"><span class="grow"></span><button value="no" class="btn g">Cancel</button><button value="yes" class="btn ${danger ? 'danger' : 'p'}" autofocus>${esc(ok)}</button></div></form>`;
    d.returnValue = ''; d.showModal();
    return new Promise(res => d.addEventListener('close', () => res(d.returnValue === 'yes'), { once: true }));
  }
  const field = (name, label, value = '', ph = '') => `<label for="f-${name}">${label}</label><input class="inp" id="f-${name}" name="${name}" value="${esc(value)}" placeholder="${esc(ph)}" required>`;

  async function sprintAction(act, d, b) {
    const p = P(d.p), s = p?.sprints.find(x => x.id === d.s), t = s?.tasks.find(x => x.id === d.t);
    if (act === 'to-sprint') { const r = await command('project.sprintFromChat', {}, p.id); go('sprints', p.id, r.sprintId); toast('Sprint made from the plan. Check the tasks, then press Run.'); return; }
    if (act === 'sprint-new') {
      dialog('New sprint', `<label for="f-goal">What should this sprint achieve?</label><textarea class="inp" id="f-goal" name="goal" rows="4" required placeholder="For example: Add price tiers with a page that lists them"></textarea><p class="sm muted">Claude reads the project and splits the goal into tasks. Nothing changes until you press Run.</p>`,
        async f => { const r = await command('sprint.new', { goal: f.get('goal') }, p.id); go('sprints', p.id, r.sprintId); }, 'Plan it');
      return;
    }
    if (act === 'sprint-stuck') {
      const hb = b.closest('.stuckp')?.querySelector('textarea'), hint = (hb?.value || '').trim();
      if (d.action === 'skip' && !await ask('Skip this task?', `<p>Its changes in the sprint are undone and the sprint goes on with the next task. Your own folder is not touched.</p>`, 'Skip task', true)) return;
      await sprintCmd('sprint.stuck', p, s, { taskId: d.t, action: d.action, hint }); if (hb) drafts[hb.id] = '';
      if ($('#dialog').open) $('#dialog').close();
      toast(d.action === 'retry' ? 'Trying again: 3 more tries.' : d.action === 'accept' ? 'Accepted. The sprint goes on.' : 'Skipped. The sprint goes on.'); return;
    }
    if (act === 'sprint-stuck-edit') {
      dialog('Edit task, then retry', `<label for="f-title">Task</label><input class="inp" id="f-title" name="title" required value="${esc(t.title)}"><label for="f-acc">Done when</label><textarea class="inp" id="f-acc" name="acceptance" rows="3" required>${esc(t.acceptance)}</textarea><label for="f-hint">Hint for Claude (optional)</label><textarea class="inp" id="f-hint" name="hint" rows="2">${esc(b.closest('.stuckp')?.querySelector('textarea')?.value || '')}</textarea>`,
        async f => { await sprintCmd('sprint.stuck', p, s, { taskId: t.id, action: 'retry', title: f.get('title'), acceptance: f.get('acceptance'), hint: f.get('hint') }); toast('Task updated. Trying again.'); }, 'Save and retry');
      return;
    }
    if (act === 'sprint-allow') { await sendAnswer(d.id, p.name, () => sprintCmd('sprint.answer', p, s, { key: d.key, id: d.id, choice: d.choice })); return; }
    if (act === 'sprint-run') { await sprintCmd('sprint.run', p, s); toast('Sprint started. Tasks run one by one.'); return; }
    if (act === 'sprint-pause') { await sprintCmd('sprint.pause', p, s); return; }
    if (act === 'sprint-resume') { await sprintCmd('sprint.resume', p, s); return; }
    if (act === 'sprint-merge') {
      const done = s.tasks.filter(x => x.state === 'verified' && x.outcome !== 'skipped'), skipped = s.tasks.filter(x => x.outcome === 'skipped').length;
      if (!await ask(`Merge into ${s.target}?`, `<p><b>${esc(s.name)}</b></p><ul><li>Adds ${done.length} finished task${done.length === 1 ? '' : 's'} to <span class="mono">${esc(s.target)}</span> as commits.</li>${skipped ? `<li>${skipped} skipped task${skipped === 1 ? '' : 's'} not included.</li>` : ''}<li>Your unsaved edits stay, unless they touch the same files.</li><li>Nothing is pushed.</li></ul>`, 'Merge')) return; await sprintCmd('sprint.merge', p, s, { head: s.verifiedHead, target: s.verifiedTarget }); toast(`Merged into ${s.target}.`); return; }
    if (act === 'sprint-delete') { if (!await (s.state === 'merged' ? ask('Remove this sprint from the list?', '<p>Its work stays in your branch.</p>', 'Remove') : ask('Delete this sprint?', `<p>Its branch and the work in it are deleted. Your own branch <span class="mono">${esc(s.target)}</span> is not touched.</p>`, 'Delete sprint', true))) return; await sprintCmd('sprint.delete', p, s); go('sprints', p.id); return; }
    if (act === 'sprint-diff') {
      const r = await sprintCmd('sprint.diff', p, s), diff = r.text ? `<div class="diff">${r.text.split('\n').map(l => `<div class="${/^\+\+\+|^---|^diff |^@@/.test(l) ? 'h' : l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : ''}">${esc(l) || ' '}</div>`).join('')}</div>` : '<p class="muted">No changes yet.</p>';
      const dl = $('#dialog'); dl.innerHTML = `<form class="wide"><h2>${esc(s.name)} · changes</h2>${diff}<div class="row"><span class="grow"></span>${btn('Close', 'close-dialog', '', 'p')}</div></form>`; if (!dl.open) dl.showModal(); return;
    }
    if (act === 'task-remove') { await sprintCmd('sprint.task.remove', p, s, { taskId: t.id }); return; }
    if (act === 'task-edit' || act === 'task-add') {
      dialog(t ? 'Edit task' : 'Add task', field('title', 'Task', t?.title || '') + `<label for="f-acceptance">Done when</label><textarea class="inp" id="f-acceptance" name="acceptance" rows="3" required>${esc(t?.acceptance || '')}</textarea>`,
        f => sprintCmd(t ? 'sprint.task.edit' : 'sprint.task.add', p, s, { taskId: t?.id, title: f.get('title'), acceptance: f.get('acceptance') }));
    }
  }
  let isPhone = false, phoneOn = false, found = null;
  async function addRoot(root) {
    const r = await command('project.add', { root }); $('#dialog').close(); found = null; state = await api('/api/state'); go('chat', r.projectId); toast('Project added.');
  }
  function openAdd() {
    const d = $('#dialog'), q = (drafts['add-q'] || '').toLowerCase();
    const list = (found || []).filter(x => !q || (x.name + ' ' + x.root).toLowerCase().includes(q));
    d.innerHTML = `<form data-form="add-path"><h2>Add a project</h2>
      ${isPhone ? '' : `<button type="button" class="btn p" data-act="pick-folder">Choose folder…</button><p class="sm muted">Opens your computer's folder picker. Pick the project's main folder.</p>`}
      <b class="sm">Found on this computer</b>
      ${found === null ? '<p class="sm muted">Looking for projects…</p>' : found.length ? `${found.length > 6 ? `<input class="inp" id="add-q" placeholder="Search ${found.length} projects" value="${esc(drafts['add-q'] || '')}" aria-label="Search projects">` : ''}
        <div class="found">${list.slice(0, 40).map(x => `<div class="row"><div class="col grow"><b>${esc(x.name)}${x.justcode ? ' <span class="tag">used with JustCode</span>' : ''}</b><span class="sm muted mono">${esc(x.root)}</span></div>${btn('Add', 'add-root', `data-root="${esc(x.root)}"`)}</div>`).join('') || '<p class="sm muted">No match.</p>'}</div>`
        : '<p class="sm muted">No Git projects found in the usual folders.</p>'}
      <details><summary class="sm">Or paste a folder path</summary><div class="row"><input class="inp" id="add-path" name="root" placeholder="/Users/you/code/my-app" aria-label="Folder path"><button class="btn">Add</button></div></details>
      <p class="sm" id="form-error" hidden></p><div class="row between"><span class="sm muted">Needs a Git project. JustCode only adds a .justcode folder inside it.</span><button type="button" class="btn g" data-act="close-dialog">Close</button></div></form>`;
    if (!d.open) d.showModal();
    if (found === null) command('project.suggest').then(r => { found = r.projects; if (d.open) openAdd(); }, () => { found = []; });
    const qi = $('#add-q'); if (qi && document.activeElement !== qi && drafts['add-q']) { qi.focus(); qi.setSelectionRange(qi.value.length, qi.value.length); }
  }
  async function phonePanel(action = 'status') {
    const st = await api('/api/phone', { action: action === 'status' && phoneOn ? 'link' : action });
    phoneOn = st.on; render();
    const d = $('#dialog'), until = st.until ? new Date(st.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    d.innerHTML = `<form><h2>Phone access</h2>${st.on ? `
      <div class="qr">${st.qr || ''}</div><p class="sm">Scan with your phone's camera. The code works once and expires in 10 minutes.</p>
      <div class="linkrow"><span class="u grow">${esc(st.url || st.address)}</span>${st.url ? btn('Copy', 'copy', `data-text="${esc(st.url)}"`) : ''}</div>
      <p class="sm muted">Your phone must be on the same Wi-Fi. Phone access turns off by itself at ${esc(until)}. ${st.phones ? `${st.phones} phone${st.phones > 1 ? 's' : ''} signed in.` : ''}</p>
      <div class="row between">${btn('Turn off', 'phone-off', '', 'g')}<span class="grow"></span>${btn('New code', 'phone-link')}${btn('Done', 'close-dialog', '', 'p')}</div>`
      : `<p>Use JustCode from your phone while it is on the same Wi-Fi as this computer.</p>
      <ul class="sm muted"><li>Off until you turn it on. It turns off by itself after 8 hours.</li><li>Only phones that scan the code can sign in. Turning it off signs every phone out.</li><li>Use it on your own Wi-Fi, not on public networks.</li></ul>
      <div class="row between"><span class="grow"></span>${btn('Cancel', 'close-dialog', '', 'g')}${btn('Turn on', 'phone-on', '', 'p')}</div>`}</form>`;
    if (!d.open) d.showModal();
  }
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]');
    if (menu && !e.target.closest('.popwrap')) { menu = ''; render(); }
    if (!b || b.disabled) return;
    const d = b.dataset; let act = d.act;
    if (act === 'inbox-all') { inboxAll = !inboxAll; render(); return; }
    if (act === 'allow-cancel') { delete confirming[d.id]; render(); return; }
    // Risky or unclear commands need a second click (D13): the first Allow only asks "Run this exactly as shown?".
    if ((act === 'allow' || act === 'sprint-allow') && d.choice === 'allow') {
      const a = findAsk(d.key, d.id);
      if (a && a.kind !== 'question' && JCI.risk(a.detail)) { confirming[d.id] = { detail: a.detail || '' }; render(); return; }
    }
    if (act === 'allow-yes') act = d.s ? 'sprint-allow' : 'allow';
    // Answer buttons work once: a double click must not answer twice.
    if (['allow', 'sprint-allow', 'q-send', 'allow-always'].includes(act)) b.closest('.qcard,.tcard,.card')?.querySelectorAll('button').forEach(x => { x.disabled = true; });
    try {
      if (act === 'go') { go(d.v, d.p || (['chat', 'board', 'run', 'changes', 'sprints'].includes(d.v) ? route.p : ''), d.job || ''); return; }
      if (act === 'arrange') { arrange = !arrange; render(); return; }
      if (act === 'proj-move') { const v = visibleOnes(), i = v.findIndex(x => x.id === d.p), t = v[i + (d.dir === 'up' ? -1 : 1)]; if (t) await reorder(d.p, t.id); return; }
      if (act === 'proj-hide') { await command('project.hide', { hidden: d.hidden === '1' }, d.p); toast(d.hidden === '1' ? 'Hidden. Its waiting items still show in Needs you.' : 'Shown again.'); return; }
      if (act === 'main-toggle') { setMain(!mainOpen); return; }
      if (act === 'main-close') { setMain(false); return; }
      if (act === 'main-inbox') { mainOpen = false; localStorage.setItem('jc-main', '0'); go('waiting'); return; }
      if (act === 'drawer') { setDrawer(!drawerOpen); return; }
      if (act === 'drawer-close') { setDrawer(false); return; }
      if (act === 'task-open') { const p = P(d.p), s = p.sprints.find(x => x.id === d.s); taskDetail(p, s, s.tasks.find(x => x.id === d.t)); return; }
      if (act === 'slash-pick') { slashPick(d.name); return; }
      if (act === 'split') { showSplit(d.url); if (route.v === 'run') go('chat', route.p); return; }
      if (act === 'split-close') { showSplit(''); return; }
      if (act === 'split-reload') { const f = $('#split iframe'); if (f) f.src = f.src; return; }
      if (act === 'pick') { picks[d.m][+d.i] = +d.j; render(); return; }
      if (act === 'answers') {
        const scope = d.scope, t = scope === 'main' ? state.main : P(scope).talk, m = t.messages.find(x => x.id === d.m), qs = block(m.text, 'ask');
        await send(scope, 'My answers:\n' + qs.map((q, i) => `${i + 1}. ${q.q} → ${(q.options || [])[picks[d.m][i]] ?? ''}`).join('\n')); return;
      }
      if (act === 'say') { menu = ''; await send(d.scope, d.text); return; }
      if (act === 'start') { await send(d.scope, 'Start. Follow the plan.', true); return; }
      if (act === 'stop') { await (d.key === 'main' ? command('main.stop') : command('talk.stop', {}, d.key.split(':')[0])); return; }
      if (act === 'q-pick') { const c = picks[d.ask][d.n]; c.on = d.multi ? (c.on.includes(d.label) ? c.on.filter(x => x !== d.label) : [...c.on, d.label]) : [d.label]; if (!d.multi) c.other = ''; render(); return; }
      if (act === 'q-send') {
        const live = [...(state.work?.live || []), ...(state.live || [])].find(x => x.id === d.key), ask = live?.asks.find(x => x.id === d.id); if (!ask) { delete picks[d.id]; toast('This question was closed: Claude stopped or moved on.'); render(); return; }
        const answers = {}, sel = picks[d.id] || {};
        ask.questions.forEach((q, n) => { const c = sel[n] || { on: [], other: '' }, v = [...c.on, c.other.trim()].filter(Boolean).join(', '); if (v) answers[q.question] = v; });
        if (Object.keys(answers).length < ask.questions.length) { toast('Answer each question, or press Skip.'); render(); return; }
        const sp = d.s ? P(d.p) : null, ss = sp?.sprints.find(x => x.id === d.s);
        await sendAnswer(d.id, sp ? sp.name : P(d.key.split(':')[0])?.name || 'Main chat', () => ss ? sprintCmd('sprint.answer', sp, ss, { key: d.key, id: d.id, choice: 'allow', answers }) : command('work.answer', { key: d.key, id: d.id, choice: 'allow', answers }));
        delete picks[d.id]; return;
      }
      if (act === 'allow') { await sendAnswer(d.id, P(d.key.split(':')[0])?.name || 'Main chat', () => command('work.answer', { key: d.key, id: d.id, choice: d.choice })); return; }
      if (act === 'allow-always') { const pid = d.key.split(':')[0]; await command('project.permission', { mode: 'auto' }, pid); await command('work.answer', { key: d.key, id: d.id, choice: 'allow' }); toast('This chat now runs commands without asking. Change it with the shield icon.'); return; }
      if (act === 'model-menu') { if (!state.modelList?.length && d.key.startsWith('mdl-') && !loading.has('models')) { loading.add('models'); command('talk.commands', {}, d.key.slice(4)).catch(() => undefined).finally(() => loading.delete('models')); }
        menu = menu === d.key ? '' : d.key; render(); document.querySelector('.ppop .popt.on')?.focus(); return; }
      if (act === 'chat-effort') { await command('project.model', { effort: d.effort }, d.p); return; }
      if (act === 'chat-model') { menu = ''; await command('project.model', { model: d.model }, d.p); toast(`Chat model: ${modelName(d.model)}. Applies from your next message.`); return; }
      if (act === 'settings-global') {
        const m = state.models, sel = (name, label, hint) => `<label for="f-${name}">${label}</label><select class="inp" id="f-${name}" name="${name}">${modelMenu().map(x => `<option value="${esc(x.value)}" ${m[name] === x.value ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}${modelMenu().some(x => x.value === m[name]) ? '' : `<option value="${esc(m[name])}" selected>${esc(m[name])}</option>`}</select><span class="sm muted">${hint}</span>`;
        dialog('Settings', `<h3>Sprint models</h3><p class="sm muted">Each step is its own Claude session, so each can use its own model without losing cache. The chat model is picked in each chat.</p>${sel('plan', 'Plan the tasks', 'Short and read-only, but it shapes every task. Opus recommended.')}${sel('build', 'Build each task', 'Uses the most tokens. Sonnet recommended.')}${sel('review', 'Review each task', 'Reads the change against “done when”. Sonnet recommended.')}`,
          f => command('settings.models', { plan: f.get('plan'), build: f.get('build'), review: f.get('review') }));
        return;
      }
      if (act === 'shot-del') { shots[d.scope]?.splice(+d.n, 1); render(); return; }
      if (act === 'chat-open') { menu = ''; await command('talk.open', { chatId: d.chat }, d.p); return; }
      if (act === 'ctx-menu') { menu = menu === d.key ? '' : d.key; render(); return; }
      if (act === 'prompts-menu') { menu = menu === d.key ? '' : d.key; render(); document.querySelector('.ppop .popt')?.focus(); return; }
      if (act === 'perm-menu') { menu = menu === d.p ? '' : d.p; render(); document.querySelector('.popt.on')?.focus(); return; }
      if (act === 'perm') { menu = ''; await command('project.permission', { mode: d.mode }, d.p); toast(`Permissions: ${PERM[d.mode].t}`); return; }
      if (act.startsWith('sprint-') || act.startsWith('task-') || act === 'to-sprint') { await sprintAction(act, d, b); return; }
      if (act === 'approve') { await command('job.approve', { jobId: d.job }, d.p); toast('Approved and added to your code.'); return; }
      if (act === 'undo') { await command('job.undo', { jobId: d.job }, d.p); toast('Undone. Your code is back as it was.'); return; }
      if (act === 'restore') { await command('job.restore', { jobId: d.job }, d.p); return; }
      if (act === 'app-start') { await command('app.start', { plan: d.plan || undefined }, d.p); return; }
      if (act === 'plan') { drafts['plan-' + d.p] = d.plan; render(); return; }
      if (act === 'app-free') { await command('app.free', {}, d.p); toast('Old copy stopped. Starting the app…'); return; }
      if (act === 'app-stop') { await command('app.stop', {}, d.p); appChecked[d.p] = 0; return; }
      if (act === 'app-check') { checkingApp[d.p] = true; render(); try { await command('app.check', {}, d.p); } finally { checkingApp[d.p] = false; appChecked[d.p] = Date.now(); render(); } return; }
      if (act === 'app-restart') { const plan = state.work.apps[d.p]?.plan; await command('app.stop', {}, d.p); await new Promise(r => setTimeout(r, 1500)); await command('app.start', { plan }, d.p); return; }
      if (act === 'copy') { await navigator.clipboard.writeText(d.text); toast('Link copied.'); return; }
      if (act === 'prompt-edit') { const x = state.prompts.find(y => y.id === d.id); Object.assign(drafts, { editPrompt: x.id, 'prompt-text': x.text, 'prompt-scope': x.projectId || '' }); render(); $('#prompt-text')?.focus(); return; }
      if (act === 'prompt-cancel') { Object.assign(drafts, { editPrompt: '', 'prompt-text': '', 'prompt-scope': '' }); render(); return; }
      if (act === 'prompt-del') { await command('prompt.delete', { id: d.id }); return; }
      if (act === 'close-dialog') { $('#dialog').close(); return; }
      if (act === 'add-project') { openAdd(); return; }
      if (act === 'pick-folder') { b.disabled = true; b.textContent = 'Choose in the window that opened…'; try { const r = await api('/api/pick-folder', {}); if (r.root) await addRoot(r.root); else openAdd(); } finally { b.disabled = false; } return; }
      if (act === 'add-root') { await addRoot(d.root); return; }
      if (act === 'phone') { await phonePanel(); return; }
      if (act === 'phone-on' || act === 'phone-off' || act === 'phone-link') { await phonePanel(act.slice(6)); return; }
      if (act === 'git-commit') { await commitDialog(P(d.p), d.m); return; }
      if (act === 'git-add-group') { addCommitGroup(); return; }
      if (act === 'git-push') {
        const p = P(d.p), st = await command('git.status', {}, p.id);
        if (!st.ahead) { toast('Nothing to push.'); return; }
        if (!await ask(`Push ${st.ahead} commit${st.ahead === 1 ? '' : 's'}?`, `<ul><li>Sends <span class="mono">${esc(st.branch)}</span> to ${st.upstream ? `<span class="mono">${esc(st.upstream)}</span>` : 'origin (first push of this branch)'}.</li>${st.files.length ? `<li>${st.files.length} changed file${st.files.length === 1 ? '' : 's'} not committed stay here.</li>` : ''}<li>Others with access to the remote will see them.</li></ul>`, 'Push')) return;
        if (b) b.disabled = true; const r = await command('git.push', {}, p.id); toast(`Pushed ${r.pushed} commit${r.pushed === 1 ? '' : 's'} on ${r.branch}.`); return;
      }
      if (act === 'settings') {
        const p = P(d.p);
        dialog(`${p.name} settings`, field('name', 'Name', p.name) + field('model', 'Chat model', p.model, 'sonnet') + `<label for="f-effort">Effort</label><select class="inp" id="f-effort" name="effort">${['', 'low', 'medium', 'high', 'xhigh', 'max'].map(x => `<option value="${x}" ${p.effort === x ? 'selected' : ''}>${x || 'model default'}</option>`).join('')}</select>` + field('checks', 'Tests to run after each change (auto, or one command per line)', p.checks),
          f => command('project.settings', { name: f.get('name'), model: f.get('model'), effort: f.get('effort'), checks: f.get('checks'), links: p.links }, p.id), 'Save',
          btn('Remove project', 'remove-project', `data-p="${p.id}"`, 'g') + btn('Clean up old files…', 'cleanup', `data-p="${p.id}"`, 'g'));
        return;
      }
      if (act === 'cleanup') {
        const p = P(d.p), dl = $('#dialog');
        dl.innerHTML = '<form><h2>Clean up old JustCode files</h2><p class="muted">Looking…</p></form>'; if (!dl.open) dl.showModal();
        const r = await command('project.cleanup.preview', {}, p.id);
        const mb = n => n > 1048576 ? (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
        const none = !r.files.length && !r.merged.length && !r.unmerged.length;
        dialog(`Clean up ${p.name}`, none ? '<p>Nothing to clean up. Only what the control center uses is left.</p>' : `<p class="sm muted">From the old task board in <span class="mono">.justcode/</span>. Sprints, the quick-chat copy and your own files stay.</p>
          ${r.boardOpen ? '<div class="banner flag"><div class="grow"><b>Devin has this project open with the old JustCode board</b><span class="sm">It recreates some of these files while it runs. Close the project in Devin first for a clean result.</span></div></div>' : ''}
          ${r.files.length ? `<h3>Files (${mb(r.files.reduce((n, f) => n + f.size, 0))})</h3><ul class="mdl sm">${r.files.map(f => `<li><span class="mono">${esc(f.name)}</span> · ${mb(f.size)}</li>`).join('')}</ul>` : ''}
          ${r.merged.length ? `<h3>Merged branches</h3><p class="sm mono">${r.merged.map(esc).join(', ')}</p>` : ''}
          ${r.unmerged.length ? `<h3>Not merged</h3><p class="sm mono">${r.unmerged.map(esc).join(', ')}</p><label class="row"><input type="checkbox" name="unmerged"> Also delete these. Their work is lost.</label>` : ''}
          <p class="sm muted">This cannot be undone.</p>`,
          async f => { if (none) return; const x = await command('project.cleanup', { unmerged: f.get('unmerged') === 'on' }, p.id); toast(`Removed ${x.files.length} item(s) and ${x.branches.length} branch(es).`); }, none ? 'Close' : 'Delete');
        return;
      }
      if (act === 'remove-project') { if (!await ask('Remove this project from JustCode?', '<p>JustCode stops showing it. Your files and branches are not touched.</p>', 'Remove', true)) return; await command('project.remove', {}, d.p); $('#dialog').close(); go(phone() ? 'list' : 'main'); return; }
    } catch (err) { toast(err.message); }
  });
  document.addEventListener('submit', async e => {
    const f = e.target.closest('[data-form]'); if (!f) return; e.preventDefault();
    try {
      if (f.dataset.form === 'add-path') { const v = $('#add-path').value.trim(); if (!v) { $('#add-path').focus(); return; } try { await addRoot(v); } catch (err) { const x = $('#form-error'); x.hidden = false; x.textContent = err.message; } return; }
      if (f.dataset.form === 'sprint-chat') { const box = f.querySelector('textarea'), text = box.value.trim(), p = P(f.dataset.p), s = p.sprints.find(x => x.id === f.dataset.s); if (!text) return; await sprintCmd('sprint.chat', p, s, { text }); box.value = ''; drafts[box.id] = ''; return; }
      if (f.dataset.form === 'send') { const sc = f.dataset.scope, box = f.querySelector('textarea'), sh = shots[sc] || [], has = sh.length > 0, text = box.value.trim() || (has ? 'Look at the attached image.' : ''); if (!text) return;
        if (liveOf(sc === 'main' ? 'main' : sc + ':talk')) { toast('Claude is still working. Wait, or press Stop.'); return; }
        if (sh.some(i => !i.data)) { toast('An image is still loading. Try again in a moment.'); return; }
        await send(sc, text, false, true); box.value = ''; return; }
      if (f.dataset.form === 'prompt') { await command('prompt.save', { id: drafts.editPrompt || undefined, text: $('#prompt-text').value, projectId: $('#prompt-scope').value || undefined }); Object.assign(drafts, { editPrompt: '', 'prompt-text': '', 'prompt-scope': '' }); toast('Saved. It shows above the chat box.'); render(); }
    } catch (err) { toast(err.message); }
  });
  document.addEventListener('input', e => {
    if (e.target.matches?.('form[data-form="send"] textarea.box')) {
      const scope = e.target.closest('form').dataset.scope, v = e.target.value, end = e.target.selectionEnd ?? v.length;
      const m = /^\/(\S*)$/.exec(v), a = /(^|\s)@([^\s@]*)$/.exec(v.slice(0, end));
      const keep = (kind, q) => slash?.scope === scope && slash.kind === kind && slash.q === q ? slash.idx : 0;
      const next = scope === 'main' ? null : a ? { scope, kind: 'file', q: a[2], at: end - a[2].length - 1, end, idx: keep('file', a[2]) } : m ? { scope, kind: 'cmd', q: m[1], idx: keep('cmd', m[1]) } : null;
      if (JSON.stringify(next && [next.scope, next.kind, next.q, next.at]) !== JSON.stringify(slash && [slash.scope, slash.kind, slash.q, slash.at])) { slash = next; drafts[e.target.id] = v; render(); }
    }
    if (e.target.id) drafts[e.target.id] = e.target.value; if (e.target.id === 'add-q') openAdd(); if (e.target.matches('textarea.box')) { e.target.style.height = 'auto'; e.target.style.height = Math.min(200, e.target.scrollHeight) + 'px'; } });
  document.addEventListener('paste', e => {
    const f = e.target.closest?.('form[data-form="send"]'); if (!f || f.dataset.scope === 'main') return;
    if (addShots(f.dataset.scope, e.clipboardData?.files || [])) { e.preventDefault(); render(); }
  });
  document.addEventListener('dragover', e => { if (e.target.closest?.('form[data-form="send"]')) e.preventDefault(); });
  document.addEventListener('drop', e => {
    const f = e.target.closest?.('form[data-form="send"]'); if (!f || f.dataset.scope === 'main') return;
    e.preventDefault(); if (addShots(f.dataset.scope, e.dataTransfer?.files || [])) render(); else if (e.dataTransfer?.files?.length) toast('Only PNG, JPEG, GIF or WebP images can be added.');
  });
  document.addEventListener('input', e => { const t = e.target; if (t.dataset?.qother) { const c = (picks[t.dataset.qother] ||= {})[t.dataset.n] ||= { on: [], other: '' }; c.other = t.value; if (t.value.trim() && !(state.work.live.concat(state.live || []).flatMap(x => x.asks).find(x => x.id === t.dataset.qother)?.questions?.[t.dataset.n]?.multiSelect)) c.on = []; } });
  document.addEventListener('change', e => { if (e.target.dataset?.shots) { addShots(e.target.dataset.shots, e.target.files || []); e.target.value = ''; render(); return; } if (e.target.id) drafts[e.target.id] = e.target.value; });
  document.addEventListener('keydown', e => {
    if (slash && e.target.matches?.('textarea.box')) {
      const n = slash.items?.length || 0;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slash.idx = (slash.idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % Math.max(n, 1); render(); document.querySelector('#slash .on')?.scrollIntoView({ block: 'nearest' }); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && n) { e.preventDefault(); slashPick(slash.items[slash.idx].name); return; }
      if (e.key === 'Escape') { e.preventDefault(); slash = null; render(); return; }
    }
    if (e.key === 'Escape' && mainOpen && !menu && !$('#dialog').open && !slash) { setMain(false); return; }
    if (e.key === 'Escape' && drawerOpen && !menu && !$('#dialog').open && route.v === 'board') { setDrawer(false); return; }
    if (e.key === 'Escape' && menu) { const id = menu; menu = ''; render(); document.querySelector(`[data-act="perm-menu"][data-p="${id}"],[data-key="${id}"]`)?.focus(); return; } if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.matches('textarea.box')) { e.preventDefault(); e.target.form.requestSubmit(); } });
  // Drag a project (while Arrange is on) onto another to take its place.
  let dragId = '';
  document.addEventListener('dragstart', e => { const t = e.target.closest?.('[data-pid]'); if (!t) return; dragId = t.dataset.pid; e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragId); } catch { /* ignore */ } t.classList.add('dragging'); });
  document.addEventListener('dragend', () => { dragId = ''; document.querySelectorAll('.dragging,.dropto').forEach(x => x.classList.remove('dragging', 'dropto')); });
  document.addEventListener('dragover', e => { const t = e.target.closest?.('[data-pid]'); if (!dragId || !t) return; e.preventDefault(); document.querySelectorAll('.dropto').forEach(x => x.classList.remove('dropto')); if (t.dataset.pid !== dragId) t.classList.add('dropto'); });
  document.addEventListener('drop', async e => { const t = e.target.closest?.('[data-pid]'); if (!dragId || !t) return; e.preventDefault(); const from = dragId; dragId = ''; try { await reorder(from, t.dataset.pid); } catch (err) { toast(err.message); } });
  window.addEventListener('popstate', () => { parseHash(); render(true); });
  addEventListener('resize', () => render());

  async function boot() {
    const token = new URLSearchParams(location.hash.slice(1)).get('connect');
    if (token) { history.replaceState(null, '', '/'); await api('/api/bootstrap', { token }); }
    isPhone = !!(await api('/api/health')).phone;
    if (!isPhone) phoneOn = !!(await api('/api/phone', { action: 'status' }).catch(() => ({}))).on;
    parseHash(); state = await api('/api/state'); online = true; fresh = true; render(true); if (!isPhone) showSplit(splitUrl);
    stream = new EventSource('/api/events');
    stream.onmessage = e => { state = JSON.parse(e.data); online = true; fresh = true; render(); };
    stream.onerror = () => { online = false; fresh = false; render(); api('/api/state').then(v => { state = v; online = true; fresh = true; render(); }, () => undefined); };
  }
  boot().catch(e => { if (signedOutShown) return; $('#main').innerHTML = `<div class="empty"><h1>Connect to JustCode</h1><p>${esc(e.message)}</p><p>Is JustCode running? Start it in Terminal, then reload this page.</p></div>`; });
})();
