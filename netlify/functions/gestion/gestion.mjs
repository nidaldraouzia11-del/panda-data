// PANDA order desk API.
// Netlify env vars: ZR_API_KEY, ZR_TENANT (already set), GESTION_ADMIN_CODE (10+ chars), SHOPIFY_WEBHOOK_SECRET
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { getStore } from "./blobs.mjs";
import { makeCore, fromShopify, Bad } from "./core.mjs";
import { makeZr } from "./zr.mjs";
const env = (k) => (globalThis.Netlify?.env?.get?.(k) ?? process.env[k] ?? "").trim();
const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const mac = (text, enc = "hex") => createHmac("sha256", env("GESTION_ADMIN_CODE")).update(text).digest(enc);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

const seen = new Map(); // key -> { etag, value }: only changed orders are downloaded again
export function blobDb(store) {
  const opt = { type: "json", consistency: "strong" };
  return {
    get: (k) => store.get(k, opt),
    set: async (k, v) => { await store.setJSON(k, v); seen.delete(k); },
    del: (k) => store.delete(k),
    claim: async (k, v) => (await store.setJSON(k, v, { onlyIfNew: true })).modified,
    async list(prefix) {
      const { blobs } = await store.list({ prefix }), out = []; let i = 0;
      await Promise.all(Array.from({ length: 20 }, async () => { while (i < blobs.length) { const b = blobs[i++], c = seen.get(b.key); if (c && c.etag === b.etag) { out.push(structuredClone(c.value)); continue; } const r = await store.getWithMetadata(b.key, opt); if (r) { seen.set(b.key, { etag: r.etag, value: r.data }); out.push(structuredClone(r.data)); } } }));
      return out;
    },
  };
}
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
let core;
const getCore = () => (core ??= makeCore({ db: blobDb(getStore({ name: "gestion", consistency: "strong" })), zr: makeZr({ key: env("ZR_API_KEY"), tenant: env("ZR_TENANT") }), id: () => randomBytes(5).toString("hex"), newCode: () => Array.from({ length: 8 }, () => ABC[randomInt(ABC.length)]).join(""), hash: (c) => mac("code:" + c) }));

const token = (uid, secret) => { const b = `${uid}.${Date.now() + 14 * 864e5}`; return `${b}.${mac(`tok:${b}:${secret}`)}`; };
async function who(req) {
  const [uid, exp, sig] = (req.headers.get("x-token") || "").split("."); if (!sig || !(Number(exp) > Date.now())) return null;
  const a = uid === "admin" ? { id: "admin", name: "المدير", hash: "admin" } : (await getCore().agents()).find((x) => x.id === uid && x.active);
  if (!a || !same(sig, mac(`tok:${uid}.${exp}:${a.hash}`))) return null;
  return { id: a.id, name: a.name, role: uid === "admin" ? "admin" : "agent" };
}
async function login(code) {
  code = String(code || "").trim(); if (!code) return null;
  if (same(mac("code:" + code), mac("code:" + env("GESTION_ADMIN_CODE")))) return token("admin", "admin");
  const h = mac("code:" + code.toUpperCase()), a = (await getCore().agents()).find((x) => x.active && same(x.hash, h));
  return a ? token(a.id, a.hash) : null;
}
async function webhook(req) {
  const secret = env("SHOPIFY_WEBHOOK_SECRET"), raw = await req.text(); if (!secret) return json({ error: "not_configured" }, 503);
  if (!same(req.headers.get("x-shopify-hmac-sha256") || "", createHmac("sha256", secret).update(raw, "utf8").digest("base64"))) return json({ error: "bad_signature" }, 401);
  if (req.headers.get("x-shopify-test") === "true") return json({ ok: 1, test: 1 });
  const s = JSON.parse(raw), topic = req.headers.get("x-shopify-topic");
  if (topic === "orders/create" && !s.cancelled_at) await getCore().add(fromShopify(s), null);
  else if (topic === "orders/cancelled") await getCore().cancelled(String(s.id));
  return json({ ok: 1 });
}
export default async (req) => {
  if (env("GESTION_ADMIN_CODE").length < 10 || !env("ZR_API_KEY") || !env("ZR_TENANT")) return json({ error: "not_configured" }, 503);
  if (req.method !== "POST") return json({ error: "bad_request" }, 405);
  try {
    if (new URL(req.url).pathname.endsWith("/shopify")) return await webhook(req);
    const { action, ...body } = await req.json();
    if (action === "login") { const t = await login(body.code); return t ? json({ token: t }) : json({ error: "bad_code" }, 401); }
    const u = await who(req); if (!u) return json({ error: "signed_out" }, 401);
    return json(await getCore().run(u, action, body));
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.code, info: e.info }, 400);
    if (e.refused) return json({ error: "zr_refused", info: e.message }, 400);
    console.error("gestion", e.message); return json({ error: "server" }, 500);
  }
};
export const config = { path: ["/api/gestion", "/api/gestion/shopify"], rateLimit: { windowSize: 60, windowLimit: 180, aggregateBy: ["ip", "domain"] } };
