// IPTV Proxy Player — single Cloudflare Worker
// Serves Arabic RTL player (OTT-Play style) + proxies Xtream API & HLS.
// No bundled credentials/playlists: user enters own Xtream data.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

function isPrivateHost(host) {
  host = (host || "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "::1" || host.startsWith("[::")) return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a >= 224) return true;
  }
  return false;
}

function validUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (isPrivateHost(url.hostname)) return null;
    return url;
  } catch (e) { return null; }
}

async function handleApi(url) {
  const server = (url.searchParams.get("server") || "").replace(/\/+$/, "");
  const base = validUrl(server);
  if (!base) return json({ error: "invalid server" }, 400);
  const target = new URL(base.origin + base.pathname.replace(/\/+$/, "") + "/player_api.php");
  for (const [k, v] of url.searchParams) {
    if (k !== "server") target.searchParams.set(k, v);
  }
  try {
    const r = await fetch(target.toString(), {
      headers: { "User-Agent": "Mozilla/5.0 (SMART-TV) IPTVPlayer" },
      redirect: "follow",
    });
    const body = await r.text();
    return new Response(body, {
      status: r.status,
      headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (e) {
    return json({ error: "upstream failed: " + e.message }, 502);
  }
}

async function handleStream(url, request) {
  const target = validUrl(url.searchParams.get("url") || "");
  if (!target) return new Response("invalid url", { status: 400, headers: CORS });
  const headers = { "User-Agent": "Mozilla/5.0 (SMART-TV) IPTVPlayer" };
  const range = request.headers.get("Range");
  if (range) headers["Range"] = range;
  let r;
  try {
    r = await fetch(target.toString(), { headers, redirect: "follow" });
  } catch (e) {
    return new Response("upstream failed: " + e.message, { status: 502, headers: CORS });
  }
  const ct = r.headers.get("Content-Type") || "";
  const isPlaylist = ct.includes("mpegurl") || ct.includes("m3u") || target.pathname.endsWith(".m3u8");
  if (isPlaylist && r.ok) {
    let text = await r.text();
    const finalUrl = r.url || target.toString();
    text = text.split("\n").map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (m, u) => {
          try { return 'URI="/stream?url=' + encodeURIComponent(new URL(u, finalUrl).toString()) + '"'; }
          catch (e) { return m; }
        });
      }
      try {
        return "/stream?url=" + encodeURIComponent(new URL(t, finalUrl).toString());
      } catch (e) { return line; }
    }).join("\n");
    return new Response(text, {
      headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" },
    });
  }
  const out = new Headers(CORS);
  for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
    const v = r.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("Cache-Control", "no-store");
  return new Response(r.body, { status: r.status, headers: out });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}


// ---------- Native MSX (Media Station X) endpoints ----------
// start.json -> menu:{URL}; menu items carry data:{URL to content root};
// content roots are templated (type:list, template layout, items with
// content:/video: actions). Search uses the MSX Input Plugin (0.1.123+).
// Credentials travel in ?d= as base64url JSON {s,u,p} created on /pair.
// NOTE: base64 is encoding, not encryption — the personal link is secret.

function b64urlDecode(s) {
  s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function normCreds(o, q) {
  if (!o) return null;
  let server = String(o.s || o.server || o.url || "").trim().replace(/\/+$/, "");
  const user = o.u || o.user || o.username, pass = o.p || o.pass || o.password;
  if (server && !/^https?:\/\//i.test(server)) server = "http://" + server;
  if (!validUrl(server) || !user || !pass) return null;
  return { server, user: String(user), pass: String(pass), q };
}
async function credsFrom(url, env) {
  try {
    const code = url.searchParams.get("code");
    if (code) {
      if (!env || !env.PAIR) return null;
      for (const key of [code, "pair:" + code, "code:" + code]) {
        const raw = await env.PAIR.get(key);
        if (raw) { try { return normCreds(JSON.parse(raw), "?code=" + encodeURIComponent(code)); } catch(e){} }
      }
      return null;
    }
    const d = url.searchParams.get("d");
    if (!d) return null;
    return normCreds(JSON.parse(b64urlDecode(d)), "?d=" + encodeURIComponent(d));
  } catch (e) { return null; }
}
async function xtream(c, action, extra) {
  const target = new URL(c.server + "/player_api.php");
  target.searchParams.set("username", c.user);
  target.searchParams.set("password", c.pass);
  if (action) target.searchParams.set("action", action);
  if (extra) for (const k in extra) target.searchParams.set(k, extra[k]);
  const r = await fetch(target.toString(), {
    headers: { "User-Agent": "Mozilla/5.0 (SMART-TV) IPTVPlayer" },
    redirect: "follow",
  });
  return r.json();
}
function msxJson(obj) {
  return new Response(JSON.stringify(obj), {
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
function msxInfo(headline, text, action) {
  return msxJson({
    type: "list", headline, important: true, cache: false,
    template: { type: "separate", layout: "0,0,12,2", icon: "msx-white-soft:info" },
    items: [{ title: text, action: action || "info:" + text }],
  });
}
const MSX_TYPES = {
  live:   { label: "📺 قنوات مباشرة", icon: "live-tv", cat: "get_live_categories",   list: "get_live_streams" },
  vod:    { label: "🎬 أفلام",        icon: "movie",   cat: "get_vod_categories",    list: "get_vod_streams" },
  series: { label: "📚 مسلسلات",      icon: "video-library", cat: "get_series_categories", list: "get_series" },
};
function msxStreamUrl(c, type, it) {
  const id = it.stream_id || it.series_id;
  if (type === "live") return c.server + "/live/" + c.user + "/" + c.pass + "/" + id + ".m3u8";
  if (type === "vod") return c.server + "/movie/" + c.user + "/" + c.pass + "/" + id + "." + (it.container_extension || "mp4");
  return c.server + "/series/" + c.user + "/" + c.pass + "/" + id + "." + (it.container_extension || "mp4");
}
function msxItem(origin, c, type, it) {
  const img = it.stream_icon || it.cover || "";
  const item = { title: String(it.name || it.title || "") };
  if (/^https?:\/\//i.test(img)) item.image = img;
  if (type === "live") item.badge = "● مباشر";
  else if (it.rating) item.badge = "⭐ " + it.rating;
  if (type === "series") {
    item.action = "content:" + origin + "/msx/episodes" + c.q +
      "&id=" + encodeURIComponent(it.series_id) + "&name=" + encodeURIComponent(item.title);
  } else {
    item.action = "video:" + origin + "/stream?url=" + encodeURIComponent(msxStreamUrl(c, type, it));
  }
  return item;
}
function msxGrid(headline, items) {
  return msxJson({
    type: "list", headline, important: true, cache: false, reuse: false,
    template: { type: "separate", layout: "0,0,2,3", icon: "msx-white-soft:movie" },
    items: items.length ? items : [{ title: "لا توجد عناصر", action: "info:لا توجد عناصر" }],
  });
}

function handleMsxStart(url) {
  const origin = url.origin;
  const code = url.searchParams.get("code") || "", d = url.searchParams.get("d") || "";
  const q = code ? "?code=" + encodeURIComponent(code) : (d ? "?d=" + encodeURIComponent(d) : "");
  return msxJson({
    name: "IPTV Player",
    version: "1.0.0",
    parameter: "menu:" + origin + "/msx/menu.json" + q,
  });
}
async function handleMsxMenu(url, env) {
  const origin = url.origin;
  const c = await credsFrom(url, env);
  if (!c) {
    return msxJson({
      name: "IPTV Proxy Player", version: "1.0.0", headline: "IPTV",
      menu: [{
        label: "ربط الاشتراك", icon: "link", focus: true,
        data: {
          type: "list", headline: "ربط الاشتراك", important: true,
          template: { type: "separate", layout: "0,0,12,2", icon: "msx-white-soft:info" },
          items: [{
            title: "افتح " + origin + "/pair على تلفونك، حط بيانات Xtream، وخد لينك البدء الشخصي وحطه في MSX",
            action: "info:افتح صفحة الربط على تلفونك",
          }],
        },
      }],
    });
  }
  const q = c.q;
  const menu = Object.keys(MSX_TYPES).map((t, i) => ({
    label: MSX_TYPES[t].label,
    icon: MSX_TYPES[t].icon,
    focus: i === 0,
    data: origin + "/msx/" + t + ".json" + q,
  }));
  menu.push({
    label: "🔍 بحث", icon: "search",
    data: {
      type: "list", headline: "بحث", important: true, cache: false,
      template: { type: "separate", layout: "0,0,6,2", icon: "msx-white-soft:search" },
      items: [{
        title: "🔍 ابحث في القنوات والأفلام والمسلسلات",
        action: "content:request:interaction:" + origin + "/msx/search" + q +
          "&q={INPUT}|search:2|en|Search@https://msx.benzac.de/interaction/input.html",
      }],
    },
  });
  return msxJson({ name: "IPTV Proxy Player", version: "1.0.0", headline: "IPTV", menu });
}
async function handleMsxCategories(url, env) {
  const c = await credsFrom(url, env);
  const type = MSX_TYPES[url.searchParams.get("type")] ? url.searchParams.get("type") : "live";
  if (!c) return msxInfo("IPTV", "لا توجد بيانات اشتراك — اعمل الربط من صفحة /pair");
  try {
    const cats = await xtream(c, MSX_TYPES[type].cat);
    const list = Array.isArray(cats) ? cats : [];
    const base = url.origin + "/msx/items" + c.q + "&type=" + type;
    const items = [{ title: "الكل", action: "content:" + base }];
    for (const cat of list) {
      items.push({
        title: String(cat.category_name || ""),
        action: "content:" + base + "&cat=" + encodeURIComponent(cat.category_id),
      });
    }
    return msxJson({
      type: "list", headline: MSX_TYPES[type].label, important: true, cache: false, reuse: false,
      template: { type: "separate", layout: "0,0,4,2", icon: "msx-white-soft:folder" },
      items,
    });
  } catch (e) {
    return msxInfo(MSX_TYPES[type].label, "تعذر الاتصال بالسيرفر: " + e.message);
  }
}
async function handleMsxItems(url, env) {
  const c = await credsFrom(url, env);
  const type = MSX_TYPES[url.searchParams.get("type")] ? url.searchParams.get("type") : "live";
  const cat = url.searchParams.get("cat") || "";
  if (!c) return msxInfo("IPTV", "لا توجد بيانات اشتراك — اعمل الربط من صفحة /pair");
  try {
    const all = await xtream(c, MSX_TYPES[type].list);
    let list = Array.isArray(all) ? all : [];
    if (cat) list = list.filter((it) => String(it.category_id) === String(cat));
    const total = list.length;
    list = list.slice(0, 1000);
    return msxGrid(
      MSX_TYPES[type].label + " (" + total + (total > list.length ? "، معروض أول " + list.length : "") + ")",
      list.map((it) => msxItem(url.origin, c, type, it))
    );
  } catch (e) {
    return msxInfo(MSX_TYPES[type].label, "تعذر الاتصال بالسيرفر: " + e.message);
  }
}
async function handleMsxEpisodes(url, env) {
  const c = await credsFrom(url, env);
  const id = url.searchParams.get("id") || "";
  const name = url.searchParams.get("name") || "مسلسل";
  if (!c || !id) return msxInfo(name, "بيانات ناقصة");
  try {
    const info = await xtream(c, "get_series_info", { series_id: id });
    const eps = (info && info.episodes) || {};
    const items = [];
    for (const season of Object.keys(eps)) {
      for (const ep of eps[season] || []) {
        const raw = c.server + "/series/" + c.user + "/" + c.pass + "/" + ep.id + "." + (ep.container_extension || "mp4");
        items.push({
          title: "موسم " + season + " — " + (ep.title || ("حلقة " + ep.episode_num)),
          action: "video:" + url.origin + "/stream?url=" + encodeURIComponent(raw),
        });
      }
    }
    return msxJson({
      type: "list", headline: name, important: true, cache: false, reuse: false,
      template: { type: "separate", layout: "0,0,6,1", icon: "msx-white-soft:play-arrow" },
      items: items.length ? items : [{ title: "لا توجد حلقات", action: "info:لا توجد حلقات" }],
    });
  } catch (e) {
    return msxInfo(name, "تعذر جلب الحلقات: " + e.message);
  }
}
async function handleMsxSearch(url, env) {
  const c = await credsFrom(url, env);
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  if (!c) return msxInfo("بحث", "لا توجد بيانات اشتراك — اعمل الربط من صفحة /pair");
  if (!q) return msxInfo("بحث", "اكتب كلمة البحث");
  try {
    const types = ["live", "vod", "series"];
    const results = await Promise.all(types.map((t) =>
      xtream(c, MSX_TYPES[t].list).catch(() => [])));
    const items = [];
    types.forEach((t, i) => {
      const list = Array.isArray(results[i]) ? results[i] : [];
      for (const it of list) {
        if (String(it.name || "").toLowerCase().includes(q)) {
          const item = msxItem(url.origin, c, t, it);
          item.tag = MSX_TYPES[t].label;
          items.push(item);
          if (items.length >= 300) break;
        }
      }
    });
    return msxGrid("نتائج البحث (" + items.length + ")", items);
  } catch (e) {
    return msxInfo("بحث", "تعذر البحث: " + e.message);
  }
}

const PAIR_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ربط IPTV بـ MSX</title>
<style>
body{background:#070d1f;color:#fff;font-family:Arial,Tahoma,sans-serif;margin:0;padding:24px}
.card{max-width:560px;margin:auto;background:#0d1734;border:1px solid #22315f;border-radius:24px;padding:28px}
h1{text-align:center}h1 span{color:#22d3ee}p{color:#94a3b8;line-height:1.8}
label{display:block;margin:16px 0 6px;color:#cbd5e1}
input{width:100%;box-sizing:border-box;padding:16px;font-size:18px;border-radius:14px;border:1px solid #2b3c73;background:#070d1f;color:#fff;direction:ltr;text-align:left}
button{width:100%;margin-top:22px;background:#22d3ee;color:#04222b;border:0;border-radius:16px;padding:17px;font-size:20px;font-weight:bold}
#out{display:none;margin-top:22px}#link{direction:ltr;text-align:left;word-break:break-all;background:#070d1f;border:1px solid #22d3ee;border-radius:14px;padding:16px;font-size:15px}
.warn{color:#fbbf24}
</style></head><body><div class="card">
<h1>ربط <span>IPTV</span> بـ MSX</h1>
<p>حط بيانات اشتراك Xtream بتاعتك، وهيطلع لك لينك بدء شخصي تحطه في MSX على التلفزيون
(Settings ← Start Parameter ← Setup). بعدها القنوات والأفلام والمسلسلات هتظهر جوه MSX نفسه وتتحرك بالأسهم.</p>
<label>رابط السيرفر</label><input id="s" placeholder="http://example.com:8080">
<label>اسم المستخدم</label><input id="u">
<label>كلمة السر</label><input id="p" type="password">
<label>كود الربط (6 أرقام)</label><input id="code" inputmode="numeric" maxlength="6" placeholder="123456">
<button id="go">حفظ وربط</button>
<div id="out"><p>لينك البدء الشخصي بتاعك:</p><div id="link"></div>
<button id="copy">نسخ اللينك</button>
<p class="warn">⚠️ اللينك ده فيه بيانات اشتراكك مشفرة ترميز بس مش حماية، فمتشاركهوش مع حد.</p></div>
</div><script>
function b64url(str){return btoa(unescape(encodeURIComponent(str))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}
document.getElementById("go").onclick=function(){
  var s=document.getElementById("s").value.trim(),u=document.getElementById("u").value.trim(),p=document.getElementById("p").value.trim(),code=document.getElementById("code").value.trim();
  if(!s||!u||!p||!/^\d{6}$/.test(code)){alert("املأ البيانات وكود من 6 أرقام");return}
  fetch("/pair",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({server:s,username:u,password:p,code:code})})
  .then(function(r){return r.json()}).then(function(d){
    if(!d.ok){alert(d.error||"فشل الربط");return}
    document.getElementById("link").textContent="تم الربط بنجاح ✓ افتح على التلفزيون: "+location.origin+"/msx/start.json?code="+code;
    document.getElementById("out").style.display="block";
  }).catch(function(){alert("تعذر الاتصال")});
};
document.getElementById("copy").onclick=function(){
  var t=document.getElementById("link").textContent;
  if(navigator.clipboard)navigator.clipboard.writeText(t);
};
</script></body></html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/api") return handleApi(url);
    if (url.pathname === "/stream") return handleStream(url, request);
    if (url.pathname === "/pair" && request.method === "POST") {
      if (!env || !env.PAIR) return json({ ok: false, error: "KV not configured" }, 500);
      let b; try { b = await request.json(); } catch(e) { return json({ ok:false, error:"bad json" },400); }
      const code = String(b.code || "");
      if (!/^\d{6}$/.test(code) || !b.server || !b.username || !b.password)
        return json({ ok:false, error:"بيانات ناقصة أو كود غير صحيح" },400);
      await env.PAIR.put(code, JSON.stringify({ server:String(b.server), username:String(b.username), password:String(b.password) }));
      return json({ ok:true });
    }
    if (url.pathname === "/pair") return new Response(PAIR_HTML, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
    if (url.pathname === "/msx/start.json") return handleMsxStart(url);
    if (url.pathname === "/msx/menu.json") return handleMsxMenu(url, env);
    if (url.pathname === "/msx/categories") return handleMsxCategories(url, env);
    if (url.pathname === "/msx/items") return handleMsxItems(url, env);
    if (url.pathname === "/msx/episodes") return handleMsxEpisodes(url, env);
    if (url.pathname === "/msx/search" || url.pathname === "/msx/search.json") return handleMsxSearch(url, env);
    const typeMatch = url.pathname.match(/^\/msx\/(live|vod|series)\.json$/);
    if (typeMatch) { url.searchParams.set("type", typeMatch[1]); return handleMsxCategories(url, env); }
    if (url.pathname === "/msx/pair.json") return msxInfo("Pairing", "افتح " + url.origin + "/pair على تلفونك واربط بياناتك بكود من 6 أرقام");
    return new Response(HTML, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  },
};

const HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>IPTV Proxy Player</title>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js"></script>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#070d1f;color:#fff;font-family:Arial,Tahoma,sans-serif;min-height:100vh}
button{font-family:inherit;cursor:pointer}
:focus{outline:4px solid #22d3ee;outline-offset:3px;box-shadow:0 0 0 6px rgba(34,211,238,.35),0 0 24px rgba(34,211,238,.8)}
input:focus{background:#0b2a3a!important;border-color:#22d3ee!important;transform:scale(1.03)}
button:focus{transform:scale(1.05)}
.focused{outline:5px solid #22d3ee!important;outline-offset:3px;box-shadow:0 0 0 7px rgba(34,211,238,.4),0 0 28px rgba(34,211,238,.9)!important}
input.focused{background:#0b2a3a!important;border-color:#22d3ee!important}
button.focused{transform:scale(1.06)}
.top{padding:16px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.logo{font-size:26px;font-weight:bold}
.logo span{color:#22d3ee}
.searchBtn{background:#22d3ee;color:#04222b;border:0;border-radius:30px;padding:14px 34px;font-size:20px;font-weight:bold}
.iconBtn{background:#101a38;color:#fff;border:1px solid #22315f;border-radius:30px;padding:12px 20px;font-size:17px}
.tabs{display:flex;gap:10px;padding:6px 20px 14px;flex-wrap:wrap}
.tab{background:#101a38;color:#cbd5e1;border:1px solid #22315f;border-radius:16px;padding:14px 26px;font-size:19px;font-weight:bold}
.tab.on{background:#22d3ee;color:#04222b}
.chips{padding:4px 20px 14px;white-space:nowrap;overflow-x:auto}
.chip{display:inline-block;background:#101a38;color:#e2e8f0;border:1px solid #22315f;border-radius:30px;padding:11px 22px;font-size:17px;margin-left:8px}
.chip.on{background:#22d3ee;color:#04222b;font-weight:bold}
h2{padding:4px 20px 12px;font-size:26px}
.grid{padding:0 20px 30px}
.card{display:inline-block;vertical-align:top;width:220px;margin:0 0 18px 14px;background:#0d1734;border:1px solid #1d2a52;border-radius:18px;overflow:hidden;text-align:right;color:#fff;padding:0}
.card img{width:100%;height:150px;object-fit:contain;background:#fff;display:block}
.card .noimg{width:100%;height:150px;background:#16224a;color:#22d3ee;font-size:44px;text-align:center;line-height:150px}
.card .t{padding:12px;font-size:17px;font-weight:bold;height:66px;overflow:hidden}
.card .s{padding:0 12px 12px;color:#94a3b8;font-size:14px}
.badge{background:#e11d48;color:#fff;border-radius:12px;padding:2px 10px;font-size:13px}
.fav{float:left;background:rgba(0,0,0,.55);color:#fff;border:0;border-radius:50%;width:38px;height:38px;font-size:19px;margin:8px}
.fav.on{color:#f43f5e}
.loginWrap{padding:60px 16px;text-align:center}
.loginCard{display:inline-block;width:560px;max-width:94%;background:#0d1734;border:1px solid #22315f;border-radius:24px;padding:34px;text-align:right}
.loginCard h1{font-size:34px;text-align:center;margin-bottom:8px}
.loginCard p{color:#94a3b8;text-align:center;margin-bottom:22px;font-size:16px}
label{display:block;margin:14px 0 6px;font-size:17px;color:#cbd5e1}
input[type=text],input[type=password]{width:100%;padding:16px;font-size:19px;border-radius:14px;border:1px solid #2b3c73;background:#070d1f;color:#fff;direction:ltr;text-align:left}
.connect{width:100%;margin-top:24px;background:#22d3ee;color:#04222b;border:0;border-radius:16px;padding:17px;font-size:21px;font-weight:bold}
.err{color:#fb7185;margin-top:14px;font-size:16px;min-height:22px;text-align:center}
.msg{padding:40px 20px;font-size:20px;color:#cbd5e1;text-align:center}
.panel{position:fixed;top:0;right:0;left:0;bottom:0;background:rgba(3,6,18,.96);z-index:50;padding:30px 20px;overflow:auto}
.panel input{width:100%;padding:18px;font-size:22px;border-radius:16px;border:2px solid #22d3ee;background:#0d1734;color:#fff}
.playerBox{position:fixed;top:0;right:0;left:0;bottom:0;background:#000;z-index:60}
video{width:100%;height:100%;background:#000}
.controls{position:absolute;right:0;left:0;bottom:0;background:rgba(0,0,0,.75);padding:14px;text-align:center}
.controls button{background:#16224a;color:#fff;border:1px solid #2b3c73;border-radius:14px;padding:13px 20px;font-size:18px;margin:4px}
.controls .big{background:#22d3ee;color:#04222b;font-weight:bold}
.nowTitle{position:absolute;top:0;right:0;left:0;background:rgba(0,0,0,.6);padding:14px 20px;font-size:22px;font-weight:bold}
.ep{display:block;width:100%;text-align:right;background:#101a38;color:#fff;border:1px solid #22315f;border-radius:14px;padding:16px;font-size:18px;margin-bottom:10px}
@media(min-width:1100px){body{font-size:19px}.card{width:250px}.card img,.card .noimg{height:170px}}
@media(min-width:1600px){.card{width:290px}.logo{font-size:32px}.tab{font-size:22px;padding:16px 32px}}
</style>
</head>
<body>
<div id="app"></div>
<script>
var S={server:"",user:"",pass:"",section:"live",cat:"",data:{},cats:{},list:[],idx:0,favs:{},q:""};
try{S.favs=JSON.parse(localStorage.getItem("favs")||"{}")}catch(e){}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function api(action,extra){
  var p=new URLSearchParams({server:S.server,username:S.user,password:S.pass});
  if(action)p.set("action",action);
  if(extra)for(var k in extra)p.set(k,extra[k]);
  return fetch("/api?"+p.toString()).then(function(r){return r.json()});
}
function showLogin(err){
  var saved={};try{saved=JSON.parse(localStorage.getItem("xtream")||"{}")}catch(e){}
  document.getElementById("app").innerHTML=
  '<div class="loginWrap"><div class="loginCard"><h1>مشغّل <span style="color:#22d3ee">IPTV</span></h1>'+
  '<p>قنوات مباشرة وأفلام ومسلسلات من اشتراكك، والاتصال بيتم عبر بروكسي عشان يشتغل حتى لو سيرفرك HTTP</p>'+
  '<label>رابط السيرفر</label><input tabindex="0" id="fServer" type="text" placeholder="http://example.com:8080" value="'+esc(saved.server||"")+'">'+
  '<label>اسم المستخدم</label><input tabindex="0" id="fUser" type="text" value="'+esc(saved.user||"")+'">'+
  '<label>كلمة السر</label><input tabindex="0" id="fPass" type="password" value="'+esc(saved.pass||"")+'">'+
  '<button tabindex="0" class="connect" id="btnConnect">اتصال ▶</button><div class="err">'+esc(err||"")+'</div></div></div>';
  document.getElementById("btnConnect").onclick=connect;
  ["fServer","fUser","fPass"].forEach(function(id){var el=document.getElementById(id);if(el)el.onclick=function(){setFocus(el)}});
  [0,100,300,700,1500].forEach(function(t){setTimeout(function(){var f=document.getElementById("fServer");if(f&&document.activeElement!==f&&!document.querySelector(".focused"))setFocus(f)},t)});
}
function connect(){
  S.server=document.getElementById("fServer").value.trim().replace(/\\/+$/,"");
  S.user=document.getElementById("fUser").value.trim();
  S.pass=document.getElementById("fPass").value.trim();
  if(!S.server||!S.user||!S.pass){showLogin("املأ البيانات كلها");return}
  if(!/^https?:\\/\\//i.test(S.server))S.server="http://"+S.server;
  document.getElementById("app").innerHTML='<div class="msg">جاري الاتصال عبر البروكسي...</div>';
  api("").then(function(d){
    if(d&&d.user_info&&(d.user_info.auth===1||d.user_info.auth==="1")){
      try{localStorage.setItem("xtream",JSON.stringify({server:S.server,user:S.user,pass:S.pass}))}catch(e){}
      showHome();
    }else showLogin("بيانات غير صحيحة أو السيرفر رفض الاتصال");
  }).catch(function(){showLogin("تعذر الاتصال بالسيرفر")});
}
var SECTIONS=[["live","📺 قنوات"],["vod","🎬 أفلام"],["series","📚 مسلسلات"],["fav","♥ المفضلة"]];
function showHome(){
  var tabs=SECTIONS.map(function(x){return '<button class="tab'+(S.section===x[0]?" on":"")+'" data-sec="'+x[0]+'">'+x[1]+"</button>"}).join("");
  document.getElementById("app").innerHTML=
  '<div class="top"><div class="logo">IPTV <span>Proxy</span></div>'+
  '<button class="searchBtn" id="btnSearch">🔍 بحث</button>'+
  '<button class="iconBtn" id="btnLogout">تسجيل الخروج</button></div>'+
  '<div class="tabs">'+tabs+'</div><div class="chips" id="chips"></div>'+
  '<h2 id="secTitle"></h2><div class="grid" id="grid"><div class="msg">جاري جلب القائمة عبر البروكسي...</div></div>';
  document.getElementById("btnSearch").onclick=showSearch;
  document.getElementById("btnLogout").onclick=function(){try{localStorage.removeItem("xtream")}catch(e){}showLogin("")};
  var tb=document.querySelectorAll(".tab");
  for(var i=0;i<tb.length;i++)tb[i].onclick=function(){S.section=this.getAttribute("data-sec");S.cat="";S.q="";showHome()};
  loadSection();
  var on=document.querySelector(".tab.on");if(on)on.focus();
}
function loadSection(){
  if(S.section==="fav"){renderChips([]);S.list=Object.keys(S.favs).map(function(k){return S.favs[k]});renderGrid("المفضلة");return}
  var catAction={live:"get_live_categories",vod:"get_vod_categories",series:"get_series_categories"}[S.section];
  var listAction={live:"get_live_streams",vod:"get_vod_streams",series:"get_series"}[S.section];
  if(S.data[S.section]){afterLoad();return}
  Promise.all([api(catAction),api(listAction)]).then(function(r){
    S.cats[S.section]=Array.isArray(r[0])?r[0]:[];
    S.data[S.section]=Array.isArray(r[1])?r[1]:[];
    afterLoad();
  }).catch(function(){
    var g=document.getElementById("grid");if(g)g.innerHTML='<div class="msg">تعذر جلب القائمة</div>';
  });
}
function afterLoad(){
  renderChips(S.cats[S.section]||[]);
  filterList();
}
function renderChips(cats){
  var el=document.getElementById("chips");if(!el)return;
  var html='<button class="chip'+(!S.cat?" on":"")+'" data-cat="">الكل</button>';
  cats.forEach(function(c){html+='<button class="chip'+(String(S.cat)===String(c.category_id)?" on":"")+'" data-cat="'+esc(c.category_id)+'">'+esc(c.category_name)+"</button>"});
  el.innerHTML=html;
  var ch=el.querySelectorAll(".chip");
  for(var i=0;i<ch.length;i++)ch[i].onclick=function(){S.cat=this.getAttribute("data-cat");renderChips(cats);filterList()};
}
function itemId(it){return it.stream_id||it.series_id}
function itemImg(it){return it.stream_icon||it.cover||""}
function filterList(){
  var all=S.data[S.section]||[];
  S.list=all.filter(function(it){
    if(S.cat&&String(it.category_id)!==String(S.cat))return false;
    if(S.q&&String(it.name||"").toLowerCase().indexOf(S.q.toLowerCase())<0)return false;
    return true;
  });
  var name={live:"قنوات مباشرة",vod:"أفلام",series:"مسلسلات"}[S.section];
  renderGrid(name+(S.q?' — نتائج "'+S.q+'"':""));
}
function renderGrid(title){
  var t=document.getElementById("secTitle");if(t)t.textContent=title+" ("+S.list.length+")";
  var g=document.getElementById("grid");if(!g)return;
  if(!S.list.length){g.innerHTML='<div class="msg">لا توجد عناصر</div>';return}
  var html="";
  S.list.slice(0,300).forEach(function(it,i){
    var img=itemImg(it),key=S.section+":"+itemId(it);
    html+='<div class="card"><button class="fav'+(S.favs[key]?" on":"")+'" data-fav="'+i+'">♥</button>'+
    '<button class="card" style="width:100%;margin:0;border:0" data-play="'+i+'">'+
    (img?'<img src="'+esc(img)+'" onerror="this.outerHTML=\\'<div class=noimg>📺</div>\\'">':'<div class="noimg">📺</div>')+
    '<div class="t">'+esc(it.name)+'</div><div class="s">'+
    (S.section==="live"?'<span class="badge">● مباشر</span>':(it.rating?"⭐ "+esc(it.rating):""))+
    "</div></button></div>";
  });
  g.innerHTML=html;
  var ps=g.querySelectorAll("[data-play]"),fs=g.querySelectorAll("[data-fav]");
  for(var i=0;i<ps.length;i++)ps[i].onclick=function(){openItem(+this.getAttribute("data-play"))};
  for(var j=0;j<fs.length;j++)fs[j].onclick=function(){toggleFav(+this.getAttribute("data-fav"))};
}
function toggleFav(i){
  var it=S.list[i],key=(it._sec||S.section)+":"+itemId(it);
  if(S.favs[key])delete S.favs[key];
  else{var c=JSON.parse(JSON.stringify(it));c._sec=S.section;S.favs[key]=c}
  try{localStorage.setItem("favs",JSON.stringify(S.favs))}catch(e){}
  if(S.section==="fav")loadSection();else filterList();
}
function showSearch(){
  var d=document.createElement("div");d.className="panel";d.id="searchPanel";
  d.innerHTML='<h2>🔍 بحث</h2><input id="q" type="text" placeholder="اكتب اسم القناة أو الفيلم أو المسلسل" value="'+esc(S.q)+'">'+
  '<div style="margin-top:18px"><button class="searchBtn" id="qGo">بحث</button> '+
  '<button class="iconBtn" id="qClose">إغلاق</button></div>';
  document.body.appendChild(d);
  var inp=document.getElementById("q");inp.focus();
  function go(){S.q=inp.value.trim();d.remove();if(S.section==="fav")S.section="live",showHome();else filterList()}
  document.getElementById("qGo").onclick=go;
  document.getElementById("qClose").onclick=function(){d.remove()};
  inp.onkeydown=function(e){if(e.key==="Enter")go();if(e.key==="Escape")d.remove()};
}
function streamUrl(it,sec){
  var id=itemId(it);
  if(sec==="live")return S.server+"/live/"+S.user+"/"+S.pass+"/"+id+".m3u8";
  if(sec==="vod")return S.server+"/movie/"+S.user+"/"+S.pass+"/"+id+"."+(it.container_extension||"mp4");
  return S.server+"/series/"+S.user+"/"+S.pass+"/"+id+"."+(it.container_extension||"mp4");
}
function openItem(i){
  S.idx=i;var it=S.list[i],sec=it._sec||S.section;
  if(sec==="series"){showEpisodes(it);return}
  play(streamUrl(it,sec),it.name,sec==="live");
}
function showEpisodes(it){
  var d=document.createElement("div");d.className="panel";d.id="epPanel";
  d.innerHTML='<h2>'+esc(it.name)+'</h2><div class="msg">جاري جلب الحلقات...</div>';
  document.body.appendChild(d);
  api("get_series_info",{series_id:itemId(it)}).then(function(info){
    var eps=(info&&info.episodes)||{},html='<h2>'+esc(it.name)+'</h2><button class="iconBtn" id="epClose">رجوع</button><div style="height:16px"></div>',flat=[];
    Object.keys(eps).forEach(function(season){
      html+='<h2>الموسم '+esc(season)+"</h2>";
      (eps[season]||[]).forEach(function(ep){
        flat.push(ep);
        html+='<button class="ep" data-ep="'+(flat.length-1)+'">'+esc(ep.title||("حلقة "+ep.episode_num))+"</button>";
      });
    });
    if(!flat.length)html+='<div class="msg">لا توجد حلقات</div>';
    d.innerHTML=html;
    document.getElementById("epClose").onclick=function(){d.remove()};
    var bs=d.querySelectorAll("[data-ep]");
    for(var i=0;i<bs.length;i++)bs[i].onclick=function(){
      var ep=flat[+this.getAttribute("data-ep")];d.remove();
      play(S.server+"/series/"+S.user+"/"+S.pass+"/"+ep.id+"."+(ep.container_extension||"mp4"),it.name+" — "+(ep.title||""),false);
    };
    var first=d.querySelector(".ep");if(first)first.focus();
  }).catch(function(){d.innerHTML='<div class="msg">تعذر جلب الحلقات</div>'});
}
var hls=null;
function play(rawUrl,title,isLive){
  closePlayer();
  var d=document.createElement("div");d.className="playerBox";d.id="playerBox";
  d.innerHTML='<div class="nowTitle">'+esc(title)+'</div><video id="vid" autoplay controls></video>'+
  '<div class="controls">'+
  '<button id="cBack">⬅ رجوع</button><button id="cPrev">⏮ السابق</button>'+
  '<button class="big" id="cPlay">⏸ إيقاف</button><button id="cNext">⏭ التالي</button>'+
  '<button id="cRw">⏪ 10</button><button id="cFw">10 ⏩</button>'+
  '<button id="cVolD">🔉</button><button id="cMute">🔇 كتم</button><button id="cVolU">🔊</button>'+
  '<button id="cFull">⛶ ملء الشاشة</button></div>';
  document.body.appendChild(d);
  var v=document.getElementById("vid");
  var src="/stream?url="+encodeURIComponent(rawUrl);
  if(isLive&&window.Hls&&Hls.isSupported()&&!v.canPlayType("application/vnd.apple.mpegurl")){
    hls=new Hls();hls.loadSource(src);hls.attachMedia(v);
  }else v.src=src;
  v.play&&v.play().catch(function(){});
  document.getElementById("cBack").onclick=closePlayer;
  var bp=document.getElementById("cPlay");
  bp.onclick=function(){if(v.paused){v.play();bp.textContent="⏸ إيقاف"}else{v.pause();bp.textContent="▶ تشغيل"}};
  document.getElementById("cPrev").onclick=function(){step(-1)};
  document.getElementById("cNext").onclick=function(){step(1)};
  document.getElementById("cRw").onclick=function(){v.currentTime=Math.max(0,v.currentTime-10)};
  document.getElementById("cFw").onclick=function(){v.currentTime=v.currentTime+10};
  document.getElementById("cVolU").onclick=function(){v.volume=Math.min(1,v.volume+0.1)};
  document.getElementById("cVolD").onclick=function(){v.volume=Math.max(0,v.volume-0.1)};
  document.getElementById("cMute").onclick=function(){v.muted=!v.muted};
  document.getElementById("cFull").onclick=function(){
    var el=document.getElementById("playerBox");
    if(el.requestFullscreen)el.requestFullscreen();else if(v.webkitEnterFullscreen)v.webkitEnterFullscreen();
  };
  bp.focus();
}
function step(dir){
  var n=S.idx+dir;
  if(n<0||n>=S.list.length)return;
  openItem(n);
}
function closePlayer(){
  if(hls){try{hls.destroy()}catch(e){}hls=null}
  var d=document.getElementById("playerBox");if(d)d.remove();
}
// TV remote navigation: keyCode + e.key, capture phase, JS .focused class
var FOCUSED=null;
function setFocus(el){
  if(!el)return;
  var prev=document.querySelectorAll(".focused");
  for(var i=0;i<prev.length;i++)prev[i].classList.remove("focused");
  el.classList.add("focused");FOCUSED=el;
  try{el.focus()}catch(e){}
  try{el.scrollIntoView({block:"nearest"})}catch(e){}
}
function focusables(){
  return Array.prototype.filter.call(document.querySelectorAll("button,input,[tabindex]"),function(el){return el.offsetParent!==null&&!el.disabled});
}
function keyName(e){
  var c=e.keyCode||e.which||0;
  if(c===37)return "ArrowLeft";if(c===38)return "ArrowUp";if(c===39)return "ArrowRight";if(c===40)return "ArrowDown";
  if(c===13)return "Enter";if(c===27||c===461||c===10009||c===8)return "Back";
  if(e.key==="Escape"||e.key==="BrowserBack"||e.key==="GoBack")return "Back";
  return e.key||"";
}
document.addEventListener("keydown",function(e){
  var k=keyName(e);
  if(k==="Back"){
    if(document.getElementById("playerBox")){closePlayer();e.preventDefault()}
    else{var p=document.querySelector(".panel");if(p){p.remove();e.preventDefault()}}
    return;
  }
  var loginIds=["fServer","fUser","fPass","btnConnect"];
  var cur=FOCUSED||document.activeElement;
  var li=loginIds.indexOf(cur&&cur.id);
  if(li>=0&&document.getElementById("fServer")){
    if(k==="ArrowDown"||k==="ArrowUp"){
      var n=li+(k==="ArrowDown"?1:-1);
      if(n>=0&&n<loginIds.length)setFocus(document.getElementById(loginIds[n]));
      e.preventDefault();return;
    }
    if(k==="Enter"&&cur.id!=="btnConnect"){setFocus(document.getElementById(loginIds[li+1]));e.preventDefault();return}
    if(k==="Enter"&&cur.id==="btnConnect"){connect();e.preventDefault();return}
  }
  if(["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"].indexOf(k)<0){
    if(k==="Enter"&&cur&&cur.tagName==="BUTTON"){cur.click();e.preventDefault()}
    return;
  }
  e.preventDefault();
  var els=focusables();
  if(!els.length)return;
  if(!cur||els.indexOf(cur)<0){setFocus(els[0]);return}
  var r=cur.getBoundingClientRect(),best=null,bestScore=1e18;
  els.forEach(function(el){
    if(el===cur)return;
    var b=el.getBoundingClientRect(),dx=b.left-r.left,dy=b.top-r.top;
    if(k==="ArrowRight"&&dx<=4)return;
    if(k==="ArrowLeft"&&dx>=-4)return;
    if(k==="ArrowDown"&&dy<=4)return;
    if(k==="ArrowUp"&&dy>=-4)return;
    var score=(k==="ArrowUp"||k==="ArrowDown")?Math.abs(dy)+Math.abs(dx)*2:Math.abs(dx)+Math.abs(dy)*2;
    if(score<bestScore){bestScore=score;best=el}
  });
  if(best)setFocus(best);
  else{var i=els.indexOf(cur);setFocus(els[(i+(k==="ArrowDown"||k==="ArrowRight"?1:-1)+els.length)%els.length])}
},true);
document.addEventListener("click",function(e){
  var t=e.target;
  while(t&&t.tagName!=="BUTTON"&&t.tagName!=="INPUT")t=t.parentNode;
  if(t)setFocus(t);
},true);
showLogin("");
</script>
</body>
</html>`;

