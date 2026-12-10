// Spotify for Alfred 6: our own implementation. Zero dependencies, Node 20+.
// Playback goes to the Spotify desktop app (AppleScript). Search, your playlists and the queue
// use the Web API with your own developer app (PKCE sign-in, no client secret). Tokens live in
// the login Keychain and never appear in argv or logs.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// ───────────── paths & config ─────────────
const HOME = homedir();
const SELF = fileURLToPath(import.meta.url);
const DATA = process.env.SP_DATA || join(HOME, "Library", "Application Support", "AlfredSpotify");
const ART = join(DATA, "art");
const CONF = join(DATA, "config.json");
const LOG = join(DATA, "sp.log");
const LATEST = join(DATA, "latest-query");
const PLAYLISTS = join(DATA, "playlists.json"); // your playlist names + covers, for instant home/filter
const ACCOUNTS = process.env.SP_ACCOUNTS || "https://accounts.spotify.com";
const API = process.env.SP_API || "https://api.spotify.com/v1";
const PORT = Number(process.env.SP_PORT) || 43821;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPES = "playlist-read-private playlist-read-collaborative user-modify-playback-state user-read-playback-state user-library-read user-library-modify user-read-recently-played user-top-read";
const FALLBACK = join(dirname(SELF), "..", "icon.png");
const SHUFFLE_ICON = join(dirname(SELF), "..", "assets", "shuffle.png");
const LIKED_ICON = join(dirname(SELF), "..", "assets", "liked.jpg");
for (const d of [DATA, ART]) mkdirSync(d, { recursive: true, mode: 0o700 });

const conf = () => { try { return JSON.parse(readFileSync(CONF, "utf8")); } catch { return {}; } };
const saveConf = (c) => writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 });
const log = (line) => { try { appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch {} };
const rm = (f) => { try { unlinkSync(f); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────── tokens (login Keychain; `security -i` reads the command on stdin) ─────────────
const SERVICE = "AlfredSpotify.tokens";
const keyFile = process.env.SP_KEYFILE; // tests only
const readTokens = () => {
  try {
    if (keyFile) return JSON.parse(readFileSync(keyFile, "utf8"));
    const r = spawnSync("/usr/bin/security", ["find-generic-password", "-a", "spotify", "-s", SERVICE, "-w"], { encoding: "utf8" });
    return r.status === 0 ? JSON.parse(r.stdout.trim()) : null;
  } catch { return null; }
};
const writeTokens = (t) => {
  const json = JSON.stringify(t);
  if (keyFile) { writeFileSync(keyFile, json, { mode: 0o600 }); return; }
  spawnSync("/usr/bin/security", ["-i"], { input: `add-generic-password -U -a spotify -s ${SERVICE} -X ${Buffer.from(json).toString("hex")}\n`, encoding: "utf8" });
};
const dropTokens = () => {
  if (keyFile) { rm(keyFile); return; }
  spawnSync("/usr/bin/security", ["delete-generic-password", "-a", "spotify", "-s", SERVICE], { encoding: "utf8" });
};

class AuthError extends Error {}
const form = (o) => new URLSearchParams(o).toString();
const tokenRequest = async (body) => {
  const r = await fetch(`${ACCOUNTS}/api/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new AuthError(j.error_description || j.error || `Sign-in failed (${r.status})`);
  return j;
};
let TOKENS;
const accessToken = async (force = false) => {
  TOKENS ||= readTokens();
  if (!TOKENS?.refresh) throw new AuthError("Not signed in");
  if (!force && TOKENS.access && TOKENS.expires - Date.now() > 60_000) return TOKENS.access;
  const j = await tokenRequest({ grant_type: "refresh_token", refresh_token: TOKENS.refresh, client_id: conf().client_id });
  TOKENS = { access: j.access_token, expires: Date.now() + (j.expires_in || 3600) * 1000, refresh: j.refresh_token || TOKENS.refresh, scope: j.scope || TOKENS.scope || "" };
  writeTokens(TOKENS);
  return TOKENS.access;
};

/** Web API call; refreshes the token once on 401. */
const api = async (path, { method = "GET", query, body } = {}) => {
  const url = `${API}${path}${query ? `?${form(query)}` : ""}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { Authorization: `Bearer ${await accessToken(attempt > 0)}`, ...(body && { "Content-Type": "application/json" }) };
    const r = await fetch(url, { method, headers, ...(body && { body: JSON.stringify(body) }) });
    if (r.status === 401 && attempt === 0) continue;
    if (r.status === 429) throw new Error(`Spotify asks to slow down (try again in ${r.headers.get("retry-after") || "a few"} s)`);
    if (r.status === 204 || r.status === 202) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = j.error?.message || `Spotify error ${r.status}`;
      log(`api ${method} ${path} -> ${r.status} ${msg}`);
      if (r.status === 404 && /device/i.test(msg)) throw new Error("No active Spotify device. Start playing something in Spotify first");
      throw new Error(msg);
    }
    return j;
  }
  throw new AuthError("Signed out. Sign in again");
};

// ───────────── PKCE sign-in with a one-shot local callback ─────────────
const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const login = async () => {
  const clientId = conf().client_id;
  if (!clientId) throw new Error("Add your Client ID first");
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  const url = `${ACCOUNTS}/authorize?${form({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge_method: "S256", code_challenge: challenge, state, scope: SCOPES })}`;
  const code = await new Promise((resolve, reject) => {
    const page = (msg) => `<!doctype html><meta charset="utf-8"><title>Spotify for Alfred</title><body style="font:15px -apple-system;text-align:center;margin-top:20vh">${msg}</body>`;
    const server = createServer((req, res) => {
      const u = new URL(req.url, REDIRECT);
      if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
      const ok = u.searchParams.get("state") === state && u.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/html" }).end(page(ok ? "Signed in. You can close this tab and go back to Alfred." : "Sign-in was cancelled or failed. Go back to Alfred and try again."));
      server.close(); clearTimeout(timer);
      ok ? resolve(ok) : reject(new Error(u.searchParams.get("error") === "access_denied" ? "Sign-in was cancelled" : "Sign-in failed"));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error("Sign-in timed out. Try again")); }, 180_000);
    server.on("error", (e) => { clearTimeout(timer); reject(new Error(e.code === "EADDRINUSE" ? `Port ${PORT} is busy. Close other sign-in tabs and try again` : e.message)); });
    server.listen(PORT, "127.0.0.1", () => {
      if (process.env.SP_NO_BROWSER) writeFileSync(join(DATA, "authorize-url.test"), url);
      else spawn("/usr/bin/open", [url], { stdio: "ignore", detached: true }).unref();
    });
  });
  const j = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
  TOKENS = { access: j.access_token, expires: Date.now() + (j.expires_in || 3600) * 1000, refresh: j.refresh_token, scope: j.scope || SCOPES };
  if (!TOKENS.refresh) throw new Error("Spotify sent no refresh token");
  writeTokens(TOKENS);
};

// ───────────── Spotify desktop app (AppleScript) ─────────────
const osa = (script, env = {}) => {
  if (process.env.SP_NO_OSA) {
    appendFileSync(join(DATA, "osa.test"), `${env.SP_URI || ""} ${env.SP_CTX || ""} ${script.split("\n").find((l) => /playpause|next track|previous track|play track|player state/.test(l))?.trim() || ""}\n`);
    return process.env.SP_FAKE_NOW || "";
  }
  const r = spawnSync("/usr/bin/osascript", ["-e", script], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });
  return (r.stdout || "").trim();
};
const NOW_SCRIPT = `if application "Spotify" is running then
  tell application "Spotify"
    set s to player state as string
    if s is "stopped" then return "stopped"
    set t to current track
    return s & tab & (name of t) & tab & (artist of t) & tab & (spotify url of t) & tab & (artwork url of t)
  end tell
end if
return "closed"`;
const nowPlaying = () => {
  const [state, name = "", artist = "", uri = "", art = ""] = osa(NOW_SCRIPT).split("\t");
  return { state: state || "closed", name, artist, uri, art };
};
const control = (what) => {
  const cmd = { playpause: "playpause", next: "next track", previous: "previous track" }[what];
  if (!cmd) return;
  osa(`if application "Spotify" is running then
  tell application "Spotify" to ${cmd}
else
  tell application "Spotify" to launch
end if`);
};
/**
 * Play a URI in the background: runs after Alfred's window has closed, remembers the app you were in,
 * plays (a song inside its album or playlist, so the next songs follow), and if Spotify jumps to the
 * front or opens its window, hides it again and gives the focus back. No extra permissions needed.
 */
const PLAY_JXA = `ObjC.import("AppKit"); ObjC.import("stdlib");
const ws = $.NSWorkspace.sharedWorkspace;
const SPOTIFY = "com.spotify.client";
const bundleOf = (app) => (app && !app.isNil() ? ObjC.unwrap(app.bundleIdentifier) : "");
delay(0.3); // let Alfred's window close first
const before = ws.frontmostApplication;
const beforeId = bundleOf(before);
const sp = Application("Spotify");
const wasRunning = sp.running();
if (!wasRunning) { sp.launch(); for (let i = 0; i < 40 && !sp.running(); i++) delay(0.25); delay(1.2); }
const uri = $.getenv("SP_URI"), ctx = $.getenv("SP_CTX");
if (ctx) sp.playTrack(uri, { inContext: ctx }); else sp.playTrack(uri);
if (beforeId !== SPOTIFY) {
  for (let i = 0; i < 8; i++) {
    delay(0.25);
    if (bundleOf(ws.frontmostApplication) !== SPOTIFY && wasRunning) continue;
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(SPOTIFY);
    if (apps.count > 0) apps.objectAtIndex(0).hide;
    if (before && !before.isNil()) before.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
  }
}`;
const playUri = (uri, ctx = "") => {
  if (process.env.SP_NO_OSA) { appendFileSync(join(DATA, "osa.test"), `${uri} ${ctx} play track u (background)\n`); return; }
  spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", PLAY_JXA], {
    stdio: "ignore", detached: true, env: { PATH: "/usr/bin:/bin", SP_URI: uri, SP_CTX: ctx },
  }).unref();
};
const validUri = (u) => /^spotify:(track|album|artist|playlist|episode|show):[A-Za-z0-9]+$/.test(u) || /^spotify:user:[^:]+:collection$/.test(u);

// ───────────── artwork cache ─────────────
const artPath = (url) => join(ART, `${createHash("sha1").update(url).digest("hex")}.jpg`);
const smallest = (images = []) => [...(images || [])].filter(Boolean).sort((a, b) => (a.width || 999) - (b.width || 999)).find((i) => (i.width || 300) >= 60)?.url || images?.[0]?.url || "";
/** Download covers in parallel (cached by URL); returns url → local file. */
const fetchArt = async (urls) => {
  const out = {};
  await Promise.all([...new Set(urls.filter((u) => /^https:\/\//.test(u) || (process.env.SP_TEST_ART && /^http:\/\/127\.0\.0\.1/.test(u))))].map(async (u) => {
    const p = artPath(u);
    if (existsSync(p)) { out[u] = p; return; }
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(2500) });
      if (r.ok) { writeFileSync(p, Buffer.from(await r.arrayBuffer())); out[u] = p; }
    } catch {}
  }));
  return out;
};

// ───────────── rows ─────────────
const KIND = { track: "Song", artist: "Artist", album: "Album", playlist: "Playlist" };
const rowOf = (it, art) => ({
  uid: it.uri,
  ctx: it.ctx || "",
  "rowArt.image.type": art[it.img] ? "file" : "symbol",
  "rowArt.image.src": art[it.img] || ({ track: "music.note", artist: "person.fill", album: "square.stack", playlist: "music.note.list" }[it.type] || "music.note"),
  "rowTitle.text": it.name,
  "rowSubtitle.text": it.sub,
  "rowKind.text": it.mine ? "Your playlist" : KIND[it.type] || "",
  ...(it.type === "artist" && { "rowArt.cornerradius": 18 }),
  ...(it.uri === "liked" && { "rowArt.image.type": "file", "rowArt.image.src": LIKED_ICON }),
});
const fromSearch = (j) => {
  const out = [];
  for (const t of j.tracks?.items || []) if (t) out.push({ type: "track", uri: t.uri, ctx: t.album?.uri || "", name: t.name, sub: [t.artists?.map((a) => a.name).join(", "), t.album?.name].filter(Boolean).join("  ·  "), img: smallest(t.album?.images) });
  for (const a of j.artists?.items || []) if (a) out.push({ type: "artist", uri: a.uri, name: a.name, sub: "Artist", img: smallest(a.images) });
  for (const a of j.albums?.items || []) if (a) out.push({ type: "album", uri: a.uri, name: a.name, sub: [a.artists?.map((x) => x.name).join(", "), (a.release_date || "").slice(0, 4)].filter(Boolean).join("  ·  "), img: smallest(a.images) });
  for (const p of j.playlists?.items || []) if (p) out.push({ type: "playlist", uri: p.uri, name: p.name, sub: `Playlist${p.owner?.display_name ? ` by ${p.owner.display_name}` : ""}`, img: smallest(p.images) });
  return out;
};

/** Your playlists, refreshed from the API at most every 10 minutes. */
const myPlaylists = async (fresh = false) => {
  try {
    const c = JSON.parse(readFileSync(PLAYLISTS, "utf8"));
    if (!fresh && Date.now() - c.at < 10 * 60_000) return c.items;
  } catch {}
  const items = [{ type: "playlist", mine: true, uri: "liked", name: "Liked Songs", sub: "Your library", img: "" }];
  let next = "/me/playlists", query = { limit: 50 };
  for (let page = 0; next && page < 4; page++) {
    const j = await api(next, { query });
    for (const p of j.items || []) if (p) items.push({ type: "playlist", mine: true, uri: p.uri, name: p.name, sub: `Playlist${p.owner?.display_name ? ` by ${p.owner.display_name}` : ""}`, img: smallest(p.images) });
    next = j.next ? j.next.replace(API, "").replace(/^https:\/\/api\.spotify\.com\/v1/, "") : null; query = undefined;
  }
  writeFileSync(PLAYLISTS, JSON.stringify({ at: Date.now(), items }), { mode: 0o600 });
  return items;
};
const userId = async () => { const c = conf(); if (c.user_id) return c.user_id; const me = await api("/me"); saveConf({ ...conf(), user_id: me.id }); return me.id; };
const resolveUri = async (uri) => (uri === "liked" ? `spotify:user:${await userId()}:collection` : uri);

// ───────────── window output helpers ─────────────
const HINT = "⌘L Like  ·  ⌘↩ Queue";
const slot = (component) => ({ replace: { ids: { topSlot: { id: "topSlot", constraints: { region: "top" }, ...component } } } });
const heading = (text) => merge(slot({ type: "label", text, colour: "secondaryLabelColor", font: { size: 11.5, weight: "semibold" }, constraints: { region: "top", size: { width: 260 }, insets: { left: 18, top: 2 } } }), { variables: { nav: "" } });
const upd = (ids, relayout = false) => ({ update: { ids, ...(relayout && { relayout: true }) } });
const status = (text, colour = "secondaryLabelColor") => upd({ statusLabel: { text, colour } }, true);
const script = (args, extra = {}) => ({ type: "script", src: "../bin/sp", args, ...extra });
const merge = (...parts) => {
  const out = {};
  for (const p of parts.filter(Boolean)) for (const [k, v] of Object.entries(p)) {
    const prev = out[k];
    out[k] = prev && v && typeof prev === "object" && typeof v === "object" && !Array.isArray(v)
      ? { ...prev, ...v, ...(prev.ids && v.ids ? { ids: { ...prev.ids, ...v.ids } } : {}) }
      : v;
  }
  return out;
};
const ROW_DEFAULTS = { "rowArt.cornerradius": 5, "rowArt.contenttintcolour": "secondaryLabelColor", "rowArt.background": null };
const list = (rows, { select = true } = {}) => merge(upd({ results: { data: { src: rows.map((r) => ({ ...ROW_DEFAULTS, ...r })) } } }), select && { functions: { ids: { results: ["selectfirst"] } } });

const nowBar = async () => {
  const n = nowPlaying();
  if (n.state === "closed" || n.state === "stopped" || !n.name) {
    return merge({ variables: { now_uri: "" } }, upd({ nowArt: { image: { type: "file", src: FALLBACK } }, nowTitle: { text: n.state === "closed" ? "Spotify is not open" : "Nothing playing" }, nowArtist: { text: "" }, playButton: { image: { type: "symbol", src: "play.fill" } } }, true));
  }
  const art = n.art ? (await fetchArt([n.art]))[n.art] : "";
  return merge({ variables: { now_uri: n.uri } }, upd({
    nowArt: { image: art ? { type: "file", src: art } : { type: "file", src: FALLBACK } },
    nowTitle: { text: n.name },
    nowArtist: { text: n.artist + (n.state === "paused" ? "  ·  paused" : "") },
    playButton: { image: { type: "symbol", src: n.state === "playing" ? "pause.fill" : "play.fill" } },
  }, true));
};

// ───────────── recently played (right pane) ─────────────
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
};
const recentRows = async () => {
  TOKENS ||= readTokens();
  if (TOKENS?.scope && !TOKENS.scope.includes("user-read-recently-played")) return [needScopeRow];
  let j;
  try { j = await api("/me/player/recently-played", { query: { limit: 30 } }); }
  catch (e) { if (/scope|forbidden|permission/i.test(e.message)) return [needScopeRow]; throw e; }
  const items = [];
  for (const it of j.items || []) {
    const t = it?.track;
    if (!t?.uri || items.some((x) => x.uri === t.uri)) continue; // each song once, newest play
    const c = it.context?.uri && /^spotify:(album|playlist):/.test(it.context.uri) ? it.context.uri : t.album?.uri || "";
    items.push({ uri: t.uri, ctx: c, name: t.name, sub: `${t.artists?.map((a) => a.name).join(", ") || ""}  ·  ${ago(it.played_at)}`, img: smallest(t.album?.images) });
    if (items.length >= 20) break;
  }
  const art = await fetchArt(items.map((i) => i.img));
  return items.map((i) => ({
    uid: i.uri, ctx: i.ctx,
    "recArt.image.type": art[i.img] ? "file" : "symbol",
    "recArt.image.src": art[i.img] || "music.note",
    "recTitle.text": i.name,
    "recSubtitle.text": i.sub,
  }));
};
const needScopeRow = { uid: "signin", ctx: "", "recArt.image.type": "symbol", "recArt.image.src": "person.crop.circle.badge.plus", "recTitle.text": "Sign in once more", "recSubtitle.text": "Double-click to show what you played recently" };
const recentUpdate = async () => {
  try { return upd({ recent: { data: { src: await recentRows() } } }); }
  catch (e) { log(`recent: ${e.message}`); return {}; }
};

// Sheets: setup (Client ID) and sign-in.
const label = (t, extra = {}) => ({ type: "label", text: t, ...extra });
const muted = (t) => label(t, { colour: "secondaryLabelColor", linebreak: "wordwrap", font: { size: "small" }, constraints: { size: { width: 380 } } });
const btn = (t, action, extra = {}) => ({ type: "button", text: t, events: [{ triggers: "actioned", action }], ...extra });
const sheetStatus = label("", { id: "sheetStatus", colour: "systemRedColor", linebreak: "wordwrap", font: { size: "small" }, constraints: { size: { width: 380 } } });
const sheet = (id, components) => ({ sheet: { id, closeonescape: true, root: { type: "view", layout: "inline", direction: "vertical", padding: 20, spacing: 10, constraints: { size: { width: 420 } }, components: [{ type: "imageview", image: { type: "file", src: "../icon.png", size: { width: 40, height: 40 } } }, ...components] } } });
const buttons = (...b) => ({ constraints: { position: "right" }, type: "view", layout: "inline", spacing: 8, components: b });
// Cancel: close the sheet, then the window. Sheets have their own ids so the next one opens cleanly.
const closeSheet = (id) => ({ type: "json", src: { sheet: { close: id } } });
const cancel = (id) => [closeSheet(id), { type: "json", src: { finish: {} } }];
/** Read the field into a variable, close the sheet, then run the script (which may open the next sheet). */
const submit = (sheetId, fieldId, args) => [
  { type: "json", variables: { sheet_value: `{value:${fieldId}.text}` } },
  closeSheet(sheetId),
  script([...args, "{var:sheet_value}"]),
];
const setupSheet = (msg = "", value = "") => sheet("setupSheet", [
  label("Connect Spotify", { font: { size: 17, weight: "semibold" } }),
  muted("Search uses Spotify's Web API through your own free developer app (needs Premium). Takes about two minutes, once:"),
  muted(`1. Open the dashboard and press Create app.\n2. Any name. Redirect URI: ${REDIRECT}\n3. Tick "Web API", save, and copy the Client ID here.`),
  { id: "clientIdField", type: "textfield", text: value, placeholder: "Client ID", focus: true, focusring: false, textinsets: { horizontal: 6, vertical: 6 }, constraints: { size: { width: 380 } },
    events: [{ triggers: "actioned", action: submit("setupSheet", "clientIdField", ["setup-save"]) }] },
  { ...sheetStatus, text: msg },
  buttons(
    btn("Open Dashboard", { type: "json", src: { open: { type: "url", src: "https://developer.spotify.com/dashboard" } } }),
    btn("Copy Redirect URI", script(["copy-redirect"])),
    btn("Cancel", cancel("setupSheet")),
    btn("Save", submit("setupSheet", "clientIdField", ["setup-save"])),
  ),
]);
const loginSheet = (msg = "") => sheet("loginSheet", [
  label("Sign in to Spotify", { font: { size: 17, weight: "semibold" } }),
  muted("Your browser opens Spotify's sign-in page. Approve access, then come back here; this window updates by itself."),
  label(msg, { id: "sheetStatus", colour: msg ? "systemRedColor" : "secondaryLabelColor", linebreak: "wordwrap", font: { size: "small" }, constraints: { size: { width: 380 } } }),
  buttons(
    btn("Change Client ID", [closeSheet("loginSheet"), script(["setup"])]),
    btn("Cancel", cancel("loginSheet")),
    btn("Sign In", [{ type: "json", src: upd({ sheetStatus: { text: "Waiting for the browser…", colour: "secondaryLabelColor" } }) }, script(["login"], { async: true })]),
  ),
]);
// ───────────── settings: playlist order and extra keyboard shortcuts ─────────────
const UI_JSON = fileURLToPath(new URL("../spotify.alfredui/ui.json", import.meta.url));
const SORT_CHOICES = [["spotify", "Spotify's own order"], ["recent", "Recently played first"], ["alpha", "A to Z"]];
const TAKEN = new Set("ACVXZQWHMLOP".split("")); // system / text editing / already used by this window
const KEY_CHOICES = [
  ...[..."BDEFGIJKNRSTUY"].filter((l) => !TAKEN.has(l)).map((l) => `⌘${l}`),
  "⌃J", "⌃K", "⌃N", "⌃P", "⌃U", "⌃D",
];
const NONE = "none";
const SHORTCUT_ROLES = [
  { id: "next", label: "Next result (down)", plain: "↓", match: (e) => e.action?.src?.functions?.ids?.results?.[0] === "selectnext", make: (k) => ({ shortcut: k, action: { type: "json", src: { functions: { ids: { results: ["selectnext"] } } } } }) },
  { id: "prev", label: "Previous result (up)", plain: "↑", match: (e) => e.action?.src?.functions?.ids?.results?.[0] === "selectprevious", make: (k) => ({ shortcut: k, action: { type: "json", src: { functions: { ids: { results: ["selectprevious"] } } } } }) },
  { id: "back", label: "Back", plain: "⌘[", match: (e) => e.action?.type === "script" && e.action?.args?.[0] === "back", make: (k) => ({ shortcut: k, action: script(["back", "{var:nav}", "{value:searchField.text}"]) }) },
];
const readUi = () => JSON.parse(readFileSync(UI_JSON, "utf8"));
/** The extra key currently set for each role (the built-in ↑ ↓ ⌘[ stay as they are), or NONE. */
const extraKeys = (d = readUi()) => Object.fromEntries(SHORTCUT_ROLES.map((r) => [r.id, d.window.root.shortcuts.find((e) => e.shortcut !== r.plain && r.match(e))?.shortcut || NONE]));
const settingsSheet = (msg = "") => {
  const cur = extraKeys();
  const keyPicker = (r) => [
    label(r.label, { font: { size: 12, weight: "medium" } }),
    { id: `pick_${r.id}`, type: "picker", selected: cur[r.id], items: [{ text: "None", value: NONE }, ...KEY_CHOICES.map((k) => ({ text: k, value: k }))], constraints: { size: { width: 120 } } },
  ];
  return sheet("settingsSheet", [
    label("Settings", { font: { size: 17, weight: "semibold" } }),
    label("Playlist order", { font: { size: 13, weight: "semibold" } }),
    { id: "pick_sort", type: "picker", selected: conf().sort || "spotify", items: SORT_CHOICES.map(([value, text]) => ({ text, value })), constraints: { size: { width: 220 } } },
    muted("Liked Songs always stays first. Takes effect straight away."),
    label("Extra keyboard shortcuts", { font: { size: 13, weight: "semibold" } }),
    label("Changes take effect after you close this window and open it again.", { colour: "systemOrangeColor", linebreak: "wordwrap", font: { size: "small", weight: "medium" }, constraints: { size: { width: 380 } } }),
    muted("Optional keys for moving through the list and going back. ↑ ↓ and ⌘[ always keep working."),
    ...SHORTCUT_ROLES.flatMap(keyPicker),
    label(msg, { id: "sheetStatus", colour: "systemRedColor", linebreak: "wordwrap", font: { size: "small" }, constraints: { size: { width: 380 } } }),
    { type: "view", layout: "border", constraints: { size: { width: 380 } }, components: [
      { constraints: { region: "left" }, ...btn("Sign Out", [closeSheet("settingsSheet"), script(["signout"])]) },
      { ...buttons(
        btn("Cancel", closeSheet("settingsSheet")),
        btn("Save", [
          { type: "json", variables: { k_next: "{value:pick_next.selected.value}", k_prev: "{value:pick_prev.selected.value}", k_back: "{value:pick_back.selected.value}", k_sort: "{value:pick_sort.selected.value}" } },
          closeSheet("settingsSheet"),
          script(["settings-save", "{var:k_next}", "{var:k_prev}", "{var:k_back}", "{var:k_sort}"]),
        ]),
      ), constraints: { region: "right" } },
    ] },
  ]);
};
const authGate = () => (!conf().client_id ? setupSheet() : !readTokens()?.refresh ? loginSheet() : null);

// ───────────── window commands (print an Alfred UI JSON action) ─────────────
/** Playlist uri -> time it was last played (your 50 most recent plays, cached 2 min, plus playlists started from here). */
const PLAYED = join(DATA, "playlist-played.json"); // playlists started from this workflow: uri -> time
const readPlayed = () => { try { return JSON.parse(readFileSync(PLAYED, "utf8")); } catch { return {}; } };
const notePlayed = (uri) => { try { writeFileSync(PLAYED, JSON.stringify({ ...readPlayed(), [uri]: Date.now() }), { mode: 0o600 }); } catch {} };
const lastPlayed = async () => {
  const local = readPlayed();
  const merged = (m) => { const o = { ...m }; for (const [k, v] of Object.entries(local)) o[k] = Math.max(o[k] || 0, v); return o; };
  const f = join(DATA, "playlist-recency.json");
  try { const c = JSON.parse(readFileSync(f, "utf8")); if (Date.now() - c.at < 2 * 60_000) return merged(c.map); } catch {}
  const map = {};
  try {
    const j = await api("/me/player/recently-played", { query: { limit: 50 } });
    for (const it of j.items || []) {
      const u = it?.context?.uri;
      if (u && /^spotify:playlist:/.test(u) && !map[u]) map[u] = Date.parse(it.played_at) || 0; // newest play first
    }
    writeFileSync(f, JSON.stringify({ at: Date.now(), map }), { mode: 0o600 });
  } catch (e) { log(`recency: ${e.message}`); }
  return merged(map);
};
const home = async () => {
  const all = await myPlaylists();
  // Liked Songs stays first. Setting "sort": spotify (default, Spotify's own order) | recent | alpha.
  const [liked, ...rest] = all;
  const mode = conf().sort || "spotify";
  let ordered = rest;
  if (mode === "alpha") ordered = [...rest].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  else if (mode === "recent") {
    const seen = await lastPlayed();
    ordered = rest.map((p, i) => ({ p, i })).sort((a, b) => (seen[b.p.uri] || 0) - (seen[a.p.uri] || 0) || a.i - b.i).map((x) => x.p);
  }
  const items = [liked, ...ordered];
  const art = await fetchArt(items.map((i) => i.img));
  return items.map((i) => rowOf(i, art));
};
const ui = {
  /** Gear button: open the settings sheet. */
  settings() { return settingsSheet(); },

  /** Save the playlist order, and write the extra keys into ui.json (Alfred reads it when the window next opens). */
  async "settings-save"([next = NONE, prev = NONE, back = NONE, sort = "spotify"]) {
    const keys = { next, prev, back };
    const chosen = Object.values(keys).filter((k) => k !== NONE);
    if (chosen.some((k) => !KEY_CHOICES.includes(k)) || new Set(chosen).size !== chosen.length) return merge(settingsSheet("Pick different keys for each action."), { sound: { src: "Basso" } });
    if (SORT_CHOICES.some(([v]) => v === sort)) saveConf({ ...conf(), sort });
    const d = readUi();
    const sc = d.window.root.shortcuts;
    for (const r of SHORTCUT_ROLES) {
      const i = sc.findIndex((e) => e.shortcut !== r.plain && r.match(e));
      if (i >= 0) sc.splice(i, 1);
      if (keys[r.id] !== NONE) sc.push(r.make(keys[r.id]));
    }
    writeFileSync(UI_JSON, JSON.stringify(d, null, 2));
    return merge(list(await home()), status("Saved. Shortcut changes apply when you close and reopen the window."));
  },

  /** Settings sheet: forget the sign-in, then show the sign-in sheet. */
  signout() {
    dropTokens(); rm(PLAYLISTS); saveConf({ ...conf(), user_id: undefined });
    return merge(list([]), status("Signed out"), authGate() || loginSheet());
  },

  /** Window opened (optionally with text typed after the keyword). */
  async init([query = ""]) {
    const gate = authGate();
    if (gate) return merge(await nowBar(), gate);
    const q = query.trim();
    const rows = q ? await searchRows(q) : await home();
    return merge(await nowBar(), list(rows), heading(q ? "Results" : "Your playlists"), status(HINT), { pulse: { interval: 2 } });
  },

  /** Every keystroke (async). Waits briefly; a newer keystroke makes this one give up. */
  async search([query = ""]) {
    const q = query.trim();
    const mine = `${Date.now()}:${process.pid}`;
    writeFileSync(LATEST, `${mine}\n${q}`);
    if (!q) return merge(list(await home()), heading("Your playlists"), status(HINT));
    await sleep(Number(process.env.SP_DEBOUNCE ?? 220));
    if (readFileSync(LATEST, "utf8").split("\n")[0] !== mine) return {};
    const rows = await searchRows(q);
    if (readFileSync(LATEST, "utf8").split("\n")[0] !== mine) return {}; // a newer search is on its way
    return merge(list(rows), heading(rows.length ? "Results" : "No results"), status(HINT));
  },

  /** ↩ / double-click: artists open their page; albums on a page open their track list; everything else plays. */
  async open([uri = "", ctx = ""]) {
    const nav = process.env.nav || "";
    if (uri === "note") return {};
    if (uri === "shuffle") return ui.play([ctx, "", "shuffle"]);
    if (/^spotify:artist:/.test(uri)) return artistPage(uri, nav);
    if (uri === "liked" || /^spotify:playlist:/.test(uri)) return playlistPage(uri, nav);
    if (/^spotify:album:/.test(uri) && nav) return albumPage(uri, nav);
    return ui.play([uri, ctx]);
  },

  /** ‹ Back / ⌘[: one page back; from the first page back to the search. */
  async back([navArg = "", text = ""]) {
    const stack = (navArg || process.env.nav || "").split("|").filter(Boolean);
    stack.pop();
    const prev = stack.pop();
    if (prev?.startsWith("spotify:artist:")) return artistPage(prev, stack.join("|"));
    if (prev?.startsWith("spotify:album:")) return albumPage(prev, stack.join("|"));
    if (prev === "liked" || prev?.startsWith("spotify:playlist:")) return playlistPage(prev, stack.join("|"));
    const q = text.trim();
    return merge(list(q ? await searchRows(q) : await home()), heading(q ? "Results" : "Your playlists"), status(HINT));
  },

  /** ↩: close at once; a background helper starts playback (see playInBackground). */
  async play([uri = "", ctx = "", mode = ""]) {
    if (uri === "signin") return loginSheet("Sign in once more to show what you played recently.");
    if (uri === "note") return {};
    if (!validTarget(uri)) return {};
    if (!["", "shuffle", "inorder"].includes(mode)) mode = "";
    const c = ctx === "liked" || validUri(ctx) ? ctx : "";
    if (process.env.SP_SYNC_PLAY) await playInBackground(uri, c, mode); // tests
    else spawn(process.execPath, [SELF, "play-bg", uri, c, mode], { stdio: "ignore", detached: true, env: { ...process.env } }).unref();
    return { finish: {} };
  },

  /** ⌘↩: add a song to the queue (Web API). */
  async queue([uri = ""]) {
    if (!/^spotify:(track|episode):/.test(uri)) return merge(status("Only songs can be queued", "systemOrangeColor"), { sound: { src: "Funk" } });
    await api("/me/player/queue", { method: "POST", query: { uri } });
    return status("Added to queue");
  },

  /** ⌘L: save the selected song (or album) to your library, or remove it if it is already there. */
  async like([uri = ""]) {
    if (!/^spotify:(track|album):[A-Za-z0-9]+$/.test(uri)) return merge(status("⌘L works on songs and albums", "systemOrangeColor"), { sound: { src: "Funk" } });
    TOKENS ||= readTokens();
    if (TOKENS?.scope && !TOKENS.scope.includes("user-library-modify")) return loginSheet("Sign in once more to allow saving to Liked Songs.");
    try {
      const contains = await api("/me/library/contains", { query: { uris: uri } });
      const saved = Array.isArray(contains) ? contains[0] === true : contains?.[uri] === true;
      await api("/me/library", { method: saved ? "DELETE" : "PUT", query: { uris: uri } });
      const song = uri.startsWith("spotify:track:");
      return status(saved ? (song ? "Removed from Liked Songs" : "Removed from your library") : (song ? "♥ Added to Liked Songs" : "♥ Saved to your library"));
    } catch (e) {
      if (/scope|forbidden|permission/i.test(e.message)) return loginSheet("Sign in once more to allow saving to Liked Songs.");
      throw e;
    }
  },

  /** ⌘P / ⌘→ / ⌘← and the bar's buttons. */
  async control([what = ""]) { control(what); await sleep(process.env.SP_NO_OSA ? 0 : 250); return nowBar(); },

  /** ⌘O: show the item in the Spotify app. */
  async reveal([uri = ""]) {
    const u = await resolveUri(uri);
    if (validUri(u) && !process.env.SP_NO_OSA) spawn("/usr/bin/open", [u], { stdio: "ignore", detached: true }).unref();
    return { finish: {} };
  },

  /** Async after open: the recently played pane. */
  async recent() { return authGate() ? {} : recentUpdate(); },

  /** Every 2 s while the window is open: the now-playing bar, and recently played when the song changes. */
  async tick() {
    const bar = await nowBar();
    const was = process.env.now_uri || "", now = bar.variables?.now_uri || "";
    return was && now && was !== now ? merge(bar, await recentUpdate()) : bar;
  },

  setup() { return setupSheet(); },
  "setup-save"([id = ""]) {
    const clientId = id.trim();
    if (!/^[0-9a-f]{32}$/i.test(clientId)) return setupSheet("That doesn't look like a Client ID: it is 32 letters and digits, shown under your app's Basic Information.", clientId);
    saveConf({ ...conf(), client_id: clientId, user_id: undefined });
    dropTokens(); rm(PLAYLISTS);
    return loginSheet();
  },
  "copy-redirect"() {
    if (!process.env.SP_NO_OSA) spawnSync("/usr/bin/pbcopy", [], { input: REDIRECT });
    return upd({ sheetStatus: { text: `Copied ${REDIRECT}`, colour: "secondaryLabelColor" } });
  },
  /** Async: waits for the browser sign-in, then fills the window. */
  async login() {
    try { await login(); } catch (e) { log(`login: ${e.message}`); return loginSheet(e.message); }
    const rows = await home();
    return merge({ sheet: { close: "loginSheet" } }, await nowBar(), list(rows), heading("Your playlists"), status("Signed in"), await recentUpdate(), { pulse: { interval: 2 } });
  },
};

// ───────────── artist, album and playlist pages ─────────────
const mmss = (ms) => { const t = Math.round((ms || 0) / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const idOf = (uri) => uri.split(":").pop();

/** Hero banner for a page header: the cover blown up, blurred, saturated and darkened (Core Image, via JXA),
 *  plus the cover's average colour. Cached next to the artwork; returns {} if anything fails. */
const BANNER_JXA = `ObjC.import("Cocoa"); ObjC.import("QuartzCore"); try { ObjC.import("CoreImage"); } catch (e) {}
function run(argv) {
  const src = argv[0], out = argv[1], W = 1200, H = 264;
  const img = $.CIImage.imageWithContentsOfURL($.NSURL.fileURLWithPath(src));
  if (!img || img.isNil()) return "";
  const ext = img.extent, iw = ext.size.width, ih = ext.size.height;
  const f = (name, input, params) => {
    const fl = $.CIFilter.filterWithName(name); fl.setDefaults;
    if (input) fl.setValueForKey(input, "inputImage");
    for (const k in params) fl.setValueForKey(params[k], k);
    return fl.outputImage;
  };
  const avg = f("CIAreaAverage", img, { inputExtent: $.CIVector.vectorWithXYZW(0, 0, iw, ih) });
  const c = $.NSBitmapImageRep.alloc.initWithCIImage(avg).colorAtXY(0, 0).colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);
  const hex = [c.redComponent, c.greenComponent, c.blueComponent].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("");
  const s = Math.max(W / iw, H / ih) * 1.3;
  let im = f("CILanczosScaleTransform", img, { inputScale: $(s), inputAspectRatio: $(1) }).imageByClampingToExtent;
  im = f("CIGaussianBlur", im, { inputRadius: $(34) });
  im = f("CIColorControls", im, { inputSaturation: $(1.35), inputBrightness: $(-0.12), inputContrast: $(1.05) });
  const t = $.NSAffineTransform.transform; t.translateXByYBy(-(iw * s - W) / 2, -(ih * s - H) / 2);
  im = f("CIAffineTransform", im, { inputTransform: t });
  const shade = f("CILinearGradient", null, { inputPoint0: $.CIVector.vectorWithXY(0, 0), inputColor0: $.CIColor.colorWithRedGreenBlueAlpha(0, 0, 0, 0.78), inputPoint1: $.CIVector.vectorWithXY(0, H), inputColor1: $.CIColor.colorWithRedGreenBlueAlpha(0, 0, 0, 0.28) });
  const side = f("CILinearGradient", null, { inputPoint0: $.CIVector.vectorWithXY(0, 0), inputColor0: $.CIColor.colorWithRedGreenBlueAlpha(0, 0, 0, 0.45), inputPoint1: $.CIVector.vectorWithXY(W * 0.6, 0), inputColor1: $.CIColor.colorWithRedGreenBlueAlpha(0, 0, 0, 0) });
  im = f("CISourceOverCompositing", shade, { inputBackgroundImage: im });
  im = f("CISourceOverCompositing", side, { inputBackgroundImage: im });
  im = im.imageByCroppingToRect({ origin: { x: 0, y: 0 }, size: { width: W, height: H } });
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(im);
  rep.setSize({ width: W / 2, height: H / 2 });
  const jpg = rep.representationUsingTypeProperties(3, $({ NSImageCompressionFactor: 0.82 }));
  if (!jpg || jpg.isNil() || !jpg.writeToFileAtomically(out, true)) return "";
  return hex;
}`;
const bannerFor = (coverFile) => {
  if (!coverFile) return {};
  if (process.env.SP_NO_OSA) return process.env.SP_FAKE_BANNER ? { banner: coverFile, colour: "#335577" } : {};
  const out = coverFile.replace(/\.jpg$/, "-banner.jpg"), meta = `${out}.colour`;
  try { if (existsSync(out)) return { banner: out, colour: readFileSync(meta, "utf8").trim() }; } catch {}
  const r = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", BANNER_JXA, coverFile, out], { encoding: "utf8", timeout: 8000 });
  const hex = (r.stdout || "").trim();
  if (!/^[0-9a-f]{6}$/.test(hex) || !existsSync(out)) { log(`banner failed: ${(r.stderr || "").trim().slice(0, 200)}`); return {}; }
  writeFileSync(meta, `#${hex}`);
  return { banner: out, colour: `#${hex}` };
};
/** Darken a #rrggbb colour so white text stays readable on it. */
const deepen = (hex, k = 0.45) => `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * k).toString(16).padStart(2, "0")).join("")}`;

/** Page header: a rounded card with the blurred cover as backdrop, the sharp cover, title and buttons on top. */
const pageHeader = ({ cover, big, round, symbol, tint, title, kind, sub, playUri, shuffleUri }) => {
  const { banner, colour } = bannerFor(big || cover);
  const btn = (text, tooltip, action) => ({ type: "button", text, tooltip, events: [{ triggers: "actioned", action }] });
  return slot({
    type: "view", layout: "stack", appearance: "dark", cornerradius: 12, cliptobounds: true,
    background: tint || (colour ? deepen(colour) : "#262626"),
    constraints: { region: "top", size: { height: 132 }, insets: { left: 10, right: 10, top: 2, bottom: 8 } },
    components: [
      banner && { type: "imageview", resize: "fill", image: { type: "file", src: banner } },
      {
        type: "view", layout: "border", padding: 16, spacing: 16,
        components: [
          { type: "imageview", resize: "fill", cornerradius: round ? 32 : 8, image: cover ? { type: "file", src: cover } : { type: "symbol", src: symbol || "music.note.list" }, contenttintcolour: "#FFFFFF", background: cover ? null : "#FFFFFF22", constraints: { region: "left", position: "centre", size: round ? { width: 64, height: 64 } : { width: 96, height: 96 } } },
          { constraints: { region: "centre", position: "left" }, type: "view", layout: "inline", direction: "vertical", spacing: 2, components: [
            { type: "label", text: kind.toUpperCase(), colour: "#FFFFFFB3", font: { size: 10.5, weight: "semibold" }, constraints: { size: { width: 440 } } },
            { type: "label", text: title, linebreak: "truncatetail", colour: "#FFFFFF", font: { size: 26, weight: "heavy" }, constraints: { size: { width: 440 } } },
            { type: "label", text: sub, linebreak: "truncatetail", colour: "#FFFFFFCC", font: { size: 12 }, constraints: { size: { width: 440 } } },
            { type: "view", layout: "inline", spacing: 8, constraints: { insets: { top: 6 } }, components: [
              btn("▶︎ Play", "Play in order", script(["play", playUri, "", "inorder"])),
              shuffleUri && btn("⤨ Shuffle", "Shuffle play", script(["play", shuffleUri, "", "shuffle"])),
              btn("‹ Back", "Back (⌘[)", script(["back", "{var:nav}", "{value:searchField.text}"])),
            ].filter(Boolean) },
          ] },
        ],
      },
    ].filter(Boolean),
  });
};
const shuffleRow = (target, sub, count) => ({
  uid: "shuffle", ctx: target,
  "rowArt.image.type": "file", "rowArt.image.src": SHUFFLE_ICON, "rowArt.background": "#1ED7601F",
  "rowTitle.text": "Shuffle", "rowSubtitle.text": sub, "rowKind.text": count ? `${count} songs` : "",
});
const noteRow = (title, sub) => ({ uid: "note", ctx: "", "rowArt.image.type": "symbol", "rowArt.image.src": "info.circle", "rowTitle.text": title, "rowSubtitle.text": sub, "rowKind.text": "" });
const trackRow = (t, ctx, cover, n, withAlbum = false) => ({
  uid: t.uri, ctx,
  "rowArt.image.type": cover ? "file" : "symbol", "rowArt.image.src": cover || "music.note",
  "rowTitle.text": n ? `${n}.  ${t.name}` : t.name,
  "rowSubtitle.text": [(t.artists || []).map((a) => a.name).join(", "), withAlbum && t.album?.name].filter(Boolean).join("  ·  "),
  "rowKind.text": mmss(t.duration_ms),
});
const page = (header, rows, uri, nav, hint) => merge(header, list(rows), { variables: { nav: [nav, uri].filter(Boolean).join("|") } }, status(hint));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

const artistPage = async (uri, nav) => {
  const id = idOf(uri), mk = market();
  const q = (o) => (mk ? { ...o, market: mk } : o);
  const artist = await api(`/artists/${id}`);
  // Spotify removed "artist top tracks"; search for the artist's songs (ranked by popularity) and keep only theirs.
  const [found, albums] = await Promise.all([
    api("/search", { query: q({ q: `artist:"${artist.name}"`, type: "track", limit: 10 }) }).catch(() => ({})),
    api(`/artists/${id}/albums`, { query: q({ include_groups: "album,single", limit: 10 }) }).catch(() => ({})),
  ]);
  const songs = (found.tracks?.items || []).filter((t) => t?.artists?.some((a) => a.id === id)).slice(0, 10);
  const albs = (albums.items || []).filter(Boolean);
  const bigUrl = artist.images?.[0]?.url || "";
  const art = await fetchArt([smallest(artist.images), bigUrl, ...songs.map((t) => smallest(t.album?.images)), ...albs.map((a) => smallest(a.images))]);
  const rows = [
    ...(songs.length > 1 ? [shuffleRow(songs.map((t) => t.uri).join(","), `Popular songs by ${artist.name}, in random order`, songs.length)] : []),
    ...songs.map((t, i) => trackRow(t, t.album?.uri || "", art[smallest(t.album?.images)], i + 1)),
    ...albs.map((a) => ({
      uid: a.uri, ctx: "",
      "rowArt.image.type": art[smallest(a.images)] ? "file" : "symbol", "rowArt.image.src": art[smallest(a.images)] || "square.stack",
      "rowTitle.text": a.name, "rowSubtitle.text": `${a.album_type === "single" ? "Single" : "Album"}  ·  ${(a.release_date || "").slice(0, 4)}`,
      "rowKind.text": "Open ›",
    })),
  ];
  const followers = artist.followers?.total;
  return page(
    pageHeader({ cover: art[smallest(artist.images)], big: art[bigUrl], round: true, symbol: "person.fill", kind: "Artist", title: artist.name,
      sub: [followers ? `${followers.toLocaleString("nl-NL")} followers` : "", songs.length ? `${plural(songs.length, "popular song")}` : "", albs.length ? plural(albs.length, "release") : ""].filter(Boolean).join("  ·  "),
      playUri: uri, shuffleUri: songs.length > 1 ? songs.map((t) => t.uri).join(",") : "" }),
    rows, uri, nav, "↩ Play  ·  ↩ on an album opens it  ·  ⌘[ Back",
  );
};

const albumPage = async (uri, nav) => {
  const mk = market();
  const a = await api(`/albums/${idOf(uri)}`, { query: mk ? { market: mk } : undefined });
  const bigUrl = a.images?.[0]?.url || "";
  const art = await fetchArt([smallest(a.images), bigUrl]);
  const tracks = (a.tracks?.items || []).filter(Boolean);
  const total = a.tracks?.total || tracks.length;
  const rows = [
    ...(tracks.length > 1 ? [shuffleRow(`${a.uri}#${total}`, `${a.name}, in random order`, total)] : []),
    ...tracks.map((t) => trackRow(t, a.uri, art[smallest(a.images)], t.track_number)),
  ];
  const mins = Math.round(tracks.reduce((s, t) => s + (t.duration_ms || 0), 0) / 60000);
  return page(
    pageHeader({ cover: art[smallest(a.images)], big: art[bigUrl], kind: a.album_type === "single" ? "Single" : "Album", title: a.name,
      sub: [(a.artists || []).map((x) => x.name).join(", "), (a.release_date || "").slice(0, 4), plural(total, "song"), mins ? `${mins} min` : ""].filter(Boolean).join("  ·  "),
      playUri: a.uri, shuffleUri: tracks.length > 1 ? `${a.uri}#${total}` : "" }),
    rows, uri, nav, "↩ Play  ·  ⌘[ Back",
  );
};

/** Playlist (or Liked Songs) page. Spotify only lists the songs of playlists you own or collaborate on;
 *  for other playlists the page still offers Play and Shuffle for the whole playlist. */
const playlistPage = async (uri, nav) => {
  const mk = market();
  const cached = (await myPlaylists().catch(() => [])).find((p) => p.uri === uri) || {};
  let meta = null, entries = null, total = 0;
  if (uri === "liked") {
    const j = await api("/me/tracks", { query: { limit: 50, ...(mk && { market: mk }) } }).catch(() => null);
    if (j) { entries = (j.items || []).map((x) => x?.track || x?.item); total = j.total || entries.length; }
  } else {
    meta = await api(`/playlists/${idOf(uri)}`, { query: mk ? { market: mk } : undefined }).catch(() => null);
    const box = meta?.items || meta?.tracks;
    total = box?.total || 0;
    if (Array.isArray(box?.items)) entries = box.items.map((x) => x?.item || x?.track);
    if (!entries?.length) {
      const j = await api(`/playlists/${idOf(uri)}/items`, { query: { limit: 50, ...(mk && { market: mk }) } }).catch(() => null);
      if (j) { entries = (j.items || []).map((x) => x?.item || x?.track); total = j.total || total || entries.length; }
    }
  }
  const tracks = (entries || []).filter((t) => t?.uri && t.type !== "episode").slice(0, 100);
  const name = meta?.name || cached.name || "Playlist";
  const bigUrl = meta?.images?.[0]?.url || "";
  const coverUrl = meta ? smallest(meta.images) : cached.img || "";
  const art = await fetchArt([coverUrl, bigUrl, ...tracks.map((t) => smallest(t.album?.images))]);
  const target = total ? `${uri}#${total}` : uri;
  const rows = [
    shuffleRow(target, `${name}, in random order`, total),
    ...tracks.map((t, i) => trackRow(t, uri, art[smallest(t.album?.images)], i + 1, true)),
    ...(entries === null ? [noteRow("Spotify doesn't list the songs of this playlist", "It only shares songs of playlists you own. Shuffle and Play still work.")] : []),
    ...(total > tracks.length && tracks.length ? [noteRow(`${total - tracks.length} more songs`, "Play or Shuffle includes the whole playlist")] : []),
  ];
  const owner = meta?.owner?.display_name;
  const liked = uri === "liked";
  return page(
    pageHeader({ cover: liked ? LIKED_ICON : art[coverUrl], big: liked ? LIKED_ICON : art[bigUrl] || art[coverUrl], symbol: "music.note.list", tint: liked ? "#3B2E9E" : "",
      kind: liked ? "Your library" : "Playlist", title: liked ? "Liked Songs" : name,
      sub: [owner && `by ${owner}`, total ? plural(total, "song") : "", meta?.followers?.total ? `${meta.followers.total.toLocaleString("nl-NL")} saves` : ""].filter(Boolean).join("  ·  ") || "Playlist",
      playUri: uri, shuffleUri: target }),
    rows, uri, nav, "↩ Play  ·  ⌘↩ Queue  ·  ⌘[ Back",
  );
};

// ───────────── background playback (Spotify Connect, never touches the app's window) ─────────────
const computerName = () => {
  if (process.env.SP_COMPUTER) return process.env.SP_COMPUTER;
  const r = spawnSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8" });
  return (r.stdout || "").trim();
};
/** This Mac's Spotify app as a Connect device: matching computer name, else any computer, else the active one. */
const pickDevice = async () => {
  const { devices = [] } = await api("/me/player/devices");
  const ok = devices.filter((d) => d.id && !d.is_restricted);
  const name = computerName().toLowerCase();
  const computers = ok.filter((d) => d.type === "Computer");
  return computers.find((d) => d.name?.toLowerCase() === name) || computers.find((d) => d.is_active) || computers[0] || ok.find((d) => d.is_active) || null;
};
/** What ↩ / Play / Shuffle may start: a Spotify URI or Liked Songs, optionally "#<song count>" (for a random
 *  start when shuffling), or a comma-separated list of songs (an artist's popular songs). */
const validTarget = (t) => {
  const [base, n] = t.split("#");
  if (n !== undefined && !/^\d{1,6}$/.test(n)) return false;
  if (base.includes(",")) return base.split(",").length <= 50 && base.split(",").every((x) => /^spotify:track:[A-Za-z0-9]+$/.test(x));
  return base === "liked" || validUri(base);
};
const shuffled = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const playInBackground = async (target, ctxIn = "", mode = "") => {
  const [base, n] = target.split("#");
  const songs = base.includes(",") ? base.split(",") : null;
  const total = Number(n) || 0;
  const u = songs ? songs[0] : await resolveUri(base);
  const ctx = ctxIn ? await resolveUri(ctxIn) : "";
  try {
    let dev = await pickDevice();
    if (!dev) {
      // Spotify not running: start it hidden, in the background, and wait for it to appear as a device.
      if (!process.env.SP_NO_OSA) spawnSync("/usr/bin/open", ["-g", "-j", "-a", "Spotify"]);
      for (let i = 0; i < 30 && !dev; i++) { await sleep(process.env.SP_NO_OSA ? 10 : 400); dev = await pickDevice(); }
    }
    if (!dev) throw new Error("Spotify did not show up as a device");
    let body;
    if (songs) body = { uris: mode === "shuffle" ? shuffled(songs) : songs };
    else if (u.startsWith("spotify:track:")) body = ctx ? { context_uri: ctx, offset: { uri: u } } : { uris: [u] };
    else {
      body = { context_uri: u };
      // Shuffle: start at a random song; Spotify shuffles the rest once shuffle is on.
      if (mode === "shuffle" && total > 1) body.offset = { position: Math.floor(Math.random() * total) };
    }
    await api("/me/player/play", { method: "PUT", query: { device_id: dev.id }, body });
    if (mode) await api("/me/player/shuffle", { method: "PUT", query: { state: mode === "shuffle", device_id: dev.id } }).catch((e) => log(`shuffle: ${e.message}`));
    log(`played via Connect on ${dev.type}`);
    const pl = [body.context_uri, ctx].find((x) => /^spotify:playlist:/.test(x || ""));
    if (pl) notePlayed(pl);
  } catch (e) {
    log(`Connect play failed (${e.message}); using the app instead`);
    playUri(u, ctx);
  }
};

/** Country for search results: config "market", else this Mac's region (nl_NL → NL). Avoids market=from_token,
 *  which needs account details Spotify no longer gives every app. */
const market = () => {
  const c = conf().market;
  if (/^[A-Z]{2}$/.test(c || "")) return c;
  if (process.env.SP_MARKET !== undefined) return process.env.SP_MARKET;
  const r = spawnSync("/usr/bin/defaults", ["read", "-g", "AppleLocale"], { encoding: "utf8" });
  const m = /_([A-Z]{2})/.exec(r.stdout || "") || /-([A-Z]{2})/.exec(Intl.DateTimeFormat().resolvedOptions().locale || "");
  return m ? m[1] : "";
};
const searchApi = async (q) => {
  const query = { q, type: "track,artist,album,playlist", limit: 5 };
  const mk = market();
  if (mk) query.market = mk;
  try { return await api("/search", { query }); }
  catch (e) {
    if (!query.market || e instanceof AuthError) throw e;
    delete query.market; // retry without a country rather than fail
    return api("/search", { query });
  }
};
const searchRows = async (q) => {
  const ql = q.toLowerCase();
  const [mine, found] = await Promise.all([
    myPlaylists().then((ps) => ps.filter((p) => p.name.toLowerCase().includes(ql)).slice(0, 4)).catch(() => []),
    searchApi(q),
  ]);
  const seen = new Set(mine.map((m) => m.uri));
  const items = [...mine, ...fromSearch(found).filter((i) => !seen.has(i.uri))];
  const art = await fetchArt(items.map((i) => i.img));
  return items.map((i) => rowOf(i, art));
};

// ───────────── plain commands (keywords / hotkeys) ─────────────
const cli = {
  async "play-bg"([uri = "", ctx = "", mode = ""]) { await playInBackground(uri, ctx, mode); },
  logout() { dropTokens(); rm(PLAYLISTS); saveConf({ ...conf(), user_id: undefined }); process.stdout.write("Signed out of Spotify"); },
};

// ───────────── main ─────────────
const [command = "", ...args] = process.argv.slice(2);
if (command !== "tick") log(`run ${command}`);
if (command in ui) {
  try { process.stdout.write(JSON.stringify(await ui[command](args))); }
  catch (e) {
    log(`err ${command}: ${e.message}`);
    const out = e instanceof AuthError ? merge(authGate() || loginSheet(e.message)) : merge(status(e.message, "systemRedColor"), { sound: { src: "Basso" } });
    if (command === "setup-save") Object.assign(out, setupSheet(e.message));
    process.stdout.write(JSON.stringify(out));
  }
} else if (command in cli) {
  try { await cli[command](args); } catch (e) { log(`err ${command}: ${e.message}`); process.stdout.write(e.message); }
} else process.stdout.write(`Unknown command: ${command}`);
