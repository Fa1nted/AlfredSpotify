# Spotify for Alfred 6

Search, browse and play Spotify from an Alfred 6 window, without the Spotify app coming to the front.
Built on Alfred 6's UI toolkit. Version 0.3.1.

**Download:** [Spotify.alfredworkflow](https://github.com/Fa1nted/AlfredSpotify/raw/main/Spotify.alfredworkflow), then double-click it to install in Alfred.

## What it does
- `sp` opens the window: your playlists (Liked Songs first) on the left, what you played recently on the right
  (double-click plays it again). Typing searches songs, artists, albums and playlists; your own playlists that match come first.
- ↩ on a song plays it (its album keeps playing afterwards) and closes the window.
- ↩ on an artist opens their page: popular songs first, then albums and singles. ↩ on an album there opens its track list.
- ↩ on a playlist (or Liked Songs) opens it, with Shuffle at the top. ⌥↩ plays any row straight away without opening it.
- The gear at the right of the search field opens **Settings**: the order of your playlists (Spotify's own, recently played first, or A to Z),
  optional extra keys for moving up and down and going back (they apply the next time you open the window), and Sign Out.
- Pages have a header made from the cover art (a blurred backdrop, made once with macOS Core Image and cached),
  with Play, Shuffle and Back. ‹ Back or ⌘[ goes one page back; typing searches again.
- Shuffle starts at a random song and turns Spotify's shuffle on; Play in a header plays in order and turns it off.
- ⌘↩ adds a song to the queue · ⌘L adds a song or album to your Liked Songs, or removes it if it is already there ·
  ⌘O shows it in Spotify · hover or ↑↓ to select.
- Now-playing bar at the bottom: previous, play/pause and next (or ⌘←, ⌘P, ⌘→). `splogout` signs out.

Playback goes through Spotify Connect to the desktop app on your Mac, so the app stays in the background.
If Spotify isn't running it is started hidden. If Connect fails, the workflow falls back to macOS scripting
(the first time, macOS asks to let Alfred control Spotify).

## Needs
Alfred 6 with the Powerpack, Node.js (`brew install node`), the Spotify desktop app and Spotify Premium
(Spotify only lets Premium accounts use the Web API for personal developer apps).

## First run (about two minutes)
Type `sp`. A sheet walks you through it:
1. Open the Spotify developer dashboard (button) and press **Create app**. Any name and description.
2. Redirect URI: `http://127.0.0.1:43821/callback` (button copies it). Tick **Web API**. Save.
3. Copy the app's **Client ID** into the sheet. Then **Sign In**: your browser opens Spotify, you approve, done.

No client secret is used (PKCE sign-in). The sign-in token is stored in your login Keychain (`AlfredSpotify.tokens`).
If Spotify says your account isn't registered for the app, add your own email under the app's User Management.

## Limits (Spotify's current API rules)
- Search returns at most 5 results per type.
- Spotify no longer gives new apps an artist's top tracks, so "Popular" is the artist's own most popular songs from search.
- Spotify only lists the songs of playlists you own or collaborate on; for other playlists the page still has Play and Shuffle.

Data: `~/Library/Application Support/AlfredSpotify` (config with your Client ID, cover art cache, playlist names).

## Building from source
```sh
node build.mjs          # writes dist/Spotify/ (the workflow folder)
cd dist/Spotify && zip -qr ../Spotify.alfredworkflow .
bash test/run.sh        # runs the script against a local mock of the Spotify API
```
`src/sp.mjs` is the whole workflow script (Node, no dependencies). `build.mjs` generates `info.plist` and the Alfred UI file.
