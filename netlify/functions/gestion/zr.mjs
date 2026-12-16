// ZR Express client: places, fees, parcel creation, delivery outcomes.
import { randomUUID } from "node:crypto";
import { normName } from "./core.mjs";
const BASE = "https://api.zrexpress.app/api/v1";
class Refused extends Error { refused = true; }
const loose = (s) => normName(s).replace(/[aeiouy]/g, "").replace(/(.)\1+/g, "$1");

export function outcomeOf(p) {
  const s = normName(p.state?.name);
  if (p.isReturn === true || /^(retour|return)/.test(s)) return "returned";
  if (/^(livree?|encaissee?|recouverte?|delivered)$/.test(s)) return "delivered";
  return "transit";
}

export function makeZr({ key, tenant, fetch: f = fetch }) {
  async function call(path, body) {
    const r = await f(BASE + path, { method: body ? "POST" : "GET", signal: AbortSignal.timeout(20e3), headers: { "X-Api-Key": key, "X-Tenant": tenant, "Content-Type": "application/json", Accept: "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch {}
    if (!r.ok) {
      const list = Array.isArray(j?.errors) ? j.errors.map((e) => e.description || e.message) : j?.errors ? Object.values(j.errors).flat() : [];
      const m = [j?.detail || j?.title, ...list].filter(Boolean).join(" · ").slice(0, 300) || "ZR " + r.status;
      throw r.status >= 400 && r.status < 500 && r.status !== 408 ? new Refused(m) : new Error(m);
    }
    return j;
  }
  async function all(path, filters, orderBy) {
    const out = [];
    for (let pageNumber = 1; pageNumber <= 20; pageNumber++) { const r = await call(path, { pageNumber, pageSize: 500, orderBy, advancedFilter: { logic: "and", filters } }); out.push(...(r.items || [])); if (!r.hasNext) break; }
    return out;
  }
  const eq = (field, value) => ({ field, operator: "eq", value });
  let wil; const geoCache = new Map();
  const wilaya = async (code) => { wil ??= all("/territories/search", [eq("level", "wilaya")], ["code asc"]).catch((e) => { wil = null; throw e; }); const w = (await wil).find((x) => Number(x.code) === code); if (!w) throw new Refused("ولاية غير معروفة لدى ZR Express"); return w; };
  async function geo(code) {
    const c = geoCache.get(code); if (c && Date.now() - c.at < 36e5) return c.data;
    const w = await wilaya(code);
    const [com, hubs, rate] = await Promise.all([all("/territories/search", [eq("level", "commune"), eq("parentId", w.id)], ["code asc"]), all("/hubs/search", [eq("isPickupPoint", true), eq("address.cityTerritoryId", w.id)], ["name asc"]), call("/delivery-pricing/rates/" + w.id).catch(() => null)]);
    const price = (t) => (rate?.deliveryPrices || []).find((p) => String(p.deliveryType).toLowerCase() === t)?.price ?? null;
    const data = { wilaya: code, name: w.name, communes: com.filter((x) => x.parentId === w.id).map((x) => ({ id: x.id, name: x.name, home: x.delivery?.hasHomeDelivery !== false })).sort((a, b) => a.name.localeCompare(b.name)),
      hubs: hubs.filter((h) => !h.address?.cityTerritoryId || h.address.cityTerritoryId === w.id).map((h) => ({ id: h.id, name: h.name || "", communeId: h.address?.districtTerritoryId || "" })), fees: { home: price("home"), desk: price("pickup-point") } };
    geoCache.set(code, { at: Date.now(), data }); return data;
  }
  async function create(o, amount) {
    let body;
    try {
      const w = await wilaya(o.wilaya), lines = o.items.map((i) => ({ productName: [i.title, i.variant].filter(Boolean).join(" - ").slice(0, 200), quantity: i.qty, unitPrice: i.price, stockType: "none" }));
      if (o.vip) lines.unshift({ productName: "👑 خدمة VIP", quantity: 1, unitPrice: o.vip, stockType: "none" });
      body = { customer: { customerId: randomUUID(), name: `${o.customer} ${[o.name, ...(o.merged || [])].join(" ")}`.slice(0, 150), phone: { number1: "+213" + o.phone.slice(1) } }, deliveryAddress: { street: o.address || o.commune, cityTerritoryId: w.id, districtTerritoryId: o.communeId },
        orderedProducts: lines, deliveryType: o.mode === "desk" ? "pickup-point" : "home", amount, description: lines.map((l) => `${l.productName} x${l.quantity}`).join(" | ").slice(0, 250), externalId: "PANDA-" + o.name };
      if (o.mode === "desk") body.hubId = o.hubId;
    } catch (e) { throw e.refused ? e : new Refused("تعذّر الاتصال بـZR Express، لم يُرسل شيء"); }
    const r = await call("/parcels", body); if (!r?.id) throw new Error("no id");
    let tracking = r.trackingNumber; if (!tracking) tracking = (await call("/parcels/" + r.id).catch(() => null))?.trackingNumber;
    return { id: r.id, tracking };
  }
  const outcomes = async (since) => Object.fromEntries((await all("/parcels/search", [{ field: "createdAt", operator: "gte", value: since }], ["createdAt desc"])).map((p) => [p.id, outcomeOf(p)]));
  return { geo, create, outcomes };
}
export { loose };
