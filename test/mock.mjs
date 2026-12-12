// Minimal stand-in for accounts.spotify.com and api.spotify.com.
import { createServer } from "node:http";
import { writeFileSync, appendFileSync } from "node:fs";
const LOG = process.env.MOCK_LOG;
const REPEAT = { state: "off" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let base;
const img = (n) => [{ url: `${base}/img/${n}.jpg`, width: 64, height: 64 }, { url: `${base}/img/${n}-big.jpg`, width: 640, height: 640 }];
const body = (req) => new Promise((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });
const json = (res, code, o) => { res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(o)); };
const server = createServer(async (req, res) => {
  const u = new URL(req.url, base);
  appendFileSync(LOG, `${req.method} ${u.pathname}${u.search} auth=${req.headers.authorization || ""}\n`);
  if (u.pathname === "/api/token") {
    const p = new URLSearchParams(await body(req));
    appendFileSync(LOG, `TOKEN ${p.toString()}\n`);
    if (p.get("grant_type") === "authorization_code") {
      if (p.get("code") !== "good" || !p.get("code_verifier") || p.get("client_secret")) return json(res, 400, { error: "invalid_grant" });
      return json(res, 200, { access_token: "a1", expires_in: 3600, refresh_token: "r1", scope: "playlist-read-private user-library-read user-library-modify user-read-recently-played user-top-read" });
    }
    if (p.get("grant_type") === "refresh_token") {
      if (p.get("refresh_token") === "r1") return json(res, 200, { access_token: "a2", expires_in: 3600, refresh_token: "r2" });
      if (p.get("refresh_token") === "r2") return json(res, 200, { access_token: "a3", expires_in: 3600 });
      return json(res, 400, { error: "invalid_grant", error_description: "Refresh token revoked" });
    }
  }
  if (u.pathname.startsWith("/img/")) { res.writeHead(200, { "Content-Type": "image/png" }).end(png); return; }
  const auth = req.headers.authorization || "";
  if (auth === "Bearer expired") return json(res, 401, { error: { status: 401, message: "The access token expired" } });
  if (!/^Bearer a\d$/.test(auth)) return json(res, 401, { error: { status: 401, message: "Invalid access token" } });
  if (u.pathname === "/v1/me") return json(res, 200, { id: "clay" });
  if (u.pathname === "/v1/me/playlists") {
    if (u.searchParams.get("offset") === "50") return json(res, 200, { items: [{ uri: "spotify:playlist:p3", name: "Road Trip", owner: { display_name: "Clay" }, images: img("p3") }], next: null });
    return json(res, 200, { items: [{ uri: "spotify:playlist:p1", name: "Focus Mix", owner: { display_name: "Clay" }, images: img("p1") }, null, { uri: "spotify:playlist:p2", name: "Daft Punk Essentials", owner: { display_name: "Clay" }, images: [] }], next: `${base}/v1/me/playlists?offset=50&limit=50` });
  }
  if (u.pathname === "/v1/me/player/shuffle" && req.method === "PUT") { res.writeHead(204).end(); return; }
  if (u.pathname === "/v1/playlists/p1") return json(res, 200, { uri: "spotify:playlist:p1", name: "Focus Mix", owner: { display_name: "Clay" }, followers: { total: 3 }, images: [{ url: `${base}/img/p1big`, width: 640 }, ...img("p1")], items: { total: 120, items: [
    { item: { type: "track", uri: "spotify:track:t1", name: "Get Lucky", duration_ms: 369000, artists: [{ name: "Daft Punk" }], album: { name: "Random Access Memories", images: img("al1") } } },
    null, { item: null },
    { track: { type: "track", uri: "spotify:track:t2", name: "One More Time", duration_ms: 320000, artists: [{ name: "Daft Punk" }], album: { name: "Discovery", images: img("dis") } } },
  ] } });
  if (u.pathname === "/v1/playlists/p9") return json(res, 200, { uri: "spotify:playlist:p9", name: "This Is Daft Punk", owner: { display_name: "Spotify" }, images: img("p9") });
  if (u.pathname === "/v1/playlists/p9/items") return json(res, 403, { error: { status: 403, message: "Forbidden" } });
  if (u.pathname === "/v1/me/tracks") return json(res, 200, { total: 2, items: [{ track: { type: "track", uri: "spotify:track:t2", name: "One More Time", duration_ms: 320000, artists: [{ name: "Daft Punk" }], album: { name: "Discovery", images: img("dis") } } }, { track: { type: "track", uri: "spotify:track:t1", name: "Get Lucky", duration_ms: 369000, artists: [{ name: "Daft Punk" }], album: { name: "Random Access Memories", images: img("al1") } } }] });
  if (u.pathname === "/v1/artists/ar1") return json(res, 200, { uri: "spotify:artist:ar1", id: "ar1", name: "Daft Punk", followers: { total: 21000000 }, images: [{ url: `${base}/img/ar1big`, width: 640 }, ...img("ar1")] });
  if (u.pathname === "/v1/artists/ar1/albums") {
    if (Number(u.searchParams.get("limit")) > 10) return json(res, 400, { error: { status: 400, message: "Invalid limit" } });
    return json(res, 200, { items: [{ uri: "spotify:album:al1", name: "Random Access Memories", album_type: "album", release_date: "2013-05-17", images: img("al1") }, null, { uri: "spotify:album:al2", name: "Something About Us", album_type: "single", release_date: "2001-03-12", images: [] }] });
  }
  if (u.pathname === "/v1/albums/al1") return json(res, 200, { uri: "spotify:album:al1", name: "Random Access Memories", release_date: "2013-05-17", artists: [{ name: "Daft Punk" }], images: img("al1"), tracks: { items: [
    { uri: "spotify:track:r1", name: "Give Life Back to Music", track_number: 1, duration_ms: 274000, artists: [{ name: "Daft Punk", id: "ar1" }] },
    { uri: "spotify:track:t1", name: "Get Lucky", track_number: 8, duration_ms: 369000, artists: [{ name: "Daft Punk", id: "ar1" }, { name: "Pharrell Williams", id: "ph" }] },
  ] } });
  if (u.pathname === "/v1/search" && /^artist:/.test(u.searchParams.get("q") || "")) {
    return json(res, 200, { tracks: { items: [
      { uri: "spotify:track:t1", name: "Get Lucky", duration_ms: 369000, artists: [{ name: "Daft Punk", id: "ar1" }, { name: "Pharrell Williams", id: "ph" }], album: { uri: "spotify:album:al1", images: img("al1") } },
      { uri: "spotify:track:x9", name: "Cover of Get Lucky", duration_ms: 200000, artists: [{ name: "Tribute Band", id: "tb" }], album: { uri: "spotify:album:x", images: [] } },
      null,
      { uri: "spotify:track:t2", name: "One More Time", duration_ms: 320000, artists: [{ name: "Daft Punk", id: "ar1" }], album: { uri: "spotify:album:dis", images: img("dis") } },
    ] } });
  }
  if (u.pathname === "/v1/search") {
    if (u.searchParams.get("q") === "ratelimit") { res.writeHead(429, { "retry-after": "7" }).end(); return; }
    if (u.searchParams.get("market") === "from_token" || u.searchParams.get("market") === "XX") return json(res, 403, { error: { status: 403, message: "Insufficient client scope" } });
    return json(res, 200, {
      tracks: { items: [{ uri: "spotify:track:t1", name: "Get Lucky", artists: [{ name: "Daft Punk" }, { name: "Pharrell Williams" }], album: { uri: "spotify:album:al1", name: "Random Access Memories", images: img("al1") } }] },
      artists: { items: [{ uri: "spotify:artist:ar1", name: "Daft Punk", images: img("ar1") }] },
      albums: { items: [{ uri: "spotify:album:al1", name: "Random Access Memories", release_date: "2013-05-17", artists: [{ name: "Daft Punk" }], images: img("al1") }] },
      playlists: { items: [null, { uri: "spotify:playlist:p9", name: "This Is Daft Punk", owner: { display_name: "Spotify" }, images: img("p9") }] },
    });
  }
  if (u.pathname === "/v1/me/player/queue" && req.method === "GET") {
    if (process.env.MOCK_QUEUEFAIL_FILE && (await import("node:fs")).existsSync(process.env.MOCK_QUEUEFAIL_FILE)) return json(res, 404, { error: { status: 404, message: "No active device" } });
    return json(res, 200, { currently_playing: null, queue: [
      { type: "track", uri: "spotify:track:t2", name: "One More Time", artists: [{ name: "Daft Punk" }], album: { images: img("dis") } },
      { type: "episode", uri: "spotify:episode:e1", name: "Episode 1", show: { name: "A Podcast" }, images: [] },
    ] });
  }
  if (u.pathname === "/v1/me/player" && req.method === "GET") return json(res, 200, { is_playing: true, repeat_state: REPEAT.state, shuffle_state: false });
  if (u.pathname === "/v1/me/player/repeat" && req.method === "PUT") { REPEAT.state = u.searchParams.get("state"); res.writeHead(204).end(); return; }
  if (u.pathname === "/v1/me/player/queue" && req.method === "POST") { res.writeHead(204).end(); return; }
  if (u.pathname === "/v1/me/player/recently-played") {
    const t = (id, name, ago) => ({ track: { uri: `spotify:track:${id}`, name, artists: [{ name: "Daft Punk" }], album: { uri: "spotify:album:al1", images: img("al1") } }, played_at: new Date(Date.now() - ago * 1000).toISOString(), context: { uri: "spotify:playlist:p1", type: "playlist" } });
    return json(res, 200, { items: [t("t1", "Get Lucky", 30), t("t2", "One More Time", 600), t("t1", "Get Lucky", 900), { ...t("t3", "Digital Love", 2 * 86400), context: null }] });
  }
  if (u.pathname.startsWith("/v1/me/library")) {
    const fs = await import("node:fs");
    if (process.env.MOCK_LIBSCOPE_FILE && fs.existsSync(process.env.MOCK_LIBSCOPE_FILE)) return json(res, 403, { error: { status: 403, message: "Insufficient client scope" } });
    globalThis.LIB ||= new Set();
    const uris = (u.searchParams.get("uris") || "").split(",").filter(Boolean);
    if (u.pathname === "/v1/me/library/contains") return json(res, 200, uris.map((x) => LIB.has(x)));
    if (req.method === "PUT") { uris.forEach((x) => LIB.add(x)); res.writeHead(200).end(); return; }
    if (req.method === "DELETE") { uris.forEach((x) => LIB.delete(x)); res.writeHead(200).end(); return; }
  }
  if (u.pathname === "/v1/me/player/devices") {
    const mode = process.env.MOCK_DEVICES_FILE ? (await import("node:fs")).readFileSync(process.env.MOCK_DEVICES_FILE, "utf8").trim() : "mac";
    const phone = { id: "phone1", name: "Clay's iPhone", type: "Smartphone", is_active: true, is_restricted: false };
    const mac = { id: "mac1", name: "Clays MacBook Pro", type: "Computer", is_active: false, is_restricted: false };
    return json(res, 200, { devices: mode === "none" ? [] : mode === "phone" ? [phone] : [phone, mac] });
  }
  if (u.pathname === "/v1/me/player/play" && req.method === "PUT") {
    const b = await body(req);
    appendFileSync(LOG, `PLAY device=${u.searchParams.get("device_id")} ${b}\n`);
    if (b.includes("FAIL")) return json(res, 404, { error: { status: 404, message: "Device not found" } });
    res.writeHead(204).end(); return;
  }
  json(res, 404, { error: { status: 404, message: "not found" } });
});
server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${server.address().port}`; writeFileSync(process.env.MOCK_URL, base); });
