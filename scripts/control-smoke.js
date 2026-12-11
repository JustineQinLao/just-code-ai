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
// Every kind waiting() makes: chat ask, Main chat question, sprint ask, plan block, job ready, sprint ready, sprint stopped, chat error.
const STATE = {
  revision: 1, sequence: 1, events: [], prompts: [], models: { plan: 'opus', build: 'sonnet', review: 'sonnet' }, modelList: [],
  main: { messages: [{ role: 'user', text: 'What is left?' }] },
  projects: [
    project('kaha', 'Kaha', { sprints: [sprint('s1', 'Price tiers', 'running')] }),
    project('wifi', 'Wifi ops', { jobs: [{ id: 'j1', request: 'Add a history page', state: 'ready', checks: [{ ok: true }] }], sprints: [sprint('s2', 'Branch posters', 'ready')],
      talk: talk([{ role: 'user', text: 'Plan the export' }, { role: 'assistant', text: 'Here is the plan.\n```justcode-plan\n["Read the data","Write the export"]\n```' }]) }),
    project('salon', 'Salon', { sprints: [sprint('s3', 'Deposit fix', 'blocked', { error: 'Tests still fail after 3 tries.' })],
      talk: talk([{ role: 'user', text: 'Fix the deposit' }, { role: 'error', text: 'Claude stopped: the tests keep failing.' }]) }),
  ],
  live: [{ id: 's1:build', steps: [], asks: [{ id: 'ask-s1', kind: 'permission', detail: 'npm install zod', at: now - 4 * min }], context: 0, background: [] }],
  work: {
    live: [
      { id: 'kaha:talk', steps: [], asks: [{ id: 'ask-k1', kind: 'permission', detail: 'rm -rf dist && npm run build', at: now - 14 * min }], agents: [] },
      { id: 'main', steps: [], asks: [{ id: 'ask-m1', kind: 'question', at: now - 3 * min, questions: [{ question: 'Which project first?', header: 'Pick', multiSelect: false, options: [{ label: 'Salon' }, { label: 'Kaha' }] }] }], agents: [] },
    ],
    apps: {}, appChecks: {}, background: [],
  },
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-control-smoke-'));
const harness = path.join(dir, 'control.html');
fs.writeFileSync(harness, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="file://${media}/control.css"></head>
<body><header id="top"></header><div id="shell"><nav id="rail"></nav><main id="main"></main><div id="splitter" hidden></div><aside id="split" hidden></aside></div><dialog id="dialog"></dialog><dialog id="ask"></dialog><div id="toast" role="status"></div>
<script>
window.errs = []; window.commands = []; window.STATE = ${JSON.stringify(STATE)};
addEventListener('error', e => errs.push(String(e.message) + ' @' + e.filename + ':' + e.lineno));
addEventListener('unhandledrejection', e => errs.push('rejection: ' + (e.reason && e.reason.message || e.reason)));
const json = v => Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve(v) });
window.fetch = (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : undefined;
  if (url === '/api/state') return json(STATE);
  if (url === '/api/health') return json({ ok: true, phone: false });
  if (url === '/api/command') { commands.push(body); return json({ ok: true }); }
  return json({});
};
window.EventSource = class { constructor(u) { this.url = u; window.stream = this; } close() {} };
history.replaceState(null, '', location.pathname + '#v=waiting');
</script>
<script src="file://${media}/control.js"></script></body></html>`);

const EXERCISE = `async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const out = {}; await wait(400);
  const page = () => document.querySelector('#main');
  const cardOf = text => [...page().querySelectorAll('.card')].find(c => c.innerText.includes(text));
  // One card per item kind on the Waiting page (pins today's coverage before the Overview replaces it).
  const want = { 'chat ask': 'rm -rf dist', 'main question': 'Which project first?', 'sprint ask': 'npm install zod', plan: 'Plan ready', job: 'Add a history page',
    'sprint ready': 'Sprint ready to merge', 'sprint stopped': 'Sprint stopped', error: 'Stuck' };
  out.cards = page().querySelectorAll('.card').length;
  for (const [k, t] of Object.entries(want)) if (!cardOf(t)) errs.push('waiting page: no card for ' + k + ' ("' + t + '")');
  // Each action sends the command it sends today.
  const click = async (text, label) => {
    const c = cardOf(text), b = c && [...c.querySelectorAll('button')].find(x => x.innerText.trim() === label);
    if (!b) { errs.push('no "' + label + '" on the card "' + text + '"'); return null; }
    const n = commands.length; b.click(); await wait(150);
    return commands.slice(n);
  };
  const expect = (name, sent, check) => { const c = sent && sent[0]; out[name] = c ? c.type : 'none'; if (!c || !check(c)) errs.push(name + ': sent ' + JSON.stringify(sent)); };
  expect('chat allow', await click('rm -rf dist', 'Allow once'), c => c.type === 'work.answer' && c.payload.key === 'kaha:talk' && c.payload.id === 'ask-k1' && c.payload.choice === 'allow');
  expect('sprint allow', await click('npm install zod', 'Allow once'), c => c.type === 'sprint.answer' && c.sprintId === 's1' && c.payload.id === 'ask-s1' && c.payload.choice === 'allow');
  const q = cardOf('Which project first?'), opt = q && [...q.querySelectorAll('.qopt')].find(b => b.innerText.includes('Salon'));
  if (opt) { opt.click(); await wait(100); }
  expect('main answer', await click('Which project first?', 'Send answers'), c => c.type === 'work.answer' && c.payload.key === 'main' && c.payload.answers && c.payload.answers['Which project first?'] === 'Salon');
  expect('approve', await click('Add a history page', 'Approve'), c => c.type === 'job.approve' && c.payload.jobId === 'j1');
  expect('start plan', await click('Plan ready', 'Start'), c => c.type === 'talk.send' && c.projectId === 'wifi');
  history.replaceState(null, '', '#v=waiting'); dispatchEvent(new PopStateEvent('popstate')); await wait(100);
  expect('try again', await click('Stuck', 'Try again'), c => c.type === 'talk.send' && c.projectId === 'salon' && c.payload.text === 'Try again.');
  history.replaceState(null, '', '#v=waiting'); dispatchEvent(new PopStateEvent('popstate')); await wait(100);
  const sr = cardOf('Sprint ready to merge'), open = sr && [...sr.querySelectorAll('button')].find(b => b.innerText.trim() === 'Open sprint');
  if (open) { open.click(); await wait(150); out.openSprint = location.hash; if (!/p=wifi/.test(location.hash) || !/job=s2/.test(location.hash)) errs.push('Open sprint went to ' + location.hash); } else errs.push('no Open sprint on the ready sprint');
  // A live update redraws without errors.
  window.stream.onmessage({ data: JSON.stringify(window.STATE) }); await wait(100);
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
  const res = await tool('browser_evaluate', { function: EXERCISE });
  const m = /### Result\n([\s\S]*?)\n###/.exec(res + '\n###');
  const json = m ? JSON.parse(m[1]) : { errs: ['no result: ' + res.slice(0, 400)] };
  console.log(JSON.stringify(json, null, 2));
  p.kill(); process.exit(json.errs.length ? 1 : 0);
})();
setTimeout(() => { console.log('timeout'); p.kill(); process.exit(1); }, 120000);
