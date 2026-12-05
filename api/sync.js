/* Conquest Scenario Scorer: cross-device sync API (Vercel function + Postgres).
   The app encrypts everything before upload with a key that never leaves the
   user's devices, so this server only ever stores opaque keys and ciphertext.

   A "space" is one person's synced copy. The sync link holds the space id and
   a secret; devices derive an auth token from the secret (sent here) and an
   encryption key (never sent). Items carry a global revision number so each
   device can pull just what changed since its last sync. */
const { Pool } = require("pg");
const crypto = require("crypto");

const MAX_ITEMS_PER_PUSH = 100, MAX_ITEM = 400000, MAX_ITEMS_PER_SPACE = 20000, PAGE = 300;

let pool, ready;
const db = () => pool || (pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }));
const q = (text, params) => db().query(text, params);
const SCHEMA = `
CREATE SEQUENCE IF NOT EXISTS cl_sync_rev;
CREATE TABLE IF NOT EXISTS cl_sync_spaces(
  id text PRIMARY KEY, auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), used_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS cl_sync_items(
  space text NOT NULL REFERENCES cl_sync_spaces(id) ON DELETE CASCADE, k text NOT NULL,
  rev bigint NOT NULL, data text NOT NULL, PRIMARY KEY(space, k));
CREATE INDEX IF NOT EXISTS cl_sync_items_rev ON cl_sync_items(space, rev);`;
const ensure = () => ready || (ready = q(SCHEMA).catch(e => { ready = null; throw e; }));

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new Fail(status, msg); };
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const ID = /^[\w-]{16,40}$/, AUTH = /^[\w-]{40,64}$/, KEY = /^[\w-]{10,64}$/;

async function space(b) {
  if (!ID.test(b.id || "") || !AUTH.test(b.auth || "")) fail(404, "This sync link isn't valid.");
  const r = await q("SELECT auth FROM cl_sync_spaces WHERE id=$1", [b.id]);
  const row = r.rows[0];
  if (!row || !crypto.timingSafeEqual(Buffer.from(row.auth), Buffer.from(sha(b.auth)))) fail(404, "This sync link isn't valid, or the synced copy was deleted.");
  return b.id;
}

const ACTIONS = {
  async create(b) {
    if (!ID.test(b.id || "") || !AUTH.test(b.auth || "")) fail(400, "Bad sync id.");
    const r = await q("INSERT INTO cl_sync_spaces(id,auth) VALUES($1,$2) ON CONFLICT DO NOTHING", [b.id, sha(b.auth)]);
    if (!r.rowCount) fail(409, "That sync id is already taken.");
    return { ok: true };
  },
  async pull(b) {
    const id = await space(b);
    const since = Number.isInteger(b.since) && b.since >= 0 ? b.since : 0;
    const r = await q("SELECT k, rev, data FROM cl_sync_items WHERE space=$1 AND rev>$2 ORDER BY rev LIMIT $3", [id, since, PAGE]);
    q("UPDATE cl_sync_spaces SET used_at=now() WHERE id=$1 AND used_at < now() - interval '1 day'", [id]).catch(() => {});
    const items = r.rows.map(x => ({ k: x.k, rev: Number(x.rev), data: x.data }));
    return { items, max: items.length ? items[items.length - 1].rev : since, more: items.length === PAGE };
  },
  async push(b) {
    const id = await space(b);
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return { ok: true };
    if (items.length > MAX_ITEMS_PER_PUSH) fail(413, "Too many items in one push.");
    items.forEach(it => {
      if (!it || !KEY.test(it.k || "") || typeof it.data !== "string" || !/^[\w-]+$/.test(it.data)) fail(400, "Bad sync item.");
      if (it.data.length > MAX_ITEM) fail(413, "A synced item is too large.");
    });
    const n = await q("SELECT count(*)::int AS n FROM cl_sync_items WHERE space=$1", [id]);
    if (n.rows[0].n + items.length > MAX_ITEMS_PER_SPACE) fail(413, "Your synced copy is full.");
    await q(`INSERT INTO cl_sync_items(space,k,rev,data)
      SELECT $1, t.k, nextval('cl_sync_rev'), t.d FROM unnest($2::text[], $3::text[]) AS t(k, d)
      ON CONFLICT (space, k) DO UPDATE SET rev=EXCLUDED.rev, data=EXCLUDED.data`,
      [id, items.map(i => i.k), items.map(i => i.data)]);
    return { ok: true };
  },
  async delete(b) {
    const id = await space(b);
    await q("DELETE FROM cl_sync_spaces WHERE id=$1", [id]);
    return { deleted: true };
  }
};

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
  let raw = ""; for await (const chunk of req) { raw += chunk; if (raw.length > 4400000) fail(413, "Request too large."); }
  return JSON.parse(raw || "{}");
}
const send = (res, status, obj) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); };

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
    if (!process.env.DATABASE_URL) fail(500, "The sync server has no database set up (DATABASE_URL is missing).");
    await ensure();
    send(res, 200, await act(b));
  } catch (e) {
    if (e instanceof Fail) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: "The sync server hit an error. Try again in a moment." });
  }
};
