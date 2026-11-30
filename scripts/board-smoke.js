// Board smoke test in a headless browser (Playwright MCP): loads media/*.js with a stubbed VS Code API and a state
// built from a board.json, opens every task tab and dialog, and prints what broke. No VS Code needed.
//   node scripts/board-smoke.js [path/to/board.json]     (default: this repo's .justcode/board.json)
//   node scripts/board-smoke.js --shots <dir> [board.json]   also saves 1280x900 PNGs of the board, task tabs, planner and dialogs into <dir>
const fs = require('fs'), os = require('os'), path = require('path');
const media = path.resolve(__dirname, '..', 'media');
const argv = process.argv.slice(2), si = argv.indexOf('--shots');
const shotsDir = si >= 0 ? path.resolve(argv[si + 1] || (console.error('--shots needs a directory'), process.exit(2))) : '';
if (si >= 0) argv.splice(si, 2);
// A task's copy of the repo has no .justcode/board.json: then a small built-in board with one task in each state.
const SAMPLE = { sprints: [{ id: 's1', name: 'Sprint 1', active: true }], tasks: [
  { id: 't1', title: 'Ready task', status: 'todo', mode: 'auto', sprintId: 's1', created: 1 },
  { id: 't2', title: 'Stuck review', status: 'review', mode: 'auto', sprintId: 's1', created: 2, worktree: '/w', branch: 'jc/x', base: 'main',
    review: { state: 'fail', attempts: 3, issues: [{ text: 'src/a.ts bug', key: 'k1', rounds: 3 }, { text: 'missing test', key: 'k2', rounds: 1 }] } },
  { id: 't3', title: 'Passed review', status: 'review', mode: 'auto', sprintId: 's1', created: 3, worktree: '/w', review: { state: 'pass', attempts: 1 } },
  { id: 't4', title: 'Quick answer', status: 'review', mode: 'auto', where: 'direct', quick: true, created: 4, reply: 'It is in src/queue.ts.' },
  { id: 't5', title: 'Merged task', status: 'done', mode: 'auto', sprintId: 's1', created: 5 },
] };
const file = argv[0] || path.resolve(__dirname, '..', '.justcode', 'board.json');
const board = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : SAMPLE;
for (const t of board.tasks) delete t.live;
const settings = { maxParallel: 1, taskModel: 'sonnet', allowedTools: [], worktreeCopy: [], idleMinutes: 10, personalSetup: false, superpowers: true, freshAfterTokens: 120000,
  checks: 'auto', setup: 'auto', maxCheckRounds: 2, checkTimeoutMinutes: 10, subagents: false, taskEffort: '', plannerEffort: '', plannerModel: 'opus', reviewEffort: 'medium',
  review: { auto: true, model: 'sonnet', effort: 'medium', lightModel: 'sonnet', triage: true, maxAttempts: 3, autoMerge: false, mergeIfCannotRun: true, commands: [], timeoutMinutes: 10 },
  notifications: 'actionable', defaultMode: 'auto', defaultWhere: 'auto', bypassAll: false, apiKey: false };
const state = { type: 'state', roots: [{ path: '/p', name: 'project', removable: false, running: 0, waiting: 0 }], root: '/p', board,
  setup: { checks: [{ id: 'claude', ok: true, label: 'Claude Code installed', detail: 'v2' }], ready: true, remote: true, at: 0 },
  project: { projectMd: true, designMd: false }, limit: {}, version: '0', queue: { queued: (board.queue || []).slice(0, 3) }, agents: [], skills: [], sources: [], registry: [],
  policy: { policy: { protectedPaths: [], denyTools: [], forbidModes: [], requireHumanReviewFor: [], maxCostUsd: { task: 5, sprint: 50, project: 500 }, allowedModels: [], requireChecksPass: true, secretScan: true }, errors: [], denials: [], file: '' },
  phone: { on: false, days: 7, devices: [] }, detectedChecks: [], settings, guideSeen: true, all: [] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-board-smoke-'));
const harness = path.join(dir, 'board.html'), shots = shotsDir || path.join(dir, 'shots');
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
fs.writeFileSync(harness, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="file://${media}/board.css"></head>
<body><div id="app"></div><div id="drawer"></div><dialog id="dlg"></dialog>
<script>window.errs=[];window.posts=[];addEventListener('error',e=>errs.push(String(e.message)+' @'+e.filename+':'+e.lineno));
window.acquireVsCodeApi=()=>({postMessage:m=>posts.push(m),getState:()=>({}),setState:()=>{}});</script>
${['status', 'board', 'composer', 'drawer', 'dialogs'].map(f => `<script src="file://${media}/${f}.js"></script>`).join('')}
<script>window.STATE=${JSON.stringify(state)};</script></body></html>`);
const { spawn } = require('child_process');
const p = spawn('npx', ['-y', '@playwright/mcp@0.0.85', '--headless', '--isolated', '--allow-unrestricted-file-access', '--output-dir', shots]);
let buf = '', id = 0; const waits = {};
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); if (waits[m.id]) waits[m.id](m); } catch {} } });
const call = (method, params) => new Promise(r => { const i = ++id; waits[i] = r; p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const tool = async (name, args) => { const r = await call('tools/call', { name, arguments: args }); return (r.result?.content ?? []).map(c => c.text).join('\n') || JSON.stringify(r.error); };
const EXERCISE = `async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  window.postMessage(window.STATE, '*'); await wait(300);
  const out = { cards: document.querySelectorAll('article.card').length };
  const S = window.STATE, stuck = S.board.tasks.find(t => t.review && t.review.state === 'fail') || S.board.tasks[0];
  const run = async (name, fn) => { try { await fn(); await wait(150); out[name] = (document.querySelector('#dlg').open ? document.querySelector('#dlg').innerText.length : document.querySelector('#drawer').innerText.length); } catch (e) { errs.push(name + ': ' + e.message); } };
  for (const tab of ['activity', 'changes', 'review', 'details', 'agents']) await run('task:' + tab, () => JC.openTask(stuck.id, tab));
  JC.closeTask && JC.closeTask();
  // Activity that arrives after the panel opens shows at once (it once waited for a second click).
  try {
    const other = S.board.tasks.find(t => t.id !== stuck.id && t.sessionId) || S.board.tasks.find(t => t.id !== stuck.id);
    JC.openTask(stuck.id, 'activity'); await wait(50); JC.openTask(other.id, 'activity'); await wait(50);
    if (JC.open !== other.id) errs.push('openTask did not set JC.open');
    window.postMessage({ type: 'steps', id: other.id, steps: [{ kind: 'text', text: 'late activity marker', time: new Date().toISOString() }] }, '*'); await wait(150);
    if (!document.querySelector('#drawer').innerText.includes('late activity marker')) errs.push('late activity not shown until clicked again');
    JC.closeTask();
  } catch (e) { errs.push('late activity: ' + e.message); }
  for (const d of ['settings', 'report', 'overviewDialog', 'guide', 'designDialog', 'moreMenu', 'agentMap', 'newSprint']) await run(d, () => { document.querySelector('#dlg').open && document.querySelector('#dlg').close(); return JC[d](); });
  await run('history', () => { document.querySelector('#dlg').close(); JC.historyDialog(); window.postMessage({ type: 'history', items: [] }, '*'); });
  // A session opened from history shows its transcript when it arrives (not "Loading…" for ever).
  try {
    window.postMessage({ type: 'history', items: [{ kind: 'plan', text: 'plan x', time: Date.now(), sessions: ['sid-smoke'] }] }, '*'); await wait(100);
    [...document.querySelectorAll('#dlg button')].find(b => b.textContent === 'Session').click(); await wait(50);
    window.postMessage({ type: 'sessionLog', sessionId: 'sid-smoke', steps: [{ kind: 'text', text: 'session marker', time: new Date().toISOString() }] }, '*'); await wait(150);
    if (!document.querySelector('#dlg').innerText.includes('session marker')) errs.push('history session stuck on Loading');
  } catch (e) { errs.push('history session: ' + e.message); }
  // The plan panel asks where the tasks run; the choice goes with Apply.
  try {
    JC.S.planner = { run: 'idle', steps: [], proposals: [{ title: 'Smoke task', sprint: 'Old sprint' }], targets: [], others: [], branch: 'qa/x', where: 'current' };
    JC.renderPlanner(); await wait(50);
    const box = document.querySelector('.planwhere');
    if (!box || !box.innerText.includes('This branch (qa/x)')) errs.push('plan panel: no where picker');
    if (document.querySelector('#drawer .refrow .tag')) errs.push('plan panel: sprint tag shown for the current branch');
    box.querySelector('input[value=task]').click(); await wait(50);
    [...document.querySelectorAll('#drawer button')].find(b => /^Apply/.test(b.textContent)).click(); await wait(50);
    const m = posts.filter(x => x.type === 'applyProposals').pop();
    if (m?.where !== 'task') errs.push('plan panel: Apply posted where ' + m?.where);
    JC.S.planner = undefined; JC.closeTask();
  } catch (e) { errs.push('plan where: ' + e.message); }
  // A question asking you to run a command shows it with Copy and Run in terminal.
  try {
    const host = JC.h('div', {});
    host.append(JC.questionBox({ id: 'qcmd' }, { id: 'a1', questions: [{ header: 'Add hosts', question: 'Now run this in your terminal from the repo root: scripts/hosts.sh add agos linaw. Answer done.', options: [{ label: 'done' }] }] }));
    document.body.append(host);
    const row = host.querySelector('.cmdrow');
    if (!row || row.querySelector('code').textContent !== 'scripts/hosts.sh add agos linaw') errs.push('question command: no command row');
    [...row.querySelectorAll('button')].find(b => b.textContent === 'Run in terminal').click();
    const m = posts.filter(x => x.type === 'runCommand').pop();
    if (m?.command !== 'scripts/hosts.sh add agos linaw' || m.id !== 'qcmd') errs.push('question command: Run posted ' + JSON.stringify(m));
    host.remove();
  } catch (e) { errs.push('question command: ' + e.message); }
  await run('planDialog', () => { document.querySelector('#dlg').close(); JC.planDialog([]); });
  // @ files in the Plan box: the menu shows inside the dialog, on screen.
  try {
    const ta = document.querySelector('#dlg textarea');
    ta.focus(); ta.value = 'Pls implement @sp'; ta.selectionStart = ta.selectionEnd = ta.value.length; ta.dispatchEvent(new Event('input'));
    window.postMessage({ type: 'completions', files: ['docs/', 'docs/sprint-plan.md', 'src/a.ts'], commands: [] }, '*'); await wait(150);
    const menu = document.querySelector('.acmenu, [role=listbox]') || [...document.querySelectorAll('div')].find(d => d.querySelector('.acitem'));
    const r = menu?.getBoundingClientRect();
    out.planAt = menu ? { hidden: menu.hidden, inDialog: !!menu.closest('dialog'), top: Math.round(r.top), left: Math.round(r.left), h: Math.round(r.height), vh: innerHeight, text: menu.innerText.slice(0, 60) } : 'no menu';
    if (!menu || menu.hidden || r.height < 10 || r.top < 0 || r.bottom > innerHeight + 1) errs.push('plan @ menu not visible: ' + JSON.stringify(out.planAt));
    ta.value = 'Pls implement @zzqx'; ta.selectionStart = ta.selectionEnd = ta.value.length; ta.dispatchEvent(new Event('input')); await wait(50);
    if (!/No file or folder matches "zzqx"/.test(menu.innerText) || menu.hidden) errs.push('plan @ no-match note missing: ' + menu.innerText.slice(0, 80));
  } catch (e) { errs.push('plan @ menu: ' + e.message); }
  // Setup checklist: auto-opens when setup is not ready, counts required rows, splits Required / Recommended, redraws on state, keeps scroll.
  try {
    const dlg = document.querySelector('#dlg'); dlg.open && dlg.close();
    const ck = (id, ok, optional) => ({ id, ok, optional, label: id, detail: 'd', fix: ok ? undefined : { label: 'Fix ' + id, action: id } });
    const bad = { ...S, setup: { ready: false, remote: false, at: 0, checks: [ck('a', true), ck('b', false), ck('repo', true, true), ck('r1', false, true)] } };
    window.postMessage(bad, '*'); await wait(250);
    const txt = dlg.innerText;
    if (!dlg.open || dlg.dataset.kind !== 'setup') errs.push('setup dialog did not auto-open');
    else {
      if (!txt.includes('Get set up · 2 of 3')) errs.push('setup count: ' + txt.slice(0, 60));
      if (!(txt.indexOf('RECOMMENDED') > txt.indexOf('b') && txt.indexOf('r1') > txt.indexOf('RECOMMENDED'))) errs.push('setup groups');
      if (![...dlg.querySelectorAll('button')].some(b => b.innerText === 'Fix b' && b.classList.contains('primary'))) errs.push('required fix not primary');
      if (![...dlg.querySelectorAll('button')].some(b => b.innerText === 'Fix r1' && !b.classList.contains('primary'))) errs.push('recommended fix is primary');
      window.postMessage({ ...bad, setup: { ...bad.setup, checks: bad.setup.checks.map(c => c.id === 'b' ? { ...c, ok: true } : c) } }, '*'); await wait(250);
      if (!dlg.innerText.includes('Get set up · 3 of 3')) errs.push('setup did not redraw on state');
    }
    dlg.close(); window.postMessage(S, '*'); await wait(150);
  } catch (e) { errs.push('setup dialog: ' + e.message); }
  document.querySelector('#dlg').open && document.querySelector('#dlg').close();
  // The new-task box: Details toggles, Quick and Add each post addTask with the typed title.
  try {
    const btnOf = t => [...document.querySelectorAll('#composer .box button')].find(b => b.innerText.includes(t)), title = document.querySelector('#title');
    posts.length = 0; const was = !document.querySelector('#more').hidden; btnOf('Details').click(); out.detailsOpen = was && document.querySelector('#more').hidden; btnOf('Details').click(); out.detailsOpen = out.detailsOpen && !document.querySelector('#more').hidden;
    title.value = 'smoke now'; btnOf('▶ Run now').click(); title.value = 'smoke add'; btnOf('Add').click();
    const adds = posts.filter(m => m.type === 'addTask'); out.addTask = adds.map(m => m.title + (m.start ? ':start' : '')).join(',');
    if (out.detailsOpen !== true || out.addTask !== 'smoke now:start,smoke add') errs.push('composer: ' + JSON.stringify([out.detailsOpen, out.addTask]));
  } catch (e) { errs.push('composer: ' + e.message); }
  out.stuckText = [...document.querySelectorAll('article.card')].find(a => a.innerText.includes(stuck.title.slice(0, 20)))?.innerText.slice(0, 300);
  out.toolbarButtons = [...document.querySelectorAll('#toolbar button')].map(b => b.innerText).join(' | ');
  try { // toolbar order and the actions moved into ⋯ must stay reachable
    const order = ['✦ Plan', '🎨 Design', '▶ Run all'], got = out.toolbarButtons.split(' | ');
    if (got.some(g => g.startsWith('📎 Sources') || g.startsWith('⧉ Artifacts'))) errs.push('toolbar still has Sources or Artifacts: ' + out.toolbarButtons);
    const idx = order.map(o => got.findIndex(g => g.startsWith(o)));
    if (idx.some((i, k) => i < 0 || (k && i < idx[k - 1]))) errs.push('toolbar order: ' + out.toolbarButtons);
    [...document.querySelectorAll('#toolbar button')].pop().click();
    out.moreItems = [...document.querySelectorAll('#dlg .menuitem b')].map(b => b.innerText).join(' | ');
    for (const l of ['+ Sprint', 'Agent map', 'Report', 'Prompt history']) if (!out.moreItems.includes(l)) errs.push('⋯ menu lacks ' + l);
    document.querySelector('#dlg').close();
  } catch (e) { errs.push('toolbar: ' + e.message); }
  // Asks (only when the board has them): each button posts the same message as before.
  try {
    const kinds = { tool: ['Allow', 'allow'], question: ['Answer', 'allow'], plan: ['Build it', 'allow'] };
    for (const t of S.board.tasks) for (const a of t.asks || []) {
      const [label, choice] = kinds[a.kind] || kinds.tool;
      JC.openTask(t.id, 'activity'); await wait(150);
      const box = [...document.querySelectorAll('#drawer .ask')].find(b => b.innerText.includes(label));
      if (!box) { errs.push('ask box missing: ' + a.kind); continue; }
      if (a.kind === 'question') {
        // Option, then the empty Other row: the old option must not be submitted.
        box.querySelector('.opt input').click(); box.querySelector('.other-row input').click();
        posts.length = 0; [...box.querySelectorAll('button')].find(b => b.innerText.startsWith(label)).click(); await wait(50);
        if (posts.some(x => x.type === 'answer')) errs.push('question posted a stale option after Other was selected');
        const oi = box.querySelector('input.other'); oi.value = 'stale'; oi.dispatchEvent(new Event('input', { bubbles: true }));
        box.querySelector('.opt input').click(); // picking an option after typing in Other must win
      }
      posts.length = 0; [...box.querySelectorAll('button')].find(b => b.innerText.startsWith(label)).click(); await wait(50);
      const m = posts.find(x => x.type === 'answer');
      if (!m || m.id !== t.id || m.ask !== a.id || m.choice !== choice) errs.push('ask ' + a.kind + ' posted ' + JSON.stringify(posts));
      if (a.kind === 'question' && (!m?.answers || Object.values(m.answers).some(v => v === 'stale' || !v))) errs.push('question answer wrong: ' + JSON.stringify(m?.answers));
    }
  } catch (e) { errs.push('asks: ' + e.message); }
  // Settings sections in design order, phone buttons, and the pairing dialog (on and off).
  try {
    window.postMessage({ ...S, phone: { on: true, days: 7, devices: [{ id: 'ab12', created: 1, lastUsed: 0, expires: Date.now() + 1e9 }] } }, '*'); await wait(200);
    const d = document.querySelector('#dlg'); d.open && d.close(); JC.settings(); await wait(100);
    const txt = d.innerText.toLowerCase(), at = k => txt.indexOf(k.toLowerCase());
    const order = ['Permissions for new tasks', 'Policy', 'Open policy.json', 'Export audit log', 'Phone · 1 paired', 'Revoke', 'Pair a phone', 'Setup checklist', 'Save'].map(at);
    if (order.some((i, k) => i < 0 || (k && i < order[k - 1]))) errs.push('settings sections/order: ' + JSON.stringify(order));
    out.settingsOrder = order.join(',');
    posts.length = 0; [...d.querySelectorAll('button')].find(b => b.innerText.startsWith('Pair a phone')).click();
    if (!posts.some(m => m.type === 'phonePairing')) errs.push('Pair a phone posts no phonePairing');
    d.close(); JC.pairingDialog({ on: true, code: '482913', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>', url: 'http://192.168.1.20:7878', fingerprint: '3A:91:C4' }); await wait(100);
    const pt = d.innerText;
    for (const l of ['Pair a phone', 'Pairing code', '482 913', 'One use, valid 10 minutes', '3A:91:C4', 'New code', 'Unpair all devices']) if (!pt.includes(l)) errs.push('pairing lacks ' + l);
    posts.length = 0; [...d.querySelectorAll('button')].find(b => b.innerText === 'New code').click(); [...d.querySelectorAll('button')].find(b => b.innerText === 'Unpair all devices').click();
    if (posts.map(m => m.type).join() !== 'phonePairing,phoneUnpair') errs.push('pairing buttons post ' + posts.map(m => m.type));
    d.close(); out.toasts = document.querySelectorAll('.toast').length; JC.pairingDialog({ on: false }); await wait(100);
    if (d.open) errs.push('pairing dialog opened with the server off');
    if (!document.body.innerText.includes('phoneServer')) errs.push('server-off toast missing');
  } catch (e) { errs.push('pairing: ' + e.message); }
  out.banners = [...document.querySelectorAll('.banner')].map(b => b.innerText.slice(0, 80));
  out.errs = errs; out.posts = posts.map(m => m.type).slice(0, 30).join(',');
  return out;
}`;
// Opens each view in turn and saves a screenshot named <name>.png into the shots dir.
async function takeShots(json) {
  const views = [['board', 'JC.closeTask && JC.closeTask()'],
    ...['activity', 'changes', 'review', 'details'].map(t => ['task-' + t, `JC.openTask(STATE.board.tasks.find(t => t.review && t.review.state === 'fail')?.id ?? STATE.board.tasks[0].id, '${t}')`]),
    ['planner', 'JC.openPlanner()'],
    ['app', `window.postMessage({ ...STATE, app: { state: 'building', busy: true, kind: 'Docker Compose', steps: ['Check that Docker is running', 'Build and start the containers', 'Find the links', 'Wait until it answers'], stepNo: 3, stepAt: Date.now() - 83000, buildAt: Date.now() - 95000, links: [{ role: 'frontend', label: 'APP_URL', url: 'https://viaje.biz', why: '502 Bad Gateway', note: 'self-signed? Your browser may ask you to accept the certificate once' }, { role: 'backend', label: 'nginx api.viaje.biz', url: 'https://api.viaje.biz', up: true }, { role: 'other', label: 'nginx s3.viaje.biz', url: 'https://s3.viaje.biz', up: true }], lastLine: '#12 [frontend 4/6] RUN npm ci', log: '# Docker Compose\\n$ docker info\\n$ docker compose up -d --build\\n#12 [frontend 4/6] RUN npm ci' } }, '*'); await new Promise(r => setTimeout(r, 200)); JC.appDialog()`],
    ['chat', `window.postMessage({ ...STATE, chats: [{ id: 'c1', title: 'ps setup the .env', chat: true, status: 'review', where: 'direct', sessionId: 's', created: 1, costUsd: 0.3, context: 41000, directFiles: ['.env'] }] }, '*'); await new Promise(r => setTimeout(r, 200)); JC.openTask('c1', 'activity');
      window.postMessage({ type: 'steps', id: 'c1', steps: [{ kind: 'user', text: 'ps setup the .env it was missing so much' }, { kind: 'info', text: 'Model: claude-sonnet-5-5' },
        { kind: 'tool', text: 'Bash(ls -a | head -40; cat .env.example)' }, { kind: 'result', text: '.dockerignore' }, { kind: 'tool', text: 'Bash(grep -nE "change-me" .env)' }, { kind: 'result', text: '4:DJANGO_SECRET_KEY' },
        { kind: 'say', text: 'I added the missing variables to ~.env~. It is git-ignored, so none of this will be committed.\\n\\n- **~MAILPIT_UI_PORT=8029~**: ~docker-compose.yml~ uses it.\\n- **~DEMO_PASSWORD~**: the shared password for the seeded users.\\n\\nTo seed the users, run ~docker compose up -d~.'.replace(/~/g, String.fromCharCode(96)) },
        { kind: 'user', text: 'thanks, now seed it' }, { kind: 'tool', text: 'Bash(docker compose exec backend python manage.py seed_demo --reset)' }] }, '*'); await new Promise(r => setTimeout(r, 200)); JC.steps.c1 = JC.steps.c1 || null; JC.render()`],
    ...[['settings', 'settings'], ['design', 'designDialog'], ['report', 'report'], ['history', 'historyDialog'], ['agentMap', 'agentMap'], ['newSprint', 'newSprint']].map(([n, fn]) => [n, `JC.${fn}()`])];
  await tool('browser_resize', { width: 1280, height: 900 });
  for (const [name, open] of views) {
    const code = `async () => { const d = document.querySelector('#dlg'); if (d.open) d.close(); ${name.startsWith('task-') || name === 'planner' || name === 'chat' || name === 'board' ? '' : 'JC.closeTask && JC.closeTask();'} ${open}; if (${name === 'history'}) window.postMessage({ type: 'history', items: [] }, '*'); await new Promise(r => setTimeout(r, 300)); return 1; }`;
    const r = await tool('browser_evaluate', { function: code });
    if (/### Error/.test(r)) json.errs.push('shot ' + name + ': ' + r.slice(0, 200));
    await tool('browser_take_screenshot', { type: 'png', filename: path.join(shotsDir, name + '.png') });
    if (!fs.existsSync(path.join(shotsDir, name + '.png'))) json.errs.push('missing shot ' + name + '.png');
  }
}
(async () => {
  await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'drive', version: '1' } });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await tool('browser_navigate', { url: 'file://' + harness });
  const res = await tool('browser_evaluate', { function: EXERCISE });
  const json = JSON.parse(/### Result\n([\s\S]*?)\n###/.exec(res + '\n###')[1]);
  if (shotsDir) await takeShots(json);
  console.log(JSON.stringify(json, null, 2));
  p.kill(); process.exit(json.errs.length ? 1 : 0);
})();
setTimeout(() => { console.log('timeout'); p.kill(); process.exit(1); }, 120000);
