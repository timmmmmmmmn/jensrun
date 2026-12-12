#!/bin/bash
# Jens Run op de Steam Deck zetten, als niet-Steam-game met eigen plaatjes in je bibliotheek.
# Gebruik (bureaubladmodus, Konsole):
#   curl -fsSL https://jensrun.timvanbergen.nl/steamdeck.sh | bash
# Weer weghalen:
#   curl -fsSL https://jensrun.timvanbergen.nl/steamdeck.sh | bash -s verwijder
set -euo pipefail

SITE="https://jensrun.timvanbergen.nl"
APPIMAGE_URL="https://github.com/timmmmmmmmn/jensrun/releases/download/steamdeck/JensRun.AppImage"
MAP="$HOME/Applications/JensRun"
APP="$MAP/start.sh"
APPIMAGE="$MAP/JensRun.AppImage"
DESKTOP="$HOME/.local/share/applications/jensrun.desktop"
STEAM="$HOME/.local/share/Steam"
[ -d "$STEAM/userdata" ] || STEAM="$HOME/.steam/steam"
NAAM="Jens Run"

oranje() { printf '\033[1;33m%s\033[0m\n' "$*"; }

steam_dicht() {
  if pgrep -x steam >/dev/null 2>&1; then
    oranje "Steam wordt even afgesloten om Jens Run toe te voegen…"
    steam -shutdown >/dev/null 2>&1 || true
    for _ in $(seq 1 30); do pgrep -x steam >/dev/null 2>&1 || break; sleep 1; done
    STEAM_WAS_OPEN=1
    # ook als er iets misgaat: Steam altijd weer opstarten
    trap steam_open EXIT
  fi
}
steam_open() {
  if [ "${STEAM_WAS_OPEN:-0}" = 1 ]; then
    STEAM_WAS_OPEN=0
    oranje "Steam start weer op…"
    (nohup steam >/dev/null 2>&1 &)
  fi
}

# shortcuts.vdf (binair) aanpassen: Jens Run toevoegen of weghalen, plaatjes in grid/ zetten
vdf() {
  python3 - "$1" "$STEAM" "$APP" "$MAP" "$NAAM" <<'PY'
import sys, os, struct, zlib, glob, shutil
actie, steam, app, map_, naam = sys.argv[1:6]

def lees(b, i=0):
    d = {}
    while True:
        t = b[i]; i += 1
        if t == 8: return d, i
        j = b.index(0, i); k = b[i:j].decode('utf-8', 'replace'); i = j + 1
        if t == 0: d[k], i = lees(b, i)
        elif t == 1: j = b.index(0, i); d[k] = b[i:j].decode('utf-8', 'replace'); i = j + 1
        elif t == 2: d[k] = ('i', struct.unpack_from('<i', b, i)[0]); i += 4
        elif t == 7: d[k] = ('q', struct.unpack_from('<Q', b, i)[0]); i += 8
        else: raise ValueError('onbekend type %d' % t)

def schrijf(d):
    out = b''
    for k, v in d.items():
        kb = k.encode() + b'\0'
        if isinstance(v, dict): out += b'\0' + kb + schrijf(v)
        elif isinstance(v, str): out += b'\1' + kb + v.encode() + b'\0'
        elif v[0] == 'i': out += b'\2' + kb + struct.pack('<i', v[1])
        else: out += b'\7' + kb + struct.pack('<Q', v[1])
    return out + b'\x08'

exe = '"%s"' % app
appid = (zlib.crc32((exe + naam).encode()) & 0xffffffff) | 0x80000000
signed = appid - (1 << 32)
users = [u for u in glob.glob(os.path.join(steam, 'userdata', '*')) if os.path.basename(u).isdigit() and os.path.basename(u) != '0']
if not users: sys.exit('Geen Steam-gebruiker gevonden. Start Steam één keer en log in.')
for u in users:
    cfg = os.path.join(u, 'config'); os.makedirs(cfg, exist_ok=True)
    f = os.path.join(cfg, 'shortcuts.vdf')
    data = {'shortcuts': {}}
    if os.path.exists(f) and os.path.getsize(f) > 0:
        raw = open(f, 'rb').read()
        shutil.copy(f, f + '.voor-jensrun')
        data = lees(raw, 0)[0]
        data.setdefault('shortcuts', {})
    oud = [v for v in data['shortcuts'].values() if isinstance(v, dict) and v.get('AppName', v.get('appname')) == naam]
    lijst = [v for v in data['shortcuts'].values() if isinstance(v, dict) and v not in oud]
    grid = os.path.join(cfg, 'grid')
    # plaatjes van een eerdere installatie weghalen
    for v in oud:
        a = v.get('appid', ('i', 0))[1] & 0xffffffff
        for p in glob.glob(os.path.join(grid, '%d*' % a)): os.remove(p)
    if actie == 'erbij':
        lijst.append({
            'appid': ('i', signed), 'AppName': naam, 'Exe': exe, 'StartDir': '"%s"' % map_,
            'icon': os.path.join(map_, 'icoon.png'), 'ShortcutPath': '', 'LaunchOptions': '',
            'IsHidden': ('i', 0), 'AllowDesktopConfig': ('i', 1), 'AllowOverlay': ('i', 1),
            'OpenVR': ('i', 0), 'Devkit': ('i', 0), 'DevkitGameID': '', 'DevkitOverrideAppID': ('i', 0),
            'LastPlayTime': ('i', 0), 'FlatpakAppID': '', 'tags': {},
        })
        os.makedirs(grid, exist_ok=True)
        for bron, doel in [('hoes.png', '%dp.png'), ('breed.png', '%d.png'), ('held.png', '%d_hero.png'), ('logo.png', '%d_logo.png'), ('icoon.png', '%d_icon.png')]:
            shutil.copy(os.path.join(map_, 'art', bron), os.path.join(grid, doel % appid))
    else:
        for p in glob.glob(os.path.join(grid, '%d*' % appid)): os.remove(p)
    data['shortcuts'] = {str(i): v for i, v in enumerate(lijst)}
    open(f, 'wb').write(b'\0shortcuts\0' + schrijf(data['shortcuts']) + b'\x08')
print('ok')
PY
}

if [ "${1:-}" = "verwijder" ]; then
  steam_dicht
  vdf weg >/dev/null || true
  rm -rf "$MAP" "$DESKTOP"
  steam_open
  oranje "Jens Run is van je Steam Deck gehaald."
  exit 0
fi

oranje "Jens Run downloaden…"
mkdir -p "$MAP/art" "$(dirname "$DESKTOP")"
curl -fL --progress-bar -o "$APPIMAGE.nieuw" "$APPIMAGE_URL"
mv "$APPIMAGE.nieuw" "$APPIMAGE"
chmod +x "$APPIMAGE"
# uitpakken: dan is FUSE niet nodig en start hij sneller
oranje "Uitpakken…"
rm -rf "$MAP/app" "$MAP/squashfs-root"
(cd "$MAP" && "$APPIMAGE" --appimage-extract >/dev/null)
mv "$MAP/squashfs-root" "$MAP/app"
rm -f "$APPIMAGE"
# Steam start dit script; alles wat de app zegt komt in log.txt
cat > "$APP" <<'START'
#!/bin/bash
cd "$(dirname "$0")"
exec ./app/jensrun --no-sandbox "$@" > log.txt 2>&1
START
chmod +x "$APP"
for f in hoes breed held logo icoon; do curl -fsSL -o "$MAP/art/$f.png" "$SITE/steamdeck/$f.png"; done
cp "$MAP/art/icoon.png" "$MAP/icoon.png"

cat > "$DESKTOP" <<DESK
[Desktop Entry]
Type=Application
Name=$NAAM
Comment=Ren door Nijmegen
Exec="$APP"
Icon=$MAP/icoon.png
Categories=Game;
Terminal=false
DESK

steam_dicht
vdf erbij >/dev/null
steam_open

echo
oranje "Klaar! Jens Run staat in je Steam-bibliotheek (bij Niet-Steam)."
echo "Ga terug naar de gamemodus en start hem daar. Besturing: stick/d-pad wisselen, A springen, B glijden,"
echo "X/Y nitraat, Start pauze. In de menu's: d-pad kiest, A drukt, B terug, LB/RB tabbladen."
echo "Start hij niet? Kijk dan in $MAP/log.txt"
