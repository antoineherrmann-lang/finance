/**
 * Cockpit — synchronisation chiffrée (Cloudflare Worker + KV)
 *
 * Le Worker ne voit que du texte déjà chiffré par l'app (AES-256) et le range sous
 *   cockpit:<identifiant-illisible-de-64-caractères>
 * Il ne touche JAMAIS aux autres clés du KV : les données de Comet restent intactes.
 *
 * Deux façons de l'installer :
 *  A) Réutiliser le Worker de Comet : colle les fonctions handleCockpit() ET handleNotion()
 *     (avec tout ce qui se trouve entre elles) dans son code, puis, tout au début de son fetch(request, env) :
 *         const cockpit = (await handleNotion(request, env)) || (await handleCockpit(request, env));
 *         if (cockpit) return cockpit;
 *     (même KV, aucune nouvelle ressource)
 *  B) Worker dédié : colle TOUT ce fichier dans un nouveau Worker, ajoute-lui un KV
 *     (Bindings > KV namespace, n'importe quel nom de variable).
 *
 * Accès : seules les pages servies depuis COCKPIT_ORIGINS peuvent lire ou écrire.
 * Toute autre origine (ou une requête sans origine) reçoit 403.
 */

const COCKPIT_ORIGINS = ["https://antoineherrmann-lang.github.io"];

const COCKPIT_MAX_BYTES = 8 * 1024 * 1024;

function cockpitKV(env) {
  if (env.COCKPIT_KV) return env.COCKPIT_KV;
  if (env.KV) return env.KV;
  for (const k of Object.keys(env)) {
    const v = env[k];
    if (v && typeof v.get === "function" && typeof v.put === "function") return v;
  }
  return null;
}

export async function handleCockpit(request, env) {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/cockpit\/([a-f0-9]{64})$/);
  if (!m) return null; // pas pour nous : laisser le Worker faire son travail
  const origin = request.headers.get("Origin") || "";
  const allowed = COCKPIT_ORIGINS.includes(origin);
  const cors = {
    "Access-Control-Allow-Origin": allowed ? origin : COCKPIT_ORIGINS[0],
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
  };
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

  if (!allowed) return json({ error: "origine non autorisée" }, 403);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const kv = cockpitKV(env);
  if (!kv) return json({ error: "Aucun KV lié à ce Worker" }, 500);
  const key = "cockpit:" + m[1];

  if (request.method === "GET") {
    const value = await kv.get(key);
    if (value === null) return json({ error: "not_found" }, 404);
    return new Response(value, { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  }
  if (request.method === "PUT") {
    if (Number(request.headers.get("Content-Length") || 0) > COCKPIT_MAX_BYTES) return json({ error: "trop volumineux" }, 413);
    const body = await request.text();
    if (new TextEncoder().encode(body).length > COCKPIT_MAX_BYTES) return json({ error: "trop volumineux" }, 413);
    let env2;
    try { env2 = JSON.parse(body); } catch (e) { return json({ error: "JSON invalide" }, 400); }
    if (!env2 || typeof env2.iv !== "string" || typeof env2.data !== "string") return json({ error: "format invalide" }, 400);
    await kv.put(key, body);
    return json({ ok: true });
  }
  return json({ error: "méthode non autorisée" }, 405);
}

/* =====================================================================
 * Calendrier Notion (lecture seule) — route GET /notion/events
 *
 * Secrets à ajouter au Worker (Settings > Variables and Secrets, type « Secret ») :
 *   NOTION_TOKEN  : le jeton de l'intégration interne Notion (commence par ntn_ ou secret_)
 *   COCKPIT_KEY   : une phrase d'accès de ton choix, la même que dans Cockpit > Réglages
 * Sans la bonne COCKPIT_KEY, la route refuse tout : les données de la boîte ne sont pas publiques.
 * Rien n'est stocké : le Worker relaie la lecture et renvoie une liste simplifiée.
 * =================================================================== */
const NOTION_VERSION = "2025-09-03";

function notionCors(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "X-Cockpit-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Cache-Control": "no-store",
  };
}
function sameSecret(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function notionId(raw) {
  const s = String(raw || "").replace(/-/g, "");
  const ids = s.match(/[0-9a-f]{32}/gi) || [];
  // dans un lien « …/Titre-<id>?v=<vue> », l'identifiant de la base est celui du chemin, pas celui de la vue
  const path = s.split("?")[0];
  const inPath = path.match(/[0-9a-f]{32}/gi) || [];
  const id = (inPath.length ? inPath[inPath.length - 1] : ids[0]) || "";
  return id ? id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") : "";
}
async function notionApi(env, path, init) {
  const base = env.NOTION_API_BASE || "https://api.notion.com";
  const res = await fetch(base + "/v1" + path, {
    method: (init && init.method) || "GET",
    headers: { "Authorization": "Bearer " + env.NOTION_TOKEN, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: init && init.body ? JSON.stringify(init.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
/* Trouve la source de données à partir d'un lien de base, d'un identifiant de source ou d'une page qui contient la base. */
async function notionResolve(env, id) {
  let r = await notionApi(env, "/databases/" + id);
  if (r.ok && Array.isArray(r.data.data_sources) && r.data.data_sources.length) {
    return { ds: r.data.data_sources[0].id, title: plain(r.data.title) || r.data.data_sources[0].name || "" };
  }
  r = await notionApi(env, "/data_sources/" + id);
  if (r.ok && r.data.object === "data_source") return { ds: r.data.id, title: plain(r.data.title) || r.data.name || "", schema: r.data };
  r = await notionApi(env, "/blocks/" + id + "/children?page_size=100");
  if (r.ok && Array.isArray(r.data.results)) {
    const child = r.data.results.find(b => b.type === "child_database");
    if (child) return notionResolve(env, child.id);
    if (r.data.results.some(b => b.type === "link_to_page" || b.type === "unsupported")) {
      return { error: "Ce bloc est une vue liée : ouvre la base d'origine en pleine page et colle son lien." };
    }
  }
  return { error: r.status === 404 || r.status === 400 ? "Base introuvable : vérifie le lien et que l'intégration est bien connectée à cette page (••• > Connexions)." : "Notion a répondu " + r.status + "." };
}
function plain(rich) { return Array.isArray(rich) ? rich.map(t => t.plain_text || "").join("") : ""; }
function propText(p) {
  if (!p) return "";
  switch (p.type) {
    case "title": return plain(p.title);
    case "rich_text": return plain(p.rich_text);
    case "select": return p.select ? p.select.name : "";
    case "status": return p.status ? p.status.name : "";
    case "multi_select": return (p.multi_select || []).map(x => x.name).join(", ");
    case "people": return (p.people || []).map(x => x.name || "").filter(Boolean).join(", ");
    case "checkbox": return p.checkbox ? "Oui" : "";
    case "number": return p.number == null ? "" : String(p.number);
    case "url": return p.url || "";
    case "email": return p.email || "";
    case "phone_number": return p.phone_number || "";
    case "formula": return p.formula ? String(p.formula[p.formula.type] ?? "") : "";
    default: return "";
  }
}
export async function handleNotion(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/notion/events") return null;
  const origin = request.headers.get("Origin") || "";
  const allowed = COCKPIT_ORIGINS.includes(origin);
  const cors = notionCors(allowed ? origin : COCKPIT_ORIGINS[0]);
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
  if (!allowed) return json({ error: "origine non autorisée" }, 403);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET") return json({ error: "méthode non autorisée" }, 405);
  if (!env.NOTION_TOKEN || !env.COCKPIT_KEY) return json({ error: "Secrets NOTION_TOKEN et COCKPIT_KEY manquants dans le Worker." }, 500);
  if (!sameSecret(request.headers.get("X-Cockpit-Key"), env.COCKPIT_KEY)) return json({ error: "Clé d'accès refusée." }, 401);

  const id = notionId(url.searchParams.get("db"));
  if (!id) return json({ error: "Lien de base Notion invalide." }, 400);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("from") || "") ? url.searchParams.get("from") : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("to") || "") ? url.searchParams.get("to") : null;

  const src = await notionResolve(env, id);
  if (src.error) return json({ error: src.error }, 404);
  let schema = src.schema;
  if (!schema) { const r = await notionApi(env, "/data_sources/" + src.ds); if (!r.ok) return json({ error: "Lecture de la base impossible (" + r.status + ")." }, 502); schema = r.data; }
  const props = schema.properties || {};
  const wanted = url.searchParams.get("prop");
  const dateProp = (wanted && props[wanted] && props[wanted].type === "date") ? wanted : Object.keys(props).find(k => props[k].type === "date");
  if (!dateProp) return json({ error: "Cette base n'a pas de propriété Date." }, 422);

  const and = [];
  if (from) and.push({ property: dateProp, date: { on_or_after: from } });
  if (to) and.push({ property: dateProp, date: { on_or_before: to } });
  const body = { page_size: 100, sorts: [{ property: dateProp, direction: "ascending" }] };
  if (and.length) body.filter = and.length === 1 ? and[0] : { and };

  const events = [];
  let cursor = undefined;
  for (let page = 0; page < 10; page++) {
    if (cursor) body.start_cursor = cursor;
    const r = await notionApi(env, "/data_sources/" + src.ds + "/query", { method: "POST", body });
    if (!r.ok) return json({ error: "Notion a refusé la requête (" + r.status + ") : " + (r.data.message || "") }, 502);
    for (const p of r.data.results || []) {
      const d = p.properties && p.properties[dateProp] && p.properties[dateProp].date;
      if (!d || !d.start) continue;
      let title = "";
      const extra = {};
      for (const [name, val] of Object.entries(p.properties)) {
        if (val.type === "title") title = plain(val.title);
        else if (name !== dateProp) { const t = propText(val); if (t) extra[name] = t; }
      }
      events.push({ id: p.id, title: title || "Sans titre", start: d.start, end: d.end || null, allDay: d.start.length === 10, url: p.url, props: extra });
    }
    if (!r.data.has_more) break;
    cursor = r.data.next_cursor;
  }
  return json({ source: src.title, dateProp, count: events.length, events });
}

// Mode B (Worker dédié)
export default {
  async fetch(request, env) {
    const res = (await handleNotion(request, env)) || (await handleCockpit(request, env));
    if (res) return res;
    return new Response("Cockpit sync — OK", { status: 200 });
  },
};
