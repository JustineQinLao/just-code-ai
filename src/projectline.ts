import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type { Ask, Answer, TurnEnd } from './session';

// The project session: one Claude for the project's chats, plans and folder tasks, so the project is read once and
// the prompt cache is reused. It takes one message at a time; a message sent while another is being answered waits
// its turn. Each turn goes back to whoever sent the message (a task card, a chat, the planner).

export type Owner = { kind: 'task'; id: string } | { kind: 'chat'; id: string } | { kind: 'plan' };

// What the line needs from a Session (a real one, or a stand-in in tests).
export interface LineSession {
  open: boolean;
  context: number;
  start(first?: string): Promise<void>;
  send(text: string): boolean;
  on(ev: string, fn: (...a: any[]) => void): unknown;
  answer(a: Answer): boolean;
  interrupt(): Promise<void>;
  kill(): void;
}

export interface Saved { sessionId: string; startedAt: number; lastTurnAt?: number; pastSessions?: string[]; seen?: number; context?: number }

// A message, or one built when it is delivered: fresh = the session starts from the cheat sheet (no memory of it).
export type Text = string | ((at: { fresh: boolean; sessionId: string }) => string);

export interface LineDeps {
  make(sessionId: string, resume: boolean): Promise<LineSession>;
  exists(sessionId: string): boolean;     // its transcript is on disk (it can be resumed)
  seed(): string;                         // the cheat sheet a fresh session starts from
  saved(): Saved | undefined;
  save(p: Saved): void;
  rolloverTokens(): number;
  ttlMs(): number;                        // how long the prompt cache lives (1 h on a subscription, 5 min on an API key)
  now(): number;
}

// A fresh session costs one cache write of the cheat sheet; a resumed one past its cache lifetime or this big costs more.
export function needsRollover(context: number, lastTurnAt: number | undefined, now: number, rolloverTokens: number, ttlMs: number) {
  if (lastTurnAt === undefined) return true;
  return context > rolloverTokens || now - lastTurnAt > ttlMs;
}

const same = (a: Owner, b: Owner) => a.kind === b.kind && (a.kind === 'plan' || (b.kind !== 'plan' && a.id === b.id));

export class ProjectLine {
  private s?: LineSession;
  private cur?: Owner;
  private wait: { owner: Owner; text: Text }[] = [];
  private starting = false;
  private ev = new EventEmitter();
  private lastContext = 0;
  private closed = false;   // the project closed (window, dispose): nothing new starts

  constructor(private d: LineDeps) {}

  on(ev: 'turn', fn: (o: Owner, t: TurnEnd) => void): this;
  on(ev: 'ask', fn: (o: Owner, a: Ask) => void): this;
  on(ev: 'exit', fn: (o: Owner | undefined, error?: string) => void): this;
  on(ev: 'change', fn: () => void): this;
  on(ev: 'session', fn: (s: LineSession) => void): this;
  on(ev: 'deliver', fn: (o: Owner, s: LineSession) => void): this;
  on(ev: string, fn: (...a: any[]) => void) { this.ev.on(ev, fn); return this; }

  get owner() { return this.cur; }
  get queued() { return this.wait.map(w => w.owner); }
  get session() { return this.s?.open ? this.s : undefined; }
  get busy() { return !!this.cur || this.starting; }

  // Runs the message now when nothing else is being answered, else it waits in line (first come, first served).
  send(owner: Owner, text: Text) {
    if (this.closed) { setImmediate(() => this.ev.emit('exit', owner, 'The project session is closed.')); return; }
    if (this.busy) { this.wait.push({ owner, text }); this.ev.emit('change'); return; }
    void this.deliver(owner, text);
  }

  // Takes a waiting message out of the line (its task was stopped or deleted).
  drop(owner: Owner) {
    const before = this.wait.length;
    this.wait = this.wait.filter(w => !same(w.owner, owner));
    if (before !== this.wait.length) this.ev.emit('change');
  }

  answer(a: Answer) { return this.s?.answer(a) ?? false; }
  async interrupt() { await this.s?.interrupt(); }
  // Ends the project session. Whoever it was answering, and every message still waiting, is told (never dropped).
  kill(why = 'The project session was closed.') {
    const told = [...(this.cur ? [this.cur] : []), ...this.wait.map(w => w.owner)];
    this.wait = []; this.cur = undefined;
    const s = this.s; this.s = undefined; s?.kill();
    for (const o of told) this.ev.emit('exit', o, why);
    this.ev.emit('change');
  }

  // For good (the window closes): everyone waiting is told, and later messages are refused.
  close() { this.kill('The project closed.'); this.closed = true; }

  // The next message starts a new session (its id is retired): after a hand-off another process owns the old one.
  retire() {
    const p = this.d.saved();
    if (p) this.d.save({ ...p, lastTurnAt: 0 });
    const s = this.s; this.s = undefined; s?.kill();
  }

  // Is this owner's message being answered or waiting?
  has(owner: Owner) { return (!!this.cur && same(this.cur, owner)) || this.wait.some(w => same(w.owner, owner)); }

  private async deliver(owner: Owner, text: Text) {
    this.cur = owner;
    this.ev.emit('change');
    try {
      const sid = this.d.saved()?.sessionId;
      // Grown too big (or idle past the cache lifetime): this message starts a fresh session from the cheat sheet.
      if (this.s?.open && needsRollover(this.s.context, this.d.saved()?.lastTurnAt, this.d.now(), this.d.rolloverTokens(), this.d.ttlMs())) {
        const old = this.s; this.s = undefined; old.kill();
        const p = this.d.saved();
        if (p) this.d.save({ ...p, lastTurnAt: 0 });
      }
      if (this.s?.open && sid) {
        this.ev.emit('deliver', owner, this.s);
        if (!this.s.send(typeof text === 'string' ? text : text({ fresh: false, sessionId: sid }))) throw new Error('The project session did not take the message.');
        return;
      }
      this.starting = true;
      const prev = this.d.saved(), now = this.d.now();
      const warm = !!prev && this.d.exists(prev.sessionId) && !needsRollover(Math.max(this.lastContext, prev.context ?? 0), prev.lastTurnAt, now, this.d.rolloverTokens(), this.d.ttlMs());
      const id = warm ? prev!.sessionId : randomUUID();
      if (!warm) {
        this.lastContext = 0;
        this.d.save({ sessionId: id, startedAt: now, pastSessions: prev ? [...(prev.pastSessions ?? []), prev.sessionId] : undefined });
      }
      const s = await this.d.make(id, warm);
      this.s = s;
      s.on('turn', (t: TurnEnd) => this.turned(s, t));
      s.on('ask', (a: Ask) => { if (this.cur) this.ev.emit('ask', this.cur, a); });
      s.on('change', () => this.ev.emit('change'));
      s.on('exit', (error?: string) => this.exited(s, error));
      this.ev.emit('session', s);
      this.starting = false;
      this.ev.emit('deliver', owner, s);
      const body = typeof text === 'string' ? text : text({ fresh: !warm, sessionId: id });
      await s.start(warm ? body : `${this.d.seed()}\n\n${body}`);
    } catch (e: any) {
      this.starting = false;
      const o = this.cur;
      this.cur = undefined;
      this.ev.emit('exit', o, String(e?.message ?? e));
      this.next();
    }
  }

  private turned(s: LineSession, t: TurnEnd) {
    if (s !== this.s) return;
    this.lastContext = s.context;
    const p = this.d.saved();
    if (p) this.d.save({ ...p, lastTurnAt: this.d.now(), context: s.context });
    const o = this.cur;
    this.cur = undefined;
    if (o) this.ev.emit('turn', o, t);
    this.next();
  }

  private exited(s: LineSession, error?: string) {
    if (s !== this.s) return;
    this.s = undefined;
    const o = this.cur;
    this.cur = undefined;
    this.ev.emit('exit', o, error);
    this.next();
  }

  private next() {
    this.ev.emit('change');
    const w = this.wait.shift();
    if (w) void this.deliver(w.owner, w.text);
  }
}
