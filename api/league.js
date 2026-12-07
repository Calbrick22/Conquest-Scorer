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
DROP TABLE IF EXISTS cl_live_ops, cl_live;
CREATE TABLE IF NOT EXISTS cl_watch(
  id text PRIMARY KEY, wkey text NOT NULL, hkey text, vkey text NOT NULL, scen text NOT NULL, names jsonb NOT NULL, facs jsonb NOT NULL,
  state jsonb NOT NULL, rev int NOT NULL DEFAULT 0, league_id text REFERENCES cl_leagues(id) ON DELETE CASCADE, match_id text, host text,
  viewers jsonb NOT NULL DEFAULT '[]', final jsonb, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS cl_watch_match ON cl_watch(match_id) WHERE final IS NULL;`;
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
  const lv = await q(`SELECT match_id, host FROM cl_watch WHERE league_id=$1 AND final IS NULL AND updated_at > now() - interval '${WATCH_IDLE}'`, [league.id]);
  const liveM = new Map(lv.rows.map(x => [x.match_id, x.host]));
  const matches = ms.rows.map(m => {
    const mine = me && (m.p1 === me || m.p2 === me), side = mine ? (m.p1 === me ? 1 : 2) : 0;
    const l1 = !!m.list1_at, l2 = !!m.list2_at, both = l1 && l2;
    const out = { id: m.id, round: m.round, p1: m.p1, p2: m.p2, status: m.status, t: m.t1 == null ? null : [m.t1, m.t2],
      submittedBy: m.submitted_by, submittedAt: m.submitted_at, confirmedAt: m.confirmed_at, note: m.note,
      result: m.status === "open" ? null : m.result, lists: { locked: [l1, l2] }, scenario: m.scenario || null, live: m.status === "open" && liveM.get(m.id) || null };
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
// ---------- live scoreboard: one scorer, anyone with the watch link can follow ----------
// The scorer's phone sends the whole scoreboard after each change; viewers fetch it when it
// changes. Only the scorer (who holds the write key) can change it.
const WATCH_IDLE = "6 hours", W_ID = /^[\w-]{8,24}$/, W_KEY = /^[\w-]{16,48}$/;
const wsha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
function wState(st) {
  if (!st || typeof st !== "object" || !Array.isArray(st.r) || st.r.length !== 10 || !Number.isInteger(st.cur) || st.cur < 0 || st.cur > 9) fail(400, "That scoreboard isn't valid.");
  st.r.forEach(r => { if (!r || typeof r !== "object" || !Array.isArray(r.z) || !Array.isArray(r.c) || r.c.length !== 2) fail(400, "That scoreboard isn't valid."); });
  const out = { r: st.r, cur: st.cur };
  if (JSON.stringify(out).length > 40000) fail(413, "That scoreboard is too large.");
  return out;
}
async function wGet(b, write) {
  if (!W_ID.test(b.id || "") || !W_KEY.test((write ? b.wkey : b.key) || "")) fail(404, "This live scoreboard link isn't valid.");
  const W = (await q("SELECT * FROM cl_watch WHERE id=$1", [b.id])).rows[0];
  const k = write ? b.wkey : b.key;
  const okW = W && crypto.timingSafeEqual(Buffer.from(W.wkey), Buffer.from(wsha(k)));
  const okV = W && !write && k.length === W.vkey.length && crypto.timingSafeEqual(Buffer.from(W.vkey), Buffer.from(k));
  if (!okW && !okV) fail(404, "This live scoreboard has ended or the link isn't valid.");
  return W;
}
async function liveBusy(matchId) {
  const r = await q(`SELECT 1 FROM cl_watch WHERE match_id=$1 AND final IS NULL AND rev>0 AND updated_at > now() - interval '${WATCH_IDLE}' LIMIT 1`, [matchId]);
  if (r.rows[0]) fail(409, "This game is being scored live right now, so its scenario can't change.");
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
    await q(`UPDATE cl_watch SET final=$2 WHERE match_id=$1 AND final IS NULL`, [m.id, JSON.stringify({ ended: true, at: new Date().toISOString() })]);
    await q("UPDATE cl_matches SET status='confirmed',t1=$2,t2=$3,result=$4,submitted_by='admin',submitted_at=COALESCE(submitted_at,now()),confirmed_at=now(),note=NULL WHERE id=$1",
      [m.id, t[0], t[1], keep ? JSON.stringify(m.result) : null]);
    const N = await names(league.id);
    await notify(league.id, [m.p1, m.p2], { title: league.name, body: `The organiser set the round ${m.round} result: ${score(N, m, t)}.`, tag: "m" + m.id });
    return view(b.token);
  },

  async reset_match(b) {
    const { m, league } = await adminMatch(b);
    await q(`UPDATE cl_watch SET final=$2 WHERE match_id=$1 AND final IS NULL`, [m.id, JSON.stringify({ ended: true, at: new Date().toISOString() })]);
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

  // Share a friendly game's scoreboard: returns a write key (the scorer's) and a view key (for the link).
  async watch_create(b) {
    if (!SCENARIOS.includes(b.scen)) fail(400, "Unknown scenario.");
    const names = [0, 1].map(i => str((b.names || [])[i], 20, "Name")), facs = [0, 1].map(i => str((b.facs || [])[i], 28, "Faction"));
    const st = wState(b.state), id = crypto.randomBytes(9).toString("base64url"), wkey = token(), vkey = token();
    await q("INSERT INTO cl_watch(id,wkey,vkey,scen,names,facs,state) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, wsha(wkey), vkey, b.scen, JSON.stringify(names), JSON.stringify(facs), JSON.stringify(st)]);
    return { id, wkey, vkey };
  },

  // League game: the first player to start it is the scorer; the other gets a view key.
  // Without start, it only looks for a game already being scored.
  async watch_league(b) {
    const { m, me, league } = await myMatch(b);
    const ex = (await q(`SELECT * FROM cl_watch WHERE match_id=$1 AND final IS NULL AND updated_at > now() - interval '${WATCH_IDLE}' ORDER BY created_at DESC LIMIT 1`, [m.id])).rows[0];
    const N = await names(league.id);
    if (ex) return ex.host === me ? { role: "host", id: ex.id, wkey: ex.hkey, vkey: ex.vkey, scen: ex.scen } : { role: "viewer", id: ex.id, vkey: ex.vkey, host: N[ex.host], scen: ex.scen };
    if (!b.start) return { role: null };
    if (m.status !== "open") fail(409, "A result has already been sent for this game.");
    const sc = await matchScenario(league, m);
    if (!sc) fail(409, "Choose this game's scenario first.");
    if (b.scen && b.scen !== sc) fail(409, "This game is being played on a different scenario. Refresh the league and try again.");
    const pl = (await q("SELECT id,name,faction FROM cl_players WHERE id = ANY($1)", [[m.p1, m.p2]])).rows, P = Object.fromEntries(pl.map(p => [p.id, p]));
    const st = wState(b.state), id = crypto.randomBytes(9).toString("base64url"), wkey = token(), vkey = token();
    await q("INSERT INTO cl_watch(id,wkey,hkey,vkey,scen,names,facs,state,league_id,match_id,host) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [id, wsha(wkey), wkey, vkey, sc, JSON.stringify([P[m.p1].name, P[m.p2].name]), JSON.stringify([P[m.p1].faction, P[m.p2].faction]), JSON.stringify(st), league.id, m.id, me]);
    await notify(league.id, [m.p1 === me ? m.p2 : m.p1], { title: league.name, body: `${N[me]} is scoring your round ${m.round} game (${NAMES[sc]}) live. Open the round and tap Watch live to follow the score.`, tag: "w" + m.id });
    return { role: "host", id, wkey, vkey, scen: sc };
  },

  async watch_push(b) {
    const st = wState(b.state);
    const W = await wGet(b, true);
    if (W.final) fail(409, "This live scoreboard has ended.");
    const r = await q("UPDATE cl_watch SET state=$2, rev=rev+1, updated_at=now() WHERE id=$1 AND final IS NULL RETURNING rev, jsonb_array_length(viewers) AS v", [W.id, JSON.stringify(st)]);
    if (!r.rows[0]) fail(409, "This live scoreboard has ended.");
    return { rev: r.rows[0].rev, viewers: r.rows[0].v };
  },

  async watch_pull(b) {
    const W = await wGet(b, false);
    if (/^[\w-]{6,24}$/.test(b.dev || "") && !(W.viewers || []).includes(b.dev) && (W.viewers || []).length < 30) {
      await q("UPDATE cl_watch SET viewers = viewers || $2::jsonb WHERE id=$1 AND NOT viewers ? $3", [W.id, JSON.stringify([b.dev]), b.dev]);
      W.viewers = [...(W.viewers || []), b.dev];
    }
    const since = Number.isInteger(b.since) ? b.since : -1;
    const out = { rev: W.rev, viewers: (W.viewers || []).length, final: W.final || null, updated: W.updated_at, stale: !W.final && Date.now() - new Date(W.updated_at) > 6 * 3600e3 };
    if (W.rev !== since) Object.assign(out, { state: W.state, scen: W.scen, names: W.names, facs: W.facs, league: !!W.match_id });
    return out;
  },

  // The scorer finished (with the final score) or stopped sharing.
  async watch_end(b) {
    const W = await wGet(b, true);
    const t = Array.isArray(b.t) && b.t.length === 2 && b.t.every(x => Number.isInteger(x) && x >= 0 && x <= 999) ? b.t : null;
    const final = t ? { t, at: new Date().toISOString() } : { ended: true, at: new Date().toISOString() };
    if (t && b.state) await q("UPDATE cl_watch SET state=$2, rev=rev+1 WHERE id=$1 AND final IS NULL", [W.id, JSON.stringify(wState(b.state))]);
    await q("UPDATE cl_watch SET final=$2, updated_at=now() WHERE id=$1 AND final IS NULL", [W.id, JSON.stringify(final)]);
    return { ok: true };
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
    // Usually an older copy of the app still open on a phone, asking for something the server no longer does.
    if (!act) fail(400, "The app on this device is out of date. Close it completely and open it again to update, then try again.");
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
