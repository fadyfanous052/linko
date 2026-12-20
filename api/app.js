// LINKO public API — single serverless function backed by Turso (libSQL).
// Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN (set in Vercel, never in code).
// Local dev fallback: a local SQLite file when the env vars are absent.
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
      const stmts = [
        `CREATE TABLE IF NOT EXISTS profiles (
          id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          age INTEGER NOT NULL, gender TEXT NOT NULL, intent TEXT NOT NULL,
          country TEXT NOT NULL, governorate TEXT DEFAULT '', interests TEXT DEFAULT '[]',
          bio TEXT DEFAULT '', photo TEXT DEFAULT '', active INTEGER DEFAULT 1,
          created INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS swipes (
          from_id TEXT NOT NULL, to_id TEXT NOT NULL, liked INTEGER NOT NULL,
          PRIMARY KEY (from_id, to_id))`,
        `CREATE TABLE IF NOT EXISTS matches (
          id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, game TEXT DEFAULT '',
          created INTEGER NOT NULL, UNIQUE(a, b))`,
        `CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY, match_id TEXT NOT NULL, from_id TEXT NOT NULL,
          body TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS blocks (
          blocker TEXT NOT NULL, blocked TEXT NOT NULL, PRIMARY KEY (blocker, blocked))`,
        `CREATE TABLE IF NOT EXISTS reports (
          id TEXT PRIMARY KEY, reporter TEXT NOT NULL, reported TEXT NOT NULL,
          reason TEXT DEFAULT '', context TEXT DEFAULT '', created INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS random_sessions (
          id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT, status TEXT NOT NULL,
          want_country TEXT DEFAULT 'ANY', interest TEXT DEFAULT '',
          icebreaker INTEGER DEFAULT 0, game TEXT DEFAULT '',
          created INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS random_messages (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, from_id TEXT NOT NULL,
          body TEXT NOT NULL, created INTEGER NOT NULL)`,
      ];
      for (const sql of stmts) await c.execute(sql);
    })();
  }
  return schemaReady;
}

const uid = () => crypto.randomUUID();
const now = () => Date.now();
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const clean = (s, max) => String(s == null ? '' : s).trim().slice(0, max);
const parseJson = (s, dflt) => { try { return JSON.parse(s); } catch { return dflt; } };

async function me(c, token) {
  if (!token || String(token).length < 16) return null;
  const r = await c.execute({ sql: 'SELECT * FROM profiles WHERE token_hash = ?', args: [hash(token)] });
  return r.rows[0] || null;
}

function publicProfile(p) {
  return {
    id: p.id, name: p.name, age: p.age, gender: p.gender, intent: p.intent,
    country: p.country, governorate: p.governorate || '',
    interests: parseJson(p.interests, []), bio: p.bio || '', photo: p.photo || '',
    active: !!p.active,
  };
}

function intentOk(mine, theirs) {
  return mine === 'both' || theirs === 'both' || mine === theirs;
}

// Mask hidden picks in games until both sides have answered.
function maskGame(game, myId) {
  if (!game || !game.type) return null;
  const g = JSON.parse(JSON.stringify(game));
  if (g.type === 'rps' || g.type === 'wyr') {
    const keys = Object.keys(g.picks || {});
    if (keys.length < 2) {
      for (const k of keys) if (k !== myId) g.picks[k] = 'hidden';
    }
  }
  return g;
}

const ICEBREAKERS = 12; // client holds the texts in EN/AR
const TOD_PROMPTS = 16;

async function gameAction(c, table, row, myId, otherId, payload) {
  const kind = payload.kind;
  let g = parseJson(row.game, null);
  if (kind === 'start') {
    const type = payload.type;
    if (!['rps', 'ttt', 'wyr', 'tod'].includes(type)) throw new Error('bad game');
    g = { type, picks: {}, scores: g && g.scores ? g.scores : {}, round: 1 };
    if (type === 'ttt') { g.board = Array(9).fill(''); g.turn = myId; g.marks = { [myId]: 'X', [otherId]: 'O' }; g.winner = ''; }
    if (type === 'wyr') g.question = Math.floor(Math.random() * 12);
    if (type === 'tod') { g.prompt = Math.floor(Math.random() * TOD_PROMPTS); g.turn = otherId; }
  } else if (!g) {
    throw new Error('no game');
  } else if (g.type === 'rps' && kind === 'pick') {
    const choice = payload.choice;
    if (!['rock', 'paper', 'scissors'].includes(choice)) throw new Error('bad choice');
    if (Object.keys(g.picks).length >= 2) { g.picks = {}; g.round = (g.round || 1) + 1; }
    g.picks[myId] = choice;
    const ids = Object.keys(g.picks);
    if (ids.length === 2) {
      const [x, y] = ids;
      const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
      g.result = g.picks[x] === g.picks[y] ? 'draw' : (beats[g.picks[x]] === g.picks[y] ? x : y);
      if (g.result !== 'draw') g.scores[g.result] = (g.scores[g.result] || 0) + 1;
    } else g.result = '';
  } else if (g.type === 'ttt' && kind === 'move') {
    const cell = Number(payload.cell);
    if (g.winner || g.turn !== myId || !(cell >= 0 && cell <= 8) || g.board[cell]) throw new Error('bad move');
    g.board[cell] = g.marks[myId];
    const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
    for (const [a, b, d] of lines) {
      if (g.board[a] && g.board[a] === g.board[b] && g.board[a] === g.board[d]) g.winner = myId;
    }
    if (!g.winner && g.board.every(Boolean)) g.winner = 'draw';
    if (g.winner && g.winner !== 'draw') g.scores[myId] = (g.scores[myId] || 0) + 1;
    g.turn = otherId;
  } else if (g.type === 'wyr' && kind === 'pick') {
    if (!['a', 'b'].includes(payload.choice)) throw new Error('bad choice');
    if (Object.keys(g.picks).length >= 2) { g.picks = {}; g.question = Math.floor(Math.random() * 12); g.round = (g.round || 1) + 1; }
    g.picks[myId] = payload.choice;
  } else if (g.type === 'tod' && kind === 'next') {
    g.prompt = Math.floor(Math.random() * TOD_PROMPTS);
    g.turn = g.turn === myId ? otherId : myId;
    g.round = (g.round || 1) + 1;
  } else {
    throw new Error('bad game action');
  }
  await c.execute({ sql: `UPDATE ${table} SET game = ? WHERE id = ?`, args: [JSON.stringify(g), row.id] });
  return maskGame(g, myId);
}

async function blockedPair(c, x, y) {
  const r = await c.execute({
    sql: 'SELECT 1 FROM blocks WHERE (blocker=? AND blocked=?) OR (blocker=? AND blocked=?)',
    args: [x, y, y, x],
  });
  return r.rows.length > 0;
}

const actions = {
  async profileSave(c, body) {
    const token = clean(body.token, 200);
    if (token.length < 16) throw new Error('bad token');
    const name = clean(body.name, 40);
    const age = Number(body.age);
    const gender = ['female', 'male'].includes(body.gender) ? body.gender : '';
    const intent = ['serious', 'friendship', 'both'].includes(body.intent) ? body.intent : '';
    const country = clean(body.country, 3).toUpperCase();
    if (!name || !(age >= 18 && age <= 99) || !gender || !intent || !country) throw new Error('invalid profile');
    if (body.adult !== true) throw new Error('18+ only');
    const interests = Array.isArray(body.interests) ? body.interests.map((i) => clean(i, 30)).filter(Boolean).slice(0, 8) : [];
    const photo = typeof body.photo === 'string' && body.photo.startsWith('data:image/') && body.photo.length < 400000 ? body.photo : '';
    const existing = await me(c, token);
    if (existing) {
      await c.execute({
        sql: `UPDATE profiles SET name=?, age=?, gender=?, intent=?, country=?, governorate=?,
              interests=?, bio=?, photo=?, active=1 WHERE id=?`,
        args: [name, age, gender, intent, country, clean(body.governorate, 40),
          JSON.stringify(interests), clean(body.bio, 300), photo || existing.photo || '', existing.id],
      });
      const r = await c.execute({ sql: 'SELECT * FROM profiles WHERE id=?', args: [existing.id] });
      return { profile: publicProfile(r.rows[0]) };
    }
    const id = uid();
    await c.execute({
      sql: `INSERT INTO profiles (id, token_hash, name, age, gender, intent, country, governorate,
            interests, bio, photo, active, created) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)`,
      args: [id, hash(token), name, age, gender, intent, country, clean(body.governorate, 40),
        JSON.stringify(interests), clean(body.bio, 300), photo, now()],
    });
    const r = await c.execute({ sql: 'SELECT * FROM profiles WHERE id=?', args: [id] });
    return { profile: publicProfile(r.rows[0]) };
  },

  async profileMe(c, body) {
    const p = await me(c, body.token);
    return { profile: p ? publicProfile(p) : null };
  },

  async profilePause(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    await c.execute({ sql: 'UPDATE profiles SET active=? WHERE id=?', args: [body.active ? 1 : 0, p.id] });
    return { ok: true, active: !!body.active };
  },

  async profileDelete(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    await c.execute({ sql: 'DELETE FROM random_messages WHERE session_id IN (SELECT id FROM random_sessions WHERE a=? OR b=?)', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM random_sessions WHERE a=? OR b=?', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM messages WHERE match_id IN (SELECT id FROM matches WHERE a=? OR b=?)', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM matches WHERE a=? OR b=?', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM swipes WHERE from_id=? OR to_id=?', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM blocks WHERE blocker=? OR blocked=?', args: [p.id, p.id] });
    await c.execute({ sql: 'DELETE FROM profiles WHERE id=?', args: [p.id] });
    return { ok: true };
  },

  async discover(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const country = clean(body.country, 3).toUpperCase();
    const governorate = clean(body.governorate, 40);
    const ageMin = Math.max(18, Number(body.ageMin) || 18);
    const ageMax = Math.min(99, Number(body.ageMax) || 99);
    const r = await c.execute({
      sql: `SELECT * FROM profiles WHERE active=1 AND id<>? AND age BETWEEN ? AND ?
            AND id NOT IN (SELECT to_id FROM swipes WHERE from_id=?)
            AND id NOT IN (SELECT blocked FROM blocks WHERE blocker=?)
            AND id NOT IN (SELECT blocker FROM blocks WHERE blocked=?)
            ORDER BY created DESC LIMIT 60`,
      args: [p.id, ageMin, ageMax, p.id, p.id, p.id],
    });
    let list = r.rows.filter((x) => intentOk(p.intent, x.intent));
    if (country && country !== 'ANY') list = list.filter((x) => x.country === country);
    if (governorate) list = list.filter((x) => (x.governorate || '') === governorate);
    return { profiles: list.slice(0, 30).map(publicProfile) };
  },

  async swipe(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const toId = clean(body.toId, 60);
    if (!toId || toId === p.id) throw new Error('bad swipe');
    if (await blockedPair(c, p.id, toId)) throw new Error('blocked');
    const liked = body.liked ? 1 : 0;
    await c.execute({
      sql: 'INSERT INTO swipes (from_id, to_id, liked) VALUES (?,?,?) ON CONFLICT(from_id,to_id) DO UPDATE SET liked=excluded.liked',
      args: [p.id, toId, liked],
    });
    let match = null;
    if (liked) {
      const back = await c.execute({
        sql: 'SELECT liked FROM swipes WHERE from_id=? AND to_id=?', args: [toId, p.id],
      });
      if (back.rows[0] && back.rows[0].liked) {
        const [a, b] = [p.id, toId].sort();
        const existing = await c.execute({ sql: 'SELECT * FROM matches WHERE a=? AND b=?', args: [a, b] });
        if (!existing.rows[0]) {
          await c.execute({
            sql: 'INSERT INTO matches (id, a, b, created) VALUES (?,?,?,?)',
            args: [uid(), a, b, now()],
          });
        }
        const m = await c.execute({ sql: 'SELECT * FROM matches WHERE a=? AND b=?', args: [a, b] });
        const other = await c.execute({ sql: 'SELECT * FROM profiles WHERE id=?', args: [toId] });
        match = { id: m.rows[0].id, other: other.rows[0] ? publicProfile(other.rows[0]) : null };
      }
    }
    return { ok: true, match };
  },

  async matches(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const r = await c.execute({
      sql: 'SELECT * FROM matches WHERE a=? OR b=? ORDER BY created DESC', args: [p.id, p.id],
    });
    const out = [];
    for (const m of r.rows) {
      const otherId = m.a === p.id ? m.b : m.a;
      if (await blockedPair(c, p.id, otherId)) continue;
      const o = await c.execute({ sql: 'SELECT * FROM profiles WHERE id=?', args: [otherId] });
      if (!o.rows[0]) continue;
      const last = await c.execute({
        sql: 'SELECT * FROM messages WHERE match_id=? ORDER BY created DESC LIMIT 1', args: [m.id],
      });
      const unread = await c.execute({
        sql: 'SELECT COUNT(*) AS n FROM messages WHERE match_id=? AND from_id<>? AND seen=0',
        args: [m.id, p.id],
      });
      out.push({
        id: m.id, other: publicProfile(o.rows[0]),
        last: last.rows[0] ? { body: last.rows[0].body, mine: last.rows[0].from_id === p.id, created: last.rows[0].created } : null,
        unread: Number(unread.rows[0].n || 0),
      });
    }
    return { matches: out };
  },

  async chatGet(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const m = await getMatch(c, p, body.matchId);
    await c.execute({
      sql: 'UPDATE messages SET seen=1 WHERE match_id=? AND from_id<>?', args: [m.id, p.id],
    });
    const r = await c.execute({
      sql: 'SELECT * FROM messages WHERE match_id=? ORDER BY created ASC LIMIT 200', args: [m.id],
    });
    const otherId = m.a === p.id ? m.b : m.a;
    const o = await c.execute({ sql: 'SELECT * FROM profiles WHERE id=?', args: [otherId] });
    return {
      other: o.rows[0] ? publicProfile(o.rows[0]) : null,
      messages: r.rows.map((x) => ({ id: x.id, mine: x.from_id === p.id, body: x.body, created: x.created })),
      game: maskGame(parseJson(m.game, null), p.id),
    };
  },

  async chatSend(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const m = await getMatch(c, p, body.matchId);
    const text = clean(body.body, 1000);
    if (!text) throw new Error('empty');
    const id = uid();
    await c.execute({
      sql: 'INSERT INTO messages (id, match_id, from_id, body, created) VALUES (?,?,?,?,?)',
      args: [id, m.id, p.id, text, now()],
    });
    return { ok: true, id };
  },

  async chatGame(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const m = await getMatch(c, p, body.matchId);
    const otherId = m.a === p.id ? m.b : m.a;
    return { game: await gameAction(c, 'matches', m, p.id, otherId, body) };
  },

  async block(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const otherId = clean(body.otherId, 60);
    if (!otherId || otherId === p.id) throw new Error('bad block');
    await c.execute({
      sql: 'INSERT OR IGNORE INTO blocks (blocker, blocked) VALUES (?,?)', args: [p.id, otherId],
    });
    // End any live random session with them and delete its messages.
    const s = await c.execute({
      sql: "SELECT id FROM random_sessions WHERE status='active' AND ((a=? AND b=?) OR (a=? AND b=?))",
      args: [p.id, otherId, otherId, p.id],
    });
    for (const row of s.rows) {
      await c.execute({ sql: 'DELETE FROM random_messages WHERE session_id=?', args: [row.id] });
      await c.execute({ sql: "UPDATE random_sessions SET status='ended' WHERE id=?", args: [row.id] });
    }
    return { ok: true };
  },

  async report(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    await c.execute({
      sql: 'INSERT INTO reports (id, reporter, reported, reason, context, created) VALUES (?,?,?,?,?,?)',
      args: [uid(), p.id, clean(body.otherId, 60), clean(body.reason, 200), clean(body.context, 40), now()],
    });
    return { ok: true };
  },

  async randomJoin(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const want = clean(body.wantCountry, 3).toUpperCase() || 'ANY';
    const interest = clean(body.interest, 30);
    // Drop my stale waiting rows and expire old waiters (2 minutes).
    await c.execute({ sql: "DELETE FROM random_sessions WHERE a=? AND status='waiting'", args: [p.id] });
    await c.execute({ sql: "DELETE FROM random_sessions WHERE status='waiting' AND last_seen < ?", args: [now() - 120000] });
    const waiting = await c.execute({
      sql: "SELECT s.*, pr.country AS a_country FROM random_sessions s JOIN profiles pr ON pr.id=s.a WHERE s.status='waiting' AND s.a<>? ORDER BY s.created ASC LIMIT 40",
      args: [p.id],
    });
    for (const s of waiting.rows) {
      const theyWantMe = s.want_country === 'ANY' || s.want_country === p.country;
      const iWantThem = want === 'ANY' || want === s.a_country;
      const interestOk = !interest || !s.interest || interest === s.interest;
      if (!theyWantMe || !iWantThem || !interestOk) continue;
      if (await blockedPair(c, p.id, s.a)) continue;
      const upd = await c.execute({
        sql: "UPDATE random_sessions SET b=?, status='active', icebreaker=?, last_seen=? WHERE id=? AND status='waiting'",
        args: [p.id, Math.floor(Math.random() * ICEBREAKERS), now(), s.id],
      });
      if (Number(upd.rowsAffected || 0) === 1) {
        return { sessionId: s.id, status: 'active', partnerCountry: s.a_country };
      }
    }
    const id = uid();
    await c.execute({
      sql: `INSERT INTO random_sessions (id, a, b, status, want_country, interest, created, last_seen)
            VALUES (?,?,NULL,'waiting',?,?,?,?)`,
      args: [id, p.id, want, interest, now(), now()],
    });
    return { sessionId: id, status: 'waiting' };
  },

  async randomPoll(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const s = await getSession(c, p, body.sessionId, true);
    if (!s) return { status: 'ended', messages: [] };
    await c.execute({ sql: 'UPDATE random_sessions SET last_seen=? WHERE id=?', args: [now(), s.id] });
    if (s.status !== 'active') return { status: s.status, messages: [] };
    const otherId = s.a === p.id ? s.b : s.a;
    const o = await c.execute({ sql: 'SELECT country FROM profiles WHERE id=?', args: [otherId] });
    const r = await c.execute({
      sql: 'SELECT * FROM random_messages WHERE session_id=? ORDER BY created ASC LIMIT 200', args: [s.id],
    });
    return {
      status: 'active', partnerCountry: o.rows[0] ? o.rows[0].country : '',
      partnerId: otherId, icebreaker: s.icebreaker,
      messages: r.rows.map((x) => ({ id: x.id, mine: x.from_id === p.id, body: x.body, created: x.created })),
      game: maskGame(parseJson(s.game, null), p.id),
    };
  },

  async randomSend(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const s = await getSession(c, p, body.sessionId);
    if (!s || s.status !== 'active') throw new Error('chat ended');
    const text = clean(body.body, 1000);
    if (!text) throw new Error('empty');
    const id = uid();
    await c.execute({
      sql: 'INSERT INTO random_messages (id, session_id, from_id, body, created) VALUES (?,?,?,?,?)',
      args: [id, s.id, p.id, text, now()],
    });
    return { ok: true, id };
  },

  async randomGame(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const s = await getSession(c, p, body.sessionId);
    if (!s || s.status !== 'active') throw new Error('chat ended');
    const otherId = s.a === p.id ? s.b : s.a;
    return { game: await gameAction(c, 'random_sessions', s, p.id, otherId, body) };
  },

  async randomEnd(c, body) {
    const p = await me(c, body.token);
    if (!p) throw new Error('no profile');
    const s = await getSession(c, p, body.sessionId, true);
    if (s) {
      await c.execute({ sql: 'DELETE FROM random_messages WHERE session_id=?', args: [s.id] });
      await c.execute({ sql: "UPDATE random_sessions SET status='ended', game='' WHERE id=?", args: [s.id] });
    }
    return { ok: true };
  },
};

async function getMatch(c, p, matchId) {
  const r = await c.execute({ sql: 'SELECT * FROM matches WHERE id=?', args: [clean(matchId, 60)] });
  const m = r.rows[0];
  if (!m || (m.a !== p.id && m.b !== p.id)) throw new Error('no match');
  const otherId = m.a === p.id ? m.b : m.a;
  if (await blockedPair(c, p.id, otherId)) throw new Error('blocked');
  return m;
}

async function getSession(c, p, sessionId, allowEnded) {
  const r = await c.execute({ sql: 'SELECT * FROM random_sessions WHERE id=?', args: [clean(sessionId, 60)] });
  const s = r.rows[0];
  if (!s || (s.a !== p.id && s.b !== p.id)) return null;
  if (!allowEnded && s.status === 'ended') return null;
  return s;
}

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
