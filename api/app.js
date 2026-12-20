// LINKO public API — anonymous random chat only.
// Single serverless function backed by Turso (libSQL).
// Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN (set in Vercel, never in code).
// Local dev fallback: a local SQLite file when the env vars are absent.
// Identity is a device token; only its SHA-256 hash is used server-side.
// No profiles are stored: a session row holds country / wanted country /
// interest only, and chat messages are deleted when the chat ends.
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

let db = null;
let schemaReady = null;

function getDb() {
  if (!db) {
    const url = process.env.TURSO_DATABASE_URL;
    db = url
      ? createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN })
      : createClient({ url: 'file:/tmp/linko-local.db' });
  }
  return db;
}

async function init() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const c = getDb();
      // LINKO is random-chat only now: drop the old profile-era tables.
      for (const table of ['messages', 'matches', 'swipes', 'profiles']) {
        await c.execute(`DROP TABLE IF EXISTS ${table}`);
      }
      const stmts = [
        `CREATE TABLE IF NOT EXISTS blocks (
          blocker TEXT NOT NULL, blocked TEXT NOT NULL, PRIMARY KEY (blocker, blocked))`,
        `CREATE TABLE IF NOT EXISTS reports (
          id TEXT PRIMARY KEY, reporter TEXT NOT NULL, reported TEXT NOT NULL,
          reason TEXT DEFAULT '', context TEXT DEFAULT '', created INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS random_sessions (
          id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT, status TEXT NOT NULL,
          a_country TEXT DEFAULT '', b_country TEXT DEFAULT '',
          want_country TEXT DEFAULT 'ANY', interest TEXT DEFAULT '',
          icebreaker INTEGER DEFAULT 0, game TEXT DEFAULT '',
          created INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS random_messages (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, from_id TEXT NOT NULL,
          body TEXT NOT NULL, created INTEGER NOT NULL)`,
      ];
      for (const sql of stmts) await c.execute(sql);
      // Migrate a pre-existing random_sessions table from the profile era.
      const cols = await c.execute('PRAGMA table_info(random_sessions)');
      const names = cols.rows.map((r) => r.name);
      if (!names.includes('a_country')) {
        await c.execute("ALTER TABLE random_sessions ADD COLUMN a_country TEXT DEFAULT ''");
      }
      if (!names.includes('b_country')) {
        await c.execute("ALTER TABLE random_sessions ADD COLUMN b_country TEXT DEFAULT ''");
      }
      // Old waiting rows have no country; they can never pair now.
      await c.execute("DELETE FROM random_sessions WHERE status='waiting' AND (a_country='' OR a_country IS NULL)");
    })();
  }
  return schemaReady;
}

const uid = () => crypto.randomUUID();
const now = () => Date.now();
const clean = (s, max) => String(s == null ? '' : s).trim().slice(0, max);
const parseJson = (s, dflt) => { try { return JSON.parse(s); } catch { return dflt; } };

// Anonymous identity: hash of the device token (token itself never stored).
function myId(body) {
  const token = clean(body && body.token, 200);
  if (token.length < 16) throw new Error('bad token');
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
}

function validCountry(code, allowAny) {
  const c = clean(code, 3).toUpperCase();
  if (allowAny && (c === 'ANY' || c === '')) return 'ANY';
  return /^[A-Z]{2}$/.test(c) ? c : '';
}

// Mask hidden picks in games until both sides have answered.
function maskGame(game, me) {
  if (!game || !game.type) return null;
  const g = JSON.parse(JSON.stringify(game));
  if (g.type === 'rps' || g.type === 'wyr') {
    const keys = Object.keys(g.picks || {});
    if (keys.length < 2) {
      for (const k of keys) if (k !== me) g.picks[k] = 'hidden';
    }
  }
  return g;
}

const ICEBREAKERS = 12; // client holds the texts in EN/AR
const TOD_PROMPTS = 16;

async function gameAction(c, row, me, otherId, payload) {
  const kind = payload.kind;
  let g = parseJson(row.game, null);
  if (kind === 'start') {
    const type = payload.type;
    if (!['rps', 'ttt', 'wyr', 'tod'].includes(type)) throw new Error('bad game');
    g = { type, picks: {}, scores: g && g.scores ? g.scores : {}, round: 1 };
    if (type === 'ttt') { g.board = Array(9).fill(''); g.turn = me; g.marks = { [me]: 'X', [otherId]: 'O' }; g.winner = ''; }
    if (type === 'wyr') g.question = Math.floor(Math.random() * 12);
    if (type === 'tod') { g.prompt = Math.floor(Math.random() * TOD_PROMPTS); g.turn = otherId; }
  } else if (!g) {
    throw new Error('no game');
  } else if (g.type === 'rps' && kind === 'pick') {
    const choice = payload.choice;
    if (!['rock', 'paper', 'scissors'].includes(choice)) throw new Error('bad choice');
    if (Object.keys(g.picks).length >= 2) { g.picks = {}; g.round = (g.round || 1) + 1; }
    g.picks[me] = choice;
    const ids = Object.keys(g.picks);
    if (ids.length === 2) {
      const [x, y] = ids;
      const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
      g.result = g.picks[x] === g.picks[y] ? 'draw' : (beats[g.picks[x]] === g.picks[y] ? x : y);
      if (g.result !== 'draw') g.scores[g.result] = (g.scores[g.result] || 0) + 1;
    } else g.result = '';
  } else if (g.type === 'ttt' && kind === 'move') {
    const cell = Number(payload.cell);
    if (g.winner || g.turn !== me || !(cell >= 0 && cell <= 8) || g.board[cell]) throw new Error('bad move');
    g.board[cell] = g.marks[me];
    const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
    for (const [a, b, d] of lines) {
      if (g.board[a] && g.board[a] === g.board[b] && g.board[a] === g.board[d]) g.winner = me;
    }
    if (!g.winner && g.board.every(Boolean)) g.winner = 'draw';
    if (g.winner && g.winner !== 'draw') g.scores[me] = (g.scores[me] || 0) + 1;
    g.turn = otherId;
  } else if (g.type === 'wyr' && kind === 'pick') {
    if (!['a', 'b'].includes(payload.choice)) throw new Error('bad choice');
    if (Object.keys(g.picks).length >= 2) { g.picks = {}; g.question = Math.floor(Math.random() * 12); g.round = (g.round || 1) + 1; }
    g.picks[me] = payload.choice;
  } else if (g.type === 'tod' && kind === 'next') {
    g.prompt = Math.floor(Math.random() * TOD_PROMPTS);
    g.turn = g.turn === me ? otherId : me;
    g.round = (g.round || 1) + 1;
  } else {
    throw new Error('bad game action');
  }
  await c.execute({ sql: 'UPDATE random_sessions SET game = ? WHERE id = ?', args: [JSON.stringify(g), row.id] });
  return maskGame(g, me);
}

async function blockedPair(c, x, y) {
  const r = await c.execute({
    sql: 'SELECT 1 FROM blocks WHERE (blocker=? AND blocked=?) OR (blocker=? AND blocked=?)',
    args: [x, y, y, x],
  });
  return r.rows.length > 0;
}

async function getSession(c, me, sessionId, allowEnded) {
  const r = await c.execute({ sql: 'SELECT * FROM random_sessions WHERE id=?', args: [clean(sessionId, 60)] });
  const s = r.rows[0];
  if (!s || (s.a !== me && s.b !== me)) return null;
  if (!allowEnded && s.status === 'ended') return null;
  return s;
}

const actions = {
  async randomJoin(c, body) {
    const me = myId(body);
    if (body.adult !== true) throw new Error('18+ only');
    const country = validCountry(body.country, false);
    const want = validCountry(body.wantCountry, true);
    if (!country || !want) throw new Error('bad country');
    const interest = clean(body.interest, 30);
    // Drop my stale waiting rows and expire old waiters (2 minutes).
    await c.execute({ sql: "DELETE FROM random_sessions WHERE a=? AND status='waiting'", args: [me] });
    await c.execute({ sql: "DELETE FROM random_sessions WHERE status='waiting' AND last_seen < ?", args: [now() - 120000] });
    const waiting = await c.execute({
      sql: "SELECT * FROM random_sessions WHERE status='waiting' AND a<>? AND a_country<>'' ORDER BY created ASC LIMIT 40",
      args: [me],
    });
    for (const s of waiting.rows) {
      const theyWantMe = s.want_country === 'ANY' || s.want_country === country;
      const iWantThem = want === 'ANY' || want === s.a_country;
      const interestOk = !interest || !s.interest || interest === s.interest;
      if (!theyWantMe || !iWantThem || !interestOk) continue;
      if (await blockedPair(c, me, s.a)) continue;
      const upd = await c.execute({
        sql: "UPDATE random_sessions SET b=?, b_country=?, status='active', icebreaker=?, last_seen=? WHERE id=? AND status='waiting'",
        args: [me, country, Math.floor(Math.random() * ICEBREAKERS), now(), s.id],
      });
      if (Number(upd.rowsAffected || 0) === 1) {
        return { sessionId: s.id, status: 'active', partnerCountry: s.a_country, myId: me };
      }
    }
    const id = uid();
    await c.execute({
      sql: `INSERT INTO random_sessions (id, a, b, status, a_country, want_country, interest, created, last_seen)
            VALUES (?,?,NULL,'waiting',?,?,?,?,?)`,
      args: [id, me, country, want, interest, now(), now()],
    });
    return { sessionId: id, status: 'waiting', myId: me };
  },

  async randomPoll(c, body) {
    const me = myId(body);
    const s = await getSession(c, me, body.sessionId, true);
    if (!s) return { status: 'ended', messages: [], myId: me };
    await c.execute({ sql: 'UPDATE random_sessions SET last_seen=? WHERE id=?', args: [now(), s.id] });
    if (s.status !== 'active') return { status: s.status, messages: [], myId: me };
    const otherId = s.a === me ? s.b : s.a;
    const partnerCountry = s.a === me ? (s.b_country || '') : (s.a_country || '');
    const r = await c.execute({
      sql: 'SELECT * FROM random_messages WHERE session_id=? ORDER BY created ASC LIMIT 200', args: [s.id],
    });
    return {
      status: 'active', partnerCountry, partnerId: otherId, myId: me,
      icebreaker: s.icebreaker,
      messages: r.rows.map((x) => ({ id: x.id, mine: x.from_id === me, body: x.body, created: x.created })),
      game: maskGame(parseJson(s.game, null), me),
    };
  },

  async randomSend(c, body) {
    const me = myId(body);
    const s = await getSession(c, me, body.sessionId);
    if (!s || s.status !== 'active') throw new Error('chat ended');
    const text = clean(body.body, 1000);
    if (!text) throw new Error('empty');
    const id = uid();
    await c.execute({
      sql: 'INSERT INTO random_messages (id, session_id, from_id, body, created) VALUES (?,?,?,?,?)',
      args: [id, s.id, me, text, now()],
    });
    return { ok: true, id };
  },

  async randomGame(c, body) {
    const me = myId(body);
    const s = await getSession(c, me, body.sessionId);
    if (!s || s.status !== 'active') throw new Error('chat ended');
    const otherId = s.a === me ? s.b : s.a;
    return { game: await gameAction(c, s, me, otherId, body) };
  },

  async randomEnd(c, body) {
    const me = myId(body);
    const s = await getSession(c, me, body.sessionId, true);
    if (s) {
      await c.execute({ sql: 'DELETE FROM random_messages WHERE session_id=?', args: [s.id] });
      await c.execute({ sql: "UPDATE random_sessions SET status='ended', game='' WHERE id=?", args: [s.id] });
    }
    return { ok: true };
  },

  async block(c, body) {
    const me = myId(body);
    const otherId = clean(body.otherId, 60);
    if (!otherId || otherId === me) throw new Error('bad block');
    await c.execute({
      sql: 'INSERT OR IGNORE INTO blocks (blocker, blocked) VALUES (?,?)', args: [me, otherId],
    });
    // End any live random session with them and delete its messages.
    const s = await c.execute({
      sql: "SELECT id FROM random_sessions WHERE status='active' AND ((a=? AND b=?) OR (a=? AND b=?))",
      args: [me, otherId, otherId, me],
    });
    for (const row of s.rows) {
      await c.execute({ sql: 'DELETE FROM random_messages WHERE session_id=?', args: [row.id] });
      await c.execute({ sql: "UPDATE random_sessions SET status='ended', game='' WHERE id=?", args: [row.id] });
    }
    return { ok: true };
  },

  async report(c, body) {
    const me = myId(body);
    await c.execute({
      sql: 'INSERT INTO reports (id, reporter, reported, reason, context, created) VALUES (?,?,?,?,?,?)',
      args: [uid(), me, clean(body.otherId, 60), clean(body.reason, 200), clean(body.context, 40), now()],
    });
    return { ok: true };
  },
};

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }
  try {
    await init();
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const fn = actions[body.action];
    if (!fn) throw new Error('unknown action');
    const out = await fn(getDb(), body);
    res.status(200).json(out);
  } catch (e) {
    res.status(400).json({ error: String(e && e.message ? e.message : e) });
  }
};
