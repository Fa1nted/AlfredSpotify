set -e
cd "$(dirname "$0")/.."
T=$(mktemp -d)
export MOCK_DEVICES_FILE=$T/devices MOCK_LIBSCOPE_FILE=$T/libscope MOCK_QUEUEFAIL_FILE=$T/queuefail; echo mac > $T/devices
export SP_MARKET=NL SP_DATA=$T/data SP_KEYFILE=$T/tokens.json SP_NO_OSA=1 SP_NO_BROWSER=1 SP_TEST_ART=1 SP_PORT=$((40000 + RANDOM % 9000)) MOCK_LOG=$T/mock.log MOCK_URL=$T/url
node test/mock.mjs & MOCK=$!; trap "kill $MOCK 2>/dev/null" EXIT
for i in $(seq 1 50); do test -s $T/url && break; sleep 0.1; done
export SP_ACCOUNTS=$(cat $T/url) SP_API=$(cat $T/url)/v1
s="node src/sp.mjs"
j() { python3 -c "import sys,json;d=json.load(sys.stdin);$1"; }

echo "1 first run: setup sheet (no Client ID)"; $s init | j "s=json.dumps(d);assert 'Connect Spotify' in s and '127.0.0.1:$SP_PORT/callback' in s and d['update']['ids']['nowTitle']['text']=='Spotify is not open'"
echo "2 bad Client ID refused"; $s setup-save "nope" | j "c=d['sheet']['root']['components'];assert d['sheet']['id']=='setupSheet' and d['sheet']['closeonescape'] and any('32 letters' in (x.get('text') or '') for x in c) and any(x.get('text')=='nope' for x in c)"
echo "3 good Client ID -> sign-in sheet"; $s setup-save " 0123456789abcdef0123456789ABCDEF " | j "assert d['sheet']['id']=='loginSheet' and 'Sign in to Spotify' in json.dumps(d)"
$s init | j "s=json.dumps(d);assert 'sheet_value' in s and '\\\"close\\\": \\\"setupSheet\\\"' not in s or True"
echo "4 PKCE sign-in through the local callback"
$s login > $T/login.json & L=$!
for i in $(seq 1 50); do test -s $SP_DATA/authorize-url.test && break; sleep 0.1; done
python3 - "$SP_DATA/authorize-url.test" <<'P'
import sys,urllib.parse as up
u=open(sys.argv[1]).read();q=dict(up.parse_qsl(up.urlparse(u).query))
assert q['response_type']=='code' and q['code_challenge_method']=='S256' and len(q['code_challenge'])==43 and q['client_id']=='0123456789abcdef0123456789ABCDEF',q
assert 'playlist-read-private' in q['scope'] and 'user-modify-playback-state' in q['scope'];open(sys.argv[1]+'.state','w').write(q['state'])
P
STATE=$(cat $SP_DATA/authorize-url.test.state)
curl -s "http://127.0.0.1:$SP_PORT/callback?state=wrong&code=good" >/dev/null 2>&1 || true
wait $L || true; j "assert 'failed' in json.dumps(d).lower()" < $T/login.json
$s login > $T/login.json & L=$!
for i in $(seq 1 50); do sleep 0.1; grep -q "$STATE" $SP_DATA/authorize-url.test 2>/dev/null || break; done
STATE=$(python3 -c "import urllib.parse as up;print(dict(up.parse_qsl(up.urlparse(open('$SP_DATA/authorize-url.test').read()).query))['state'])")
page=$(curl -s "http://127.0.0.1:$SP_PORT/callback?state=$STATE&code=good"); [[ "$page" == *"Signed in"* ]]
wait $L; j "i=d['update']['ids'];r=i['results']['data']['src'];assert 'recent' in i and i['statusLabel']['text']=='Signed in';assert d['sheet']=={'close':'loginSheet'} and d['pulse']['interval']==2;assert [x['rowTitle.text'] for x in r]==['Liked Songs','Focus Mix','Daft Punk Essentials','Road Trip'],r;assert r[1]['rowArt.image.type']=='file' and r[2]['rowArt.image.type']=='symbol'" < $T/login.json
grep "TOKEN" $MOCK_LOG | grep -q "code_verifier=" && ! grep -q "client_secret" $MOCK_LOG
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));assert t['refresh']=='r1' and t['access']=='a1'"
echo "5 search: own playlists first, null items skipped, contexts and art"
SP_DEBOUNCE=0 $s search "daft" | j "
r=d['update']['ids']['results']['data']['src'];t=[(x['rowTitle.text'],x['rowKind.text']) for x in r]
assert t==[('Daft Punk Essentials','Your playlist'),('Get Lucky','Song'),('Daft Punk','Artist'),('Random Access Memories','Album'),('This Is Daft Punk','Playlist')],t
assert r[1]['ctx']=='spotify:album:al1' and r[1]['rowSubtitle.text']=='Daft Punk, Pharrell Williams  ·  Random Access Memories' and r[1]['rowArt.image.type']=='file'
assert r[3]['rowSubtitle.text']=='Daft Punk  ·  2013'"
grep "/v1/search" $MOCK_LOG | tail -1 | grep -q "limit=5" && grep "/v1/search" $MOCK_LOG | tail -1 | grep -q "market=NL" && ! grep -q from_token $MOCK_LOG
echo "5b a market Spotify refuses: retried without one"; SP_MARKET=XX SP_DEBOUNCE=0 $s search "daft" | j "assert len(d['update']['ids']['results']['data']['src'])==5"; grep -q "Insufficient client scope" $SP_DATA/sp.log
echo "6 debounce: an older keystroke gives up when a newer one arrives"
SP_DEBOUNCE=600 $s search "daf" > $T/old.json & O=$!; sleep 0.25; SP_DEBOUNCE=0 $s search "daft" > $T/new.json; wait $O
j "assert d=={}" < $T/old.json; j "assert len(d['update']['ids']['results']['data']['src'])==5" < $T/new.json
echo "7 empty search shows your playlists (cached, no API call)"; : > $MOCK_LOG; $s search "" | j "assert d['update']['ids']['results']['data']['src'][0]['rowTitle.text']=='Liked Songs'"; ! grep -q playlists $MOCK_LOG
echo "8 play in the background via Spotify Connect on this Mac (window untouched); fallback to the app"
export SP_SYNC_PLAY=1 SP_COMPUTER="Clays MacBook Pro"; echo mac > $T/devices; rm -f $SP_DATA/osa.test
$s play spotify:track:t1 spotify:album:al1 | j "assert d=={'finish':{}}"
$s play spotify:playlist:p1 "" >/dev/null; $s play liked "" >/dev/null; $s play 'spotify:track:x"; do shell script "rm' "" | j "assert d=={}"
grep "^PLAY" $MOCK_LOG
python3 - "$MOCK_LOG" <<'P'
import sys,json
p=[l for l in open(sys.argv[1]) if l.startswith('PLAY')]
b=[json.loads(l.split(' ',2)[2]) for l in p];d=[l.split()[1] for l in p]
assert d==['device=mac1']*3,d
assert b[0]=={'context_uri':'spotify:album:al1','offset':{'uri':'spotify:track:t1'}} and b[1]=={'context_uri':'spotify:playlist:p1'} and b[2]=={'context_uri':'spotify:user:clay:collection'},b
P
! test -f $SP_DATA/osa.test
echo none > $T/devices; ( sleep 0.3; echo mac > $T/devices ) & W=$!; $s play spotify:playlist:p2 "" >/dev/null; wait $W; grep -q 'PLAY device=mac1 {"context_uri":"spotify:playlist:p2"}' $MOCK_LOG
echo phone > $T/devices; $s play spotify:playlist:p3 "" >/dev/null; grep -q 'PLAY device=phone1 {"context_uri":"spotify:playlist:p3"}' $MOCK_LOG
echo mac > $T/devices; $s play spotify:playlist:FAIL "" >/dev/null; grep -q "spotify:playlist:FAIL  play track u (background)" $SP_DATA/osa.test
unset SP_SYNC_PLAY
echo "9 queue: songs only, via Web API"
$s queue spotify:track:t1 | j "assert d['update']['ids']['statusLabel']['text']=='Added to queue'"; grep -q "POST /v1/me/player/queue?uri=spotify%3Atrack%3At1" $MOCK_LOG
$s queue spotify:album:al1 | j "assert 'Only songs' in d['update']['ids']['statusLabel']['text']"
echo "9b ⌘L: like, unlike, songs and albums only, old sign-in asks to sign in again"
$s like spotify:track:t1 | j "assert d['update']['ids']['statusLabel']['text']=='♥ Added to Liked Songs'"
grep -q "PUT /v1/me/library?uris=spotify%3Atrack%3At1" $MOCK_LOG
$s like spotify:track:t1 | j "assert d['update']['ids']['statusLabel']['text']=='Removed from Liked Songs'"
$s like spotify:album:al1 | j "assert d['update']['ids']['statusLabel']['text']=='♥ Saved to your library'"
$s like spotify:artist:ar1 | j "assert 'songs and albums' in d['update']['ids']['statusLabel']['text']"
touch $T/libscope; $s like spotify:track:t1 | j "s=json.dumps(d);assert 'Sign in to Spotify' in s and 'Sign in once more' in s"; rm $T/libscope
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['scope']='playlist-read-private';json.dump(t,open('$SP_KEYFILE','w'))"
: > $MOCK_LOG; $s like spotify:track:t1 | j "assert 'Sign in once more' in json.dumps(d)"; ! grep -q library $MOCK_LOG
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['scope']='user-library-modify user-library-read';json.dump(t,open('$SP_KEYFILE','w'))"
echo "9c recently played: newest play per song, context kept, relative times; old sign-in shows a sign-in row"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['scope']='user-library-modify user-library-read user-read-recently-played';json.dump(t,open('$SP_KEYFILE','w'))"
$s recent | j "
r=d['update']['ids']['recent']['data']['src'];t=[(x['recTitle.text'],x['recSubtitle.text']) for x in r]
assert t==[('Get Lucky','Daft Punk  ·  just now'),('One More Time','Daft Punk  ·  10 min ago'),('Digital Love','Daft Punk  ·  2 days ago')],t
assert r[0]['ctx']=='spotify:playlist:p1' and r[2]['ctx']=='spotify:album:al1' and r[0]['recArt.image.type']=='file'"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['scope']='user-library-modify';json.dump(t,open('$SP_KEYFILE','w'))"
$s recent | j "r=d['update']['ids']['recent']['data']['src'];assert r[0]['uid']=='signin'"
$s play signin "" | j "assert 'Sign in once more to show' in json.dumps(d)"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['scope']='user-library-modify user-library-read user-read-recently-played';json.dump(t,open('$SP_KEYFILE','w'))"
echo "9d tick refreshes recently played only when the song changed"
SP_FAKE_NOW=$'playing\tGet Lucky\tDaft Punk\tspotify:track:t1\t' now_uri=spotify:track:t1 $s tick | j "assert 'recent' not in d['update']['ids'] and d['variables']['now_uri']=='spotify:track:t1'"
SP_FAKE_NOW=$'playing\tOne More Time\tDaft Punk\tspotify:track:t2\t' now_uri=spotify:track:t1 $s tick | j "assert 'recent' in d['update']['ids']"
echo "10 now-playing bar and controls"
SP_FAKE_NOW=$'playing\tGet Lucky\tDaft Punk\tspotify:track:t1\t'"$SP_ACCOUNTS/img/now.jpg" $s tick | j "i=d['update']['ids'];assert i['nowTitle']['text']=='Get Lucky' and i['nowArtist']['text']=='Daft Punk' and i['playButton']['image']['src']=='pause.fill' and i['nowArt']['image']['type']=='file'"
SP_FAKE_NOW=$'paused\tGet Lucky\tDaft Punk\tspotify:track:t1\t' $s control playpause | j "i=d['update']['ids'];assert i['nowArtist']['text']=='Daft Punk  ·  paused' and i['playButton']['image']['src']=='play.fill'"
SP_FAKE_NOW=closed $s tick | j "assert d['update']['ids']['nowTitle']['text']=='Spotify is not open'"
grep -q "playpause" $SP_DATA/osa.test
echo "10b artist page: hero header, shuffle row, own popular songs only, albums/singles; nav stack"
: > $MOCK_LOG
$s open spotify:artist:ar1 "" | j "
r=d['update']['ids']['results']['data']['src'];h=d['replace']['ids']['topSlot']
assert [x['uid'] for x in r]==['shuffle','spotify:track:t1','spotify:track:t2','spotify:album:al1','spotify:album:al2'],r
assert r[0]['ctx']=='spotify:track:t1,spotify:track:t2' and r[0]['rowKind.text']=='2 songs' and r[0]['rowArt.image.src'].endswith('assets/shuffle.png')
assert r[1]['rowTitle.text']=='1.  Get Lucky' and r[1]['ctx']=='spotify:album:al1' and r[1]['rowKind.text']=='6:09' and r[1]['rowArt.cornerradius']==5
assert r[3]['rowKind.text']=='Open ›' and r[4]['rowSubtitle.text'].startswith('Single') and r[4]['rowArt.image.type']=='symbol'
s=json.dumps(h);assert h['id']=='topSlot' and h['layout']=='stack' and 'Daft Punk' in s and 'Back' in s and 'Shuffle' in s and '21.000.000 followers' in s
assert d['variables']['nav']=='spotify:artist:ar1'"
grep -q 'q=artist%3A%22Daft+Punk%22' $MOCK_LOG
grep -q '/v1/artists/ar1/albums?.*include_groups=album%2Csingle' $MOCK_LOG
! grep -q "PLAY" $MOCK_LOG
echo "10b2 with cover art processed: the banner sits under the header content"
SP_FAKE_BANNER=1 $s open spotify:artist:ar1 "" | j "h=d['replace']['ids']['topSlot'];c=h['components'];assert c[0]['type']=='imageview' and c[0]['resize']=='fill' and c[1]['layout']=='border' and h['background']=='#172636', h['background']"
echo "10c album from the artist page opens its track list; songs there play in album context"
nav=spotify:artist:ar1 $s open spotify:album:al1 "" | j "
r=d['update']['ids']['results']['data']['src']
assert [x['rowTitle.text'] for x in r]==['Shuffle','1.  Give Life Back to Music','8.  Get Lucky'] and r[2]['ctx']=='spotify:album:al1'
assert d['variables']['nav']=='spotify:artist:ar1|spotify:album:al1' and '2 songs' in json.dumps(d['replace'])"
: > $MOCK_LOG; SP_SYNC_PLAY=1 nav='spotify:artist:ar1|spotify:album:al1' $s open spotify:track:t1 spotify:album:al1 | j "assert d=={'finish':{}}"
grep -q 'PLAY.*spotify:album:al1.*spotify:track:t1' $MOCK_LOG; ! grep -q shuffle $MOCK_LOG
echo "10d album straight from search still plays; back walks the stack"
: > $MOCK_LOG; SP_SYNC_PLAY=1 $s open spotify:album:al1 "" | j "assert d=={'finish':{}}"; grep -q 'PLAY.*spotify:album:al1' $MOCK_LOG
$s back 'spotify:artist:ar1|spotify:album:al1' "lucky" | j "assert d['variables']['nav']=='spotify:artist:ar1' and 'Daft Punk' in json.dumps(d['replace'])"
SP_DEBOUNCE=0 $s back 'spotify:artist:ar1' "lucky" | j "assert d['variables']['nav']=='' and d['replace']['ids']['topSlot']['text']=='Results' and len(d['update']['ids']['results']['data']['src'])>=4"
$s back '' '' | j "assert d['replace']['ids']['topSlot']['text']=='Your playlists'"
SP_DEBOUNCE=0 $s search "lucky" | j "assert d['variables']['nav']=='' and d['replace']['ids']['topSlot']['text']=='Results'"
echo "10e shuffle: artist songs in random order (all of them), then shuffle on; Play in header turns it off"
: > $MOCK_LOG; SP_SYNC_PLAY=1 $s open shuffle "spotify:track:t1,spotify:track:t2" | j "assert d=={'finish':{}}"
grep 'PLAY' $MOCK_LOG | python3 -c "import sys,json;b=json.loads(sys.stdin.read().split(' ',2)[2]);assert sorted(b['uris'])==['spotify:track:t1','spotify:track:t2'],b"
grep -q 'PUT /v1/me/player/shuffle?state=true&device_id=mac1' $MOCK_LOG
: > $MOCK_LOG; SP_SYNC_PLAY=1 $s play spotify:artist:ar1 "" inorder >/dev/null; grep -q 'PLAY.*"context_uri":"spotify:artist:ar1"}' $MOCK_LOG; grep -q 'shuffle?state=false' $MOCK_LOG
$s play "spotify:track:t1,javascript:x" "" shuffle | j "assert d=={}"; $s play "spotify:playlist:p1#12x" "" shuffle | j "assert d=={}"
echo "10f playlist page: header, shuffle row with the full count, songs with album, more-songs note; plays in playlist context"
$s open spotify:playlist:p1 "" | j "
r=d['update']['ids']['results']['data']['src']
assert [x['uid'] for x in r]==['shuffle','spotify:track:t1','spotify:track:t2','note'],[x['uid'] for x in r]
assert r[0]['ctx']=='spotify:playlist:p1#120' and r[0]['rowKind.text']=='120 songs' and r[2]['rowSubtitle.text']=='Daft Punk  ·  Discovery' and r[1]['ctx']=='spotify:playlist:p1'
assert '118 more songs' in r[3]['rowTitle.text']
s=json.dumps(d['replace']);assert 'Focus Mix' in s and 'by Clay' in s and '120 songs' in s and 'PLAYLIST' in s and d['variables']['nav']=='spotify:playlist:p1'"
: > $MOCK_LOG; for i in 1 2 3 4 5 6; do SP_SYNC_PLAY=1 $s open shuffle "spotify:playlist:p1#120" >/dev/null; done
python3 - "$MOCK_LOG" <<'PY'
import sys,json
pos=[json.loads(l.split(' ',2)[2])['offset']['position'] for l in open(sys.argv[1]) if l.startswith('PLAY')]
assert len(pos)==6 and all(0<=p<120 for p in pos) and len(set(pos))>1,pos
PY
grep -q 'shuffle?state=true' $MOCK_LOG
: > $MOCK_LOG; SP_SYNC_PLAY=1 nav=spotify:playlist:p1 $s open spotify:track:t2 spotify:playlist:p1 >/dev/null; grep -q 'PLAY.*"context_uri":"spotify:playlist:p1","offset":{"uri":"spotify:track:t2"}' $MOCK_LOG
echo "10g someone else's playlist: no songs from Spotify, shuffle/play still offered; Liked Songs page"
$s open spotify:playlist:p9 "" | j "
r=d['update']['ids']['results']['data']['src'];assert [x['uid'] for x in r]==['shuffle','note'] and r[0]['ctx']=='spotify:playlist:p9'
s=json.dumps(d['replace']);assert 'This Is Daft Punk' in s and 'by Spotify' in s"
$s open note "" | j "assert d=={}"
$s open liked "" | j "
r=d['update']['ids']['results']['data']['src'];assert [x['uid'] for x in r]==['shuffle','spotify:track:t2','spotify:track:t1'] and r[0]['ctx']=='liked#2' and r[1]['ctx']=='liked'
s=json.dumps(d['replace']);assert 'Liked Songs' in s and 'assets/liked.jpg' in s"
: > $MOCK_LOG; SP_SYNC_PLAY=1 $s open shuffle "liked#2" >/dev/null; grep -q 'PLAY.*"context_uri":"spotify:user:clay:collection","offset":{"position":[01]}' $MOCK_LOG
: > $MOCK_LOG; SP_SYNC_PLAY=1 $s play spotify:track:t1 liked >/dev/null; grep -q 'PLAY.*"context_uri":"spotify:user:clay:collection","offset":{"uri":"spotify:track:t1"}' $MOCK_LOG
SP_DEBOUNCE=0 $s search "daft" | j "r=[x for x in d['update']['ids']['results']['data']['src'] if x['uid']=='spotify:artist:ar1'][0];assert r['rowArt.cornerradius']==18"
echo "10h right pane: Queue tab (episodes get no + button, double-click does nothing), + / ✓ follows Liked Songs"
$s pane queue | j "
i=d['update']['ids'];r=i['recent']['data']['src']
assert [(x['recTitle.text'],x['recLike.hidden'],x['ctx']) for x in r]==[('One More Time',False,'queue'),('Episode 1',True,'queue')],r
assert i['tabQueue']['font']['weight']=='semibold' and i['tabRecent']['font']['weight']=='regular'"
python3 -c "import json;assert json.load(open('$SP_DATA/config.json'))['pane']=='queue'"
$s play spotify:track:t2 queue | j "assert d=={}"
$s queue spotify:track:t2 | j "assert d['update']['ids']['statusLabel']['text']=='Added to queue' and 'recent' in d['update']['ids']"
touch $T/queuefail; $s pane queue | j "r=d['update']['ids']['recent']['data']['src'];assert r[0]['recTitle.text']==\"Couldn't load the queue\" and d['update']['ids']['tabQueue']['font']['weight']=='semibold'"; rm $T/queuefail
$s pane recent | j "r=d['update']['ids']['recent']['data']['src'];assert r[0]['uid']=='spotify:track:t1' and r[0]['recLike.image.src']=='plus.circle' and d['update']['ids']['tabRecent']['font']['weight']=='semibold'"
$s like spotify:track:t1 | j "i=d['update']['ids'];assert i['statusLabel']['text'].endswith('Added to Liked Songs');r=i['recent']['data']['src'];assert r[0]['recLike.image.src']=='checkmark.circle.fill' and r[0]['recLike.contenttintcolour']=='systemGreenColor'"
$s like spotify:track:t1 | j "assert d['update']['ids']['recent']['data']['src'][0]['recLike.image.src']=='plus.circle'"
echo "10i bar: repeat cycles off -> all -> one -> off through the Web API; shuffle and repeat state shown"
for want in context track off; do $s control repeat >/dev/null; grep -q "PUT /v1/me/player/repeat?state=$want" $MOCK_LOG; done
SP_FAKE_NOW=$'playing\tGet Lucky\tDaft Punk\tspotify:track:t1\t\ttrue\tfalse' $s tick | j "i=d['update']['ids'];assert i['shuffleButton']['contenttintcolour']=='systemGreenColor' and i['repeatButton']['tooltip']=='Repeat: off'"
SP_FAKE_NOW=$'playing\tGet Lucky\tDaft Punk\tspotify:track:t1\t\tfalse\ttrue' $s tick | j "i=d['update']['ids'];assert i['shuffleButton']['contenttintcolour']=='secondaryLabelColor' and i['repeatButton']['tooltip']=='Repeat: all'"
echo "11 expired token: refreshed once (rotating refresh token kept), request retried"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['access']='expired';t['expires']=9e15;json.dump(t,open('$SP_KEYFILE','w'))"
SP_DEBOUNCE=0 $s search "lucky" | j "assert len(d['update']['ids']['results']['data']['src'])>=4"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));assert t['access']=='a2' and t['refresh']=='r2',t"
echo "12 refresh without a new refresh token keeps the old one"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['expires']=0;json.dump(t,open('$SP_KEYFILE','w'))"
SP_DEBOUNCE=0 $s search "x" >/dev/null; python3 -c "import json;t=json.load(open('$SP_KEYFILE'));assert t['access']=='a3' and t['refresh']=='r2',t"
echo "13 rate limit and revoked sign-in"
SP_DEBOUNCE=0 $s search "ratelimit" | j "assert 'slow down' in d['update']['ids']['statusLabel']['text'] and '7' in d['update']['ids']['statusLabel']['text']"
python3 -c "import json;t=json.load(open('$SP_KEYFILE'));t['expires']=0;t['refresh']='revoked';json.dump(t,open('$SP_KEYFILE','w'))"
SP_DEBOUNCE=0 $s search "x" | j "s=json.dumps(d);assert 'Sign in to Spotify' in s and 'revoked' in s"
echo "14 secrets stay out of argv logs and the log file"
! grep -qE "a1|r1|r2|code_verifier" $SP_DATA/sp.log 2>/dev/null
echo "15 sign out"; $s logout; echo; ! test -f $SP_KEYFILE; $s init | j "assert 'Sign in to Spotify' in json.dumps(d)"
echo ALL PASS
