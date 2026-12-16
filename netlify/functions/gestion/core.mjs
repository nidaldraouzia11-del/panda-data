// PANDA order desk: pure logic (storage and ZR Express are passed in, so it can be tested and run in a demo).
export const OPEN = ["new", "noanswer", "later"];
const H = 36e5;
const num = (v) => { const n = Number(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
const str = (v, max = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const normName = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9ء-ي]+/g, "");
export class Bad extends Error { constructor(code, info) { super(code); this.code = code; this.info = info; } }

export function phone(v) {
  let d = String(v ?? "").replace(/[٠-٩]/g, (c) => "٠١٢٣٤٥٦٧٨٩".indexOf(c)).replace(/\D/g, "").replace(/^00/, "");
  if (d.startsWith("213")) d = d.slice(3);
  return "0" + d.replace(/^0+/, "");
}
export const phoneOk = (p) => /^0[567]\d{8}$/.test(p);

// Shopify webhook payload -> order. Handles the EasySell form and the PANDA theme form.
export function fromShopify(s) {
  const at = {}; for (const a of s.note_attributes || []) at[String(a.name).trim()] = a.value;
  const sa = s.shipping_address || s.billing_address || {};
  const w = String(at["Wilaya الولاية"] || at.Wilaya || sa.province || "").match(/^\s*(\d{1,2})\s*-\s*(.+)$/);
  const items = []; let vip = 0, fee = 0;
  for (const l of s.line_items || []) {
    const q = num(l.quantity) || 1, p = num(l.price);
    if (/vip/i.test(l.title)) vip += p * q;
    else if (/^\s*livraison/i.test(l.title)) fee += p * q;
    else items.push({ title: str(l.title), variant: str(l.variant_title), qty: q, price: p });
  }
  for (const l of s.shipping_lines || []) fee += num(l.price);
  const mode = at.Livraison ? (/domicile/i.test(at.Livraison) ? "home" : "desk") : "";
  return {
    id: String(s.id), name: String(s.name || s.id).replace("#", ""), source: "shopify", createdAt: new Date(s.created_at || Date.now()).toISOString(),
    customer: str(at["الاسم واللقب"] || sa.name || [s.customer?.first_name, s.customer?.last_name].filter(Boolean).join(" "), 100),
    phone: phone(at["رقم الهاتف"] || sa.phone || s.phone || s.customer?.phone),
    wilaya: w ? +w[1] : 0, wilayaName: w ? str(w[2], 60) : "",
    address: str(at["العنوان"] || at.Commune || sa.address1 || sa.city), commune: "", communeId: "", mode, hubId: "", hub: "",
    items, vip, fee, discount: num(s.total_discounts), note: str(s.note, 400),
  };
}
export const goods = (o) => o.items.reduce((a, i) => a + i.qty * i.price, 0) - (o.discount || 0);
export const total = (o) => Math.max(0, goods(o) + (o.vip || 0) + (o.fee || 0));

const DEFAULTS = { margin: 31.43, commission: 0, returnCost: 200, usd: 260, retryHours: 2, ads: {} };
const clean = (a) => ({ id: a.id, name: a.name, active: a.active });

export function makeCore({ db, zr, now = () => Date.now(), id, newCode, hash }) {
  const iso = (t = now()) => new Date(t).toISOString();
  const settings = async () => ({ ...DEFAULTS, ...(await db.get("config/settings")) });
  const agents = async () => (await db.get("config/agents")) || [];
  const save = (o) => db.set("order/" + o.id, o);
  const load = async (u, oid) => {
    const o = await db.get("order/" + String(oid));
    if (!o || (u.role !== "admin" && o.agent !== u.id)) throw new Bad("not_found");
    return o;
  };
  const log = (o, u, what) => { o.log = [...(o.log || []).slice(-29), { at: iso(), by: u?.name || "النظام", what }]; };
  const orders = () => db.list("order/");
  const admin = (u) => { if (u.role !== "admin") throw new Bad("forbidden"); };

  // The active agent holding the fewest open orders gets the next one.
  async function pick(all) {
    const list = (await agents()).filter((a) => a.active); if (!list.length) return "";
    const load = Object.fromEntries(list.map((a) => [a.id, 0]));
    for (const o of all) if (OPEN.includes(o.status) && o.agent in load) load[o.agent]++;
    return list.sort((a, b) => load[a.id] - load[b.id])[0].id;
  }
  async function add(o, u) {
    if (await db.get("order/" + o.id)) return { known: true };
    const all = await orders();
    // Same phone, still open: give it to the same agent so one person makes one call.
    const twin = all.find((x) => x.phone === o.phone && OPEN.concat("confirmed").includes(x.status) && x.agent);
    Object.assign(o, { status: "new", attempts: 0, nextAt: "", agent: twin?.agent || (await pick(all)) });
    log(o, u, "وصل الطلب"); await save(o); return { order: o };
  }
  async function cancelled(shopId) {
    const o = await db.get("order/" + shopId);
    if (!o || !OPEN.concat("confirmed").includes(o.status)) return;
    o.status = "cancelled"; o.reason = "ألغي من Shopify"; log(o, null, o.reason); await save(o);
  }
  const snap = (o) => { o.prev = { status: o.status, attempts: o.attempts, nextAt: o.nextAt, reason: o.reason || "" }; };
  function edit(o, b) {
    if ("customer" in b) o.customer = str(b.customer, 100);
    if ("phone" in b) o.phone = phone(b.phone);
    if ("wilaya" in b) { const w = Math.trunc(num(b.wilaya)); if (w !== o.wilaya) { o.communeId = o.commune = o.hubId = o.hub = ""; } o.wilaya = w; o.wilayaName = str(b.wilayaName, 60) || o.wilayaName; }
    for (const k of ["address", "commune", "communeId", "hubId", "hub"]) if (k in b) o[k] = str(b[k]);
    if ("note" in b) o.note = str(b.note, 400);
    if ("mode" in b) o.mode = b.mode === "desk" ? "desk" : b.mode === "home" ? "home" : "";
    if ("fee" in b) o.fee = Math.max(0, num(b.fee));
    if ("discount" in b) o.discount = Math.max(0, num(b.discount));
    if (Array.isArray(b.items)) o.items = b.items.slice(0, 40).map((i) => ({ title: str(i.title), variant: str(i.variant), qty: Math.max(0, Math.trunc(num(i.qty))), price: Math.max(0, num(i.price)) })).filter((i) => i.qty && i.title);
  }
  function ready(o) {
    const miss = [];
    if (o.customer.length < 2) miss.push("الاسم"); if (!phoneOk(o.phone)) miss.push("رقم هاتف صحيح");
    if (!o.wilaya) miss.push("الولاية"); if (!o.communeId) miss.push("البلدية"); if (!o.mode) miss.push("طريقة التوصيل");
    if (o.mode === "desk" && !o.hubId) miss.push("المكتب"); if (!o.items.length) miss.push("المنتجات");
    if (total(o) > 150000) miss.push("مبلغ لا يتجاوز 150000 دج");
    if (miss.length) throw new Bad("incomplete", miss.join("، "));
  }

  const A = {
    async me(u) { const s = await settings(); return { user: u, agents: (await agents()).map(clean), settings: u.role === "admin" ? s : { commission: s.commission, retryHours: s.retryHours } }; },
    async orders(u) {
      const all = await orders(), old = now() - 45 * 24 * H;
      const mine = all.filter((o) => (u.role === "admin" || o.agent === u.id) && (OPEN.concat("confirmed").includes(o.status) || new Date(o.createdAt) > old));
      return { now: iso(), orders: mine.map((o) => ({ ...o, total: total(o), prev: !!o.prev })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
    },
    geo: (u, b) => zr.geo(Math.trunc(num(b.wilaya))),
    async edit(u, b) { const o = await load(u, b.id); if (["sent", "merged"].includes(o.status)) throw new Bad("locked"); edit(o, b.data || {}); if (o.status === "confirmed") ready(o); log(o, u, "تعديل الطلب"); await save(o); return { ok: 1 }; },
    async outcome(u, b) {
      const o = await load(u, b.id); if (["sent", "merged"].includes(o.status)) throw new Bad("locked");
      const s = await settings();
      if (b.data) edit(o, b.data);
      if (b.to === "confirmed") ready(o);
      snap(o);
      if (b.to === "confirmed") { o.status = "confirmed"; o.confirmedAt = iso(); o.nextAt = ""; log(o, u, "أكّد الزبون"); }
      else if (b.to === "noanswer") { o.status = "noanswer"; o.attempts++; o.nextAt = iso(now() + s.retryHours * H); log(o, u, "لا يرد، المحاولة " + o.attempts); }
      else if (b.to === "later") { const t = new Date(b.at).getTime(); if (!(t > now())) throw new Bad("bad_time"); o.status = "later"; o.nextAt = iso(t); log(o, u, "تأجيل المكالمة"); }
      else if (b.to === "cancelled") { o.status = "cancelled"; o.reason = str(b.reason, 100) || "دون سبب"; o.nextAt = ""; log(o, u, "إلغاء: " + o.reason); }
      else throw new Bad("bad_request");
      await save(o); return { ok: 1 };
    },
    async undo(u, b) { const o = await load(u, b.id); if (!o.prev || o.status === "sent" || o.status === "merged") throw new Bad("locked"); Object.assign(o, o.prev); delete o.prev; log(o, u, "تراجع"); await save(o); return { ok: 1 }; },
    async merge(u, b) {
      const o = await load(u, b.id), x = await load(u, b.from);
      if (o.id === x.id || o.phone !== x.phone || [o, x].some((k) => !OPEN.concat("confirmed").includes(k.status))) throw new Bad("locked");
      o.items = [...o.items, ...x.items]; o.discount = (o.discount || 0) + (x.discount || 0); o.vip = Math.max(o.vip || 0, x.vip || 0); o.merged = [...(o.merged || []), x.name, ...(x.merged || [])];
      log(o, u, "ضُمّ إليه الطلب " + x.name); x.status = "merged"; x.reason = "ضُمّ إلى الطلب " + o.name; delete x.prev; log(x, u, x.reason);
      await save(x); await save(o); return { ok: 1 };
    },
    async assign(u, b) { admin(u); const o = await load(u, b.id), a = (await agents()).find((k) => k.id === b.agent); if (!a) throw new Bad("not_found"); o.agent = a.id; log(o, u, "أُسند إلى " + a.name); await save(o); return { ok: 1 }; },
    async create(u, b) {
      const o = { id: "m" + id(), name: "M" + String(now()).slice(-6), source: "manual", createdAt: iso(), customer: "", phone: "", wilaya: 0, wilayaName: "", address: "", commune: "", communeId: "", mode: "", hubId: "", hub: "", items: [], vip: 0, fee: 0, discount: 0, note: "" };
      edit(o, b.data || {}); if (o.customer.length < 2 || !phoneOk(o.phone) || !o.items.length) throw new Bad("incomplete", "الاسم ورقم هاتف صحيح ومنتج واحد على الأقل");
      const r = await add(o, u); if (u.role !== "admin") { r.order.agent = u.id; await save(r.order); } return { id: o.id };
    },
    async send(u, b) {
      const o = await load(u, b.id); if (o.status !== "confirmed") throw new Bad("locked"); ready(o);
      // One parcel per order, even on a double tap or two open phones.
      if (!(await db.claim("sending/" + o.id, { at: iso(), by: u.name }))) throw new Bad("already_sending");
      let p;
      try { p = await zr.create(o, total(o)); }
      catch (e) {
        // Refused by ZR: safe to retry. No clear answer: keep the claim, a parcel may exist.
        if (e.refused) { await db.del("sending/" + o.id); throw new Bad("zr_refused", e.message); }
        log(o, u, "إرسال غير مؤكد، يجب التحقق في ZR Express"); o.unsure = true; await save(o); throw new Bad("zr_unsure");
      }
      o.status = "sent"; o.sentAt = iso(); o.parcel = { id: p.id, tracking: p.tracking || "", outcome: "transit" }; delete o.prev; delete o.unsure;
      log(o, u, "أُرسل إلى ZR Express"); await save(o); return { tracking: o.parcel.tracking };
    },
    async unlock(u, b) { admin(u); const o = await load(u, b.id); if (o.status !== "confirmed") throw new Bad("locked"); delete o.unsure; await db.del("sending/" + o.id); log(o, u, "السماح بإعادة الإرسال"); await save(o); return { ok: 1 }; },
    async sync(u) {
      admin(u); const all = (await orders()).filter((o) => o.status === "sent" && !["delivered", "returned"].includes(o.parcel.outcome)); if (!all.length) return { changed: 0 };
      const oldest = all.reduce((m, o) => (o.sentAt < m ? o.sentAt : m), iso());
      const map = await zr.outcomes(new Date(new Date(oldest) - 24 * H).toISOString()); let changed = 0;
      for (const o of all) { const r = map[o.parcel.id]; if (r && r !== o.parcel.outcome) { o.parcel.outcome = r; await save(o); changed++; } }
      return { changed };
    },
    async stats(u, b) {
      const s = await settings(), month = /^\d{4}-\d{2}$/.test(b.month) ? b.month : iso().slice(0, 7);
      // Algeria is UTC+1 all year.
      const all = (await orders()).filter((o) => new Date(new Date(o.createdAt).getTime() + H).toISOString().slice(0, 7) === month && o.status !== "merged");
      const row = (list) => { const n = (f) => list.filter(f).length, out = (k) => n((o) => o.status === "sent" && o.parcel.outcome === k);
        return { total: list.length, open: n((o) => OPEN.includes(o.status)), confirmed: n((o) => ["confirmed", "sent"].includes(o.status)), cancelled: n((o) => o.status === "cancelled"), delivered: out("delivered"), returned: out("returned"), transit: out("transit") }; };
      const people = (await agents()).filter((a) => u.role === "admin" || a.id === u.id).map((a) => { const r = row(all.filter((o) => o.agent === a.id)); return { ...clean(a), ...r, pay: r.delivered * s.commission }; });
      if (u.role !== "admin") return { month, people };
      const t = row(all), done = all.filter((o) => o.status === "sent" && o.parcel.outcome === "delivered"), sales = done.reduce((a, o) => a + goods(o), 0), vip = done.reduce((a, o) => a + (o.vip || 0), 0);
      const adsUsd = num(s.ads[month]), gross = sales * s.margin / 100, pay = people.reduce((a, p) => a + p.pay, 0), ads = adsUsd * s.usd, back = t.returned * s.returnCost;
      return { month, people, ...t, sales, gross, vip, pay, ads, adsUsd, back, net: gross + vip - pay - ads - back };
    },
    async settings(u, b) {
      admin(u); const s = await settings(), d = b.data || {};
      for (const [k, lo, hi] of [["margin", 0, 100], ["commission", 0, 1e5], ["returnCost", 0, 1e5], ["usd", 1, 1e4], ["retryHours", .25, 72]]) if (k in d) { const v = num(d[k]); if (v < lo || v > hi) throw new Bad("bad_value"); s[k] = v; }
      if (d.adsMonth && /^\d{4}-\d{2}$/.test(d.adsMonth)) s.ads = { ...s.ads, [d.adsMonth]: Math.max(0, num(d.ads)) };
      await db.set("config/settings", s); return { settings: s };
    },
    async agent(u, b) {
      admin(u); const list = await agents(); let a = list.find((x) => x.id === b.id), code;
      if (!a) { const name = str(b.name, 40); if (!name) throw new Bad("bad_value"); a = { id: "a" + id(), name, active: true }; list.push(a); b.reset = true; }
      if (b.name) a.name = str(b.name, 40); if ("active" in b) a.active = !!b.active;
      if (b.reset) { code = newCode(); a.hash = hash(code); }
      await db.set("config/agents", list); return { code, agent: clean(a) };
    },
    async spread(u) { admin(u); const all = await orders(), act = (await agents()).filter((a) => a.active).map((a) => a.id); let n = 0; for (const o of all) if (OPEN.includes(o.status) && !act.includes(o.agent)) { o.agent = await pick(all); if (!o.agent) break; await save(o); n++; } return { n }; },
  };
  return { add, cancelled, agents, run: (u, action, body) => { if (!Object.hasOwn(A, action)) throw new Bad("bad_request"); return A[action](u, body || {}); } };
}
