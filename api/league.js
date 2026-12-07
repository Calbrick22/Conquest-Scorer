/* Conquest Scenario Scorer: league API.
   One Vercel serverless function backed by Postgres (Neon). Set DATABASE_URL in
   the Vercel project. Tables are created on first use; they all start with cl_
   so they can share a database with other projects.

   Every request is POST {action, ...}. There are no accounts: each player has a
   secret link token, and the organiser has a separate admin token.
   Optional: set CREATE_KEY to require a key before anyone can create a league.

   Notifications: web push. The VAPID key pair is generated on first use and kept
   in cl_config, so there is nothing to set up. Pushes only go to the browsers'
   own push services (see PUSH_HOSTS). */
const { Pool } = require("pg");
const crypto = require("crypto");

// Keep in step with the scenario ids in index.html.
const SCENARIOS = ["sad","wow","cur","foc","btl","dac","dfl","bko","ech","flh","ofb","mle","bul","fst","t2h","mls","gtd","h2h","brk","mae","pin"];
const NAMES = {sad:"Seek and Destroy",wow:"Wheel of War",cur:"Cursed Sanctuaries",foc:"Flames of Conquest",btl:"Break the Line",dac:"Divide and Conquer",dfl:"Declined Flank",bko:"Breakout",ech:"Echelon",flh:"Forlorn Hope",ofb:"Off-Balance",mle:"Melee",bul:"Bulwark",fst:"Foresight",t2h:"Head-to-Head",mls:"Maelstorm",gtd:"Grind Them Down",h2h:"Head to Head",brk:"Breakthrough",mae:"Maelstrom",pin:"Pincer Attack"};
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w.-]+\.push\.services\.mozilla\.com|web\.push\.apple\.com|[\w.-]+\.push\.apple\.com|[\w.-]+\.notify\.windows\.com)$/;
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
CREATE TABLE IF NOT EXISTS cl_config(k text PRIMARY KEY, v text NOT NULL);
CREATE TABLE IF NOT EXISTS cl_push(
  endpoint text NOT NULL, holder text NOT NULL, league_id text NOT NULL REFERENCES cl_leagues(id) ON DELETE CASCADE,
  sub jsonb NOT NULL, app_url text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(endpoint, holder));
CREATE INDEX IF NOT EXISTS cl_push_league ON cl_push(league_id);
CREATE INDEX IF NOT EXISTS cl_players_league ON cl_players(league_id);
CREATE INDEX IF NOT EXISTS cl_matches_league ON cl_matches(league_id);
ALTER TABLE cl_leagues ADD COLUMN IF NOT EXISTS per_game boolean NOT NULL DEFAULT false;
ALTER TABLE cl_matches ADD COLUMN IF NOT EXISTS scenario text;
CREATE TABLE IF NOT EXISTS cl_live(
  id text PRIMARY KEY, key text NOT NULL, scen text NOT NULL, names jsonb NOT NULL, facs jsonb NOT NULL, base jsonb NOT NULL,
  league_id text REFERENCES cl_leagues(id) ON DELETE CASCADE, match_id text, seq int NOT NULL DEFAULT 0,
  devs jsonb NOT NULL DEFAULT '[]', players jsonb NOT NULL DEFAULT '[]', final jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS cl_live_match ON cl_live(match_id) WHERE final IS NULL;
CREATE TABLE IF NOT EXISTS cl_live_ops(
  live text NOT NULL REFERENCES cl_live(id) ON DELETE CASCADE, n int NOT NULL, cid text NOT NULL, op jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(live, n), UNIQUE(live, cid));
ALTER TABLE cl_live ADD COLUMN IF NOT EXISTS lkey text;`;
// Two fresh server copies can race to create the tables just after a deploy: retry once.
const ensure = () => ready || (ready = q(SCHEMA).catch(() => new Promise(ok => setTimeout(ok, 300)).then(() => q(SCHEMA))).catch(e => { ready = null; throw e; }));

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

// ---------- notifications ----------
let webpush, vapidKeys;
const wp = async () => webpush || (webpush = require("web-push"));
async function vapid() {
  if (vapidKeys) return vapidKeys;
  let r = await q("SELECT v FROM cl_config WHERE k='vapid'");
  if (!r.rows[0]) { await q("INSERT INTO cl_config(k,v) VALUES('vapid',$1) ON CONFLICT DO NOTHING", [JSON.stringify((await wp()).generateVAPIDKeys())]); r = await q("SELECT v FROM cl_config WHERE k='vapid'"); }
  return (vapidKeys = JSON.parse(r.rows[0].v));
}
// Send a notification to some players (ids) and/or "admin". Never throws, never takes more than ~6s.
async function notify(leagueId, holders, msg) {
  try {
    const hs = [...new Set(holders.filter(Boolean).map(h => h === "admin" ? "admin:" + leagueId : h))];
    if (!hs.length) return;
    const r = await q(`SELECT p.endpoint, p.sub, p.app_url, COALESCE(pl.token, l.admin_token) AS token FROM cl_push p
      JOIN cl_leagues l ON l.id=p.league_id LEFT JOIN cl_players pl ON pl.id=p.holder WHERE p.league_id=$1 AND p.holder = ANY($2)`, [leagueId, hs]);
    if (!r.rows.length) return;
    const v = await vapid(), w = await wp(), opts = { vapidDetails: { subject: process.env.VAPID_SUBJECT || "https://github.com/Calbrick22/Conquest-Scorer", publicKey: v.publicKey, privateKey: v.privateKey }, TTL: 3 * 86400, timeout: 5000 };
    const send = row => {
      const body = JSON.stringify({ ...msg, url: row.app_url + "#league=" + row.token });
      if (process.env.PUSH_MOCK_FILE) { require("fs").appendFileSync(process.env.PUSH_MOCK_FILE, JSON.stringify({ endpoint: row.endpoint, ...JSON.parse(body) }) + "\n"); return Promise.resolve(); }
      return w.sendNotification(row.sub, body, opts).catch(e => {
        if (e.statusCode === 404 || e.statusCode === 410) return q("DELETE FROM cl_push WHERE endpoint=$1", [row.endpoint]);
        console.error("push failed", e.statusCode || e.message);
      });
    };
    await Promise.race([Promise.all(r.rows.map(send)), new Promise(ok => setTimeout(ok, 6000))]);
  } catch (e) { console.error("notify", e); }
}
const names = async id => Object.fromEntries((await q("SELECT id,name FROM cl_players WHERE league_id=$1", [id])).rows.map(p => [p.id, p.name]));
const score = (N, m, t) => `${N[m.p1]} ${t[0]}–${t[1]} ${N[m.p2]}`;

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
  const lv = await q("SELECT match_id FROM cl_live WHERE league_id=$1 AND final IS NULL AND updated_at > now() - interval '2 days'", [league.id]);
  const liveM = new Set(lv.rows.map(x => x.match_id));
  const matches = ms.rows.map(m => {
    const mine = me && (m.p1 === me || m.p2 === me), side = mine ? (m.p1 === me ? 1 : 2) : 0;
    const l1 = !!m.list1_at, l2 = !!m.list2_at, both = l1 && l2;
    const out = { id: m.id, round: m.round, p1: m.p1, p2: m.p2, status: m.status, t: m.t1 == null ? null : [m.t1, m.t2],
      submittedBy: m.submitted_by, submittedAt: m.submitted_at, confirmedAt: m.confirmed_at, note: m.note,
      result: m.status === "open" ? null : m.result, lists: { locked: [l1, l2] }, scenario: m.scenario || null, live: m.status === "open" && liveM.has(m.id) };
    if (side) out.lists.mine = side === 1 ? m.list1 : m.list2;
    if (both && (side || role === "admin")) out.lists.text = [m.list1, m.list2];
    return out;
  });
  return { role, me, league: { id: league.id, name: league.name, legs: league.legs, perGame: !!league.per_game, scenarios: league.scenarios, points: league.points, created: league.created_at },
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

// The scenario a match is played on: its own (drawn per game, or set by the organiser), else the round's
// (unless the league draws per game, when it's null until drawn).
async function matchScenario(league, m) {
  if (m.scenario) return m.scenario;
  if (league.per_game) return null;
  const rd = await q("SELECT scenario FROM cl_rounds WHERE league_id=$1 AND n=$2", [league.id, m.round]);
  return rd.rows[0] && rd.rows[0].scenario;
}
// Draw a scenario for a match from the league's pool, preferring ones neither player has had yet.
async function liveBusy(matchId) {
  const r = await q("SELECT 1 FROM cl_live WHERE match_id=$1 AND final IS NULL AND seq>0 AND updated_at > now() - interval '2 days' LIMIT 1", [matchId]);
  if (r.rows[0]) fail(409, "A live game is under way for this match, so its scenario can't change. Finish or stop it first.");
}
async function drawFor(league, m, avoid) {
  const pool = league.scenarios.filter(s => SCENARIOS.includes(s));
  const r = await q(`SELECT COALESCE(m.scenario, CASE WHEN l.per_game AND m.status='open' THEN NULL ELSE r.scenario END) AS sc FROM cl_matches m
    JOIN cl_leagues l ON l.id=m.league_id JOIN cl_rounds r ON r.league_id=m.league_id AND r.n=m.round
    WHERE m.league_id=$1 AND m.id<>$2 AND (m.p1 IN ($3,$4) OR m.p2 IN ($3,$4))`, [league.id, m.id, m.p1, m.p2]);
  const used = {}; r.rows.forEach(x => { if (x.sc) used[x.sc] = (used[x.sc] || 0) + 1; });
  let cands = pool.length > 1 && avoid ? pool.filter(s => s !== avoid) : pool;
  const least = Math.min(...cands.map(s => used[s] || 0));
  cands = cands.filter(s => (used[s] || 0) === least);
  return cands[crypto.randomInt(cands.length)];
}

// ---------- live scoring: two phones scoring one game ----------
// Each tap is sent as a small operation; the server numbers them in one order and every
// phone rebuilds the scoreboard from the starting board plus the operations in that order.
// Adding to a counter is an operation of its own, so two taps at the same moment both count.
const LIVE_ID = /^[\w-]{8,24}$/, LIVE_KEY = /^[\w-]{16,48}$/, CID = /^[\w-]{4,24}$/, MAX_LIVE_OPS = 5000;
function liveBase(base) {
  if (!Array.isArray(base) || base.length !== 10 || JSON.stringify(base).length > 30000) fail(400, "That game board isn't valid.");
  base.forEach(r => { if (!r || typeof r !== "object" || !Array.isArray(r.z) || !Array.isArray(r.c) || r.c.length !== 2) fail(400, "That game board isn't valid."); });
  return base;
}
function liveOp(o) {
  const op = o && o.op;
  if (!o || !CID.test(o.cid || "") || !op || typeof op !== "object" || Array.isArray(op)) fail(400, "Bad live change.");
  if (!["z", "m", "pk", "ca", "cs", "u"].includes(op.t) || JSON.stringify(op).length > 240) fail(400, "Bad live change.");
  const clean = { t: op.t, w: String(op.w || "").slice(0, 24) };
  if (op.t === "u") { if (!CID.test(op.u || "")) fail(400, "Bad live change."); clean.u = op.u; return clean; }
  const n = (v, lo, hi) => { if (!Number.isInteger(v) || v < lo || v > hi) fail(400, "Bad live change."); return v; };
  clean.i = n(op.i, 0, 9);
  if (op.t === "z" || op.t === "m") { clean.j = n(op.j, 0, 40); clean.v = n(op.v, 0, 9); }
  if (op.t === "pk") { clean.p = n(op.p, 0, 1); clean.v = n(op.v, -1, 40); }
  if (op.t === "ca" || op.t === "cs") { clean.p = n(op.p, 0, 1); if (!/^\w{1,24}$/.test(op.k || "")) fail(400, "Bad live change."); clean.k = op.k;
    if (op.t === "ca") clean.x = n(op.x, -20, 20); else clean.v = n(op.v, 0, 99); }
  return clean;
}
async function liveGet(b, lock, c) {
  if (!LIVE_ID.test(b.id || "") || !LIVE_KEY.test(b.key || "")) fail(404, "This live game link isn't valid.");
  const r = await (c || db()).query(`SELECT * FROM cl_live WHERE id=$1${lock ? " FOR UPDATE" : ""}`, [b.id]);
  const L = r.rows[0];
  if (!L || !crypto.timingSafeEqual(Buffer.from(L.key), Buffer.from(sha(b.key)))) fail(404, "This live game has ended or the link isn't valid.");
  return L;
}
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const liveMeta = L => ({ id: L.id, scen: L.scen, names: L.names, facs: L.facs, base: L.base, match: L.match_id || null, devs: (L.devs || []).length, final: L.final || null });
async function livePull(L, since, withMeta) {
  const r = await q("SELECT n, cid, op FROM cl_live_ops WHERE live=$1 AND n>$2 ORDER BY n LIMIT 500", [L.id, since]);
  const out = { ops: r.rows.map(x => ({ n: x.n, c: x.cid, ...x.op })), seq: L.seq, devs: (L.devs || []).length, final: L.final || null };
  out.more = r.rows.length === 500;
  if (withMeta) out.meta = liveMeta(L);
  return out;
}
async function liveSeen(L, dev) {
  if (!/^[\w-]{6,24}$/.test(dev || "") || (L.devs || []).includes(dev) || (L.devs || []).length >= 8) return;
  await q("UPDATE cl_live SET devs = devs || $2::jsonb WHERE id=$1 AND NOT devs ? $3", [L.id, JSON.stringify([dev]), dev]);
  L.devs = [...(L.devs || []), dev];
}
const liveNew = () => ({ id: crypto.randomBytes(9).toString("base64url"), key: token() });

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
      await c.query("INSERT INTO cl_leagues(id,admin_token,name,legs,scenarios,points,per_game) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, admin, name, legs, JSON.stringify(scen), JSON.stringify(points), b.perGame === true]);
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
    const sc = await matchScenario(league, m);
    if (!sc) fail(409, "This game's scenario hasn't been drawn yet. Draw it in the league first.");
    if (res.scen !== sc) fail(409, `That result is for a different scenario. This game is ${NAMES[sc] || sc}.`);
    const result = { scen: res.scen, r: Array.isArray(res.r) ? res.r : null, names: Array.isArray(res.names) ? res.names.slice(0, 2).map(n => str(n, 20, "Name")) : null,
      facs: Array.isArray(res.facs) ? res.facs.slice(0, 2).map(f => str(f, 28, "Faction")) : null, at: typeof res.at === "string" ? res.at.slice(0, 40) : null };
    const json = JSON.stringify(result); if (json.length > MAX_RESULT) fail(413, "That result is too large to submit.");
    await q("UPDATE cl_matches SET status='submitted',t1=$2,t2=$3,result=$4,submitted_by=$5,submitted_at=now(),confirmed_at=NULL,note=NULL WHERE id=$1", [m.id, t[0], t[1], json, me]);
    const N = await names(league.id);
    await notify(league.id, [m.p1 === me ? m.p2 : m.p1], { title: league.name, body: `${N[me]} sent a result for round ${m.round}: ${score(N, m, t)}. Tap to confirm or dispute it.`, tag: "m" + m.id });
    return view(b.token);
  },

  async confirm(b) {
    const { m, me, league } = await myMatch(b);
    if (m.status !== "submitted") fail(409, "There's no submitted result to confirm.");
    if (m.submitted_by === me) fail(409, "Your opponent has to confirm the result you submitted.");
    await q("UPDATE cl_matches SET status='confirmed',confirmed_at=now() WHERE id=$1", [m.id]);
    const N = await names(league.id);
    await notify(league.id, [m.submitted_by], { title: league.name, body: `${N[me]} confirmed round ${m.round}: ${score(N, m, [m.t1, m.t2])}.`, tag: "m" + m.id });
    return view(b.token);
  },

  async dispute(b) {
    const { m, me, league } = await myMatch(b);
    if (m.status !== "submitted") fail(409, "There's no submitted result to dispute.");
    if (m.submitted_by === me) fail(409, "You can't dispute your own result. Submit a corrected one instead.");
    const note = str(b.note, 500, "The note") || fail(400, "Say what's wrong with the result.");
    await q("UPDATE cl_matches SET status='disputed',note=$2 WHERE id=$1", [m.id, note]);
    const N = await names(league.id);
    await notify(league.id, [m.submitted_by], { title: league.name, body: `${N[me]} disputed your round ${m.round} result: "${note}"`, tag: "m" + m.id });
    await notify(league.id, ["admin"], { title: `${league.name}: dispute`, body: `${N[me]} disputed ${N[m.p1]} v ${N[m.p2]} (round ${m.round}): "${note}"`, tag: "d" + m.id });
    return view(b.token);
  },

  async list(b) {
    const { m, side, me, league } = await myMatch(b);
    if (m[`list${side}_at`]) fail(409, "Your list for this game is already locked.");
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) fail(400, "Paste your army list first.");
    if (text.length > MAX_LIST) fail(413, "That list is too long.");
    await q(`UPDATE cl_matches SET list${side}=$2, list${side}_at=now() WHERE id=$1 AND list${side}_at IS NULL`, [m.id, text]);
    const N = await names(league.id), opp = side === 1 ? m.p2 : m.p1, both = !!m[`list${3 - side}_at`];
    await notify(league.id, [opp], { title: league.name, body: both ? `Army lists for round ${m.round} are revealed: you v ${N[me]}. Tap to see them.` : `${N[me]} locked their army list for round ${m.round}. Lock yours to reveal both.`, tag: "l" + m.id });
    return view(b.token);
  },

  async set_result(b) {
    const { m, league } = await adminMatch(b);
    const t = Array.isArray(b.t) ? b.t : []; int(t[0], 0, 999, "Score"); int(t[1], 0, 999, "Score");
    const keep = m.result && m.t1 === t[0] && m.t2 === t[1];
    await q("DELETE FROM cl_live WHERE match_id=$1 AND final IS NULL", [m.id]);
    await q("UPDATE cl_matches SET status='confirmed',t1=$2,t2=$3,result=$4,submitted_by='admin',submitted_at=COALESCE(submitted_at,now()),confirmed_at=now(),note=NULL WHERE id=$1",
      [m.id, t[0], t[1], keep ? JSON.stringify(m.result) : null]);
    const N = await names(league.id);
    await notify(league.id, [m.p1, m.p2], { title: league.name, body: `The organiser set the round ${m.round} result: ${score(N, m, t)}.`, tag: "m" + m.id });
    return view(b.token);
  },

  async reset_match(b) {
    const { m, league } = await adminMatch(b);
    await q("DELETE FROM cl_live WHERE match_id=$1", [m.id]);
    await q(`UPDATE cl_matches SET status='open',t1=NULL,t2=NULL,result=NULL,submitted_by=NULL,submitted_at=NULL,confirmed_at=NULL,note=NULL
      ${b.lists ? ",list1=NULL,list1_at=NULL,list2=NULL,list2_at=NULL" : ""} WHERE id=$1`, [m.id]);
    const N = await names(league.id);
    await notify(league.id, [m.p1, m.p2], { title: league.name, body: `The organiser reset your round ${m.round} match (${N[m.p1]} v ${N[m.p2]})${b.lists ? ", including army lists" : ""}. It can be played and sent again.`, tag: "m" + m.id });
    return view(b.token);
  },

  async set_scenario(b) {
    const { league } = await adminMatch({ token: b.token });
    if (league.per_game) fail(409, "This league draws a scenario for each game. Change a game's scenario instead.");
    const n = int(b.round, 1, 200, "Round");
    if (!SCENARIOS.includes(b.scenario)) fail(400, "Unknown scenario.");
    const used = await q("SELECT 1 FROM cl_matches WHERE league_id=$1 AND round=$2 AND status<>'open' LIMIT 1", [league.id, n]);
    if (used.rows[0]) fail(409, "A result has already been submitted in this round, so its scenario can't change.");
    const r = await q("UPDATE cl_rounds SET scenario=$3 WHERE league_id=$1 AND n=$2", [league.id, n, b.scenario]);
    if (!r.rowCount) fail(404, "That round isn't in this league.");
    const ps = await q("SELECT p1,p2 FROM cl_matches WHERE league_id=$1 AND round=$2 AND scenario IS NULL", [league.id, n]);
    await notify(league.id, ps.rows.flatMap(x => [x.p1, x.p2]), { title: league.name, body: `Round ${n} is now ${NAMES[b.scenario]}.`, tag: "r" + n });
    return view(b.token);
  },

  // Draw this game's scenario at random. Either player (or the organiser) can draw or redraw
  // until a result is sent; a redraw always gives a different scenario where the list allows.
  async draw(b) {
    const who = await whoIs(b.token), league = who.league;
    const r = await q("SELECT * FROM cl_matches WHERE id=$1 AND league_id=$2", [b.match, league.id]);
    const m = r.rows[0]; if (!m) fail(404, "That match isn't in this league.");
    const admin = who.role === "admin";
    if (!admin && m.p1 !== who.me && m.p2 !== who.me) fail(403, "That isn't one of your matches.");
    if (m.status !== "open") fail(409, "A result has already been sent for this game, so its scenario can't change.");
    await liveBusy(m.id);
    const cur = await matchScenario(league, m), sc = await drawFor(league, m, cur);
    const u = await q("UPDATE cl_matches SET scenario=$2 WHERE id=$1 AND status='open'", [m.id, sc]);
    if (u.rowCount) {
      const N = await names(league.id), verb = cur ? "redrew" : "drew";
      if (admin) await notify(league.id, [m.p1, m.p2], { title: league.name, body: `The organiser ${verb} the scenario for ${N[m.p1]} v ${N[m.p2]} (round ${m.round}): ${NAMES[sc]}.`, tag: "s" + m.id });
      else await notify(league.id, [m.p1 === who.me ? m.p2 : m.p1], { title: league.name, body: `${N[who.me]} ${verb} the scenario for your round ${m.round} game: ${NAMES[sc]}${cur ? ` (was ${NAMES[cur]})` : ""}.`, tag: "s" + m.id });
    }
    return view(b.token);
  },

  // A player picks or changes this game's scenario, from the league's list, until a result is sent.
  async pick(b) {
    const { m, me, league } = await myMatch(b);
    const cur = await matchScenario(league, m);
    const rd = await q("SELECT scenario FROM cl_rounds WHERE league_id=$1 AND n=$2", [league.id, m.round]);
    const allowed = new Set([...league.scenarios, rd.rows[0] && rd.rows[0].scenario, cur].filter(Boolean));
    if (!SCENARIOS.includes(b.scenario) || !allowed.has(b.scenario)) fail(400, "That scenario isn't one of this league's.");
    if (m.status !== "open") fail(409, "A result has already been sent for this game, so its scenario can't change.");
    if (b.scenario === cur) return view(b.token);
    await liveBusy(m.id);
    const u = await q("UPDATE cl_matches SET scenario=$2 WHERE id=$1 AND status='open'", [m.id, b.scenario]);
    if (u.rowCount) {
      const N = await names(league.id);
      await notify(league.id, [m.p1 === me ? m.p2 : m.p1], { title: league.name, body: cur ? `${N[me]} changed the scenario for your round ${m.round} game to ${NAMES[b.scenario]} (was ${NAMES[cur]}).` : `${N[me]} picked the scenario for your round ${m.round} game: ${NAMES[b.scenario]}.`, tag: "s" + m.id });
    }
    return view(b.token);
  },

  async set_match_scenario(b) {
    const { m, league } = await adminMatch(b);
    if (!SCENARIOS.includes(b.scenario)) fail(400, "Unknown scenario.");
    if (m.status !== "open") fail(409, "A result has already been sent for this game, so its scenario can't change.");
    await liveBusy(m.id);
    await q("UPDATE cl_matches SET scenario=$2 WHERE id=$1", [m.id, b.scenario]);
    const N = await names(league.id);
    await notify(league.id, [m.p1, m.p2], { title: league.name, body: `The organiser set the scenario for ${N[m.p1]} v ${N[m.p2]} (round ${m.round}): ${NAMES[b.scenario]}.`, tag: "s" + m.id });
    return view(b.token);
  },

  // Switch between one scenario per round and a scenario drawn per game.
  async set_mode(b) {
    const { league } = await adminMatch({ token: b.token });
    const on = b.perGame === true;
    if (on === !!league.per_game) return view(b.token);
    await tx(async c => {
      if (on) // games already played or under way keep their round's scenario; the rest get drawn
        await c.query(`UPDATE cl_matches m SET scenario=r.scenario FROM cl_rounds r WHERE r.league_id=m.league_id AND r.n=m.round
          AND m.league_id=$1 AND m.scenario IS NULL AND m.status<>'open'`, [league.id]);
      await c.query("UPDATE cl_leagues SET per_game=$2 WHERE id=$1", [league.id, on]);
    });
    if (on) await notify(league.id, (await q("SELECT id FROM cl_players WHERE league_id=$1", [league.id])).rows.map(p => p.id),
      { title: league.name, body: "Scenarios are now drawn at random for each game. Draw yours from the league before you play.", tag: "mode" });
    return view(b.token);
  },

  // A friendly game: anyone with the link (id + key) can score it.
  async live_create(b) {
    if (!SCENARIOS.includes(b.scen)) fail(400, "Unknown scenario.");
    const names = [0, 1].map(i => str((b.names || [])[i], 20, "Name")), facs = [0, 1].map(i => str((b.facs || [])[i], 28, "Faction"));
    const base = liveBase(b.base), { id, key } = liveNew();
    await q("INSERT INTO cl_live(id,key,scen,names,facs,base,devs) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [id, sha(key), b.scen, JSON.stringify(names), JSON.stringify(facs), JSON.stringify(base), JSON.stringify(/^[\w-]{6,24}$/.test(b.dev || "") ? [b.dev] : [])]);
    return { id, key };
  },

  // A league game: either player opens (or joins) the live game for their match with their league link.
  async live_league(b) {
    const { m, me, league } = await myMatch(b);
    if (m.status !== "open") fail(409, "A result has already been sent for this game.");
    const sc = await matchScenario(league, m);
    if (!sc) fail(409, "Choose this game's scenario first.");
    const ex = await q("SELECT * FROM cl_live WHERE match_id=$1 AND final IS NULL AND updated_at > now() - interval '2 days' ORDER BY created_at DESC LIMIT 1", [m.id]);
    let L = ex.rows[0], key;
    if (L && L.scen !== sc) { await q("DELETE FROM cl_live WHERE id=$1", [L.id]); L = null; }
    const pl = (await q("SELECT id,name,faction FROM cl_players WHERE id = ANY($1)", [[m.p1, m.p2]])).rows, P = Object.fromEntries(pl.map(p => [p.id, p]));
    if (!L) {
      const base = liveBase(b.base), n = liveNew(); key = n.key;
      // league games keep their key (like the league's own player links) so both players get the same one
      await q("INSERT INTO cl_live(id,key,lkey,scen,names,facs,base,league_id,match_id,players) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [n.id, sha(key), key, sc, JSON.stringify([P[m.p1].name, P[m.p2].name]), JSON.stringify([P[m.p1].faction, P[m.p2].faction]), JSON.stringify(base), league.id, m.id, JSON.stringify([me])]);
      L = (await q("SELECT * FROM cl_live WHERE id=$1", [n.id])).rows[0];
      await notify(league.id, [m.p1 === me ? m.p2 : m.p1], { title: league.name, body: `${P[me].name} started a live game for round ${m.round} (${NAMES[sc]}). Open the round and tap Join live game to score it together.`, tag: "live" + m.id });
    } else {
      key = L.lkey;
      await q("UPDATE cl_live SET players = CASE WHEN players ? $2 THEN players ELSE players || $3::jsonb END WHERE id=$1", [L.id, me, JSON.stringify([me])]);
    }
    return { id: L.id, key, ...liveMeta(L) };
  },

  async live_pull(b) {
    const L = await liveGet(b);
    await liveSeen(L, b.dev);
    return livePull(L, Number.isInteger(b.since) && b.since >= 0 ? b.since : 0, b.since === 0 || b.meta === true);
  },

  async live_push(b) {
    const ops = Array.isArray(b.ops) ? b.ops : [];
    if (ops.length > 50) fail(413, "Too many changes at once.");
    const clean = ops.map(o => ({ cid: o.cid, op: liveOp(o) }));
    const L = await tx(async c => {
      const L = await liveGet(b, true, c);
      if (L.final) fail(409, "This game has already been finished.");
      if (L.seq + clean.length > MAX_LIVE_OPS) fail(413, "This live game is full.");
      let seq = L.seq;
      for (const o of clean) {
        const r = await c.query("INSERT INTO cl_live_ops(live,n,cid,op) VALUES($1,$2,$3,$4) ON CONFLICT (live,cid) DO NOTHING", [L.id, seq + 1, o.cid, JSON.stringify(o.op)]);
        if (r.rowCount) seq++;
      }
      await c.query("UPDATE cl_live SET seq=$2, updated_at=now() WHERE id=$1", [L.id, seq]);
      L.seq = seq; return L;
    });
    await liveSeen(L, b.dev);
    return livePull(L, Number.isInteger(b.since) && b.since >= 0 ? b.since : 0, false);
  },

  // Finish: saves the final score for both phones. For a league game it goes in as an agreed
  // result when both players scored it together, otherwise it's sent for the opponent to confirm.
  async live_finish(b) {
    const t = Array.isArray(b.t) ? b.t : []; int(t[0], 0, 999, "Score"); int(t[1], 0, 999, "Score");
    const res = b.result && typeof b.result === "object" ? b.result : {};
    const L = await liveGet(b);
    if (L.final) return { final: L.final, already: true };
    let league = null, agreed = false, me = null, m = null;
    if (L.match_id) {
      const who = await myMatch({ token: b.token, match: L.match_id }); league = who.league; me = who.me; m = who.m;
      if (m.status === "confirmed") fail(409, "This match already has a confirmed result.");
      agreed = [m.p1, m.p2].every(p => (L.players || []).includes(p));
    }
    const result = { scen: L.scen, r: Array.isArray(res.r) ? res.r : null, names: L.names, facs: L.facs, at: typeof res.at === "string" ? res.at.slice(0, 40) : new Date().toISOString(), live: true };
    const json = JSON.stringify(result); if (json.length > MAX_RESULT) fail(413, "That result is too large.");
    const final = { t, by: String(b.dev || "").slice(0, 24), at: new Date().toISOString(), agreed };
    const u = await q("UPDATE cl_live SET final=$2, updated_at=now() WHERE id=$1 AND final IS NULL", [L.id, JSON.stringify(final)]);
    if (!u.rowCount) return { final: (await liveGet(b)).final, already: true };
    if (m) {
      await q(`UPDATE cl_matches SET status=$6,t1=$2,t2=$3,result=$4,submitted_by=$5,submitted_at=now(),confirmed_at=${agreed ? "now()" : "NULL"},note=NULL WHERE id=$1`,
        [m.id, t[0], t[1], json, me, agreed ? "confirmed" : "submitted"]);
      const N = await names(league.id);
      await notify(league.id, [m.p1 === me ? m.p2 : m.p1], { title: league.name, body: agreed ? `Round ${m.round} finished: ${score(N, m, t)}. The result is in, agreed by both of you.` : `${N[me]} sent a result for round ${m.round}: ${score(N, m, t)}. Tap to confirm or dispute it.`, tag: "m" + m.id });
      return { final, agreed, ...(await view(b.token)) };
    }
    return { final };
  },

  async push_key() { return { key: (await vapid()).publicKey }; },

  async push_on(b) {
    const who = await whoIs(b.token), sub = b.sub || {}, keys = sub.keys || {};
    let host; try { const u = new URL(sub.endpoint); if (u.protocol !== "https:") throw 0; host = u.hostname; } catch (e) { fail(400, "That notification subscription isn't valid."); }
    if (!PUSH_HOSTS.test(host) && !(process.env.PUSH_MOCK_FILE && host === "push.test")) fail(400, "Notifications from this browser aren't supported.");
    if (sub.endpoint.length > 1000 || typeof keys.p256dh !== "string" || typeof keys.auth !== "string" || keys.p256dh.length > 200 || keys.auth.length > 100) fail(400, "That notification subscription isn't valid.");
    const app = typeof b.app === "string" ? b.app.split("#")[0] : "";
    if (!/^https?:\/\/[^\s]{1,300}$/.test(app)) fail(400, "Missing app address.");
    const holder = who.role === "admin" ? "admin:" + who.league.id : who.me;
    await q(`INSERT INTO cl_push(endpoint,holder,league_id,sub,app_url) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (endpoint,holder) DO UPDATE SET sub=EXCLUDED.sub, app_url=EXCLUDED.app_url`,
      [sub.endpoint, holder, who.league.id, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }), app]);
    return { ok: true };
  },

  async push_off(b) {
    const who = await whoIs(b.token);
    const holder = who.role === "admin" ? "admin:" + who.league.id : who.me;
    await q("DELETE FROM cl_push WHERE endpoint=$1 AND holder=$2", [String(b.endpoint || ""), holder]);
    return { ok: true };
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
