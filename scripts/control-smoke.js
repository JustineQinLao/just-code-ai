// Control page smoke test in a headless browser (Playwright MCP): loads media/control.html's script with fetch and
// EventSource stubbed and a fake state that holds every kind of item waiting on you, then clicks each item's action
// and checks the command it sends. No JustCode service needed.
//   node scripts/control-smoke.js            prints the result as JSON; exit 1 when something broke
const fs = require('fs'), os = require('os'), path = require('path');
const media = path.resolve(__dirname, '..', 'media');

const now = Date.now(), min = 60_000;
const talk = (messages = []) => ({ messages, contextTokens: 0, past: [] });
const project = (id, name, extra = {}) => ({ id, name, root: '/code/' + id, available: true, detectedChecks: [], permission: 'ask', model: 'sonnet', effort: '',
  talk: talk(), jobs: [], sprints: [], runPlans: [], branch: 'main', git: { branch: 'main', changed: 0, ahead: 0 }, commands: [], links: [], checks: 'auto', ...extra });
const sprint = (id, name, state, extra = {}) => ({ id, name, state, revision: 1, tasks: [{ id: id + '-t1', title: 'First task', state: state === 'ready' ? 'done' : 'building' }], chat: { messages: [] }, ...extra });
// Every kind waiting() makes: chat asks (two risky, one plain), Main chat question, sprint ask, plan block, job ready, sprint ready, sprint stopped, chat error (10 items).
const STATE = {
  revision: 1, sequence: 1, events: [], prompts: [], models: { plan: 'opus', build: 'sonnet', review: 'sonnet' }, modelList: [],
  main: { messages: [{ role: 'user', text: 'What is left?' }] },
  projects: [
    project('kaha', 'Kaha', { sprints: [sprint('s1', 'Price tiers', 'running', { tasks: [{ id: 's1-t1', title: 'Table', state: 'verified' }, { id: 's1-t2', title: 'Page', state: 'building' }] })] }),
    project('wifi', 'Wifi ops', { jobs: [{ id: 'j1', request: 'Add a history page', state: 'ready', checks: [{ ok: true }], updated: now - 25 * min }], sprints: [sprint('s2', 'Branch posters', 'ready', { updated: now - 40 * min })],
      talk: talk([{ role: 'user', text: 'Plan the export' }, { role: 'assistant', text: 'Here is the plan.\n```justcode-plan\n["Read the data","Write the export"]\n```' }]) }),
    project('salon', 'Salon', { sprints: [sprint('s3', 'Deposit fix', 'blocked', { error: 'Tests still fail after 3 tries.' })],
      talk: talk([{ role: 'user', text: 'Fix the deposit' }, { role: 'error', text: 'Claude stopped: the tests keep failing.' }]) }),
  ],
  live: [{ id: 's1:build', steps: [], asks: [{ id: 'ask-s1', kind: 'permission', detail: 'npm install zod', at: now - 4 * min }], context: 0, background: [] }],
  work: {
    live: [
      { id: 'kaha:talk', steps: [], asks: [{ id: 'ask-k1', kind: 'permission', detail: 'rm -rf dist && npm run build', at: now - 14 * min },
        { id: 'ask-k2', kind: 'permission', detail: 'sudo make install', at: now - 9 * min }, { id: 'ask-k3', kind: 'permission', detail: 'npm run lint', at: now - 6 * min }], agents: [] },
      { id: 'main', steps: [], asks: [{ id: 'ask-m1', kind: 'question', at: now - 3 * min, questions: [{ question: 'Which project first?', header: 'Pick', multiSelect: false, options: [{ label: 'Salon' }, { label: 'Kaha' }] }] }], agents: [] },
    ],
    apps: {}, appChecks: {}, background: [{ id: 'salon:talk', tasks: [{ name: 'tests', description: 'Watching the test run', started: now - 5 * min }], agents: [] }],
  },
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-smoke-'));
const harness = path.join(dir, 'control.html');
fs.writeFileSync(harness, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="file://${media}/control.css"></head>
<body><header id="top"></header><div id="offline" class="banner bad" hidden>Reconnecting to JustCode…</div><div id="shell"><nav id="rail"></nav><main id="main"></main><div id="splitter" hidden></div><aside id="split" hidden></aside></div><dialog id="dialog"></dialog><dialog id="ask"></dialog><div id="toast" role="status"></div>
<script>
window.errs = []; window.commands = []; window.STATE = ${JSON.stringify(STATE)};
addEventListener('error', e => errs.push(String(e.message) + ' @' + e.filename + ':' + e.lineno));
addEventListener('unhandledrejection', e => errs.push('rejection: ' + (e.reason && e.reason.message || e.reason)));
const json = v => Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve(v) });
window.fetch = (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  if (url === '/api/state') return window.holdState ? new Promise(() => {}) : json(STATE);
  if (url === '/api/health') return json({ ok: true, phone: false });
  if (url === '/api/command') {
    commands.push(body);
    if (window.failWith) return Promise.resolve({ status: 400, ok: false, json: () => Promise.resolve({ error: window.failWith }) });
    return window.delay ? new Promise(r => setTimeout(() => r({ status: 200, ok: true, json: () => Promise.resolve({ ok: true }) }), window.delay)) : json({ ok: true });
  }
  return json({});
};
window.EventSource = class { constructor(u) { this.url = u; window.stream = this; } close() {} };
history.replaceState(null, '', location.pathname + '#v=waiting');
</script>
<script>${fs.readFileSync(path.join(media, 'inbox.js'), 'utf8')}</script><script>${fs.readFileSync(path.join(media, 'control.js'), 'utf8')}</script></body></html>`);

const EXERCISE = `async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const out = {}; await wait(400);
  const page = () => document.querySelector('#main'), toast = () => document.querySelector('#toast').innerText;
  const cards = () => [...document.querySelectorAll('#inbox .wcard')];
  const cardOf = text => cards().find(c => c.innerText.includes(text));
  const push = () => window.stream.onmessage({ data: JSON.stringify(window.STATE) });
  const dropAsk = id => { for (const x of STATE.work.live.concat(STATE.live)) x.asks = x.asks.filter(a => a.id !== id); push(); };
  const nav = h => { history.replaceState(null, '', h); dispatchEvent(new PopStateEvent('popstate')); return wait(150); };
  const label = (c, t) => c && [...c.querySelectorAll('button')].find(x => x.innerText.trim() === t);
  const must = (ok, msg) => { if (!ok) errs.push(msg); return ok; };
  // The Overview is the home page: #v=waiting and an empty address both open it, with the inbox (T1, T5).
  must(/Overview/.test(page().querySelector('h1')?.innerText || ''), 'start (#v=waiting) is not the Overview'); must(!!page().querySelector('#inbox'), 'no #inbox');
  await nav('#v=list'); must(/Overview/.test(page().querySelector('h1')?.innerText || ''), '#v=list is not the Overview');
  await nav(location.pathname); must(/Overview/.test(page().querySelector('h1')?.innerText || ''), 'empty address is not the Overview');
  // 10 items: 6 cards, then Show all 10 (T16). Each kind has a card.
  out.cards = cards().length; must(out.cards === 6, 'expected 6 cards, got ' + out.cards);
  const all = label(page(), 'Show all 10'); if (must(!!all, 'no Show all 10')) { all.click(); await wait(100); }
  out.allCards = cards().length; must(out.allCards === 10, 'Show all: expected 10, got ' + out.allCards);
  const want = { 'chat ask': 'rm -rf dist', 'main question': 'Which project first?', 'sprint ask': 'npm install zod', plan: 'Plan ready', job: 'Add a history page',
    'sprint ready': 'Sprint ready to merge', 'sprint stopped': 'Sprint stopped', error: 'Stuck' };
  for (const [k, t] of Object.entries(want)) must(!!cardOf(t), 'no card for ' + k + ' ("' + t + '")');
  must(cardOf('rm -rf dist')?.innerText.includes('Risky') && cardOf('sudo make')?.innerText.includes('Risky'), 'rm -rf / sudo not marked Risky');
  // Reconnecting turns the answer buttons off, and a reopened stream alone does not turn them on (T13, T21).
  window.holdState = true; window.stream.onerror(); await wait(100);
  const locked = () => [...page().querySelectorAll('#inbox button')].filter(b => ['allow', 'sprint-allow', 'q-send', 'approve', 'undo', 'start'].includes(b.dataset.act));
  out.locked = locked().length; must(locked().length > 5 && locked().every(b => b.disabled), 'buttons not off while reconnecting');
  must(!document.querySelector('#offline').hidden, 'no reconnecting banner');
  if (window.stream.onopen) window.stream.onopen(); await wait(50); must(locked().every(b => b.disabled), 'buttons came back without a snapshot');
  window.holdState = false; push(); await wait(100); must(locked().every(b => !b.disabled), 'buttons stayed off after a snapshot');
  const sent = () => commands.length;
  // A risky command asks for a second click and posts nothing before it (T12).
  let n = sent(); label(cardOf('rm -rf dist'), 'Allow once').click(); await wait(150);
  must(sent() === n, 'risky command was sent on the first click'); must(/Run this exactly as shown\\?/.test(cardOf('rm -rf dist').innerText), 'no confirm banner');
  // The prompt ends while confirming: nothing is sent, the card says so (T18).
  label(cardOf('sudo make'), 'Allow once').click(); await wait(100); n = sent(); dropAsk('ask-k2'); await wait(150);
  must(sent() === n, 'sent while the prompt was gone'); must(/ended before you confirmed/.test(toast()), 'no ended notice: ' + toast());
  // Yes, run it posts the answer, then the card says Sending… and leaves with "Sent to Kaha".
  n = sent(); label(cardOf('rm -rf dist'), 'Yes, run it').click(); await wait(150);
  const c1 = commands[n]; out.chatAllow = c1?.type; must(sent() === n + 1 && c1.type === 'work.answer' && c1.payload.key === 'kaha:talk' && c1.payload.id === 'ask-k1' && c1.payload.choice === 'allow', 'chat allow: ' + JSON.stringify(commands.slice(n)));
  must(/Sending…/.test(cardOf('rm -rf dist').innerText) && !label(cardOf('rm -rf dist'), 'Yes, run it'), 'card does not show Sending…');
  dropAsk('ask-k1'); await wait(100); must(/Sent to Kaha/.test(toast()), 'no "Sent to Kaha": ' + toast());
  // A plain command goes on one click; "already answered" comes back as Already handled (T19, T11).
  window.failWith = 'This question has expired. Ask again.'; n = sent(); label(cardOf('npm run lint'), 'Allow once').click(); await wait(150);
  must(sent() === n + 1, 'plain command needed more than one click'); must(/Already handled/.test(toast()) && /Already handled/.test(cardOf('npm run lint').innerText), 'no Already handled');
  window.failWith = ''; dropAsk('ask-k3'); await wait(100);
  // Slow reply: Sending…, then Checking status… after 10 s, one command only; the prompt vanishes with no reply (T2, T20, T25).
  window.delay = 1e9; n = sent(); label(cardOf('npm install zod'), 'Allow once').click(); await wait(300);
  const sp = commands[n]; out.sprintAllow = sp?.type; must(sent() === n + 1 && sp.type === 'sprint.answer' && sp.sprintId === 's1' && sp.payload.id === 'ask-s1' && sp.payload.choice === 'allow', 'sprint allow: ' + JSON.stringify(commands.slice(n)));
  must(/Sending…/.test(cardOf('npm install zod').innerText), 'no Sending…'); await wait(10200);
  must(/Checking status…/.test(cardOf('npm install zod').innerText), 'no Checking status…'); must(sent() === n + 1, 'sent twice');
  dropAsk('ask-s1'); await wait(100); must(/no longer pending/.test(toast()) && !/Sent/.test(toast()), 'no "no longer pending": ' + toast());
  window.delay = 0;
  // A typed own answer is posted in the answers map (T14).
  const qi = document.querySelector('[data-qother]'); if (must(!!qi, 'no free-text answer')) { qi.value = 'Kaha first'; qi.dispatchEvent(new Event('input', { bubbles: true })); await wait(50); }
  n = sent(); label(cardOf('Which project first?'), 'Send answers').click(); await wait(150);
  const qa = commands[n]; out.mainAnswer = qa?.type; must(qa && qa.type === 'work.answer' && qa.payload.key === 'main' && qa.payload.answers['Which project first?'] === 'Kaha first', 'main answer: ' + JSON.stringify(commands.slice(n)));
  // The other kinds act as they did on the old Waiting page.
  const expect = (name, sentCmds, check) => { const c = sentCmds && sentCmds[0]; out[name] = c ? c.type : 'none'; must(c && check(c), name + ': sent ' + JSON.stringify(sentCmds)); };
  const click = async (text, lab) => { const b = label(cardOf(text), lab); if (!must(!!b, 'no "' + lab + '" on "' + text + '"')) return null; const k = sent(); b.click(); await wait(150); return commands.slice(k); };
  expect('approve', await click('Add a history page', 'Approve'), c => c.type === 'job.approve' && c.payload.jobId === 'j1');
  expect('start plan', await click('Plan ready', 'Start'), c => c.type === 'talk.send' && c.projectId === 'wifi');
  await nav('#v=waiting'); must(!!page().querySelector('#inbox'), 'back on #v=waiting: no inbox');
  expect('try again', await click('Stuck', 'Try again'), c => c.type === 'talk.send' && c.projectId === 'salon' && c.payload.text === 'Try again.');
  await nav('#v=waiting');
  must(/40 min/.test(cardOf('Sprint ready to merge')?.innerText || ''), 'sprint wait time is not the server time: ' + (cardOf('Sprint ready to merge')?.innerText || '').slice(0, 120));
  must(/25 min/.test(cardOf('Add a history page')?.innerText || ''), 'job wait time is not the server time');
  const open = label(cardOf('Sprint ready to merge'), 'Open sprint');
  if (must(!!open, 'no Open sprint on the ready sprint')) { open.click(); await wait(150); out.openSprint = location.hash; must(/p=wifi/.test(location.hash) && /job=s2/.test(location.hash), 'Open sprint went to ' + location.hash); }
  // Main chat is a read-only drawer from the top bar, on every page; #v=main opens the Overview with it (T9, T10, T23, T24).
  const drawer = () => document.querySelector('.mdrawer');
  await nav('#v=board&p=wifi'); const before = page().querySelector('.boardpane')?.innerText;
  must(!!before, 'no project board to open the drawer on');
  document.querySelector('[data-act="main-toggle"]').click(); await wait(150);
  must(!!drawer(), 'top-bar button did not open Main chat'); must(drawer() && /Read only/.test(drawer().innerText), 'drawer is not marked read only');
  must(page().querySelector('.boardpane')?.innerText === before, 'board changed when the drawer opened');
  must(drawer() && /Answer it in Needs you/.test(drawer().innerText) && !drawer().querySelector('[data-act="q-send"]'), 'Main question is not sent to the inbox');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(150);
  must(!drawer(), 'Esc did not close Main chat'); must(page().querySelector('.boardpane')?.innerText === before, 'board changed when the drawer closed');
  await nav('#v=main'); must(/Overview/.test(page().querySelector('h1')?.innerText || '') && !!drawer(), '#v=main is not the Overview with the drawer');
  must(!document.querySelector('#rail')?.innerText.includes('Main chat'), 'Main chat is still a rail item');
  document.querySelector('[data-act="main-inbox"]')?.click(); await wait(150); must(!drawer() && !!page().querySelector('#inbox'), 'Go to it did not close the drawer and show the inbox');
  await nav(location.pathname);
  // Project cards: a waiting chat and a running sprint show on separate lines (T6, T15).
  nav(location.pathname); await wait(100);
  const kc = [...document.querySelectorAll('.pcard')].find(c => c.innerText.includes('Kaha'));
  if (must(!!kc, 'no Kaha project card')) { const lines = [...kc.querySelectorAll('.pline')].map(l => l.innerText); out.kahaLines = lines;
    must(lines.some(l => /Chat: .*(needs your OK|working)/.test(l)) && lines.some(l => /task 2 of 2/.test(l)), 'Kaha lines: ' + JSON.stringify(lines));
    must(kc.querySelectorAll('.pline .dot.busy').length === 2, 'Kaha dots'); }
  // Running now: two live chats have two Stop buttons with their own keys; a background task has Open only (T7, T22, S17).
  const rr = t => [...document.querySelectorAll('#running .runrow')].find(r => r.innerText.includes(t));
  const stops = [...document.querySelectorAll('#running button')].filter(b => b.innerText.trim() === 'Stop'); out.stops = stops.length; must(stops.length === 2, 'expected 2 Stop buttons, got ' + stops.length);
  must(!!rr('Main chat') && !!rr('Kaha · Chat'), 'Running now misses a live chat'); must(!!label(rr('Price tiers'), 'Pause'), 'no Pause on the running sprint');
  const bg = rr('Background'); if (must(!!bg, 'no background row')) { const names = [...bg.querySelectorAll('button')].map(b => b.innerText.trim()); out.bgButtons = names; must(names.length === 1 && names[0] === 'Open', 'background row buttons: ' + names); }
  n = sent(); label(rr('Kaha · Chat'), 'Stop').click(); await wait(150); must(sent() === n + 1 && commands[n].type === 'talk.stop' && commands[n].projectId === 'kaha', 'Kaha Stop: ' + JSON.stringify(commands.slice(n)));
  n = sent(); label(rr('Main chat'), 'Stop').click(); await wait(150); must(sent() === n + 1 && commands[n].type === 'main.stop', 'Main Stop: ' + JSON.stringify(commands.slice(n)));
  n = sent(); label(rr('Price tiers'), 'Pause').click(); await wait(150); must(sent() === n + 1 && commands[n].type === 'sprint.pause' && commands[n].sprintId === 's1', 'Pause: ' + JSON.stringify(commands.slice(n)));
  window.holdState = true; window.stream.onerror(); await wait(100); must([...document.querySelectorAll('#running button')].filter(b => ['Stop', 'Pause'].includes(b.innerText.trim())).every(b => b.disabled), 'Stop/Pause not off while reconnecting');
  window.holdState = false; push(); await wait(100);
  // Arrange: move a project up or down, drag it, hide and show it; hidden projects keep their waiting items (D15).
  await nav(location.pathname); window.holdState = false;
  document.querySelector('#main [data-act="arrange"]').click(); await wait(100);
  const downBtn = [...document.querySelectorAll('.pcard')].find(c => c.innerText.includes('Kaha'))?.querySelector('[data-act="proj-move"][data-dir="down"]');
  n = sent(); downBtn.click(); await wait(150);
  must(sent() === n + 1 && commands[n].type === 'project.order' && commands[n].payload.ids.join() === ['wifi', 'kaha', 'salon'].join(), 'move down: ' + JSON.stringify(commands.slice(n)));
  const [dA, dB] = [...document.querySelectorAll('.pcard[draggable="true"]')]; n = sent();
  const dt = new DataTransfer(); dA.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt })); dB.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })); dB.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); await wait(150);
  must(sent() === n + 1 && commands[n].type === 'project.order' && commands[n].payload.ids.join() === ['wifi', 'kaha', 'salon'].join(), 'drag: ' + JSON.stringify(commands.slice(n)));
  n = sent(); [...document.querySelectorAll('.pcard')].find(c => c.innerText.includes('Wifi'))?.querySelector('[data-act="proj-hide"]').click(); await wait(150);
  must(sent() === n + 1 && commands[n].type === 'project.hide' && commands[n].projectId === 'wifi' && commands[n].payload.hidden === true, 'hide: ' + JSON.stringify(commands.slice(n)));
  STATE.projects.find(x => x.id === 'wifi').hidden = true; push(); await wait(150);
  must(![...document.querySelectorAll('.pcard')].some(c => c.innerText.includes('Wifi ops')), 'hidden project still has a card');
  must(![...document.querySelectorAll('#rail .prail')].some(r => r.innerText.includes('Wifi ops') && !r.closest('details')), 'hidden project still in the sidebar');
  must(!!cardOf('Plan ready'), 'hidden project lost its Needs you item');
  must(/Hidden \\(1\\)/.test(page().innerText.replace(/\\s+/g, ' ')) || page().innerText.includes('Hidden (1)'), 'no Hidden (1) fold');
  document.querySelector('#main details.idlebox').open = true; n = sent(); label(document.querySelector('#main details.idlebox'), 'Show').click(); await wait(150);
  must(sent() === n + 1 && commands[n].type === 'project.hide' && commands[n].payload.hidden === false, 'show: ' + JSON.stringify(commands.slice(n)));
  STATE.projects.find(x => x.id === 'wifi').hidden = false; document.querySelector('#main [data-act="arrange"]').click(); push(); await wait(100);
  // Twelve idle projects fold under Idle (12) once there are more than 8 (T8).
  for (let i = 0; i < 12; i++) STATE.projects.push({ ...STATE.projects[0], id: 'idle' + i, name: 'Idle ' + i, sprints: [], jobs: [], talk: { messages: [], contextTokens: 0, past: [] } });
  push(); await wait(150); out.idle = document.querySelector('.idlebox summary')?.innerText; must((out.idle || '').includes('Idle (12)'), 'no Idle (12): ' + out.idle);
  out.errs = errs;
  return out;
}`;

const { spawn } = require('child_process');
const p = spawn('npx', ['-y', '@playwright/mcp@0.0.85', '--headless', '--isolated', '--allow-unrestricted-file-access', '--output-dir', dir]);
let buf = '', id = 0; const waits = {};
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); if (waits[m.id]) waits[m.id](m); } catch {} } });
const call = (method, params) => new Promise(r => { const i = ++id; waits[i] = r; p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const tool = async (name, args) => { const r = await call('tools/call', { name, arguments: args }); return (r.result?.content ?? []).map(c => c.text).join('\n') || JSON.stringify(r.error); };
(async () => {
  await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'drive', version: '1' } });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await tool('browser_navigate', { url: 'file://' + harness });
  // --shots <dir>: also save the Overview on desktop and phone before the clicks run.
  const shots = process.argv.indexOf('--shots') > 0 ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : '';
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await tool('browser_evaluate', { function: "() => { history.replaceState(null, '', location.pathname); dispatchEvent(new PopStateEvent('popstate')); }" }); for (const [n, w, h] of [['desktop', 1280, 900], ['phone', 390, 844]]) { await tool('browser_resize', { width: w, height: h }); await tool('browser_take_screenshot', { filename: path.join(shots, `overview-${n}.png`) }); } await tool('browser_evaluate', { function: "() => document.querySelector('[data-act=main-toggle]').click()" }); for (const [n, w, h] of [['desktop', 1280, 900], ['phone', 390, 844]]) { await tool('browser_resize', { width: w, height: h }); await tool('browser_take_screenshot', { filename: path.join(shots, `main-drawer-${n}.png`) }); } await tool('browser_evaluate', { function: "() => document.querySelector('[data-act=main-close]').click()" }); await tool('browser_resize', { width: 1280, height: 900 }); }
  const res = await tool('browser_evaluate', { function: EXERCISE });
  const m = /### Result\n([\s\S]*?)\n###/.exec(res + '\n###');
  const json = m ? JSON.parse(m[1]) : { errs: ['no result: ' + res.slice(0, 400), 'page errors: ' + (await tool('browser_evaluate', { function: '() => JSON.stringify(window.errs)' })).slice(0, 600)] };
  console.log(JSON.stringify(json, null, 2));
  p.kill(); process.exit(json.errs.length ? 1 : 0);
})();
setTimeout(() => { console.log('timeout'); p.kill(); process.exit(1); }, 120000);
