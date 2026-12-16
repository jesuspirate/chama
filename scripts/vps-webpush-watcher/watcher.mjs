// ══════════════════════════════════════════════════════════════════════════
// Chama A6 — VPS web-push watcher  (brief: design/mockups/chama-a6-vps-webpush-brief.md)
// ══════════════════════════════════════════════════════════════════════════
//
// The one job: stay subscribed to the Chama Nostr band while every client is
// closed, and when a state event carries a registered opaque watch-tag, send an
// opaque tagged wake-up to the endpoints that registered it. That's all.
//
// ⭐ THE INVARIANT (non-negotiable): this process learns nothing linkable.
//    It stores only { opaque watch-tag -> [ push endpoint ] }. No pubkey, no
//    escrow id, no amount, no counterparty, no event body — in memory, on disk,
//    or in logs. A subpoena of this box must not answer "who traded with whom".
//    Everything below is written to keep that true; do not add "helpful" logging.
//
// Transport-agnostic by construction: a push endpoint is just a URL, so the same
// store also holds UnifiedPush endpoints for the de-Googled Android follow-on.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import webpush from "web-push";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import WebSocket from "ws";
import { validSubscription, sanitizeSubscription, subscriptionsMatch, endpointKeyOf, createFcmSender, deliveryHttpStatus } from "./delivery.mjs";
import { subscribeWakeBand } from "./relay-subscription.mjs";
import { freshWake, communityWakeSlugs } from "./wake-policy.mjs";

useWebSocketImplementation(WebSocket);

function requireEnv(name) {
  const v = process.env[name];
  if (!v) { console.error(`[watcher] missing required env ${name}`); process.exit(1); }
  return v;
}

// ── Config (all from env; nothing sensitive is hard-coded) ─────────────────
const VAPID_PUBLIC = requireEnv("VAPID_PUBLIC");
const VAPID_PRIVATE = requireEnv("VAPID_PRIVATE");
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:ops@chama.community";
const RELAYS = (process.env.CHAMA_RELAYS || "wss://relay.chama.community")
  .split(",").map(s => s.trim()).filter(Boolean);
const PORT = Number(process.env.PORT || 8890);
const BIND = process.env.BIND || "127.0.0.1"; // behind Caddy; never bind public directly
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "https://getchama.app,https://chama.community")
  .split(",").map(s => s.trim()).filter(Boolean);
const STORE_PATH = process.env.STORE_PATH ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "registrations.json");

// Chama reserves the whole 38100–38199 protocol band (docs/RELAY_OPERATIONS.md).
const KIND_LO = 38100, KIND_HI = 38199;
const CHAMA_KINDS = Array.from({ length: KIND_HI - KIND_LO + 1 }, (_, i) => KIND_LO + i);

const PUSH_ENDPOINT_HOSTS = (process.env.PUSH_ENDPOINT_HOSTS || "").split(",").map(s => s.trim()).filter(Boolean);
const sendFcm = createFcmSender(process.env.FCM_SERVICE_ACCOUNT_FILE);
const connectedAt = Date.now();
const seenEventIds = new Set();

const REG_TTL_MS = 30 * 24 * 3600 * 1000;   // registrations expire after 30 days idle
const MAX_TAGS_PER_REGISTER = 200;           // abuse cap (per-request AND cumulative per endpoint)
const MAX_ENDPOINTS = 50_000;                // global memory/disk cap
const MAX_BUCKETS = 10_000;                  // rate-limit map cap
const MAX_LAST_SENT = 10_000;                // delivery/cooldown dedup cap
const WAKE_CONCURRENCY = 16;                 // bounded parallel outbound push fan-out
const MAX_BODY_BYTES = 16 * 1024;

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

// Opaque community wake-tag — identical formula to the client's
// deriveCommunityWakeTag: base64url(sha256("chama:community-wake:v1:"+slug))[:16].
// Lets a CREATE in community X wake everyone watching X, without the watcher
// learning what they want. slug is already public on the relay.
function communityWakeTag(slug) {
  const digest = crypto.createHash("sha256").update(`chama:community-wake:v1:${String(slug).trim().toLowerCase()}`).digest();
  return digest.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 16);
}

// ── Store: tag -> Map(endpointKey -> { subscription, expiresAt }) ──────────
const byTag = new Map();
const tagsByEndpoint = new Map();
// Endpoints exist independently of watches so a fresh enable can receive /test.
const byEndpoint = new Map();
const lastSent = new Map(); // event + endpoint delivery dedup, plus endpoint test cooldown

function rememberSent(key, now) {
  lastSent.set(key, now);
  if (lastSent.size > MAX_LAST_SENT) lastSent.delete(lastSent.keys().next().value);
}

function addRegistration(rawSubscription, tags, stored = null) {
  const subscription = sanitizeSubscription(rawSubscription);
  const key = endpointKeyOf(subscription);
  if (!key) return { ok: false, status: 400, error: "bad endpoint" };
  const previous = byEndpoint.get(key);
  if (previous && !stored && !subscriptionsMatch(previous.subscription, subscription)) {
    return { ok: false, status: 403, error: "credential mismatch" };
  }
  if (!previous && !stored && byEndpoint.size >= MAX_ENDPOINTS) {
    return { ok: false, status: 503, error: "capacity reached" };
  }
  const existingSet = tagsByEndpoint.get(key) || new Set();
  let newCount = 0;
  for (const tag of new Set(tags)) {
    if (!existingSet.has(tag)) newCount++;
  }
  if (existingSet.size + newCount > MAX_TAGS_PER_REGISTER) {
    return { ok: false, status: 400, error: "too many tags" };
  }
  const expiresAt = stored?.expiresAt ?? Date.now() + REG_TTL_MS;
  const registeredAt = previous?.registeredAt ?? stored?.registeredAt ?? Date.now();
  byEndpoint.set(key, { subscription, expiresAt, registeredAt });
  let added = 0;
  for (const tag of tags) {
    let m = byTag.get(tag);
    if (!m) { m = new Map(); byTag.set(tag, m); }
    if (!m.has(key)) added++;
    m.set(key, { subscription, expiresAt, registeredAt: m.get(key)?.registeredAt ?? registeredAt });
    existingSet.add(tag);
  }
  tagsByEndpoint.set(key, existingSet);
  return { ok: true, added };
}

function removeRegistration(rawSubscription, tags) {
  const subscription = sanitizeSubscription(rawSubscription);
  const key = endpointKeyOf(subscription);
  if (!key) return { ok: false, status: 400, error: "bad endpoint" };
  const existing = byEndpoint.get(key);
  if (existing && !subscriptionsMatch(existing.subscription, subscription)) {
    return { ok: false, status: 403, error: "credential mismatch" };
  }
  const set = tagsByEndpoint.get(key);
  for (const tag of tags) {
    const m = byTag.get(tag);
    if (m) { m.delete(key); if (m.size === 0) byTag.delete(tag); }
    set?.delete(tag);
  }
  if (set && set.size === 0) { tagsByEndpoint.delete(key); byEndpoint.delete(key); }
  return { ok: true };
}

function pruneEndpoint(key) {
  const set = tagsByEndpoint.get(key);
  if (set) {
    for (const tag of set) {
      const m = byTag.get(tag);
      if (m) { m.delete(key); if (m.size === 0) byTag.delete(tag); }
    }
    tagsByEndpoint.delete(key);
  }
  byEndpoint.delete(key);
}

function expireSweep() {
  const now = Date.now();
  for (const [tag, m] of byTag) {
    for (const [key, rec] of m) {
      if (rec.expiresAt <= now) { m.delete(key); tagsByEndpoint.get(key)?.delete(tag); }
    }
    if (m.size === 0) byTag.delete(tag);
  }
  for (const [key, rec] of byEndpoint) {
    if (rec.expiresAt <= now) pruneEndpoint(key);
  }
  persist();
}

// ── Persistence (survive restarts). Opaque endpoints + tags only. ──────────
let persistSeq = 0;
function persist() {
  const tmp = `${STORE_PATH}.tmp.${process.pid}.${++persistSeq}`;
  try {
    const rows = [];
    for (const [key, rec] of byEndpoint) {
      rows.push({ subscription: rec.subscription, tags: [...(tagsByEndpoint.get(key) || [])], expiresAt: rec.expiresAt, registeredAt: rec.registeredAt });
    }
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, rows }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, STORE_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    console.warn("[watcher] persist failed:", e.message);
  }
}

function loadStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) return;
    const { rows } = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    const now = Date.now();
    for (const row of rows || []) {
      if (!validSubscription(row?.subscription, PUSH_ENDPOINT_HOSTS) || row.expiresAt <= now || !validTags(row.tags)) continue;
      addRegistration(row.subscription, row.tags, row);
    }
    console.log(`[watcher] loaded ${tagsByEndpoint.size} endpoint(s), ${byTag.size} tag(s)`);
  } catch (e) { console.warn("[watcher] load failed:", e.message); }
}

// Keep a bounded owner-readable copy beside the store when journal access
// is restricted. These lines contain only short opaque tags, never endpoints.
function logWake(line) {
  console.log(line);
  try {
    const file = path.join(path.dirname(STORE_PATH), "wake-delivery.log");
    if (fs.existsSync(file) && fs.statSync(file).size >= 1024 * 1024) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch { console.warn("[watcher] delivery log unavailable"); }
}

// ── Delivery ───────────────────────────────────────────────────────────────
async function wake(tag, createdAt, eventId) {
  const m = byTag.get(tag);
  if (!m) return;
  const targets = [];
  const checkNow = Date.now();
  for (const [key, rec] of m) {
    if (rec.expiresAt <= checkNow || !freshWake(createdAt, connectedAt, rec.registeredAt, checkNow)) continue;
    const dedupKey = `${eventId} ${key}`;
    if (lastSent.has(dedupKey)) continue;
    rememberSent(dedupKey, checkNow);
    targets.push([key, rec]);
  }
  if (targets.length === 0) return;

  let pruned = false;
  for (let i = 0; i < targets.length; i += WAKE_CONCURRENCY) {
    const batch = targets.slice(i, i + WAKE_CONCURRENCY);
    await Promise.allSettled(batch.map(async ([key, rec]) => {
      const sentAt = Date.now();
      try {
        // Payload contains only the registered opaque tag and freshness time.
        let response;
        if (rec.subscription.transport === "fcm") response = await sendFcm(rec.subscription, undefined, [tag]);
        else {
          const payload = JSON.stringify({ wake: 1, sentAt, tags: [tag] });
          response = await webpush.sendNotification(rec.subscription, payload, { TTL: 120, urgency: "high", timeout: 10_000 });
        }
        logWake(`wake ${tag.slice(0, 7)} ${rec.subscription.transport || "webpush"} sent ${Date.now() - sentAt}ms http=${deliveryHttpStatus(response)}`);
      } catch (err) {
        logWake(`wake ${tag.slice(0, 7)} ${rec.subscription.transport || "webpush"} failed ${Date.now() - sentAt}ms http=${deliveryHttpStatus(err)}`);
        const code = err?.statusCode;
        if (code === 404 || code === 410) {
          pruneEndpoint(key); // dead endpoint
          pruned = true;
        } else {
          console.warn("[watcher] push send error status:", deliveryHttpStatus(err));
        }
      }
    }));
  }
  if (pruned) persist();
}

// ── Nostr subscription (broad band, match #w locally) ──────────────────────
// Subscribing to the whole band and matching the opaque tag in-process (rather
// than putting thousands of #w values in the filter) is simpler and more robust:
// registrations change constantly, and re-issuing REQs on every change would
// thrash the relay. We only ever MATCH on tags; we never store the event.
const pool = new SimplePool({ enablePing: true, enableReconnect: true });
let sub = null;
let relayReady = false;

function startNostr() {
  const sinceSec = Math.floor(Date.now() / 1000); // only new transitions
  sub = subscribeWakeBand(pool, RELAYS, CHAMA_KINDS, sinceSec, {
    onevent(evt) {
      if (!freshWake(evt.created_at, connectedAt, 0) || seenEventIds.has(evt.id)) return;
      seenEventIds.add(evt.id);
      if (seenEventIds.size > 10_000) seenEventIds.delete(seenEventIds.values().next().value);
      const tags = evt.tags;
      for (const tag of tags) {
        if (tag[0] === "w" && tag[1]) void wake(tag[1], evt.created_at, evt.id);
      }
      for (const slug of communityWakeSlugs(evt)) {
        void wake(communityWakeTag(slug), evt.created_at, evt.id);
      }
    },
    oneose() { relayReady = true; /* live tail continues */ },
  });
  console.log(`[watcher] subscribed to ${RELAYS.length} relay(s), kinds ${KIND_LO}-${KIND_HI}`);
}

// ── HTTP API (register / unregister / health) ──────────────────────────────
const buckets = new Map(); // ip -> { tokens, ts }
function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    // Behind a single trusted reverse proxy (Caddy), the rightmost entry is
    // the proxy-appended peer IP; leftmost entries are client-spoofable.
    const parts = xff.split(",").map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return String(req.socket.remoteAddress || "");
}
function rateOk(ip) {
  const now = Date.now();
  if (!buckets.has(ip) && buckets.size >= MAX_BUCKETS) {
    for (const [k, rec] of buckets) {
      if (now - rec.ts > 60_000) buckets.delete(k);
    }
    while (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
  }
  const b = buckets.get(ip) || { tokens: 30, ts: now };
  b.tokens = Math.min(30, b.tokens + (now - b.ts) / 1000); // ~1/s refill, burst 30
  b.ts = now;
  if (b.tokens < 1) { buckets.set(ip, b); return false; }
  b.tokens -= 1; buckets.set(ip, b); return true;
}

function cors(res, origin) {
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", c => { n += c.length; if (n > MAX_BODY_BYTES) { reject(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("expected JSON object"));
          return;
        }
        resolve(parsed);
      } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function validTags(v) {
  return Array.isArray(v) && v.length <= MAX_TAGS_PER_REGISTER &&
    v.every(t => typeof t === "string" && t.length > 0 && t.length <= 64);
}

const server = http.createServer(async (req, res) => {
  try {
    const origin = req.headers.origin;
    cors(res, origin);
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, endpoints: tagsByEndpoint.size, tags: byTag.size, relays: RELAYS.length, connectedRelays: [...pool.listConnectionStatus().values()].filter(Boolean).length, relayReady }));
    }

    if (req.method === "POST" && req.url === "/test") {
      const ip = clientIp(req);
      if (!rateOk(ip)) { res.writeHead(429); return res.end(); }
      let body;
      try { body = await readJson(req); } catch { res.writeHead(400); return res.end(); }
      if (!validSubscription(body.endpoint, PUSH_ENDPOINT_HOSTS) || !/^[a-f0-9]{32}$/.test(body.nonce || "")) {
        res.writeHead(400); return res.end();
      }
      const subClean = sanitizeSubscription(body.endpoint);
      const key = endpointKeyOf(subClean);
      const rec = byEndpoint.get(key);
      if (!rec || rec.expiresAt <= Date.now() || !subscriptionsMatch(rec.subscription, subClean)) {
        res.writeHead(404); return res.end();
      }
      const cooldown = `test ${key}`;
      const now = Date.now();
      if (now - (lastSent.get(cooldown) || 0) < 30_000) { res.writeHead(429); return res.end(); }
      rememberSent(cooldown, now);
      try {
        if (rec.subscription.transport === "fcm") await sendFcm(rec.subscription, body.nonce);
        else await webpush.sendNotification(rec.subscription,
          JSON.stringify({ wake: 1, sentAt: Date.now(), test: body.nonce }),
          { TTL: 30, urgency: "high", timeout: 10_000 });
        res.writeHead(204);
      } catch { res.writeHead(502); }
      return res.end();
    }

    if (req.method === "POST" && (req.url === "/register" || req.url === "/unregister")) {
      const ip = clientIp(req);
      if (!rateOk(ip)) { res.writeHead(429); return res.end("slow down"); }
      let body;
      try { body = await readJson(req); } catch { res.writeHead(400); return res.end("bad body"); }
      if (!validSubscription(body.endpoint, PUSH_ENDPOINT_HOSTS) || !validTags(body.tags)) { res.writeHead(400); return res.end("bad fields"); }
      if (req.url === "/register" && body.endpoint.transport === "fcm" && !process.env.FCM_SERVICE_ACCOUNT_FILE) {
        res.writeHead(503); return res.end("transport unavailable");
      }
      const outcome = req.url === "/register"
        ? addRegistration(body.endpoint, body.tags)
        : removeRegistration(body.endpoint, body.tags);
      if (!outcome.ok) { res.writeHead(outcome.status); return res.end(outcome.error); }
      persist();
      res.writeHead(204); return res.end();
    }

    res.writeHead(404); res.end("not found");
  } catch (err) {
    console.warn("[watcher] unexpected request error:", err?.message || "unknown");
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end("internal error");
  }
});

// ── Boot ────────────────────────────────────────────────────────────────────
loadStore();
startNostr();
setInterval(expireSweep, 3600 * 1000).unref();
server.listen(PORT, BIND, () => console.log(`[watcher] listening on ${BIND}:${server.address().port}`));

function shutdown() { try { sub?.close(); } catch {} try { pool.close(RELAYS); } catch {} persist(); process.exit(0); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
