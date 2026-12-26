// Source Manager as a Game Access script plugin (manifest.json beside this file). It reads the download lists the
// player configured and, when a chosen link is a page of a file host, finds the file behind it.
"use strict";

const PROFILE = {
  "version": 1,
  "name": "Perfil opcional del proveedor",
  "id": "provider-default",
  "archivePasswords": [
    "online-fix.me"
  ],
  "beforePlay": [
    {
      "type": "ini-set",
      "glob": "OnlineFix.ini",
      "section": "Hashes",
      "key": "1337",
      "value": "defa34f9d4e76c16eeb47f057f337934d4e47da373fd5dced397e2db05370865c9a75a0314d14d7fc15f1da4cab85f769ea958825210af06be6c4e253abeaf73"
    }
  ]
};
const BATCH = 5000;

const isMultiplayer = text => /online[ -]?fix|multiplayer|\bco-?op\b/i.test(text);
const onHost = (host, base) => host === base || host.endsWith("." + base);

/** Torrents first, direct links next, pages that only a browser opens last. Unknown addresses are left out. */
function priority(uri) {
  if (/^magnet:/i.test(uri)) return /xt=urn:bt(ih|mh):/i.test(uri) ? 0 : -1;
  let url;
  try { url = new URL(uri); } catch (_) { return -1; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return -1;
  if (/\.torrent$/i.test(url.pathname)) return 0;
  return ["akirabox.com", "akirabox.to", "megadb.net", "datavaults.co", "vikingfile.com", "filekeeper.net", "drive.google.com", "mega.nz", "rapidgator.net", "multiup.org", "uploadhaven.com", "rentry.co", "pastebin.com"]
    .some(host => onHost(url.hostname, host)) ? 2 : 1;
}

/** A list that only answers a browser is read with one: the JSON is the page's text. */
async function download(url) {
  let failure;
  try {
    const answer = await ga.fetchText(url);
    if (answer.status === 200) return answer.text;
    failure = new Error("HTTP " + answer.status);
    if (answer.status !== 403 && answer.status !== 503) throw failure;
  } catch (error) {
    if (error === failure) throw error;
    failure = error;
  }
  try {
    const page = new DOMParser().parseFromString(await ga.readPage(url), "text/html");
    return page.body.textContent.trim();
  } catch (_) { throw failure; }
}

function entriesOf(list, url) {
  const items = Array.isArray(list) ? list : list.downloads || list.items;
  if (!Array.isArray(items)) throw new Error("La fuente no contiene una lista de descargas válida.");
  const source = typeof list.name === "string" && list.name.trim() ? list.name.trim() : url.split("/").pop().replace(/\.json$/, "");
  const entries = new Map();
  for (const item of items) {
    const title = String((item && (item.title || item.name)) || "").trim();
    if (!title) continue;
    const size = String(item.fileSize || item.file_size || item.size || "");
    const uris = [].concat(item.uris || item.urls || item.uri || item.url || []);
    const entry = entries.get(title) || { title, source, multiplayer: isMultiplayer(source + " " + title), uploadedAt: String(item.uploadDate || item.date || ""), links: [] };
    for (const raw of uris) {
      const uri = typeof raw === "string" ? raw.trim().replace(/^magnet:\?.*/i, magnet => magnet.replace(/&amp;/gi, "&")) : "";
      if (priority(uri) >= 0 && !entry.links.some(link => link.url === uri)) entry.links.push({ url: uri, size });
    }
    if (entry.links.length) entries.set(title, entry);
  }
  const all = [...entries.values()];
  for (const entry of all) entry.links.sort((a, b) => priority(a.url) - priority(b.url));
  return all;
}

async function readList(url, saved) {
  const text = (await download(url)).replace(/^\uFEFF/, "");
  const revision = await ga.sha256(text);
  if (revision === saved) return "unchanged";
  const all = entriesOf(JSON.parse(text), url);
  for (let at = 0; at === 0 || at < all.length; at += BATCH) {
    await ga.emit({ schema: 1, kind: "batch", list: url, revision, full: true, last: at + BATCH >= all.length, added: all.slice(at, at + BATCH), removed: [] });
  }
  return "updated";
}

async function update({ revisions }) {
  const { lists = [] } = await ga.settings();
  const states = [];
  for (const url of lists) {
    try {
      states.push({ list: url, status: await readList(url, revisions[url]) });
    } catch (error) {
      states.push({ list: url, status: "failed", error: String(error.message || error).slice(0, 400) });
    }
  }
  for (const url of Object.keys(revisions)) if (!lists.includes(url)) states.push({ list: url, status: "removed" });
  return { schema: 1, kind: "summary", lists: states, profiles: { default: PROFILE } };
}

// ---- Where the file of a chosen page link is ----

async function page(url, options) {
  const answer = await ga.fetchText(url, options);
  if (answer.status !== 200) throw new Error("HTTP " + answer.status);
  return answer.text;
}

const absolute = (link, base) => new URL(link.replace(/&amp;/g, "&"), base).href;
const first = (html, ...patterns) => { for (const pattern of patterns) { const found = html.match(pattern); if (found) return found[1]; } return null; };
const post = (url, form, headers) => page(url, { method: "POST", body: form, headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: url, ...headers } });
const formOf = html => new URLSearchParams([...html.matchAll(/<input[^>]+name="([^"]+)"[^>]+value="([^"]*)"/gi)].map(m => [m[1], m[2]]));

/** Presses the page's download buttons until it hands out a file. */
const PRESS = `for (const el of document.querySelectorAll('a, button, input[type="submit"]')) {
  const text = (el.innerText || el.value || el.title || "").toLowerCase();
  if (!el.disabled && !window.__pressed?.has(el) && /download|descargar|get link/.test(text) && !/adserver|pop/.test(el.href || "")) {
    (window.__pressed ||= new WeakSet()).add(el); el.click(); break;
  }
}`;

const RESOLVERS = {
  "pixeldrain.com": async url => {
    const id = new URL(url).pathname.split("/").filter(Boolean).pop();
    return { url: "https://pixeldrain.com/api/file/" + encodeURIComponent(id) + "?download" };
  },
  "gofile.io": gofile,
  "mediafire.com": async url => ({ url: first(await page(url), /href="(https:\/\/download[^"]+)"/) }),
  "qiwi.gg": async url => {
    const link = first(await page(url), /href="([^"]+\.qiwi\.gg\/[^"]+)"/i, /<a[^>]+href="([^"]+)"[^>]*download/i);
    return { url: link && absolute(link, url) };
  },
  "krakenfiles.com": async url => {
    const html = await page(url);
    const token = first(html, /id="dl-token"[^>]*value="([^"]+)"/), action = first(html, /action="([^"]+\/download)"/);
    if (!token || !action) return {};
    return { url: JSON.parse(await post(absolute(action, url), "token=" + encodeURIComponent(token), { Hash: token })).url };
  },
  "1fichier.com": async url => ({ url: first(await post(url, "dl_no_ssl=on&dlinline=on"), /href="(https:\/\/[^\/]+\.1fichier\.com\/[^\/"]+)"/) }),
  "bzzhr.to": async url => RESOLVERS["buzzheavier.com"](url),
  "buzzheavier.com": async url => {
    const link = first(await page(url), /href="([^"]+)"[^>]*>Download/i, /<a[^>]+href="([^"]+)"[^>]*id="download"/i);
    return { url: link && absolute(link, url) };
  },
  "megaup.net": async url => ({ url: first(await page(url), /href="(https:\/\/megaup\.net\/[^\/]+\/[^"]+)"[^>]*class="btn/i, /<a[^>]+href="([^"]+)"[^>]*download/i) }),
  "filemoon.sx": async url => {
    const form = formOf(await page(url));
    if (!form.has("op")) return {};
    const link = first(await post(url, form.toString()), /href="([^"]+)"[^>]*>Download/i);
    return { url: link && absolute(link, url) };
  },
  "datanodes.to": datanodes,
  "datanodes.com": datanodes,
};

/** Gofile's own API, as its page uses it: a guest account, and the token its page script makes for each request. */
async function gofile(url) {
  const agent = { "User-Agent": navigator.userAgent, Referer: "https://gofile.io/" };
  const api = async (path, headers, options) => {
    const answer = JSON.parse(await page("https://api.gofile.io/" + path, { ...options, headers: { ...agent, ...headers } }));
    if (answer.status !== "ok" || !answer.data) throw new Error(answer.status || "unreadable answer");
    return answer;
  };
  const { data: { token } } = await api("accounts", {}, { method: "POST" });
  // The site's generator is run here, where there is nothing but this plugin's own hosts to reach.
  const generate = new Function("ga", (await page("https://gofile.io/js/wt.obf.js", { headers: agent })) + "\nreturn generateWT;")(undefined);
  const folders = [new URL(url).pathname.split("/").filter(Boolean).pop()];
  for (let read = 0; folders.length && read < 20; read++) {
    const { data } = await api("contents/" + encodeURIComponent(folders.shift()) + "?page=1&pageSize=1000&sortField=createTime&sortDirection=-1",
      { Authorization: "Bearer " + token, "X-Website-Token": await generate(token), "X-BL": navigator.language, "Accept-Language": navigator.language });
    const children = data.type === "file" ? [data] : Object.values(data.children || {}).filter(child => child.canAccess !== false);
    const file = children.find(child => child.type === "file" && child.link);
    if (file) return { url: file.link, headers: { cookie: "accountToken=" + token, "user-agent": navigator.userAgent } };
    folders.push(...children.filter(child => child.type === "folder").map(child => child.id));
  }
  return {};
}

async function datanodes(url) {
  let html = await page(url);
  for (let step = 0; step < 2; step++) {
    const form = formOf(html);
    if (!form.has("op")) break;
    // The second form is only accepted after the page's own wait.
    if (step) await new Promise(done => setTimeout(done, 2000));
    html = await post(url, form.toString());
    const link = first(html, /href="([^"]+)"[^>]*>Download/i, /<a[^>]+href="([^"]+)"[^>]*class="[^"]*download[^"]*"/i);
    if (link) return { url: absolute(link, url) };
  }
  // The site's buttons, pressed in a window.
  return { url: await ga.capturePageDownload(url, { script: PRESS }) };
}

/** Anything that cannot be found stays in the player's browser, never an error. */
async function resolve({ url }) {
  const answer = (address, mode, headers) => ({ schema: 1, kind: "resolved", url: address, mode, ...(headers ? { headers } : {}) });
  const host = new URL(url).hostname;
  const found = Object.keys(RESOLVERS).find(base => onHost(host, base));
  // The address of a file needs nothing; any other page without a resolver opens in the browser.
  if (!found) return answer(url, priority(url) < 2 && /\.(rar|zip|7z|iso|exe|001|torrent)$/i.test(new URL(url).pathname) ? "direct" : "browser");
  try {
    const file = await RESOLVERS[found](url.replace(/^http:/, "https:"));
    if (file.url) return answer(file.url, "direct", file.headers);
  } catch (error) {
    ga.log("warn", found + ": " + String(error.message || error).slice(0, 300));
  }
  return answer(url, "browser");
}

globalThis.gaProvider = { update, resolve };
