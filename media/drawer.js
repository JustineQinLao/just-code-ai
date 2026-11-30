// JustCode board: approvals and questions on a card, the task panel, and the planning chat.
// Shares the board's state and helpers through window.JC (set by board.js, which loads first).
(() => {
  'use strict';
  /* ---------- approvals and questions ---------- */
  function askBox(t, a) {
    if (a.kind === 'question') return questionBox(t, a);
    if (a.kind === 'plan') return planBox(t, a);
    let reason;
    const box = JC.h('div', { class: 'ask', onclick: e => e.stopPropagation() },
      JC.h('div', { class: 'askhead' }, JC.h('b', {}, a.tool === 'Bash' ? 'Claude asks to run' : `Claude asks to use ${a.tool}`), a.reason ? JC.h('span', { class: 'muted small' }, ` · ${a.reason}`) : ''),
      a.detail ? JC.h('pre', { class: 'askdetail' }, a.detail) : '',
      JC.h('div', { class: 'acts' },
        JC.btn('Allow', () => JC.post('answer', { id: t.id, ask: a.id, choice: 'allow' }), 'primary'),
        a.always ? JC.btn('Always allow (this project)', () => JC.post('answer', { id: t.id, ask: a.id, choice: 'always' }), '', 'Remembered for every task in this project (⚙ Settings lists them)') : '',
        JC.btn('Deny with a reason…', () => { reason.hidden = !reason.hidden; reason.querySelector('input').focus(); }, 'danger')),
      reason = JC.h('div', { class: 'row', hidden: true },
        JC.h('input', { class: 'grow', placeholder: 'Tell Claude why, or what to do instead (optional)', onkeydown: e => { if (e.key === 'Enter') send(); } }),
        JC.btn('Deny', () => send(), 'danger')));
    function send() { JC.post('answer', { id: t.id, ask: a.id, choice: 'deny', message: reason.querySelector('input').value }); }
    return box;
  }

  // Plan mode: Claude's plan, to build as is or send back with changes.
  function buildMode() {
    const forbid = JC.S.policy?.policy.forbidModes || [];
    return JC.S.settings.defaultMode === 'plan' || forbid.includes(JC.S.settings.defaultMode) ? 'auto' : JC.S.settings.defaultMode;
  }
  const buildIt = (t, a) => { JC.post('answer', { id: t.id, ask: a.id, choice: 'allow' }); JC.post('setMode', { id: t.id, mode: buildMode() }); };

  function planBox(t, a) {
    let note;
    const build = buildMode();
    return JC.h('div', { class: 'ask', onclick: e => e.stopPropagation() },
      JC.h('div', { class: 'askhead' }, JC.h('b', {}, 'Claude\'s plan'), JC.h('span', { class: 'muted small' }, ' · saved as the task\'s plan.md')),
      JC.h('pre', { class: 'askdetail plan' }, a.plan || '(empty plan)'),
      JC.h('div', { class: 'acts' },
        JC.btn(`Build it (${JC.modeName(build)})`, () => buildIt(t, a), 'primary'),
        JC.btn('Revise…', () => { note.hidden = !note.hidden; note.querySelector('input').focus(); })),
      note = JC.h('div', { class: 'row', hidden: true },
        JC.h('input', { class: 'grow', placeholder: 'What should change in the plan?', onkeydown: e => { if (e.key === 'Enter') send(); } }), JC.btn('Send', () => send())));
    function send() { JC.post('answer', { id: t.id, ask: a.id, choice: 'deny', message: `Revise the plan: ${note.querySelector('input').value || 'keep planning'}` }); }
  }

  // A command the question asks you to run: copy it, or run it in a terminal in the task's folder (where sudo can ask
  // for your password). Not offered on the phone page.
  function cmdRows(t, text) {
    const cmds = (window.JCStatus?.commandsIn || (() => []))(text);
    if (!cmds.length) return '';
    return JC.h('div', { class: 'cmds' }, cmds.map(c => JC.h('div', { class: 'cmdrow' }, JC.h('code', {}, c),
      JC.btn('Copy', () => JC.post('copy', { text: c }), 'ghost small'),
      JC.REMOTE ? '' : JC.btn('Run in terminal', () => JC.post('runCommand', { id: t.id, command: c }), 'small', 'Opens a terminal in the task\'s folder and runs it there'))));
  }
  function questionBox(t, a) {
    const reply = x => t.id === '__planner' ? JC.post('plannerAnswer', x) : JC.post('answer', { id: t.id, ...x });
    const picked = a.questions.map(() => new Set());
    const other = a.questions.map(() => '');
    const box = JC.h('div', { class: 'ask', onclick: e => e.stopPropagation() },
      a.questions.map((q, i) => JC.h('div', { class: 'q' },
        JC.h('div', {}, q.header ? JC.h('span', { class: 'tag' }, q.header) : '', ' ', JC.h('b', {}, ...JC.rich(q.question))),
        cmdRows(t, q.question),
        JC.h('div', { class: 'opts' }, q.options.map(o => JC.h('label', { class: `opt${/\(recommended\)/i.test(o.label) ? ' rec' : ''}` },
          JC.h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `${a.id}-${i}`, onchange: e => {
            if (!q.multiSelect) { picked[i].clear(); other[i] = ''; const oi = e.target.closest('.q').querySelector('input.other'); if (oi) oi.value = ''; }
            e.target.checked ? picked[i].add(o.label) : picked[i].delete(o.label);
          } }),
          JC.h('span', { class: 'otext' }, JC.h('span', { class: 'olabel' }, o.label), o.description ? JC.h('span', { class: 'odesc' }, o.description) : '',
            o.preview ? JC.h('pre', { class: 'opreview' }, o.preview) : '')))),
        JC.h('label', { class: 'opt other-row' }, JC.h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `${a.id}-${i}`, tabindex: -1, onchange: e => { if (!q.multiSelect) picked[i].clear(); e.target.nextSibling.querySelector('input').focus(); } }),
          JC.h('span', { class: 'otext' }, JC.h('input', { class: 'other', placeholder: 'Other…', 'aria-label': 'Other answer', oninput: e => { other[i] = e.target.value; const r = e.target.closest('label').querySelector('input'); r.checked = !!e.target.value; if (!q.multiSelect && e.target.value) picked[i].clear(); } })))
      )),
      JC.h('div', { class: 'acts' },
        JC.btn('Answer', () => {
          const answers = {};
          a.questions.forEach((q, i) => { answers[q.question] = other[i].trim() || [...picked[i]].join(', '); });
          if (Object.values(answers).some(v => !v)) return;
          reply({ ask: a.id, choice: 'allow', answers });
        }, 'primary'),
        JC.btn('Skip', () => reply({ ask: a.id, choice: 'deny', message: 'The user skipped the question. Use your best judgement.' }), 'ghost')));
    return box;
  }

  /* ---------- task drawer ---------- */
  function openTask(id, t2) {
    JC.open = id; if (t2) JC.tab = t2;
    JC.agentView = undefined; delete JC.agentsSaved[id];
    JC.remember();
    JC.post('watch', { id });
    if (JC.tab === 'changes') JC.post('changes', { id });
    JC.render();
  }
  function closeTask() { JC.open = undefined; JC.remember(); JC.post('watch', { id: undefined }); JC.render(); }

  const drawer = JC.$('#drawer');
  const msgImages = [], msgThumbs = JC.h('div', { class: 'imgs' }), msgPaste = JC.imagePaste(msgImages, msgThumbs);
  const msg = JC.complete(JC.h('textarea', { id: 'msg', rows: 2, placeholder: 'Message Claude…  / skills · @ files · Enter sends · Shift+Enter new line · paste screenshots', onpaste: msgPaste.onpaste, onkeydown: e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMsg(); }
  } }));
  function sendMsg() {
    const text = msg.value.trim() || (msgImages.length ? 'See the screenshot(s).' : '');
    if (!text || !JC.open) return;
    const images = msgImages.splice(0);
    JC.post(JC.open === '__planner' ? 'plannerSay' : 'say', JC.open === '__planner' ? { text, images } : { id: JC.open, text, images });
    msg.value = ''; msgPaste.draw();
  }
  const body = JC.h('div', { class: 'dbody' });
  const head = JC.h('div', { class: 'dhead' });
  const applyBtn = JC.btn('Apply', () => {}, 'primary');
  applyBtn.hidden = true;
  const stopBtn = JC.btn('Stop step', () => JC.post(JC.open === '__planner' ? 'stopPlanner' : 'interrupt', JC.open === '__planner' ? {} : { id: JC.open }), 'ghost', 'Interrupt what Claude is doing now (Esc)');
  const foot = JC.h('div', { class: 'dfoot' }, JC.h('div', { class: 'col grow' }, msgThumbs, msg), JC.h('div', { class: 'col' }, applyBtn, JC.btn('Send', sendMsg), stopBtn));
  // A finished task has no session to message: the footer offers a follow-up task instead.
  const doneFoot = JC.h('div', { class: 'dfoot' });
  drawer.append(head, body, foot, doneFoot);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && JC.open && document.activeElement === msg && JC.open !== '__planner') JC.post('interrupt', { id: JC.open }); else if (e.key === 'Escape' && JC.open && !JC.$('#dlg').open) closeTask(); });

  let menu = [];
  let fullTitle = null;   // the task whose long title is shown in full (survives re-renders)
  let chatList = false, chatWatched = null;
  const chatRun = {};   // each chat's last run state, to refresh its Changes when a reply ends   // 💬 the chat history list is open; the chat whose activity was requested
  function renderDrawer() {
    applyBtn.hidden = true;
    foot.hidden = false; doneFoot.hidden = true; stopBtn.hidden = false;   // the planner and running tasks use the message box
    if (JC.open === '__planner') return renderPlanner();
    const t = JC.open && (JC.S.board.tasks.find(x => x.id === JC.open) ?? (JC.S.chats || []).find(x => x.id === JC.open));
    drawer.classList.toggle('on', !!t);
    document.body.classList.toggle('drawer-open', !!t);
    if (!t) return;
    const nx = JC.next(t);
    const a0 = t.asks?.[0];
    if (a0) {
      const goAsk = () => { JC.tab = 'activity'; JC.render(); requestAnimationFrame(() => body.querySelector('.ask')?.scrollIntoView({ block: 'start' })); };
      nx.actions = a0.kind === 'question' ? [['Answer', goAsk]]
        : a0.kind === 'plan' ? [[`Build it (${JC.modeName(buildMode())})`, () => buildIt(t, a0)], ['Revise…', goAsk]]
        : [['Allow', () => JC.post('answer', { id: t.id, ask: a0.id, choice: 'allow' })], ...(a0.always ? [['Always allow', () => JC.post('answer', { id: t.id, ask: a0.id, choice: 'always' })]] : []), ['Deny…', goAsk]];
    }
    const live = t.run && t.run !== 'idle';
    menu = [
      t.status === 'todo' && ['▶ Run', () => JC.post('run', { id: t.id })],
      live && ['■ Stop', () => JC.post('stop', { id: t.id })],
      t.sessionId && !t.remote && t.status !== 'done' && ['📱 Continue on phone', () => JC.post('remote', { id: t.id })],
      t.sessionId && !t.remote && t.status !== 'done' && ['⌨ Open in terminal', () => JC.post('claudeCode', { id: t.id })],
      t.worktree && ['Changes', () => { JC.tab = 'changes'; JC.post('changes', { id: t.id }); JC.render(); }],
      t.worktree && t.status !== 'done' && ['✓ Merge', () => JC.post('merge', { id: t.id })],
      t.worktree && !t.reviewing && t.status === 'review' && ['Review again', () => JC.post('review', { id: t.id })],
      t.reviewing && ['Cancel review', () => JC.post('cancelReview', { id: t.id })],
      t.conflicts?.length && ['Mark resolved', () => JC.post('resolved', { id: t.id })],
      t.worktree && ['Open its folder', () => JC.post('openFolder', { id: t.id })],
      t.worktree && !t.pr && ['Push PR', () => JC.post('remotePr', { id: t.id })],
      t.pr && ['Open PR', () => JC.post('openUrl', { url: t.pr })],
      (t.worktree || (t.where === 'direct' && !t.init && t.status !== 'done' && t.directFiles?.length)) && ['Discard work', () => JC.post('discard', { id: t.id }), 'danger'],
      [t.archived ? 'Unarchive' : 'Archive', () => JC.post('archive', { id: t.id })],
      ['Delete', () => JC.post('delete', { id: t.id }), 'danger'],
    ].filter(Boolean);
    // 💬 Chat: only the conversation, Claude's questions and permission requests. No steps, tabs, review or merge.
    if (t.chat) {
      if (!['activity', 'changes', 'agents'].includes(JC.tab)) JC.tab = 'activity';
      // The Changes tab follows the chat: asked again whenever a reply ends.
      if (JC.tab === 'changes' && chatRun[t.id] !== (t.run || 'idle')) JC.post('changes', { id: t.id });
      chatRun[t.id] = t.run || 'idle';
      const main = (t.agents || []).find(n => n.id === 'main'), subs = (t.agents || []).filter(n => n.id !== 'main');
      const status = t.run === 'starting' ? ['run', 'Starting Claude…'] : t.run === 'running' ? ['run', `Working${main?.last ? ` · ${main.last}` : '…'}`]
        : a0 || t.run === 'waiting' ? ['warn', 'Needs you: answer below'] : t.error ? ['err', 'Stopped on an error'] : ['ok', t.sessionId ? 'Idle · ready for your next message' : 'Ready'];
      menu = [['New chat', () => JC.post('newChat')]];
      if (!JC.steps[t.id] && t.sessionId && chatWatched !== t.id) { chatWatched = t.id; JC.post('watch', { id: t.id }); }   // a panel restored after a reload
      const chats = JC.S.chats || [];
      head.replaceChildren(
        JC.h('div', { class: 'row' }, JC.h('h3', { class: 'dtitle grow', title: t.title }, `💬 ${t.title === 'New chat' ? 'Chat' : t.title}`),
          live ? JC.btn('■ Stop', () => JC.post('interrupt', { id: t.id }), 'ghost', 'Stop this reply (Esc)') : '',
          JC.btn(`🕘${chats.length > 1 ? ` ${chats.length}` : ''}`, () => { chatList = !chatList; renderDrawer(); }, `ghost${chatList ? ' on' : ''}`, 'Chat history'),
          JC.btn('＋', () => { chatList = false; JC.post('newChat'); }, 'ghost icon', 'New chat'), JC.btn('✕', closeTask, 'ghost icon', 'Close (Esc)')),
        chatList ? '' : JC.h('div', { class: `chatstatus ${status[0]}` }, JC.h('span', { class: 'dot' }), JC.h('span', { class: 'grow' }, status[1]),
          t.context ? JC.h('span', { class: 'muted small' }, `${Math.round(t.context / 1000)}k context`) : '', t.costUsd ? JC.h('span', { class: 'muted small' }, ` · $${t.costUsd.toFixed(2)}`) : ''),
        chatList ? '' : JC.h('nav', { class: 'tabs' }, [['activity', 'Chat'], ['changes', `Changes${t.directFiles?.length ? ` (${t.directFiles.length})` : ''}`], ['agents', `Agents${subs.length ? ` (${subs.length})` : ''}`]]
          .map(([k, l]) => JC.h('a', { class: JC.tab === k ? 'on' : '', onclick: () => { JC.tab = k; JC.agentView = undefined; if (k === 'changes') JC.post('changes', { id: t.id }); JC.render(); } }, l))),
        !chatList && a0 ? JC.h('div', { class: `next dnext ${nx.tone}` }, JC.h('span', {}, nx.text), JC.h('div', { class: 'acts' }, nx.actions.slice(0, 3).map(([l, fn], i) => JC.btn(l, fn, i === 0 ? 'primary' : 'ghost')))) : '',
        !chatList && t.error ? JC.h('p', { class: 'err small' }, t.error) : '');
      if (chatList) {
        body.replaceChildren(JC.h('ul', { class: 'chatlist' }, chats.map(c => JC.h('li', { class: c.id === t.id ? 'on' : '', onclick: () => { chatList = false; JC.openTask(c.id, 'activity'); } },
          JC.h('div', { class: 'grow' }, JC.h('div', { class: 'ctitle' }, c.title === 'New chat' ? 'New chat (empty)' : c.title),
            JC.h('div', { class: 'muted small' }, JC.savedAgo ? JC.savedAgo(c.chatAt || c.created) : '', c.run && c.run !== 'idle' ? ' · replying…' : c.asks?.length ? ' · needs you' : '')),
          JC.btn('🗑', e => { e.stopPropagation(); JC.post('deleteChat', { id: c.id }); }, 'ghost icon small', 'Delete this chat')))),
          chats.length ? '' : JC.h('p', { class: 'muted' }, 'No chats yet.'));
        foot.hidden = true; doneFoot.hidden = true;
        return;
      }
      body.replaceChildren(...drawerBody(t));
      if (!t.sessionId && JC.tab === 'activity') body.replaceChildren(JC.h('p', { class: 'muted' }, 'Ask anything about this project, or ask Claude to change something. Nothing here is checked, reviewed, committed or merged: you commit.'));
      msg.placeholder = 'Message Claude…  Enter sends · Shift+Enter new line';
      foot.hidden = false; doneFoot.hidden = true;
      stopBtn.hidden = !(live || t.run === 'starting');
      return;
    }
    const st = window.JCStatus.stepOf(t);
    const tags = [t.branch && `⎇ ${t.branch}`, t.mode && t.mode !== 'auto' && JC.modeName(t.mode)].filter(Boolean);
    head.replaceChildren(
      JC.h('div', { class: 'row' }, JC.h('span', { class: 'tags grow' }, tags.map(x => JC.h('span', { class: 'tag' }, x))), JC.btn('✕', closeTask, 'ghost icon', 'Close (Esc)')),
      JC.h('h3', { class: `dtitle${fullTitle === t.id ? ' full' : ''}`, title: 'Click to show or hide the whole title', onclick: () => { fullTitle = fullTitle === t.id ? null : t.id; renderDrawer(); } }, t.title),
      JC.h('div', { class: 'stepper' }, window.JCStatus.STEPS.map((s, i) => JC.h('span', { class: i < st ? 'ok' : i === st ? 'now' : '' }, i < st ? `✓ ${s}` : s))),
      t.warning && t.status !== 'done' ? JC.h('div', { class: 'cardwarn' }, `⚠ ${t.warning}`) : '',
      t.mergeWhenReady ? JC.h('div', { class: 'cardnote' }, '✓ Merge requested: it merges by itself when the checks and review pass') : '',
      JC.h('div', { class: `next dnext ${nx.tone}` }, JC.h('span', {}, nx.text), nx.actions.length ? JC.h('div', { class: 'acts' }, nx.actions.slice(0, 3).map(([l, fn], i) => JC.btn(l, fn, i === 0 ? 'primary' : 'ghost'))) : ''),
      JC.h('nav', { class: 'tabs' }, [['activity', 'Activity'], ['changes', 'Changes'], ['review', 'Review'], ['details', 'Details']]
        .map(([k, l]) => JC.h('a', { class: (JC.tab === k || (k === 'details' && JC.tab === 'agents')) ? 'on' : '', onclick: () => { JC.tab = k; if (k === 'changes') JC.post('changes', { id: t.id }); if (k === 'review' && t.review?.screenshots?.length) JC.post('shots', { id: t.id }); JC.render(); } }, l))));
    body.replaceChildren(...drawerBody(t));
    msg.placeholder = t.status === 'todo' ? 'Run the task first, or edit it under Details' : t.remote ? 'This task is in Remote Control' : 'Message Claude…  Enter sends · Shift+Enter new line';
    const finished = t.status === 'done';
    foot.hidden = finished;
    doneFoot.hidden = !finished;
    stopBtn.hidden = !(live || t.run === 'starting');
    if (finished) doneFoot.replaceChildren(JC.h('span', { class: 'muted small grow' }, `${t.where === 'direct' ? 'Finished' : 'Merged'}. For more changes, add a follow-up task.`),
      JC.btn('Follow-up task', () => { const box = JC.$('#title'); if (box) { box.value = `Follow-up to "${t.title.slice(0, 80)}": `; box.focus(); } closeTask(); }, 'primary'));
  }

  function drawerBody(t) {
    if (JC.tab === 'agents') {
      if (JC.agentView?.task === t.id) return JC.agentDetail(t);
      const live = (t.agents || []).filter(n => n.id !== 'main');
      if (!JC.agentsSaved[t.id]) JC.post('savedAgents', { id: t.id });
      const extra = (JC.agentsSaved[t.id] || []).filter(a => !live.some(n => n.toolUseId && n.toolUseId === a.toolUseId))
        .map(a => ({ id: `saved-${a.id}`, parent: 'main', name: a.name, description: a.description, status: a.finished ? 'completed' : 'stopped', key: a.id, sessionId: a.sessionId }));
      return [t.chat ? '' : JC.btn('← Details', () => { JC.tab = 'details'; JC.render(); }, 'ghost small'), JC.agentTree([{ name: t.title, tasks: [{ ...t, agents: [...(t.agents || []), ...extra] }] }], true),
        JC.h('p', { class: 'muted small' }, 'Click an agent for its whole conversation.')];
    }
    if (JC.tab === 'changes') {
      const files = JC.changes[t.id];
      const merged = t.status === 'done' && !t.worktree && t.branch && t.where !== 'direct';
      if (!t.worktree && !merged) return [JC.h('p', { class: 'muted' }, t.where === 'direct' ? 'This task runs in the project folder: its changes are in your working tree.' : 'No changes yet.')];
      if (!files) return [JC.h('p', { class: 'muted' }, 'Loading…')];
      if (!files.length) return [JC.h('p', { class: 'muted' }, merged ? 'Could not find this task\'s merge in git history.' : 'No changes on this branch yet.')];
      return [t.conflicts?.length ? JC.h('div', { class: 'note conflict' }, JC.h('b', {}, `Conflicts in ${t.conflicts.length} file${t.conflicts.length > 1 ? 's' : ''}: `), t.conflicts.join(', '),
          JC.h('div', { class: 'acts' }, JC.btn('Resolve with Claude', () => JC.post('resolve', { id: t.id }), 'primary small'), JC.btn('Mark resolved', () => JC.post('resolved', { id: t.id }), 'ghost small'))) : '',
        merged ? JC.h('p', { class: 'muted small' }, 'What the merge changed. Click a file for its diff; Open shows it from the project folder.') : '',
        JC.h('ul', { class: 'files' }, files.map(f => JC.h('li', { class: t.conflicts?.includes(f.file) ? 'conflict' : '', onclick: () => JC.post('diff', { id: t.id, file: f.file }), title: 'Open side-by-side diff (PDFs and other documents open in their app)' },
          JC.h('span', { class: `st st-${f.status}` }, f.status), JC.h('span', { class: 'grow' }, f.file),
          f.add != null ? JC.h('span', { class: 'muted small cnt' }, JC.h('span', { class: 'plus' }, `+${f.add}`), ' ', JC.h('span', { class: 'minus' }, `−${f.del}`)) : '',
          JC.btn('Diff', e => { e.stopPropagation(); JC.post('diff', { id: t.id, file: f.file }); }, 'ghost small', 'Open side-by-side diff'),
          f.status !== 'D' ? JC.btn('Open', e => { e.stopPropagation(); JC.post('openFile', { id: t.id, file: f.file }); }, 'ghost small', 'Open the file') : '')))];
    }
    if (JC.tab === 'review') {
      const r = t.review;
      // Issues are only actionable while the task waits on you; during a fix round, or while the next review is pending, the old verdict is stale.
      const act = r?.state === 'fail' && t.status === 'review' && !t.reviewing && (r.attempts >= window.JCStatus.roundLimit(r, JC.S.settings.review.maxAttempts) || !JC.S.settings.review.auto);
      if (!r) return [JC.h('p', { class: 'muted' }, t.reviewing ? 'The AI reviewer is testing this change…' : JC.S.settings.review.auto ? 'Reviewed automatically when Claude finishes.' : 'AI review is off (⚙ Settings).'), t.worktree && !t.reviewing ? JC.btn('Review now', () => JC.post('review', { id: t.id })) : ''];
      return [
        JC.h('p', {}, JC.h('b', {}, { pass: '✓ Passed', fail: '✗ Issues found', error: 'Review could not run', running: 'Reviewing…' }[r.state]), r.risk === 'critical' ? JC.h('span', { class: 'warn' }, ' · flagged critical') : '', JC.h('span', { class: 'muted' }, ` · round ${r.attempts || 1}`)),
        r.level ? JC.h('p', { class: 'muted small' }, r.level === 'none' ? `No AI review needed: ${r.why}.` : `${r.level === 'light' ? 'Light review (lighter model)' : 'Full review'}${r.why ? `: ${r.why}` : ''}.`) : '',
        r.error ? JC.h('pre', { class: 'err' }, r.error) : '',
        r.fixNote ? JC.h('div', { class: 'note' }, JC.h('b', {}, 'Claude\'s reply to the last round: '), r.fixNote) : '',
        r.issues?.length ? JC.h('ol', { class: 'issues' }, r.issues.map(i => JC.h('li', { class: i.accepted ? 'accepted' : '' },
          JC.h('div', { class: 'itxt' }, i.text),
          JC.h('div', { class: 'row small' },
            JC.h('span', { class: 'muted grow' }, i.accepted ? 'Accepted by you' : i.rounds > 1 ? `Came back ${i.rounds} rounds` : 'New this round'),
            !i.accepted && act && !JC.REMOTE ? JC.btn('Accept', () => JC.post('acceptIssues', { id: t.id, keys: [i.key] }), 'ghost small', 'Does not block the merge: the reviewer stops reporting it') : '',
            !i.accepted && act ? JC.btn('Fix this one', () => JC.post('sendIssues', { id: t.id, key: i.key }), 'ghost small') : '')))) : '',
        r.tested?.length ? JC.h('p', { class: 'muted small' }, 'Tested: ', r.tested.join(' · ')) : '',
        act ? JC.h('div', { class: 'row' },
          JC.btn('Send open issues to Claude', () => JC.post('sendIssues', { id: t.id }), 'primary'),
          !JC.REMOTE ? JC.btn(`Accept all and ${t.where === 'direct' && !t.init ? 'finish' : 'merge'}`, () => JC.post('acceptIssues', { id: t.id, merge: true }), 'ghost') : '') : '',
        JC.h('div', { class: 'shots' }, (JC.shots[t.id] || []).map(s => JC.h('img', { src: s.data, title: s.name }))),
      ];
    }
    if (JC.tab === 'details') {
      const editable = t.status === 'todo';
      let title, desc;
      return [
        JC.h('dl', { class: 'kv' },
          JC.h('dt', {}, 'Runs in'), JC.h('dd', {}, t.where === 'direct' && !t.init ? 'Project folder (the project\'s Claude)' : t.branch ? `Isolated: ${t.branch}` : 'Isolated, merged when done'),
          JC.h('dt', {}, 'Permissions'), JC.h('dd', {}, t.status === 'done' ? JC.modeName(t.mode) : JC.h('select', { 'aria-label': 'Permissions', onchange: e => JC.post('setMode', { id: t.id, mode: e.target.value }), disabled: !!JC.S.settings?.bypassAll, title: JC.S.settings?.bypassAll ? 'Bypass all is on: every task runs with Bypass permissions' : undefined },
            JC.MODES.map(([v, l, d]) => { const no = (JC.S.policy?.policy.forbidModes || []).includes(v); return JC.h('option', { value: v, title: no ? 'Forbidden by this project\'s policy (.justcode/policy.json, forbidModes)' : d, disabled: no, selected: (JC.S.settings?.bypassAll ? 'bypassPermissions' : t.mode) === v }, no ? `${l} (policy)` : l); })),
            t.modeNote ? JC.h('span', { class: 'warn' }, ` ${t.modeNote}`) : ''),
          JC.h('dt', {}, 'After'), JC.h('dd', {}, (t.dependsOn || []).map(id => JC.S.board.tasks.find(o => o.id === id)?.title).filter(Boolean).join(', ') || 'Nothing'),
          JC.h('dt', {}, 'Based on'), JC.h('dd', {}, t.sources ? (JC.S.sources || []).filter(s => t.sources.includes(s.id)).map(JC.srcLabel).join(', ') || 'No project sources' : 'Nothing'),
          JC.h('dt', {}, 'Cost'), JC.h('dd', {}, t.costUsd ? `~$${t.costUsd.toFixed(2)} at API prices` : '—', t.output ? ` · ${JC.tok(t.context + t.output)}` : '', t.modelUsed ? ` · ${JC.modelName(t.modelUsed)}` : ''),
          JC.h('dt', {}, 'Files'), JC.h('dd', {}, !Object.values(t.artifacts || {}).some(Boolean) ? '—' : [['brief', 'Brief'], ['plan', 'Plan'], ['handoff', 'Handoff'], ['review', 'Review notes'], ['transcript', 'Transcript']].filter(([k]) => t.artifacts?.[k]).map(([k, l], i) => [i ? ' · ' : '', JC.h('a', { onclick: () => JC.post('openArtifact', { id: t.id, which: k }) }, l)]))),
        JC.h('div', { class: 'acts wrap' }, menu.map(([l, f, c]) => JC.btn(l, f, c || 'ghost')), JC.btn(`Agents${t.agents?.length > 1 ? ` (${t.agents.length})` : ''}`, () => { JC.tab = 'agents'; JC.render(); }, 'ghost')),
        editable ? JC.h('label', { class: 'blk' }, 'Title', title = JC.h('input', { value: t.title })) : '',
        editable ? JC.h('label', { class: 'blk' }, 'Details', desc = JC.h('textarea', { rows: 8 }, t.description || ''))
          : t.description ? JC.h('div', {}, JC.h('h4', {}, 'Details'), JC.h('p', { class: 'small', style: 'white-space:pre-wrap' }, t.description)) : '',
        editable ? (() => {
          const others = JC.S.board.tasks.filter(o => o.id !== t.id && !o.archived && o.status !== 'done' || (t.dependsOn || []).includes(o.id));
          return others.length ? JC.h('details', { class: 'adv', open: !!t.dependsOn?.length }, JC.h('summary', {}, `After${t.dependsOn?.length ? ` (${t.dependsOn.length})` : ''}: Run all starts this task only when these are done`),
            JC.h('div', { class: 'deps' }, others.map(o => JC.h('label', { class: 'chip' }, JC.h('input', { type: 'checkbox', checked: (t.dependsOn || []).includes(o.id),
              onchange: e => { const cur = new Set(t.dependsOn || []); e.target.checked ? cur.add(o.id) : cur.delete(o.id); JC.post('editTask', { id: t.id, patch: { dependsOn: [...cur] } }); } }), ' ', o.title.slice(0, 60))))) : '';
        })() : '',
        editable ? JC.h('div', { class: 'row' }, JC.btn('Save', () => JC.post('editTask', { id: t.id, patch: { title: title.value, description: desc.value } }), 'primary'),
          JC.h('span', { class: 'muted small' }, 'To rework it with Claude, use ✦ Plan.')) : t.status !== 'done' ? JC.h('p', { class: 'muted small' }, 'Started tasks keep their text; message Claude instead.') : '',
        t.images?.length ? JC.h('p', { class: 'muted small' }, `${t.images.length} screenshot(s) attached.`) : '',
        t.checks?.results?.length ? JC.h('div', {}, JC.h('h4', {}, `Checks · ${t.checks.state === 'pass' ? 'pass' : 'fail'}${t.checks.rounds ? ` · fix round ${t.checks.rounds}` : ''}`),
          JC.h('ul', { class: 'checks' }, t.checks.results.map(r => JC.h('li', { class: r.ok ? 'ok' : r.preexisting ? 'pre' : 'bad' },
            JC.h('span', { class: 'dot' }, r.ok ? '✓' : r.preexisting ? '○' : '✗'), JC.h('code', {}, r.cmd), JC.h('span', { class: 'muted small' }, ` ${Math.round(r.ms / 1000)}s${r.preexisting ? ' · fails on the base branch too: ignored' : ''}${r.timedOut ? ' · timed out' : ''}`)))),
          JC.btn('Open log', () => JC.post('openArtifact', { id: t.id, which: 'checks' }), 'ghost')) : '',
        t.output === 'artifact' ? JC.h('div', { class: 'row small' }, JC.h('b', {}, 'Artifact '), t.artifactUrl
          ? [JC.h('a', { onclick: () => JC.post('openUrl', { url: t.artifactUrl }), title: 'Open in your browser' }, t.artifactUrl), JC.btn('Copy link', () => JC.post('copy', { text: t.artifactUrl }), 'ghost')]
          : JC.h('span', { class: 'muted' }, t.publishing ? 'publishing…' : 'not published yet'),
          t.status !== 'todo' ? JC.btn(t.artifactUrl ? 'Publish again' : 'Publish', () => JC.post('publishArtifact', { id: t.id }), 'ghost') : '') : '',
        t.files?.length ? JC.h('p', { class: 'small' }, 'Attached: ', t.files.map(JC.base).join(', ')) : '',
        (arts => arts.length ? JC.h('p', { class: 'small' }, 'Artifacts: ', ...arts.map((e, i) => [i ? ', ' : '', JC.h('a', { onclick: () => JC.post('openUrl', { url: e.url }), title: e.url }, `${e.title || e.url.replace(/^https?:\/\//, '')} (${e.kind === 'output' ? 'published' : 'used'})`)])) : '')((JC.S.registry || []).filter(e => e.taskIds.includes(t.id))),
        JC.h('details', { class: 'adv' }, JC.h('summary', {}, 'Files Claude wrote, logs and tokens'),
          JC.h('div', { class: 'row' }, [['brief', 'Brief'], ['plan', 'Plan'], ['handoff', 'Handoff'], ['review', 'Review notes'], ['transcript', 'Transcript']].filter(([k]) => t.artifacts?.[k]).map(([k, l]) => JC.btn(l, () => JC.post('openArtifact', { id: t.id, which: k }), 'ghost')),
            t.worktree ? JC.btn('Setup log', () => JC.post('openArtifact', { id: t.id, which: 'setup' }), 'ghost') : ''),
          JC.usageTotal(t) ? JC.h('pre', { class: 'small' }, JC.usageTitle(t) + '\nCached re-reads are context re-sent at every step and cost about a tenth.') : ''),
        JC.btn('🕘 Prompts and sessions', () => JC.historyDialog(t.id), 'ghost', 'Every prompt you sent this task, and each session\'s conversation'),
        JC.h('p', { class: 'muted small' }, `Created ${new Date(t.created).toLocaleString()}${t.sessionId ? ` · session ${t.sessionId.slice(0, 8)}` : ''}${t.costUsd ? ` · ~$${t.costUsd.toFixed(2)} at API prices` : ''}`),
      ];
    }
    const list = JC.steps[t.id] || [];
    const asks = (t.asks || []).map(a => askBox(t, a));
    if (!list.length) return [...asks, JC.h('p', { class: 'muted' }, t.status === 'todo' ? 'Not started yet. Press ▶ Run.' : 'No activity yet.')];
    return [...asks, t.chat ? chatView(t, list) : timeline(t, list)];
  }

  // Follow the newest step only while you are at the bottom (or just opened this task); scrolled up, you stay where you are.
  let followed = null;
  function keepScroll(t, top) {
    const at = body.scrollTop, pinned = followed !== t.id || body.scrollHeight - at - body.clientHeight < 60;
    followed = t.id;
    requestAnimationFrame(() => { body.scrollTop = top ? 0 : pinned ? body.scrollHeight : at; });
  }

  // 💬 A chat reads like a conversation: your messages on the right, Claude's replies as text, and each run of
  // commands folded into one row ("Ran 3 commands") that opens to show every command and its output.
  const openGroups = new Set();   // `${chat}:${index}` of the command groups you opened (kept across re-renders)
  function chatView(t, list) {
    const live = t.run && t.run !== 'idle';
    const items = [];
    let group = null;
    for (const s of list) {
      if (s.kind === 'info' && /^Model: /.test(s.text)) continue;
      if (s.kind === 'tool' || s.kind === 'result' || s.kind === 'error' || s.kind === 'info') {
        if (!group) items.push(group = { steps: [] });
        group.steps.push(s);
        continue;
      }
      group = null;
      items.push(s);
    }
    const el = JC.h('div', { class: 'chatv' }, items.map((it, i) => {
      if (!it.steps) return it.kind === 'user'
        ? JC.h('div', { class: 'cmsg you md' }, ...JC.md(it.text))
        : JC.h('div', { class: 'cmsg claude md' }, ...JC.md(it.text));
      const tools = it.steps.filter(s => s.kind === 'tool'), errs = it.steps.filter(s => s.kind === 'error').length;
      const now = live && i === items.length - 1, key = `${t.id}:${i}`;
      const name = s => s.text.replace(/\(.*$/s, '');
      const kinds = [...new Set(tools.map(name))].slice(0, 3).join(', ');
      const d = JC.h('details', { class: `csteps${now ? ' now' : ''}${errs ? ' haserr' : ''}`, ...(openGroups.has(key) ? { open: true } : {}),
        ontoggle: e => e.target.open ? openGroups.add(key) : openGroups.delete(key) },
        JC.h('summary', {}, JC.h('span', { class: 'cdot' }),
          now ? [`Working · ${tools.length ? tools[tools.length - 1].text.slice(0, 80) : '…'}`, tools.length && tools[tools.length - 1].time ? JC.h('span', { class: 'elapsed', 'data-since': Date.parse(tools[tools.length - 1].time) }) : ''] : `Ran ${tools.length || it.steps.length} ${tools.length === 1 ? 'step' : 'steps'}${kinds ? ` · ${kinds}` : ''}${errs ? ` · ${errs} failed` : ''}`),
        JC.h('div', { class: 'csteplist' }, it.steps.map(s => s.kind === 'tool' ? JC.h('code', { class: 'ccmd' }, s.text)
          : JC.h('pre', { class: `cout${s.kind === 'error' ? ' err' : ''}` }, s.text))));
      return d;
    }));
    keepScroll(t, !!t.asks?.length);
    return el;
  }

  // Activity: what Claude did as a timeline, finished steps green, the last one live while it works.
  function timeline(t, list) {
    const live = t.run && t.run !== 'idle';
    const shown = t.chat ? list : list.filter(s => s.kind !== 'result');   // a chat shows each command's output too
    const el = JC.h('div', { class: 'tl' }, shown.map((s, i) => {
      const last = live && i === shown.length - 1;
      const txt = s.kind === 'tool' ? `${s.agent ? `↳ ${s.agent}: ` : ''}${s.text}` : s.text;
      const cls = `${last ? 'live' : s.kind === 'error' ? 'err' : s.kind === 'info' ? 'note' : 'ok'} ${s.kind}${s.kind === 'info' && s.text.startsWith('Model: ') ? ' model' : ''}`;
      if (s.kind === 'say') return JC.h('div', { class: `${cls} md` }, ...JC.md(txt));
      if (s.kind === 'user') return JC.h('div', { class: `${cls} md you` }, JC.h('b', {}, 'You'), ...JC.md(txt));
      if (s.kind === 'result') return JC.h('pre', { class: 'tlout' }, txt);
      return JC.h('p', { class: cls }, last ? [JC.h('b', {}, txt), s.time ? JC.h('span', { class: 'elapsed muted small', 'data-since': Date.parse(s.time) }) : ''] : s.kind === 'tool' ? txt : JC.rich(txt));
    }));
    // The ask boxes (above the timeline) stay in view while Claude waits for an answer.
    keepScroll(t, !!t.asks?.length);
    return el;
  }

  function logEl(list) {
    const el = JC.h('div', { class: 'log' }, list.map(s => JC.h('div', { class: `step ${s.kind}${s.kind === 'info' && s.text.startsWith('Model: ') ? ' model' : ''}` },
      JC.h('span', { class: 'k' }, { user: 'you', say: 'claude', tool: s.agent ? `↳ ${s.agent}` : 'tool', result: '', error: 'error', info: 'note' }[s.kind]),
      s.kind === 'say' || s.kind === 'user' ? JC.h('div', { class: 'txt' }, ...JC.rich(s.text)) : JC.h('code', {}, s.text))));
    keepScroll({ id: 'log' }, false);
    return el;
  }

  /* ---------- planner / editor chat ---------- */
  // What the planner is doing this turn: a moving bar while it works, then where the plan stands.
  function planProgressText(p, running) {
    const since = p.turnAt || 0;
    const tools = (p.steps || []).filter(x => x.time && Date.parse(x.time) >= since && x.kind === 'tool');
    return p.asks?.length ? 'Claude has a question for you (below).' : running ? `Claude is reading the code…${tools.length ? ` ${tools.length} tool uses` : ''}` : 'Your turn: message Claude to refine, or apply the tasks.';
  }
  function planProgress(p, running) {
    const since = p.turnAt || 0;
    const turn = (p.steps || []).filter(x => x.time && Date.parse(x.time) >= since);
    const tools = turn.filter(x => x.kind === 'tool');
    const reads = tools.filter(x => /^(Read|Grep|Glob)\b/.test(x.text)).length;
    const stage = p.asks?.length ? 'Waiting for your answer' : !running ? (p.proposals ? 'Plan ready: review and apply below' : p.note ? 'Applied' : 'Your turn')
      : turn.some(x => x.kind === 'say') ? 'Writing the proposal' : tools.length ? 'Reading the code' : 'Starting';
    const steps = ['Reading the code', 'Writing the proposal', 'Plan ready: review and apply below'];
    const at = steps.indexOf(stage);
    return JC.h('div', { class: 'planprog' },
      JC.h('div', { class: `bar${running && !p.asks?.length ? ' busy' : ''}`, role: 'progressbar', 'aria-label': 'Planning progress', 'aria-valuetext': stage },
        JC.h('i', { class: 'seg run', style: `width:${running ? Math.max(15, (at + 1) * 33) : p.proposals ? 100 : 0}%` })),
      JC.h('div', { class: 'small muted' }, stage, running ? ` · ${JC.ago(since || Date.now())}` : '', tools.length ? ` · ${reads} file reads, ${tools.length} tool uses` : '',
        running && tools.length ? ` · now: ${tools[tools.length - 1].text.slice(0, 60)}` : ''));
  }

  function fileHint(c) { return (c.description || '').match(/[\w@.-]+(?:\/[\w@.-]+)+\.\w+/g)?.slice(0, 2).join(', ') || ''; }
  // The planning chat as you / Claude bubbles; tool noise stays out of it.
  function chatEl(list) {
    const el = JC.h('div', { class: 'chat' }, list.filter(s => s.kind === 'user' || s.kind === 'say' || s.kind === 'error').map(s =>
      JC.h('div', { class: `msg ${s.kind === 'user' ? 'you' : 'claude'}${s.kind === 'error' ? ' err' : ''}` }, ...JC.rich(s.text))));
    keepScroll({ id: '__planner' }, false);
    return el;
  }
  const pKeep = {}; // which proposals the user has unticked
  let pWhere; // where the applied tasks run, once the user picks (else the planner's suggestion, p.where)
  // The choice of where tasks run: on the branch you are on (no new branch), a sprint branch, or a branch per task.
  function whereBox(p, named) {
    const on = p.branch && p.branch !== 'HEAD' ? p.branch : 'the current branch';
    const opts = [
      ['current', `This branch (${on})`, 'In the project folder, one task at a time. No new branch or worktree; each task commits here when you finish it.'],
      ['sprint', 'A sprint branch', `Tasks merge into ${named ? `the sprint branch of ${named}` : 'one sprint branch'}; it merges into ${on} when the last one is done.`],
      ['task', 'A branch per task', `Each task runs in its own folder and branch and merges into ${on} by itself.`],
    ];
    const cur = pWhere || p.where || 'current';
    return JC.h('fieldset', { class: 'planwhere' }, JC.h('legend', { class: 'small' }, 'Where should these tasks run?'),
      opts.map(([v, label, hint]) => JC.h('label', { class: 'opt' },
        JC.h('input', { type: 'radio', name: 'planwhere', value: v, checked: cur === v, onchange: () => { pWhere = v; renderPlanner(); } }),
        JC.h('span', {}, JC.h('b', {}, label), JC.h('div', { class: 'small muted' }, hint)))));
  }
  function renderPlanner() {
    const p = JC.S.planner;
    drawer.classList.add('on');
    document.body.classList.add('drawer-open');
    if (!p) {
      head.replaceChildren(JC.h('div', { class: 'row' }, JC.h('h3', { class: 'grow' }, 'Planning'), JC.btn('×', closeTask, 'ghost icon', 'Close')));
      body.replaceChildren(JC.h('p', { class: 'muted' }, JC.S.plannerPhase || 'Starting the planning chat…'),
        JC.S.plannerPhase ? JC.btn('Show terminal', () => JC.post('showSaveTerminal', {}), 'ghost', 'Open the terminal saving it, e.g. if it asks for approval') : '');
      return;
    }
    const running = p.run && p.run !== 'idle';
    const stepsNow = p.asks?.length ? 1 : running ? 0 : p.proposals ? 2 : 0;
    const asked = (p.steps || []).some(x => x.kind === 'tool' && /^AskUserQuestion/.test(x.text || ''));
    const stepNames = ['Reading code', 'Asked you', 'Proposal ready'];
    head.replaceChildren(
      JC.h('div', { class: 'row' }, JC.h('h2', { class: 'grow' }, '✦ Plan with Claude'),
        JC.btn('✕', closeTask, 'ghost', 'Close (the chat keeps running)')),
      JC.h('div', { class: 'steps' }, stepNames.map((n, i) => JC.h('span', { class: i < stepsNow || (i === 1 && asked && stepsNow === 2) ? 'ok' : i === stepsNow ? 'now' : '' }, i < stepsNow || (i === 1 && asked && stepsNow === 2) ? `✓ ${n}` : n))),
      JC.h('div', { class: 'small muted' }, p.sprint ? `Editing ${p.sprint} · ` : p.targets?.length ? `Editing ${p.targets.length} To do task${p.targets.length === 1 ? '' : 's'} · ` : '', planProgressText(p, running),
        p.model ? ` · ${JC.modelName(p.model)}` : '', p.context ? ` · ${JC.tok(p.context)}` : ''));
    const prop = p.proposals;
    const panel = [];
    if (p.note) panel.push(JC.h('div', { class: 'applied' }, '✓ ', p.note));
    for (const a of p.asks || []) panel.push(questionBox({ id: '__planner' }, a));
    if (prop) {
      const cur = id => JC.S.board.tasks.find(t => t.id === id);
      const targets = (p.targets || []).map(cur).filter(Boolean);
      const refs = new Set(prop.map(x => x.ref).filter(Boolean));
      const others = new Set(p.others || []);
      const changes = prop.map((c, i) => {
        const was = c.ref ? cur(c.ref) : undefined;
        const same = was && was.title === c.title && (was.description || '') === (c.description || '');
        // A started or done task of the sprint: a done one goes back to To do, a started one gets the change as a message.
        const kind = !was ? 'add' : same ? 'same' : others.has(was.id) && was.status !== 'todo' ? (was.status === 'done' ? 'reopen' : 'amend') : 'edit';
        return { ...c, kind, key: `c${i}`, before: was?.title };
      });
      const removes = targets.filter(t => !refs.has(t.id)).map((t, i) => ({ id: t.id, title: t.title, description: t.description, kind: 'remove', key: `r${i}` }));
      const all = [...changes, ...removes];
      all.forEach(c => { if (!(c.key in pKeep)) pKeep[c.key] = c.kind !== 'same'; });
      const nChange = all.filter(c => c.kind !== 'same').length;
      // 'after N': positions among the proposed tasks (changes), skipping titles that are not in the list.
      const afterNums = c => (c.after || []).map(a => changes.findIndex(x => x.title === a) + 1).filter(n => n && n !== changes.indexOf(c) + 1);
      const apply = () => {
        JC.post('applyProposals', { changes: changes.map(c => ({ ...c, apply: c.kind !== 'same' && pKeep[c.key] })), removes: removes.map(c => ({ id: c.id, apply: pKeep[c.key] })), where: pWhere || p.where || 'current' });
        for (const k in pKeep) delete pKeep[k];
        pWhere = undefined;
      };
      const nTick = all.filter(c => c.kind !== 'same' && pKeep[c.key]).length;
      applyBtn.textContent = `Apply ${nTick} task${nTick === 1 ? '' : 's'}`;
      applyBtn.onclick = apply; applyBtn.disabled = !nTick; applyBtn.hidden = false;
      const where = pWhere || p.where || 'current';
      const named = changes.map(c => c.sprint).find(Boolean);
      panel.push(JC.h('div', { class: 'proppanel' },
        whereBox(p, named),
        JC.h('div', { class: 'reflist' }, all.map(c => JC.h('label', { class: `refrow ${c.kind}` },
          c.kind === 'same' ? JC.h('span', { class: 'rspace' }) : JC.h('input', { type: 'checkbox', checked: pKeep[c.key], onchange: e => { pKeep[c.key] = e.target.checked; const n = all.filter(x => x.kind !== 'same' && pKeep[x.key]).length; applyBtn.textContent = `Apply ${n} task${n === 1 ? '' : 's'}`; applyBtn.disabled = !n; } }),
          JC.h('div', { class: 'rbody' }, JC.h('div', {}, JC.h('span', { class: `rtag ${c.kind}` }, { add: 'NEW', edit: 'EDIT', same: 'keep', remove: 'REMOVE', reopen: 'BACK TO TO DO', amend: 'CHANGE SENT' }[c.kind]), ' ', JC.h('b', {}, c.title), c.sprint && where === 'sprint' ? JC.h('span', { class: 'tag' }, ` ${c.sprint}`) : '', afterNums(c).length ? JC.h('span', { class: 'pill' }, `after ${afterNums(c).join(', ')}`) : ''),
            fileHint(c) ? JC.h('div', { class: 'small muted fhint' }, fileHint(c)) : '',
            c.kind === 'reopen' ? JC.h('div', { class: 'small warn' }, 'Done, but must change: goes back to To do and is built again on top of the merged work.') : '',
            c.kind === 'amend' ? JC.h('div', { class: 'small warn' }, 'Already started: the new text is saved and sent to its Claude as a message.') : '',
            c.before && c.before !== c.title ? JC.h('div', { class: 'small muted strike' }, c.before) : '',
            c.description && c.description !== fileHint(c) ? JC.h('div', { class: 'small muted' }, c.description) : ''))))));
    }
    body.replaceChildren(chatEl(p.steps || []), ...panel);
    msg.placeholder = 'Message Claude to refine the tasks…  Enter sends';
  }


  Object.assign(window.JC, { askBox, planBox, questionBox, openTask, closeTask, drawer, msgImages, msgThumbs, msgPaste, msg, sendMsg, body, head, renderDrawer, drawerBody, logEl, planProgress, pKeep, renderPlanner });
})();
