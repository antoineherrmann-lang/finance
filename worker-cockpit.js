/**
 * Cockpit — synchronisation chiffrée (Cloudflare Worker + KV)
 *
 * Le Worker ne voit que du texte déjà chiffré par l'app (AES-256) et le range sous
 *   cockpit:<identifiant-illisible-de-64-caractères>
 * Il ne touche JAMAIS aux autres clés du KV : les données de Comet restent intactes.
 *
 * Deux façons de l'installer :
 *  A) Réutiliser le Worker de Comet : colle la fonction handleCockpit() ci-dessous dans son code,
 *     puis, tout au début de son fetch(request, env) :
 *         const cockpit = await handleCockpit(request, env);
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

// Mode B (Worker dédié)
export default {
  async fetch(request, env) {
    const res = await handleCockpit(request, env);
    if (res) return res;
    return new Response("Cockpit sync — OK", { status: 200 });
  },
};
