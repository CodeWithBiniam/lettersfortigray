// Counts letters for lettersfortigray.ca. It stores daily totals only: no names, emails,
// postal codes, IP addresses or times of day.
import { DurableObject } from 'cloudflare:workers';

const SHOW_TOTAL_FROM = 100;            // the public total stays hidden below this
const EVENTS = ['open', 'sent', 'post'], LEVELS = ['federal', 'provincial', 'municipal', 'government', 'media', 'social', 'other'], LANGS = ['en', 'fr', 'ti', 'am', 'om'];
const PROV = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT', ''];
const COLS = ['day', 'event', 'level', 'province', 'riding', 'letter', 'lang', 'n'];

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.recent = new Map();            // rate limit, in memory only
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS daily(day TEXT, event TEXT, level TEXT, province TEXT, riding TEXT, letter TEXT, lang TEXT, n INTEGER,
      PRIMARY KEY(day,event,level,province,riding,letter,lang)) WITHOUT ROWID`);
  }
  allow(who, max) {
    const now = Date.now();
    if (this.recent.size > 5000) this.recent.clear();
    const hits = (this.recent.get(who) || []).filter(t => now - t < 600000);
    if (hits.length >= max) return false;
    hits.push(now); this.recent.set(who, hits); return true;
  }
  add(who, r) {
    if (!this.allow('c' + who, 300)   /* generous, so a whole hall can share one Wi-Fi */) return false;
    this.sql.exec(`INSERT INTO daily VALUES(?,?,?,?,?,?,?,1) ON CONFLICT DO UPDATE SET n=n+1`, r.day, r.event, r.level, r.province, r.riding, r.letter, r.lang);
    return true;
  }
  tryLogin(who) { return this.allow('p' + who, 20); }
  total() { return this.sql.exec(`SELECT COALESCE(SUM(n),0) t FROM daily WHERE event='open'`).one().t; }
  rows() { return this.sql.exec(`SELECT ${COLS} FROM daily ORDER BY ${COLS}`).toArray(); }
}

const json = (d, status = 200) => Response.json(d, { status, headers: { 'cache-control': 'no-store' } });
const same = async (a, b) => {
  const h = s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const [x, y] = (await Promise.all([h(a), h(b)])).map(v => new Uint8Array(v));
  let d = 0; for (let i = 0; i < 32; i++) d |= x[i] ^ y[i];
  return d === 0;
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url), db = env.COUNTER.get(env.COUNTER.idFromName('main')), who = req.headers.get('cf-connecting-ip') || 'local';

    if (url.pathname === '/api/count' && req.method === 'POST') {
      if (![`https://${url.host}`, `http://${url.host}`].includes(req.headers.get('origin'))) return json({ ok: false }, 403);
      const text = await req.text(); if (text.length > 600) return json({ ok: false }, 413);
      let b; try { b = JSON.parse(text) } catch { return json({ ok: false }, 400) }
      const riding = String(b?.riding ?? '').trim(), letter = String(b?.letter ?? '');
      if (!EVENTS.includes(b?.event) || !LEVELS.includes(b.level) || !LANGS.includes(b.lang) || !PROV.includes(b.province) ||
        !/^(fed|pro|mun|gov|med|x)-[1-9]$/.test(letter) || riding.length > 80 || !/^[\p{L}\p{M}\p{N} .,'’&()\/—–-]*$/u.test(riding)) return json({ ok: false }, 400);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const ok = await db.add(who, { day, event: b.event, level: b.level, province: b.province, riding, letter, lang: b.lang });
      return json({ ok }, ok ? 200 : 429);
    }

    if (url.pathname === '/api/total') { const n = await db.total(); return json({ n: n >= SHOW_TOTAL_FROM ? n : null }) }

    if (url.pathname === '/api/stats') {
      if (!env.STATS_KEY) return json({ error: 'setup' }, 503);
      if (!await db.tryLogin(who)) return json({ error: 'wait' }, 429);
      if (!await same(req.headers.get('x-key') || '', encodeURIComponent(env.STATS_KEY))) return json({ error: 'key' }, 401);
      return json({ rows: await db.rows() });
    }
    return new Response('Not found', { status: 404 });
  }
};
