// The Overview inbox: how risky a command looks, how items are ordered, how long they have waited. Shared by the
// control page (window.JCInbox) and the tests (require). A security aid only: it never says a command is safe.
(function (root) {
  const RISKY = [
    /(^|[\s;&|(])rm\s+(-\w*[rR]\w*|--recursive)\b/, /(^|[\s;&|(])sudo\b/,
    /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/,
    /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|--force-with-lease)/,
    /\b(drop|truncate)\s+(table|database|schema)\b/i, /\btruncate\b/i,
    /\bchmod\s+-\w*R/, /\bmkfs\b/, /(^|[\s;&|(])dd\s/,
  ];
  const UNCLEAR = [
    /(^|[\s;&|(])eval\b/, /\$\(/, /`/, /\bbase64\b/, /\b(ba|z)?sh\s+-c\b/,
    /(^|[\s;&|(])\.{1,2}\/\S+\.(sh|bash)\b/, /(^|[\s;&|(])(ba|z)?sh\s+\S+\.(sh|bash)\b/,
  ];
  const risk = cmd => {
    const c = String(cmd || '');
    if (!c.trim()) return '';
    if (RISKY.some(r => r.test(c))) return 'risky';
    if (UNCLEAR.some(r => r.test(c))) return 'unclear';
    return '';
  };
  // 0 Claude is waiting, 1 a decision, 2 a problem.
  const group = it => {
    const k = it?.kind;
    if (k === 'ask' || k === 'sprint-ask' || k === 'question') return 0;
    if (k === 'error' || (k === 'sprint' && it.stopped)) return 2;
    return 1;
  };
  const sort = items => items.map((it, i) => ({ it, i }))
    .sort((a, b) => group(a.it) - group(b.it) || (a.it.at && b.it.at ? a.it.at - b.it.at : a.it.at ? -1 : b.it.at ? 1 : 0) || a.i - b.i)
    .map(x => x.it);
  const age = (at, now = Date.now()) => {
    if (!at) return '';
    const s = Math.max(0, Math.round((now - at) / 1000));
    return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
  };
  const api = { risk, group, sort, age };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.JCInbox = api;
})(typeof window !== 'undefined' ? window : this);
