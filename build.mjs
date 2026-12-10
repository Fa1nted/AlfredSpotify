// Generates the Alfred workflow folder into ./dist/Spotify and packages Spotify.alfredworkflow.
import { mkdirSync, writeFileSync, copyFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";

const VERSION = "0.3.1";
const BUNDLE = "nl.deproductbuilder.alfredspotify";
const OUT = new URL("./dist/Spotify/", import.meta.url).pathname;
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "bin"), { recursive: true });
mkdirSync(join(OUT, "spotify.alfredui"), { recursive: true });

const run = (args, extra = {}) => ({ type: "script", src: "../bin/sp", args, ...extra });
const on = (triggers, action) => ({ triggers, action });
const key = (shortcut, action) => ({ shortcut, action });
const fn = (id, ...names) => ({ type: "json", src: { functions: { ids: { [id]: names } } } });
const UID = "{value:results.selected.uid}", CTX = "{value:results.selected.ctx}";
const lab = (id, extra = {}) => ({ id, type: "label", text: "", ...extra });
const iconBtn = (id, symbol, tip, action, size = 15, extra = {}) => ({
  id, type: "button", bordered: false, tooltip: tip, image: { type: "symbol", src: symbol, size: { height: size } },
  constraints: { position: "centre" }, ...extra, events: [on("actioned", action)],
});

const search = {
  constraints: { region: "top" }, type: "view", layout: "border", padding: 12, spacing: 10,
  components: [
    {
      constraints: { region: "centre" }, type: "view", layout: "border", spacing: 6, padding: 4, cornerradius: 12,
      background: { dark: "#FFFFFF14", light: "#0000000D" },
      components: [
        { constraints: { region: "left", position: "centre", insets: { left: 10 } }, type: "imageview", image: { type: "symbol", src: "magnifyingglass", size: { height: 17 } }, contenttintcolour: "secondaryLabelColor" },
        {
          constraints: { region: "centre" }, id: "searchField", type: "textfield", text: "{var:query}", placeholder: "Songs, artists, albums, playlists",
          bordered: false, background: null, focus: true, focusring: false, font: { size: 20, weight: "light" }, textinsets: { horizontal: 4, vertical: 6 },
          events: [on("changed", run(["search", "{value:self.text}"], { async: true })), on("actioned", run(["open", UID, CTX]))],
        },
        // Fixed width: a label keeps the width of the first text it showed.
        lab("statusLabel", { textalign: "right", colour: "secondaryLabelColor", font: { size: 12 }, constraints: { region: "right", position: "centre", size: { width: 170 }, insets: { right: 10 } } }),
      ],
    },
  ],
};

const HINT_TIP = "↩ Play, or open an artist or playlist   ⌥↩ Play without opening   ⌘↩ Add to queue   ⌘L Add to Liked Songs   ⌘O Open in Spotify";
const header = (id, text) => lab(id, { text, colour: "secondaryLabelColor", font: { size: 11.5, weight: "semibold" }, constraints: { region: "top", size: { width: 260 }, insets: { left: 18, top: 8 } } });
const results = {
  constraints: { region: "centre" }, id: "results", type: "dataview", padding: 8, spacing: 2,
  placeholder: "",
  behaviour: { selection: { hover: true } },
  data: { type: "basic", src: [] },
  cell: {
    height: 50,
    init: { "rowCell.background": null, "rowTitle.colour": "labelColor", "rowSubtitle.colour": "secondaryLabelColor", "rowKind.colour": "tertiaryLabelColor" },
    selected: { "rowCell.background": "alfredSelectedResultBackgroundColor", "rowTitle.colour": "alfredSelectedResultTextColor", "rowSubtitle.colour": "alfredSelectedResultTextColor", "rowKind.colour": "alfredSelectedResultTextColor" },
    root: {
      id: "rowCell", type: "view", layout: "border", padding: 7, spacing: 12, cornerradius: 8, tooltip: HINT_TIP,
      events: [on("doubleclicked", run(["open", "{data:uid}", "{data:ctx}"]))],
      components: [
        {
          constraints: { region: "left", position: "centre", size: { width: 36, height: 36 } }, type: "view", layout: "stack", cornerradius: 5,
          components: [{ id: "rowArt", type: "imageview", resize: "fill", cornerradius: 5, image: { type: "symbol", src: "music.note" }, contenttintcolour: "secondaryLabelColor", constraints: { size: { width: 36, height: 36 } } }],
        },
        {
          constraints: { region: "centre", position: "left", stretch: "horizontal" }, type: "view", layout: "inline", direction: "vertical", spacing: 1,
          components: [
            lab("rowTitle", { linebreak: "truncatetail", font: { size: 14, weight: "medium" }, constraints: { size: { height: 18 } } }),
            lab("rowSubtitle", { linebreak: "truncatetail", font: { size: 11.5 }, constraints: { size: { height: 15 } } }),
          ],
        },
        lab("rowKind", { textalign: "right", font: { size: 11.5 }, constraints: { region: "right", position: "centre", size: { width: 92 } } }),
      ],
    },
  },
};

// Right pane: recently played (loaded in the background; double-click plays again in its album/playlist).
const recent = {
  constraints: { region: "centre" }, id: "recent", type: "dataview", padding: 8, spacing: 2,
  placeholder: "Nothing played yet",
  behaviour: { selection: { hover: true } },
  data: { type: "basic", src: [] },
  cell: {
    height: 44,
    init: { "recCell.background": null, "recTitle.colour": "labelColor", "recSubtitle.colour": "secondaryLabelColor" },
    selected: { "recCell.background": "alfredSelectedResultBackgroundColor", "recTitle.colour": "alfredSelectedResultTextColor", "recSubtitle.colour": "alfredSelectedResultTextColor" },
    root: {
      id: "recCell", type: "view", layout: "border", padding: 6, spacing: 10, cornerradius: 8, tooltip: "Double-click to play again",
      events: [on("doubleclicked", run(["play", "{data:uid}", "{data:ctx}"]))],
      components: [
        { id: "recArt", type: "imageview", resize: "fill", cornerradius: 4, image: { type: "symbol", src: "music.note" }, contenttintcolour: "secondaryLabelColor", constraints: { region: "left", position: "centre", size: { width: 30, height: 30 } } },
        {
          constraints: { region: "centre", position: "left", stretch: "horizontal" }, type: "view", layout: "inline", direction: "vertical", spacing: 1,
          components: [
            lab("recTitle", { linebreak: "truncatetail", font: { size: 12.5, weight: "medium" }, constraints: { size: { height: 16 } } }),
            lab("recSubtitle", { linebreak: "truncatetail", font: { size: 11 }, constraints: { size: { height: 14 } } }),
          ],
        },
        { ...iconBtn("recLike", "plus.circle", "Add to Liked Songs", run(["like", "{data:uid}"]), 17, { contenttintcolour: "secondaryLabelColor" }), constraints: { region: "right", position: "centre" } },
      ],
    },
  },
};
// Tabs over the right pane: Recently played / Queue (the script restyles them to show which one is open).
const paneTab = (id, text, mode, active) => ({
  id, type: "button", bordered: false, text, font: { size: 12, weight: active ? "semibold" : "regular" },
  contenttintcolour: active ? "labelColor" : "secondaryLabelColor", events: [on("actioned", run(["pane", mode], { async: true }))],
});
const paneTabs = {
  id: "paneTabs", type: "view", layout: "inline", spacing: 14, constraints: { region: "top", insets: { left: 10, top: 8 } },
  components: [paneTab("tabRecent", "Recently played", "recent", true), paneTab("tabQueue", "Queue", "queue", false)],
};
const panes = {
  constraints: { region: "centre" }, type: "view", layout: "border",
  components: [
    { constraints: { region: "centre" }, type: "view", layout: "border", components: [header("topSlot", "Your playlists"), results] },
    {
      constraints: { region: "right", size: { width: 300 } }, type: "view", layout: "border", cornerradius: 12, cliptobounds: true,
      background: { dark: "#FFFFFF08", light: "#00000006" },
      components: [paneTabs, recent],
    },
  ],
};

const nowBar = {
  constraints: { region: "bottom" }, type: "view", layout: "border", padding: 10, spacing: 10,
  appearance: "dark", background: { dark: "#0D0D0D", light: "#0D0D0D" },
  components: [
    { id: "nowArt", type: "imageview", resize: "fill", cornerradius: 4, image: { type: "file", src: "../icon.png" }, constraints: { region: "left", position: "centre", size: { width: 34, height: 34 }, insets: { left: 4 } } },
    {
      constraints: { region: "centre", position: "left" }, type: "view", layout: "inline", direction: "vertical", spacing: 1,
      components: [
        lab("nowTitle", { text: " ", linebreak: "truncatetail", font: { size: 13, weight: "medium" }, constraints: { size: { width: 440, height: 17 } } }),
        lab("nowArtist", { text: " ", linebreak: "truncatetail", colour: "secondaryLabelColor", font: { size: 11.5 }, constraints: { size: { width: 440, height: 15 } } }),
      ],
    },
    {
      constraints: { region: "right", position: "centre", insets: { right: 6 } }, type: "view", layout: "inline", spacing: 14,
      components: [
        iconBtn("shuffleButton", "shuffle", "Shuffle", run(["control", "shuffle"]), 14, { contenttintcolour: "secondaryLabelColor" }),
        iconBtn("prevButton", "backward.fill", "Previous (⌘←)", run(["control", "previous"])),
        iconBtn("playButton", "play.fill", "Play / pause (⌘P)", run(["control", "playpause"]), 19),
        iconBtn("nextButton", "forward.fill", "Next (⌘→)", run(["control", "next"])),
        iconBtn("repeatButton", "repeat", "Repeat: off", run(["control", "repeat"]), 14, { contenttintcolour: "secondaryLabelColor" }),
      ],
    },
  ],
};

const ui = {
  bundleid: BUNDLE,
  log: { level: "error", internal: true },
  variablesconfig: { query: { src: "args[0]", default: "" }, now_uri: { scriptenv: true, default: "" }, nav: { scriptenv: true, default: "" } },
  window: {
    title: "Spotify",
    size: { width: 940, height: 560 },
    minsize: { width: 760, height: 400 },
    root: {
      type: "view", layout: "border",
      events: [on("launched", [run(["init", "{var:query}"]), run(["recent"], { async: true })])],
      shortcuts: [
        key("↑", fn("results", "selectprevious")),
        key("↓", fn("results", "selectnext")),
        key("⌘↩", run(["queue", UID])),
        key("⌥↩", run(["play", UID, CTX])),
        key("⌘O", run(["reveal", UID])),
        key("⌘L", run(["like", UID])),
        key("⌘[", run(["back", "{var:nav}", "{value:searchField.text}"])),
        key("⌘P", run(["control", "playpause"])),
        key("⌘→", run(["control", "next"])),
        key("⌘←", run(["control", "previous"])),
      ],
      components: [search, panes, nowBar],
    },
  },
  // Started by init once signed in: keeps the now-playing bar current while the window is open.
  pulse: { interval: 2, intervalmode: "regular", src: "../bin/sp", args: ["tick"] },
};
writeFileSync(join(OUT, "spotify.alfredui/ui.json"), JSON.stringify(ui, null, 2));

const shim = `#!/bin/zsh --no-rcs
here=\${0:A:h}
export NODE_COMPILE_CACHE="\${HOME}/Library/Application Support/AlfredSpotify/ccache"
for n in /opt/homebrew/bin/node /usr/local/bin/node \${HOME}/.volta/bin/node \${HOME}/.local/share/fnm/aliases/default/bin/node /usr/bin/node; do
  [[ -x $n ]] && exec $n $here/sp.mjs "$@"
done
for d in \${HOME}/.nvm/versions/node/*(N/On[1]); do
  [[ -x $d/bin/node ]] && exec $d/bin/node $here/sp.mjs "$@"
done
print -n "Node.js not found. Install it: brew install node"
exit 1
`;
writeFileSync(join(OUT, "bin/sp"), shim);
chmodSync(join(OUT, "bin/sp"), 0o755);
copyFileSync(new URL("./src/sp.mjs", import.meta.url), join(OUT, "bin/sp.mjs"));
copyFileSync(new URL("./icon.png", import.meta.url), join(OUT, "icon.png"));
mkdirSync(join(OUT, "assets"), { recursive: true });
for (const f of ["shuffle.png", "liked.jpg"]) copyFileSync(new URL(`./assets/${f}`, import.meta.url), join(OUT, "assets", f));
copyFileSync(new URL("./README.md", import.meta.url), join(OUT, "README.md"));

// ───────── info.plist ─────────
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plist = (v, ind = "") => {
  const t = ind + "\t";
  if (typeof v === "boolean") return `${ind}<${v}/>`;
  if (typeof v === "number") return Number.isInteger(v) ? `${ind}<integer>${v}</integer>` : `${ind}<real>${v}</real>`;
  if (typeof v === "string") return `${ind}<string>${esc(v)}</string>`;
  if (Array.isArray(v)) return v.length ? `${ind}<array>\n${v.map((x) => plist(x, t)).join("\n")}\n${ind}</array>` : `${ind}<array/>`;
  const ks = Object.keys(v);
  return ks.length ? `${ind}<dict>\n${ks.map((k) => `${t}<key>${esc(k)}</key>\n${plist(v[k], t)}`).join("\n")}\n${ind}</dict>` : `${ind}<dict/>`;
};
const objects = [], connections = {}, uidata = {};
const add = (uid, type, config, x, y, version = 1) => { objects.push({ config, type: `alfred.workflow.${type}`, uid, version }); uidata[uid] = { xpos: x, ypos: y }; };
const link = (a, b) => { (connections[a] ||= []).push({ destinationuid: b, modifiers: 0, modifiersubtext: "", vitoclose: false }); };

add("KW", "input.keyword", { argumenttype: 1, keyword: "{var:kw_spotify}", skipuniversalaction: true, subtext: "Search and play songs, artists, albums and playlists", text: "Spotify", withspace: true }, 30, 30);
add("UI", "userinterface.alfredui", { launchmode: 0, path: "spotify.alfredui", stackview: false }, 260, 30);
link("KW", "UI");

const action = (uid, kw, title, sub, cmd, y, notify = false) => {
  add(`${uid}KW`, "input.keyword", { argumenttype: 2, keyword: kw, skipuniversalaction: true, subtext: sub, text: title, withspace: false }, 30, y);
  add(`${uid}RUN`, "action.script", { concurrently: false, escaping: 0, script: `./bin/sp ${cmd}`, scriptargtype: 1, scriptfile: "", type: 11 }, 260, y, 2);
  link(`${uid}KW`, `${uid}RUN`);
  if (notify) {
    add(`${uid}NOTE`, "output.notification", { lastpathcomponent: false, onlyshowifquerypopulated: true, removeextension: false, text: "{query}", title: "Spotify" }, 470, y);
    link(`${uid}RUN`, `${uid}NOTE`);
  }
};
action("OUT", "splogout", "Spotify: Sign Out", "Forget the sign-in (Keychain) and cached playlists", "logout", 150, true);

const info = {
  bundleid: BUNDLE, category: "Productivity", connections, createdby: "Clay Schoonderwoerd",
  description: "Search Spotify and control playback from a minimal Alfred window. Own implementation.",
  disabled: false, name: "Spotify", objects,
  readme: "See README.md. Needs Node.js (brew install node), the Spotify desktop app and Spotify Premium.",
  uidata,
  userconfigurationconfig: [
    { type: "textfield", variable: "kw_spotify", label: "Keyword", description: "Opens the Spotify window", config: { default: "sp", placeholder: "", required: false, trim: true } },
  ],
  variablesdontexport: [], version: VERSION, webaddress: "",
};
writeFileSync(join(OUT, "info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${plist(info)}\n</plist>\n`);
console.log("built", OUT, VERSION);
