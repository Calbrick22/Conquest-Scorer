/* Conquest Scenario Scorer: league API.
   One Vercel serverless function backed by Postgres (Neon). Set DATABASE_URL in
   the Vercel project. Tables are created on first use; they all start with cl_
   so they can share a database with other projects.

   Every request is POST {action, ...}. There are no accounts: each player has a
   secret link token, and the organiser has a separate admin token.
   Optional: set CREATE_KEY to require a key before anyone can create a league. */
const { Pool } = require("pg");
const crypto = require("crypto");

// Keep in step with the scenario ids in index.html.
const SCENARIOS = ["sad","wow","cur","foc","btl","dac","dfl","bko","ech","flh","ofb","mle","bul","fst","t2h","mls","gtd","h2h","brk","mae","pin"];
const MAX_PLAYERS = 24, MAX_LIST = 20000, MAX_RESULT = 120000;

let pool, ready;
const db = () => pool || (pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }));
const q = (text, params) => db().query(text, params);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cl_leagues(
  id text PRIMARY KEY, admin_token text UNIQUE NOT NULL, name text NOT NULL,
  legs int NOT NULL, scenarios jsonb NOT NULL, points jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS cl_players(
  id text PRIMARY KEY, league_id text NOT NULL REFERENCES cl_leagues(id) ON DELETE CASCADE,
  token text UNIQUE NOT NULL, name text NOT NULL, faction text NOT NULL DEFAULT '', seat int NOT NULL);
CREATE TABLE IF NOT EXISTS cl_rounds(
  league_id text NOT NULL REFERENCES cl_leagues(id) ON DELETE CASCADE, n int NOT NULL,
  scenario text NOT NULL, PRIMARY KEY(league_id, n));
CREATE TABLE IF NOT EXISTS cl_matches(
  id text PRIMARY KEY, league_id text NOT NULL REFERENCES cl_leagues(id) ON DELETE CASCADE,
  round int NOT NULL, p1 text NOT NULL, p2 text NOT NULL, status text NOT NULL DEFAULT 'open',
  t1 int, t2 int, result jsonb, submitted_by text, submitted_at timestamptz, confirmed_at timestamptz,
  note text, list1 text, list1_at timestamptz, list2 text, list2_at timestamptz);
CREATE INDEX IF NOT EXISTS cl_players_league ON cl_players(league_id);
CREATE INDEX IF NOT EXISTS cl_matches_league ON cl_matches(league_id);`;
const ensure = () => ready || (ready = q(SCHEMA).catch(e => { ready = null; throw e; }));

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new Fail(status, msg); };
const token = () => crypto.randomBytes(16).toString("base64url");
const shortId = () => crypto.randomBytes(6).toString("base64url");
const str = (v, max, what) => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (s.length > max) fail(400, `${what} is too long (max ${max} characters).`);
  return s;
};
const int = (v, lo, hi, what) => {
  if (!Number.isInteger(v) || v < lo || v > hi) fail(400, `${what} must be a whole number from ${lo} to ${hi}.`);
  return v;
};
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Circle-method round robin. Returns rounds of [p1, p2] pairs; a bye is skipped.
function roundRobin(ids, legs) {
  const a = ids.slice(); if (a.length % 2) a.push(null);
  const n = a.length, rounds = [];
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const x = a[i], y = a[n - 1 - i];
      if (x && y) pairs.push((i === 0 ? r % 2 : i % 2) ? [y, x] : [x, y]);
    }
    rounds.push(pairs);
    a.splice(1, 0, a.pop());
  }
  if (legs === 2) rounds.push(...rounds.map(p => p.map(([x, y]) => [y, x])));
  return rounds;
}

async function whoIs(tok) {
  if (typeof tok !== "string" || tok.length < 16 || tok.length > 64) fail(404, "This league link isn't valid.");
  let r = await q("SELECT * FROM cl_leagues WHERE admin_token=$1", [tok]);
  if (r.rows[0]) return { role: "admin", league: r.rows[0], me: null };
  r = await q("SELECT l.*, p.id AS me FROM cl_players p JOIN cl_leagues l ON l.id=p.league_id WHERE p.token=$1", [tok]);
  if (r.rows[0]) { const { me, ...league } = r.rows[0]; return { role: "player", league, me }; }
  fail(404, "This league link isn't valid. The league may have been deleted.");
}

async function view(tok) {
  const { role, league, me } = await whoIs(tok);
  const [pl, rd, ms] = await Promise.all([
    q("SELECT id,name,faction,token,seat FROM cl_players WHERE league_id=$1 ORDER BY seat", [league.id]),
    q("SELECT n,scenario FROM cl_rounds WHERE league_id=$1 ORDER BY n", [league.id]),
    q("SELECT * FROM cl_matches WHERE league_id=$1 ORDER BY round,id", [league.id])]);
  const matches = ms.rows.map(m => {
    const mine = me && (m.p1 === me || m.p2 === me), side = mine ? (m.p1 === me ? 1 : 2) : 0;
    const l1 = !!m.list1_at, l2 = !!m.list2_at, both = l1 && l2;
    const out = { id: m.id, round: m.round, p1: m.p1, p2: m.p2, status: m.status, t: m.t1 == null ? null : [m.t1, m.t2],
      submittedBy: m.submitted_by, submittedAt: m.submitted_at, confirmedAt: m.confirmed_at, note: m.note,
      result: m.status === "open" ? null : m.result, lists: { locked: [l1, l2] } };
    if (side) out.lists.mine = side === 1 ? m.list1 : m.list2;
    if (both && (side || role === "admin")) out.lists.text = [m.list1, m.list2];
    return out;
  });
  return { role, me, league: { id: league.id, name: league.name, legs: league.legs, scenarios: league.scenarios, points: league.points, created: league.created_at },
    players: pl.rows.map(p => ({ id: p.id, name: p.name, faction: p.faction, ...(role === "admin" ? { token: p.token } : {}) })),
    rounds: rd.rows, matches, fetched: new Date().toISOString() };
}

async function tx(fn) {
  const c = await db().connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
  finally { c.release(); }
}

async function myMatch(b) {
  const who = await whoIs(b.token);
  if (who.role !== "player") fail(403, "Use your own player link for this.");
  const r = await q("SELECT * FROM cl_matches WHERE id=$1 AND league_id=$2", [b.match, who.league.id]);
  const m = r.rows[0]; if (!m) fail(404, "That match isn't in this league.");
  if (m.p1 !== who.me && m.p2 !== who.me) fail(403, "That isn't one of your matches.");
  return { ...who, m, side: m.p1 === who.me ? 1 : 2 };
}
async function adminMatch(b) {
  const who = await whoIs(b.token);
  if (who.role !== "admin") fail(403, "Only the organiser can do this.");
  if (b.match === undefined) return who;
  const r = await q("SELECT * FROM cl_matches WHERE id=$1 AND league_id=$2", [b.match, who.league.id]);
  if (!r.rows[0]) fail(404, "That match isn't in this league.");
  return { ...who, m: r.rows[0] };
}

const ACTIONS = {
  async create(b) {
    if (process.env.CREATE_KEY && b.key !== process.env.CREATE_KEY) fail(403, "This league server needs an organiser key to create leagues.");
    const name = str(b.name, 40, "League name") || fail(400, "Give the league a name.");
    const legs = int(b.legs, 1, 2, "Times each pair plays");
    const pts = b.points || {}, points = { w: int(pts.w, 0, 10, "Points for a win"), d: int(pts.d, 0, 10, "Points for a draw"), l: int(pts.l, 0, 10, "Points for a loss") };
    const scen = Array.isArray(b.scenarios) ? [...new Set(b.scenarios)].filter(s => SCENARIOS.includes(s)) : [];
    if (!scen.length) fail(400, "Pick at least one scenario.");
    const players = (Array.isArray(b.players) ? b.players : []).map(p => ({ name: str(p && p.name, 20, "Player name"), faction: str(p && p.faction, 28, "Faction") })).filter(p => p.name);
    if (players.length < 2) fail(400, "Add at least two players.");
    if (players.length > MAX_PLAYERS) fail(400, `A league can have at most ${MAX_PLAYERS} players.`);
    const seen = new Set(); players.forEach(p => { const k = p.name.toLowerCase(); if (seen.has(k)) fail(400, `Two players are called ${p.name}. Give each player a different name.`); seen.add(k); });

    const id = shortId(), admin = token();
    shuffle(players).forEach((p, i) => { p.id = shortId(); p.token = token(); p.seat = i; });
    const rounds = roundRobin(players.map(p => p.id), legs);
    let bag = []; const roundScen = rounds.map(() => { if (!bag.length) bag = shuffle(scen.slice()); return bag.pop(); });
    await tx(async c => {
      await c.query("INSERT INTO cl_leagues(id,admin_token,name,legs,scenarios,points) VALUES($1,$2,$3,$4,$5,$6)", [id, admin, name, legs, JSON.stringify(scen), JSON.stringify(points)]);
      for (const p of players) await c.query("INSERT INTO cl_players(id,league_id,token,name,faction,seat) VALUES($1,$2,$3,$4,$5,$6)", [p.id, id, p.token, p.name, p.faction, p.seat]);
      for (let r = 0; r < rounds.length; r++) {
        await c.query("INSERT INTO cl_rounds(league_id,n,scenario) VALUES($1,$2,$3)", [id, r + 1, roundScen[r]]);
        for (const [a, bb] of rounds[r]) await c.query("INSERT INTO cl_matches(id,league_id,round,p1,p2) VALUES($1,$2,$3,$4,$5)", [shortId(), id, r + 1, a, bb]);
      }
    });
    return { token: admin, ...(await view(admin)) };
  },

  async view(b) { return view(b.token); },

  async submit(b) {
    const { m, me, league } = await myMatch(b);
    if (m.status === "confirmed") fail(409, "This result is already confirmed. Ask the organiser if it needs changing.");
    if (m.status === "submitted" && m.submitted_by !== me) fail(409, "Your opponent has already submitted a result. Confirm or dispute theirs instead.");
    const t = Array.isArray(b.t) ? b.t : [], res = b.result && typeof b.result === "object" ? b.result : {};
    int(t[0], 0, 999, "Score"); int(t[1], 0, 999, "Score");
    const rd = await q("SELECT scenario FROM cl_rounds WHERE league_id=$1 AND n=$2", [league.id, m.round]);
    if (res.scen !== rd.rows[0].scenario) fail(409, "That result is for a different scenario from this round's.");
    const result = { scen: res.scen, r: Array.isArray(res.r) ? res.r : null, names: Array.isArray(res.names) ? res.names.slice(0, 2).map(n => str(n, 20, "Name")) : null,
      facs: Array.isArray(res.facs) ? res.facs.slice(0, 2).map(f => str(f, 28, "Faction")) : null, at: typeof res.at === "string" ? res.at.slice(0, 40) : null };
    const json = JSON.stringify(result); if (json.length > MAX_RESULT) fail(413, "That result is too large to submit.");
    await q("UPDATE cl_matches SET status='submitted',t1=$2,t2=$3,result=$4,submitted_by=$5,submitted_at=now(),confirmed_at=NULL,note=NULL WHERE id=$1", [m.id, t[0], t[1], json, me]);
    return view(b.token);
  },

  async confirm(b) {
    const { m, me } = await myMatch(b);
    if (m.status !== "submitted") fail(409, "There's no submitted result to confirm.");
    if (m.submitted_by === me) fail(409, "Your opponent has to confirm the result you submitted.");
    await q("UPDATE cl_matches SET status='confirmed',confirmed_at=now() WHERE id=$1", [m.id]);
    return view(b.token);
  },

  async dispute(b) {
    const { m, me } = await myMatch(b);
    if (m.status !== "submitted") fail(409, "There's no submitted result to dispute.");
    if (m.submitted_by === me) fail(409, "You can't dispute your own result. Submit a corrected one instead.");
    const note = str(b.note, 500, "The note") || fail(400, "Say what's wrong with the result.");
    await q("UPDATE cl_matches SET status='disputed',note=$2 WHERE id=$1", [m.id, note]);
    return view(b.token);
  },

  async list(b) {
    const { m, side } = await myMatch(b);
    if (m[`list${side}_at`]) fail(409, "Your list for this game is already locked.");
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) fail(400, "Paste your army list first.");
    if (text.length > MAX_LIST) fail(413, "That list is too long.");
    await q(`UPDATE cl_matches SET list${side}=$2, list${side}_at=now() WHERE id=$1 AND list${side}_at IS NULL`, [m.id, text]);
    return view(b.token);
  },

  async set_result(b) {
    const { m } = await adminMatch(b);
    const t = Array.isArray(b.t) ? b.t : []; int(t[0], 0, 999, "Score"); int(t[1], 0, 999, "Score");
    const keep = m.result && m.t1 === t[0] && m.t2 === t[1];
    await q("UPDATE cl_matches SET status='confirmed',t1=$2,t2=$3,result=$4,submitted_by='admin',submitted_at=COALESCE(submitted_at,now()),confirmed_at=now(),note=NULL WHERE id=$1",
      [m.id, t[0], t[1], keep ? JSON.stringify(m.result) : null]);
    return view(b.token);
  },

  async reset_match(b) {
    const { m } = await adminMatch(b);
    await q(`UPDATE cl_matches SET status='open',t1=NULL,t2=NULL,result=NULL,submitted_by=NULL,submitted_at=NULL,confirmed_at=NULL,note=NULL
      ${b.lists ? ",list1=NULL,list1_at=NULL,list2=NULL,list2_at=NULL" : ""} WHERE id=$1`, [m.id]);
    return view(b.token);
  },

  async set_scenario(b) {
    const { league } = await adminMatch({ token: b.token });
    const n = int(b.round, 1, 200, "Round");
    if (!SCENARIOS.includes(b.scenario)) fail(400, "Unknown scenario.");
    const used = await q("SELECT 1 FROM cl_matches WHERE league_id=$1 AND round=$2 AND status<>'open' LIMIT 1", [league.id, n]);
    if (used.rows[0]) fail(409, "A result has already been submitted in this round, so its scenario can't change.");
    const r = await q("UPDATE cl_rounds SET scenario=$3 WHERE league_id=$1 AND n=$2", [league.id, n, b.scenario]);
    if (!r.rowCount) fail(404, "That round isn't in this league.");
    return view(b.token);
  },

  async delete_league(b) {
    const { league } = await adminMatch({ token: b.token });
    await q("DELETE FROM cl_leagues WHERE id=$1", [league.id]);
    return { deleted: true };
  }
};

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
  let raw = ""; for await (const chunk of req) { raw += chunk; if (raw.length > 400000) fail(413, "Request too large."); }
  return JSON.parse(raw || "{}");
}
const send = (res, status, obj) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
};

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
  try {
    let b; try { b = await readBody(req); } catch (e) { if (e instanceof Fail) throw e; fail(400, "The request wasn't valid JSON."); }
    const act = b && Object.prototype.hasOwnProperty.call(ACTIONS, b.action) ? ACTIONS[b.action] : null;
    if (!act) fail(400, "Unknown action.");
    if (!process.env.DATABASE_URL) fail(500, "The league server has no database set up (DATABASE_URL is missing).");
    await ensure();
    send(res, 200, await act(b));
  } catch (e) {
    if (e instanceof Fail) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: "The league server hit an error. Try again in a moment." });
  }
};
module.exports.roundRobin = roundRobin;
