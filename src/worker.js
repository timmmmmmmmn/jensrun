// Jens Run – ranglijst API. Statische bestanden komen uit public/.
const MODES = new Set(['fiets', 'telefoon', 'terror', 'school', 'bazen', 'glijden', 'vuurwerk', 'osso', 'vliegen']);
// minigames met een eigen puntentelling (geen afstand)
const MINI_MODES = new Set(['glijden', 'vuurwerk', 'osso', 'vliegen']);
const EMOJI = ['😂', '🔥', '👑', '💀', '🤡'];
// grove woorden die niet op de muur mogen
const BAD = /kanker|tering|tyfus|hoer|mongool|nigg|neger|homo|flikker|kut|lul|pedo|nazi|hitler|jood|kkk|sieg|heil/i;
const ID_RE = /^[a-f0-9-]{36}$/;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

function isoWeek(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
  return `${y}-W${String(w).padStart(2, '0')}`;
}

// ---------- wachtwoorden en sessies ----------
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
async function hashPassword(password, saltHex) {
  const salt = saltHex ? unhex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return { hash: hex(bits), salt: hex(salt) };
}
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
function sameHash(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function newSession(db, playerId) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare('INSERT INTO sessions (token_hash, player_id, created) VALUES (?, ?, ?)').bind(await sha256(token), playerId, Date.now()).run();
  return token;
}
async function sessionPlayer(db, token) {
  if (!/^[a-f0-9]{64}$/.test(token || '')) return null;
  const s = await db.prepare('SELECT player_id FROM sessions WHERE token_hash = ?').bind(await sha256(token)).first();
  return s?.player_id || null;
}
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;

function cleanName(raw) {
  const name = String(raw || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 16) return null;
  if (!/^[\p{L}\p{N} ._\-!]+$/u.test(name)) return null;
  return name;
}

async function body(req) {
  try { return await req.json(); } catch { return {}; }
}

// ---------- bans en time-outs ----------
// apparaat-id komt mee als header (eigen id per apparaat, verandert niet bij inloggen)
const devOf = (req, url) => req.headers.get('x-jr-dev') || url.searchParams.get('dev') || '';
const ipOf = (req) => req.headers.get('cf-connecting-ip') || '';
// paden waar een geblokkeerde speler niks meer mag
const BLOCK_PATHS = new Set(['/api/register', '/api/score', '/api/weekly', '/api/fame', '/api/wall', '/api/react', '/api/bericht']);
async function activeBlock(db, id, dev, ip) {
  id = ID_RE.test(id || '') ? id : null;
  dev = ID_RE.test(dev || '') ? dev : null;
  ip = ip || null;
  if (!id && !dev && !ip) return null;
  // een ban gaat voor een time-out, en de langste time-out wint
  return db.prepare(`SELECT kind, message, until FROM bans WHERE (until IS NULL OR until > ?1)
    AND ((?2 IS NOT NULL AND player_id = ?2) OR (?3 IS NOT NULL AND device = ?3) OR (?4 IS NOT NULL AND ip = ?4))
    ORDER BY kind = 'ban' DESC, until IS NULL DESC, until DESC LIMIT 1`).bind(Date.now(), id, dev, ip).first();
}
async function markSeen(db, id, dev, ip) {
  if (!ID_RE.test(id || '')) return;
  await db.prepare(`INSERT INTO seen (player_id, device, ip, updated) SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM players WHERE id = ?1)
    ON CONFLICT (player_id) DO UPDATE SET device = COALESCE(?2, device), ip = COALESCE(?3, ip), updated = ?4`)
    .bind(id, ID_RE.test(dev || '') ? dev : null, ip || null, Date.now()).run();
}

// ---------- schooltijd: doordeweeks 9:00-14:30 (Nederlandse tijd) dicht, behalve met een wachtwoord ----------
const SCHOOL_VAN = 9 * 60, SCHOOL_TOT = 14 * 60 + 30;
const SCHOOL_PADEN = new Set(['/api/score', '/api/weekly', '/api/fame']);
function schoolUur(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  const m = Number(p.hour) * 60 + Number(p.minute);
  return p.weekday !== 'Sat' && p.weekday !== 'Sun' && m >= SCHOOL_VAN && m < SCHOOL_TOT;
}
const pasCode = (raw) => String(raw || '').trim().toLowerCase().slice(0, 40);
async function schoolAan(db) {
  const r = await db.prepare("SELECT value FROM config WHERE key = 'schooltijd'").first();
  return r ? JSON.parse(r.value) !== false : true;
}
// alleen op het netwerk van school (eduroam van het Montessori): de beheerder zet de adressen erin.
// een browser kan de wifinaam niet zien, het IP-adres waarmee school naar buiten gaat wel
async function schoolNetten(db) {
  const r = await db.prepare("SELECT value FROM config WHERE key = 'schoolnet'").first();
  return r ? JSON.parse(r.value) : [];
}
function ipBits(ip) {
  if (ip.includes(':')) {
    // IPv6: :: uitklappen tot 8 groepen van 16 bits
    const [a, b = ''] = ip.split('::');
    const kop = a ? a.split(':') : [], staart = b ? b.split(':') : [];
    const groepen = ip.includes('::') ? [...kop, ...Array(8 - kop.length - staart.length).fill('0'), ...staart] : kop;
    if (groepen.length !== 8) return null;
    return groepen.map((g) => parseInt(g || '0', 16).toString(2).padStart(16, '0')).join('');
  }
  const d = ip.split('.').map(Number);
  if (d.length !== 4 || d.some((x) => !(x >= 0 && x <= 255))) return null;
  return d.map((x) => x.toString(2).padStart(8, '0')).join('');
}
function ipInNet(ip, net) {
  const [adres, len] = net.split('/');
  const a = ipBits(ip), b = ipBits(adres);
  if (!a || !b || a.length !== b.length) return false;
  const n = len === undefined ? a.length : Number(len);
  return a.slice(0, n) === b.slice(0, n);
}
// het blok dat we opslaan als de beheerder op 'dit netwerk toevoegen' drukt: IPv6 krijgt per apparaat
// een eigen adres binnen het blok van school, dus dan de eerste 48 bits
function netVan(ip) {
  if (!ip.includes(':')) return ip;
  const bits = ipBits(ip);
  if (!bits) return ip;
  const g = []; for (let i = 0; i < 3; i++) g.push(parseInt(bits.slice(i * 16, i * 16 + 16), 2).toString(16));
  return g.join(':') + '::/48';
}
// 'org:Montessori' = elk adres waarvan de eigenaar (volgens Cloudflare) zo heet, ook IPv6
const netPast = (req, ip, net) => (net.startsWith('org:') ? (req.cf?.asOrganization || '').toLowerCase().includes(net.slice(4).toLowerCase()) : !!ip && ipInNet(ip, net));
async function opSchoolNet(req, db) {
  const ip = ipOf(req);
  return (await schoolNetten(db)).some((n) => netPast(req, ip, n.net));
}
// VPN's, proxies en iCloud Private Relay komen uit datacenters in plaats van van een thuis- of telefoonprovider.
// Onder schooltijd telt dat als school, anders omzeil je het slot met één knop
const VPN_ASN = new Set([
  9009, 60068, 212238, 136787, // M247 en Datacamp (NordVPN, Surfshark, ExpressVPN, PIA, CyberGhost...)
  39351, 51167, 209854, 207137, 62240, 147049, 49981, 197540, 46562, 51852, 43350, 41378, 202425, 49453, 400328, // Mullvad/31173, Contabo, Proton, Clouvider, Packethub e.d.
  16276, 24940, 14061, 63949, 20473, 60781, 28753, 213230, // OVH, Hetzner, DigitalOcean, Linode, Vultr, Leaseweb
  16509, 14618, 8075, 15169, 396982, // Amazon, Microsoft, Google
  13335, 36183, 54113, 21859, // Cloudflare WARP, Akamai/Fastly (Private Relay), Zenlayer
]);
const VPN_NAAM = /vpn|proxy|hosting|datacent|data cent|server|vps|colo|cloud|proton|mullvad|nord|surfshark|express|m247|datacamp|leaseweb|hetzner|ovh|contabo|choopa|vultr|linode|akamai|fastly|zenlayer/i;
function vpnLijkt(req) {
  const asn = Number(req.cf?.asn), org = req.cf?.asOrganization || '';
  return VPN_ASN.has(asn) || VPN_NAAM.test(org);
}
async function pasGeldig(db, raw) {
  const code = pasCode(raw);
  if (!code) return false;
  return !!(await db.prepare('SELECT 1 FROM schoolpas WHERE code = ? AND (until IS NULL OR until > ?)').bind(code, Date.now()).first());
}
// null = mag spelen; anders de reden waarom niet
async function schoolDicht(req, db, url) {
  if (!schoolUur() || !(await schoolAan(db)) || !(vpnLijkt(req) || (await opSchoolNet(req, db)))) return null;
  if (await pasGeldig(db, req.headers.get('x-jr-pas') || url.searchParams.get('pas'))) return null;
  return { error: 'Onder schooltijd is Jens Run dicht.', school: true };
}

function isAdmin(req, env) {
  const key = req.headers.get('x-admin-key') || '';
  return env.ADMIN_KEY && key.length > 0 && key === env.ADMIN_KEY;
}

async function api(req, env, url) {
  const path = url.pathname;
  const db = env.DB;

  if (req.method === 'POST' && BLOCK_PATHS.has(path)) {
    const b = await req.clone().json().catch(() => ({}));
    const blk = await activeBlock(db, b.id, devOf(req, url), ipOf(req));
    if (blk) return json({ error: blk.message, block: blk }, 403);
  }
  if (req.method === 'POST' && SCHOOL_PADEN.has(path)) {
    const dicht = await schoolDicht(req, db, url);
    if (dicht) return json(dicht, 403);
  }

  // bij het opstarten en af en toe: is deze speler (of dit apparaat/IP) geblokkeerd?
  if (path === '/api/status' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '', dev = devOf(req, url), ip = ipOf(req);
    await markSeen(db, id, dev, ip);
    const pas = req.headers.get('x-jr-pas');
    return json({ block: await activeBlock(db, id, dev, ip), school: { aan: await schoolAan(db), net: vpnLijkt(req) || (await opSchoolNet(req, db)), vpn: vpnLijkt(req), pas: pas ? await pasGeldig(db, pas) : null } });
  }
  // wachtwoord intypen op het schooltijd-scherm
  if (path === '/api/schoolpas' && req.method === 'POST') {
    const code = pasCode((await body(req)).code);
    if (!(await pasGeldig(db, code))) return json({ error: 'Dat wachtwoord klopt niet.' }, 403);
    await db.prepare('UPDATE schoolpas SET uses = uses + 1, last_used = ? WHERE code = ?').bind(Date.now(), code).run();
    return json({ ok: true });
  }

  if (path === '/api/me' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!ID_RE.test(id)) return json({ error: 'id' }, 400);
    const p = await db.prepare('SELECT name FROM players WHERE id = ?').bind(id).first();
    return p ? json({ name: p.name }) : json({ error: 'onbekend' }, 404);
  }

  if (path === '/api/register' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '')) return json({ error: 'id' }, 400);
    const existing = await db.prepare('SELECT name FROM players WHERE id = ?').bind(b.id).first();
    if (existing) return json({ name: existing.name });
    const name = cleanName(b.name);
    if (!name) return json({ error: 'Naam moet 2 tot 16 tekens zijn (letters, cijfers, spatie).' }, 400);
    const key = name.toLowerCase();
    const taken = await db.prepare('SELECT 1 FROM players WHERE name_key = ?').bind(key).first();
    if (taken) return json({ error: 'Die naam is al bezet.' }, 409);
    await db.prepare('INSERT INTO players (id, name, name_key, created) VALUES (?, ?, ?, ?)').bind(b.id, name, key, Date.now()).run();
    await markSeen(db, b.id, devOf(req, url), ipOf(req));
    return json({ name });
  }

  if (path === '/api/score' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '') || !MODES.has(b.mode)) return json({ error: 'ongeldig' }, 400);
    const score = Math.floor(Number(b.score)), dist = Math.floor(Number(b.dist)), secs = Number(b.secs), bekers = Math.floor(Number(b.bekers) || 0);
    if (!Number.isFinite(score) || !Number.isFinite(dist) || !Number.isFinite(secs) || score < 0 || dist < 0) return json({ error: 'ongeldig' }, 400);
    // grove plausibiliteitscheck: max snelheid ~40 m/s, score max ~2x afstand + bekers + gesloopte obstakels
    const mult = Math.min(20, Math.max(1, Math.floor(Number(b.mult) || 1)));
    if (MINI_MODES.has(b.mode) ? score > secs * 1500 + 5000 : b.mode === 'bazen' ? score > dist / 4000 + 1 : dist > secs * 42 + 50 || score > (dist * 2.2 + bekers * 20 + secs * 60 + 500) * mult) return json({ error: 'ongeldig' }, 400);
    const p = await db.prepare('SELECT name FROM players WHERE id = ?').bind(b.id).first();
    if (!p) return json({ error: 'onbekend' }, 404);
    if (b.mode !== 'bazen') {
      const reason = /^[a-z]{1,12}$/.test(b.reason || '') ? b.reason : null, street = String(b.street || '').slice(0, 40) || null;
      await db.prepare('INSERT INTO runs (player_id, mode, score, dist, reason, street, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(b.id, b.mode, score, dist, reason, street, Date.now()).run();
      if (Math.random() < 0.02) await db.prepare('DELETE FROM runs WHERE created < ?').bind(Date.now() - 14 * 864e5).run();
    }
    const prev = await db.prepare('SELECT score FROM scores WHERE player_id = ? AND mode = ?').bind(b.id, b.mode).first();
    await db.prepare(`INSERT INTO scores (player_id, mode, score, dist, created) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (player_id, mode) DO UPDATE SET score = ?3, dist = ?4, created = ?5 WHERE ?3 > scores.score`)
      .bind(b.id, b.mode, score, dist, Date.now()).run();
    if (b.mode !== 'bazen') {
      const { results: beaten } = await db.prepare(`SELECT f.player_id FROM friends f JOIN scores s ON s.player_id = f.player_id AND s.mode = ?2
        WHERE f.friend_id = ?1 AND s.score < ?3 AND s.score >= COALESCE(?4, 0)`).bind(b.id, b.mode, score, prev?.score ?? 0).all();
      for (const r of beaten) await notify(r.player_id, `🏃 ${p.name} heeft je record in ${b.mode} verbroken: ${score.toLocaleString('nl-NL')}`);
    }
    const rank = await db.prepare('SELECT COUNT(*) + 1 AS r FROM scores WHERE mode = ? AND score > (SELECT score FROM scores WHERE player_id = ? AND mode = ?)')
      .bind(b.mode, b.id, b.mode).first();
    return json({ ok: true, rank: rank?.r ?? null });
  }

  // nieuws in het hoofdmenu: alleen wat nog niet verlopen is
  if (path === '/api/news' && req.method === 'GET') {
    const { results } = await db.prepare('SELECT id, title, body, until, created, knop, img IS NOT NULL AS has_img FROM news WHERE until > ? ORDER BY created DESC LIMIT 8').bind(Date.now()).all();
    return json({ items: results.map((n) => ({ id: n.id, title: n.title, body: n.body, until: n.until, knop: !!n.knop, img: n.has_img ? `/api/news/img/${n.id}` : null })) });
  }
  // bericht achterlaten voor de beheerder (los, of via de knop onder een nieuwsbericht)
  if (path === '/api/bericht' && req.method === 'POST') {
    const b = await body(req), dev = devOf(req, url), ip = ipOf(req);
    const text = String(b.text || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1000);
    if (text.length < 2) return json({ error: text ? 'Je bericht is te kort.' : 'Je bericht is nog leeg.' }, 400);
    // tegen spammen: hooguit 5 berichten per uur per apparaat of IP
    const uur = Date.now() - 36e5;
    const n = await db.prepare('SELECT COUNT(*) AS n FROM berichten WHERE created > ?1 AND ((?2 IS NOT NULL AND device = ?2) OR (?3 IS NOT NULL AND ip = ?3))')
      .bind(uur, ID_RE.test(dev) ? dev : null, ip || null).first();
    if (n.n >= 5) return json({ error: 'Je hebt al veel berichten gestuurd. Probeer het over een uurtje weer.' }, 429);
    const id = ID_RE.test(b.id || '') ? b.id : null;
    const p = id ? await db.prepare('SELECT name FROM players WHERE id = ?').bind(id).first() : null;
    const news = /^[a-f0-9]{16}$/.test(b.news || '') ? await db.prepare('SELECT id, title FROM news WHERE id = ?').bind(b.news).first() : null;
    await db.prepare('INSERT INTO berichten (id, player_id, name, text, news_id, news_title, device, ip, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(hex(crypto.getRandomValues(new Uint8Array(8))), id, p?.name || null, text, news?.id || null, news?.title || null, ID_RE.test(dev) ? dev : null, ip || null, Date.now()).run();
    return json({ ok: true });
  }
  const newsImg = path.match(/^\/api\/news\/img\/([a-f0-9]{16})$/);
  if (newsImg && req.method === 'GET') {
    const n = await db.prepare('SELECT img, img_type FROM news WHERE id = ?').bind(newsImg[1]).first();
    if (!n?.img) return new Response('niet gevonden', { status: 404 });
    return new Response(new Uint8Array(n.img), { headers: { 'content-type': n.img_type || 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
  }

  // dagelijkse krant: wat gebeurde er tussen from en to (ms)
  if (path === '/api/krant' && req.method === 'GET') {
    const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 2 * 864e5) return json({ error: 'periode' }, 400);
    const agg = await db.prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(dist), 0) AS meters FROM runs WHERE created >= ? AND created < ?').bind(from, to).first();
    if (!agg?.runs) return json({ runs: 0 });
    const q = (sql) => db.prepare(sql).bind(from, to);
    const { results: top } = await q(`SELECT p.name, r.mode, r.score, r.street FROM runs r JOIN players p ON p.id = r.player_id
      WHERE r.created >= ? AND r.created < ? ORDER BY r.score DESC LIMIT 3`).all();
    const lang = await q(`SELECT p.name, r.dist FROM runs r JOIN players p ON p.id = r.player_id WHERE r.created >= ? AND r.created < ? ORDER BY r.dist DESC LIMIT 1`).first();
    const vaak = await q(`SELECT p.name, COUNT(*) AS n FROM runs r JOIN players p ON p.id = r.player_id WHERE r.created >= ? AND r.created < ? GROUP BY r.player_id ORDER BY n DESC LIMIT 1`).first();
    const dood = await q(`SELECT p.name, r.reason, r.street FROM runs r JOIN players p ON p.id = r.player_id WHERE r.created >= ? AND r.created < ? AND r.reason IN ('vlucht','gevloerd','afgrond','gat','afzetting','auto') ORDER BY CASE r.reason WHEN 'vlucht' THEN 0 WHEN 'gevloerd' THEN 1 ELSE 2 END, RANDOM() LIMIT 1`).first();
    return json({ runs: agg.runs, meters: agg.meters, top, lang, vaak, dood });
  }

  if (path === '/api/leaderboard' && req.method === 'GET') {
    const mode = url.searchParams.get('mode');
    if (!MODES.has(mode)) return json({ error: 'modus' }, 400);
    const { results } = await db.prepare(`SELECT p.name, s.score, s.dist, instr(COALESCE(p.profile, ''), '"plustoken"') > 0 AS plus FROM scores s JOIN players p ON p.id = s.player_id
      WHERE s.mode = ? ORDER BY s.score DESC`).bind(mode).all();
    // wie de PLUS token (1 op 500 potjes) ooit gevonden heeft, staat in het profiel als prestatie
    const { results: plus } = await db.prepare(`SELECT name FROM players WHERE instr(COALESCE(profile, ''), '"plustoken"') > 0 ORDER BY name LIMIT 50`).all();
    return json({ rows: results, plus: plus.map((p) => p.name) });
  }

  // ---------- vrienden ----------
  const playerByName = (n) => db.prepare('SELECT id, name FROM players WHERE name_key = ?').bind(String(n || '').toLowerCase().trim()).first();
  const exists = (id) => db.prepare('SELECT name FROM players WHERE id = ?').bind(id).first();
  const notify = (pid, text) => db.prepare('INSERT INTO notifs (player_id, text, created) VALUES (?, ?, ?)').bind(pid, text, Date.now()).run();
  if (path === '/api/friends' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!ID_RE.test(id)) return json({ error: 'id' }, 400);
    const { results } = await db.prepare(`SELECT p.name,
        MAX(CASE WHEN s.mode = 'fiets' THEN s.score END) AS fiets, MAX(CASE WHEN s.mode = 'telefoon' THEN s.score END) AS telefoon,
        MAX(CASE WHEN s.mode = 'terror' THEN s.score END) AS terror, MAX(CASE WHEN s.mode = 'school' THEN s.score END) AS school
      FROM players p LEFT JOIN scores s ON s.player_id = p.id
      WHERE p.id = ?1 OR p.id IN (SELECT friend_id FROM friends WHERE player_id = ?1) GROUP BY p.id`).bind(id).all();
    return json({ rows: results });
  }
  if (path === '/api/friends' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '') || !(await exists(b.id))) return json({ error: 'Kies eerst een naam op de ranglijst.' }, 400);
    const f = await playerByName(b.name);
    if (!f) return json({ error: 'Die naam bestaat niet.' }, 404);
    if (f.id === b.id) return json({ error: 'Dat ben je zelf 😅' }, 400);
    if (b.remove) { await db.prepare('DELETE FROM friends WHERE player_id = ? AND friend_id = ?').bind(b.id, f.id).run(); return json({ ok: true }); }
    const me = await exists(b.id);
    const r = await db.prepare('INSERT OR IGNORE INTO friends (player_id, friend_id, created) VALUES (?, ?, ?)').bind(b.id, f.id, Date.now()).run();
    if (r.meta.changes) await notify(f.id, `👥 ${me.name} heeft je als vriend toegevoegd`);
    return json({ ok: true, name: f.name });
  }

  // ---------- clans ----------
  const clanTotals = `SELECT c.id, c.name, c.code, COUNT(DISTINCT m.player_id) AS members, COALESCE(SUM(s.score), 0) AS total
    FROM clans c JOIN clan_members m ON m.clan_id = c.id LEFT JOIN scores s ON s.player_id = m.player_id AND s.mode IN ('fiets', 'telefoon', 'terror', 'school')`;
  if (path === '/api/clans' && req.method === 'GET') {
    const { results } = await db.prepare(`${clanTotals} GROUP BY c.id ORDER BY total DESC LIMIT 25`).all();
    return json({ rows: results.map(({ code, ...r }) => r) });
  }
  if (path === '/api/clan' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const m = await db.prepare('SELECT clan_id FROM clan_members WHERE player_id = ?').bind(id).first();
    if (!m) return json({ clan: null });
    const clan = await db.prepare(`${clanTotals} WHERE c.id = ? GROUP BY c.id`).bind(m.clan_id).first();
    const { results } = await db.prepare(`SELECT p.name, COALESCE(SUM(s.score), 0) AS total FROM clan_members m JOIN players p ON p.id = m.player_id
      LEFT JOIN scores s ON s.player_id = m.player_id AND s.mode IN ('fiets', 'telefoon', 'terror', 'school') WHERE m.clan_id = ? GROUP BY p.id ORDER BY total DESC`).bind(m.clan_id).all();
    return json({ clan, members: results });
  }
  if (path === '/api/clan' && req.method === 'POST') {
    const b = await body(req);
    const me = ID_RE.test(b.id || '') ? await exists(b.id) : null;
    if (!me) return json({ error: 'Kies eerst een naam op de ranglijst.' }, 400);
    if (b.leave) { await db.prepare('DELETE FROM clan_members WHERE player_id = ?').bind(b.id).run(); return json({ ok: true }); }
    if (await db.prepare('SELECT 1 FROM clan_members WHERE player_id = ?').bind(b.id).first()) return json({ error: 'Je zit al in een clan. Verlaat die eerst.' }, 400);
    let clanId;
    if (b.create) {
      const name = cleanName(b.create);
      if (!name) return json({ error: 'Clannaam: 2 tot 16 tekens.' }, 400);
      if (await db.prepare('SELECT 1 FROM clans WHERE name_key = ?').bind(name.toLowerCase()).first()) return json({ error: 'Die clannaam bestaat al.' }, 409);
      clanId = crypto.randomUUID();
      const code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (v) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[v % 32]).join('');
      await db.prepare('INSERT INTO clans (id, name, name_key, code, owner_id, created) VALUES (?, ?, ?, ?, ?, ?)').bind(clanId, name, name.toLowerCase(), code, b.id, Date.now()).run();
    } else {
      const c = await db.prepare('SELECT id FROM clans WHERE code = ?').bind(String(b.code || '').toUpperCase().trim()).first();
      if (!c) return json({ error: 'Die clancode klopt niet.' }, 404);
      clanId = c.id;
      const { results } = await db.prepare('SELECT player_id FROM clan_members WHERE clan_id = ?').bind(clanId).all();
      for (const r of results) await notify(r.player_id, `🛡️ ${me.name} zit nu in je clan`);
    }
    await db.prepare('INSERT INTO clan_members (player_id, clan_id, joined) VALUES (?, ?, ?)').bind(b.id, clanId, Date.now()).run();
    return json({ ok: true });
  }

  // ---------- meldingen ----------
  if (path === '/api/notifs' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!ID_RE.test(id)) return json({ error: 'id' }, 400);
    const after = parseInt(url.searchParams.get('after'), 10) || 0;
    const { results } = await db.prepare('SELECT id, text, created, seen FROM notifs WHERE player_id = ? AND id > ? ORDER BY id DESC LIMIT 30').bind(id, after).all();
    if (url.searchParams.get('seen')) await db.prepare('UPDATE notifs SET seen = 1 WHERE player_id = ?').bind(id).run();
    return json({ rows: results });
  }

  // ---------- live samen rennen ----------
  // multiplayer met één knop: de eerste openbare kamer waar iemand wacht, anders een lege
  // (?mode=jacht: Shane jaagt, kamers voor precies twee spelers)
  if (path === '/api/live-quick' && req.method === 'GET') {
    const dicht = await schoolDicht(req, db, url);
    if (dicht) return json(dicht, 403);
    const jacht = new URL(req.url).searchParams.get('mode') === 'jacht';
    const prefix = jacht ? 'JP0' : 'QP0', max = jacht ? 2 : 4;
    let leeg = null;
    for (let i = 0; i < 10; i++) {
      const code = `${prefix}${i}`;
      const info = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(`https://kamer/info`).then((r) => r.json());
      if (info.started || info.n >= max) continue;
      if (info.n > 0) return json({ code });
      leeg ||= code;
    }
    return json({ code: leeg || `${prefix}${Math.floor(Math.random() * 10)}` });
  }

  if (path.startsWith('/api/live/')) {
    const code = path.slice(10).toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) return json({ error: 'code' }, 400);
    if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'websocket' }, 426);
    if (await activeBlock(db, url.searchParams.get('id'), devOf(req, url), ipOf(req))) return json({ error: 'geblokkeerd' }, 403);
    if (await schoolDicht(req, db, url)) return json({ error: 'schooltijd' }, 403);
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
  }

  // ---------- accounts en synchroniseren ----------
  if (path === '/api/account/register' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '')) return json({ error: 'ongeldig' }, 400);
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ error: 'Vul een geldig e-mailadres in.' }, 400);
    if (String(b.password || '').length < 8) return json({ error: 'Wachtwoord moet minstens 8 tekens zijn.' }, 400);
    if (await db.prepare('SELECT 1 FROM accounts WHERE email = ?').bind(email).first()) return json({ error: 'Er is al een account met dit e-mailadres.' }, 409);
    let p = await db.prepare('SELECT name FROM players WHERE id = ?').bind(b.id).first();
    if (p) {
      if (await db.prepare('SELECT 1 FROM accounts WHERE player_id = ?').bind(b.id).first()) return json({ error: 'Deze speler heeft al een account. Log in.' }, 409);
    } else {
      const name = cleanName(b.name);
      if (!name) return json({ error: 'Gebruikersnaam moet 2 tot 16 tekens zijn (letters, cijfers, spatie).' }, 400);
      if (await db.prepare('SELECT 1 FROM players WHERE name_key = ?').bind(name.toLowerCase()).first()) return json({ error: 'Die gebruikersnaam is al bezet.' }, 409);
      await db.prepare('INSERT INTO players (id, name, name_key, created) VALUES (?, ?, ?, ?)').bind(b.id, name, name.toLowerCase(), Date.now()).run();
      p = { name };
    }
    const { hash, salt } = await hashPassword(String(b.password));
    await db.prepare('INSERT INTO accounts (player_id, email, pass_hash, salt, created) VALUES (?, ?, ?, ?, ?)').bind(b.id, email, hash, salt, Date.now()).run();
    return json({ ok: true, token: await newSession(db, b.id), playerId: b.id, name: p.name, email });
  }
  if (path === '/api/account/login' && req.method === 'POST') {
    const b = await body(req);
    const login = String(b.login || '').trim().toLowerCase();
    const failKey = await sha256('login:' + login);
    const f = await db.prepare('SELECT n, until FROM login_fails WHERE key = ?').bind(failKey).first();
    if (f && f.n >= 5 && f.until > Date.now()) return json({ error: 'Te vaak geprobeerd. Wacht een paar minuten.' }, 429);
    const a = await db.prepare(`SELECT a.player_id, a.email, a.pass_hash, a.salt, p.name FROM accounts a JOIN players p ON p.id = a.player_id
      WHERE a.email = ?1 OR p.name_key = ?1`).bind(login).first();
    const ok = a && sameHash((await hashPassword(String(b.password || ''), a.salt)).hash, a.pass_hash);
    if (!ok) {
      await db.prepare(`INSERT INTO login_fails (key, n, until) VALUES (?1, 1, ?2) ON CONFLICT (key) DO UPDATE SET n = CASE WHEN until < ?3 THEN 1 ELSE n + 1 END, until = ?2`)
        .bind(failKey, Date.now() + 5 * 60000, Date.now()).run();
      return json({ error: 'Gebruikersnaam/e-mail of wachtwoord klopt niet.' }, 401);
    }
    await db.prepare('DELETE FROM login_fails WHERE key = ?').bind(failKey).run();
    const s = await db.prepare('SELECT data, updated FROM saves WHERE player_id = ?').bind(a.player_id).first();
    return json({ ok: true, token: await newSession(db, a.player_id), playerId: a.player_id, name: a.name, email: a.email,
      save: s ? JSON.parse(s.data) : null, updated: s?.updated || 0 });
  }
  if (path === '/api/account/sync' && req.method === 'POST') {
    const b = await body(req);
    const pid = await sessionPlayer(db, b.token);
    if (!pid) return json({ error: 'Niet ingelogd.' }, 401);
    if (b.save && typeof b.save === 'object') {
      const data = JSON.stringify(b.save);
      if (data.length > 300000) return json({ error: 'Te groot.' }, 413);
      await db.prepare(`INSERT INTO saves (player_id, data, updated) VALUES (?1, ?2, ?3)
        ON CONFLICT (player_id) DO UPDATE SET data = ?2, updated = ?3`).bind(pid, data, Date.now()).run();
      return json({ ok: true, updated: Date.now() });
    }
    const s = await db.prepare('SELECT data, updated FROM saves WHERE player_id = ?').bind(pid).first();
    const a = await db.prepare('SELECT a.email, p.name FROM accounts a JOIN players p ON p.id = a.player_id WHERE a.player_id = ?').bind(pid).first();
    return json({ ok: true, save: s ? JSON.parse(s.data) : null, updated: s?.updated || 0, name: a?.name, email: a?.email });
  }
  if (path === '/api/account/logout' && req.method === 'POST') {
    const b = await body(req);
    if (/^[a-f0-9]{64}$/.test(b.token || '')) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(b.token)).run();
    return json({ ok: true });
  }
  if (path === '/api/account/password' && req.method === 'POST') {
    const b = await body(req);
    const pid = await sessionPlayer(db, b.token);
    if (!pid) return json({ error: 'Niet ingelogd.' }, 401);
    const a = await db.prepare('SELECT pass_hash, salt FROM accounts WHERE player_id = ?').bind(pid).first();
    if (!a || !sameHash((await hashPassword(String(b.old || ''), a.salt)).hash, a.pass_hash)) return json({ error: 'Je huidige wachtwoord klopt niet.' }, 401);
    if (String(b.password || '').length < 8) return json({ error: 'Nieuw wachtwoord moet minstens 8 tekens zijn.' }, 400);
    const { hash, salt } = await hashPassword(String(b.password));
    await db.prepare('UPDATE accounts SET pass_hash = ?, salt = ? WHERE player_id = ?').bind(hash, salt, pid).run();
    return json({ ok: true });
  }

  // ---------- instellingen van de beheerder: wedstrijddagen en de muur ----------
  if (path === '/api/config' && req.method === 'GET') {
    const rows = (await db.prepare('SELECT key, value FROM config').all()).results;
    const cfg = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    return json({ wedstrijden: cfg.wedstrijden || [], wall: cfg.wall || null });
  }
  if (path === '/api/wall' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '')) return json({ error: 'ongeldig' }, 400);
    const text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (text.length < 2) return json({ error: 'Te kort.' }, 400);
    if (BAD.test(text.replace(/[^a-z]/gi, ''))) return json({ error: 'Dat mag niet op de muur.' }, 400);
    const p = await db.prepare('SELECT name FROM players WHERE id = ?').bind(b.id).first();
    if (!p) return json({ error: 'onbekend' }, 404);
    let top = false;
    for (const m of ['fiets', 'telefoon', 'terror', 'school']) {
      const t = await db.prepare('SELECT player_id FROM scores WHERE mode = ? ORDER BY score DESC LIMIT 1').bind(m).first();
      if (t?.player_id === b.id) top = true;
    }
    if (!top) return json({ error: 'Alleen wie #1 staat mag op de muur.' }, 403);
    await db.prepare("INSERT INTO config (key, value) VALUES ('wall', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
      .bind(JSON.stringify({ name: p.name, text, at: Date.now() })).run();
    return json({ ok: true });
  }
  if (path === '/api/react' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '') || !EMOJI.includes(b.emoji)) return json({ error: 'ongeldig' }, 400);
    const me = await db.prepare('SELECT 1 FROM players WHERE id = ?').bind(b.id).first();
    const t = await db.prepare('SELECT id FROM players WHERE name_key = ?').bind(String(b.target || '').toLowerCase()).first();
    if (!me || !t || t.id === b.id) return json({ error: 'ongeldig' }, 400);
    await db.prepare(`INSERT INTO reactions (target_id, from_id, emoji, created) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (target_id, from_id) DO UPDATE SET emoji = ?3, created = ?4`).bind(t.id, b.id, b.emoji, Date.now()).run();
    const mn = await db.prepare('SELECT name FROM players WHERE id = ?').bind(b.id).first();
    await db.prepare('INSERT INTO notifs (player_id, text, created) VALUES (?, ?, ?)').bind(t.id, `${b.emoji} ${mn.name} reageerde op je profiel`, Date.now()).run();
    return json({ ok: true });
  }

  // ---------- weekuitdaging ----------
  if (path === '/api/weekly' && req.method === 'GET') {
    const { results } = await db.prepare(`SELECT p.name, w.score FROM weekly w JOIN players p ON p.id = w.player_id
      WHERE w.week = ? ORDER BY w.score DESC`).bind(isoWeek()).all();
    return json({ week: isoWeek(), rows: results });
  }
  if (path === '/api/weekly' && req.method === 'POST') {
    const b = await body(req);
    const week = isoWeek();
    if (!ID_RE.test(b.id || '') || b.week !== week) return json({ error: 'ongeldig' }, 400);
    const score = Math.floor(Number(b.score)), dist = Math.floor(Number(b.dist)), secs = Number(b.secs), bekers = Math.floor(Number(b.bekers) || 0);
    if (![score, dist, secs].every(Number.isFinite) || score < 0 || dist > secs * 42 + 50 || score > dist * 4.5 + bekers * 40 + secs * 80 + 500) return json({ error: 'ongeldig' }, 400);
    const p = await db.prepare('SELECT 1 FROM players WHERE id = ?').bind(b.id).first();
    if (!p) return json({ error: 'onbekend' }, 404);
    await db.prepare(`INSERT INTO weekly (week, player_id, score, created) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (week, player_id) DO UPDATE SET score = ?3, created = ?4 WHERE ?3 > weekly.score`).bind(week, b.id, score, Date.now()).run();
    const r = await db.prepare('SELECT COUNT(*) + 1 AS r FROM weekly WHERE week = ?1 AND score > (SELECT score FROM weekly WHERE week = ?1 AND player_id = ?2)').bind(week, b.id).first();
    return json({ ok: true, rank: r?.r ?? null });
  }

  // ---------- profielen ----------
  if (path === '/api/profile' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '') || typeof b.profile !== 'object') return json({ error: 'ongeldig' }, 400);
    const pr = b.profile, eq = pr.outfit || {};
    const clean = {
      outfit: Object.fromEntries(['shirt', 'head', 'bril', 'shout', 'rug', 'hand', 'maatje'].map((k) => [k, String(eq[k] || '').slice(0, 20).replace(/[^a-z0-9-]/g, '')])),
      stars: Math.min(24, Math.max(0, Math.floor(pr.stars) || 0)), starsNl: Math.min(30, Math.max(0, Math.floor(pr.starsNl) || 0)),
      mult: Math.min(20, Math.max(1, Math.floor(pr.mult) || 1)),
      ach: (Array.isArray(pr.ach) ? pr.ach : []).filter((a) => /^[a-z0-9-]{1,20}$/.test(a)).slice(0, 40),
    };
    await db.prepare('UPDATE players SET profile = ? WHERE id = ?').bind(JSON.stringify(clean), b.id).run();
    return json({ ok: true });
  }
  if (path === '/api/profile' && req.method === 'GET') {
    const name = String(url.searchParams.get('name') || '').toLowerCase();
    const p = await db.prepare('SELECT id, name, created, profile FROM players WHERE name_key = ?').bind(name).first();
    if (!p) return json({ error: 'onbekend' }, 404);
    const { results } = await db.prepare(`SELECT s.mode, s.score, (SELECT COUNT(*) + 1 FROM scores t WHERE t.mode = s.mode AND t.score > s.score) AS rank
      FROM scores s WHERE s.player_id = ?`).bind(p.id).all();
    const fame = await db.prepare('SELECT 1 FROM fame WHERE player_id = ?').bind(p.id).first();
    const fameNl = await db.prepare('SELECT 1 FROM fame_nl WHERE player_id = ?').bind(p.id).first();
    let profile = null;
    try { profile = p.profile ? JSON.parse(p.profile) : null; } catch { /* leeg */ }
    const re = (await db.prepare('SELECT emoji, COUNT(*) AS n FROM reactions WHERE target_id = ? GROUP BY emoji').bind(p.id).all()).results;
    const mine = ID_RE.test(url.searchParams.get('me') || '') ? await db.prepare('SELECT emoji FROM reactions WHERE target_id = ? AND from_id = ?').bind(p.id, url.searchParams.get('me')).first() : null;
    return json({ name: p.name, created: p.created, profile, scores: results, fame: !!fame, fameNl: !!fameNl,
      reactions: Object.fromEntries(re.map((r) => [r.emoji, r.n])), myReaction: mine?.emoji || null });
  }

  // ---------- wall of fame: wie de Koning van Hatert versloeg ----------
  const fameTable = url.searchParams.get('c') === 'nl' ? 'fame_nl' : 'fame';
  if (path === '/api/fame' && req.method === 'GET') {
    const { results } = await db.prepare(`SELECT name, score, created FROM ${fameTable} ORDER BY created ASC LIMIT 200`).all();
    return json({ rows: results });
  }
  if (path === '/api/fame' && req.method === 'POST') {
    const b = await body(req);
    if (!ID_RE.test(b.id || '')) return json({ error: 'ongeldig' }, 400);
    const name = cleanName(b.name);
    if (!name) return json({ error: 'Naam moet 2 tot 16 tekens zijn (letters, cijfers, spatie).' }, 400);
    const score = Math.floor(Number(b.score)), secs = Math.floor(Number(b.secs));
    // het eindbaaslevel duurt minstens een minuut en levert flink wat punten op
    const mult = Math.min(20, Math.max(1, Math.floor(Number(b.mult) || 1)));
    if (!Number.isFinite(score) || !Number.isFinite(secs) || secs < 45 || score < 3000 || score > secs * 400 * mult) return json({ error: 'Dat klopt niet helemaal…' }, 400);
    await db.prepare(`INSERT INTO ${fameTable} (player_id, name, score, secs, created) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (player_id) DO UPDATE SET name = ?2, score = MAX(score, ?3)`).bind(b.id, name, score, secs, Date.now()).run();
    return json({ name });
  }

  // ---------- beheer ----------
  if (path.startsWith('/api/admin/')) {
    if (!isAdmin(req, env)) return json({ error: 'geen toegang' }, 401);
    if (path === '/api/admin/news' && req.method === 'GET') {
      const { results } = await db.prepare('SELECT id, title, body, until, created, knop, img IS NOT NULL AS has_img FROM news ORDER BY created DESC LIMIT 50').all();
      return json({ rows: results });
    }
    if (path === '/api/admin/news' && req.method === 'POST') {
      const b = await body(req);
      const title = String(b.title || '').trim().slice(0, 80), text = String(b.body || '').trim().slice(0, 2000), hours = Number(b.hours);
      if (!title) return json({ error: 'Vul een titel in.' }, 400);
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 366) return json({ error: 'Kies hoe lang het nieuws blijft staan.' }, 400);
      let img = null, type = null;
      if (b.image) {
        const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image));
        if (!m) return json({ error: 'Dat plaatje snap ik niet.' }, 400);
        if (m[2].length > 1400000) return json({ error: 'Plaatje is te groot.' }, 400);
        img = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)); type = m[1];
      }
      const id = hex(crypto.getRandomValues(new Uint8Array(8))), now = Date.now();
      await db.prepare('INSERT INTO news (id, title, body, img, img_type, until, created, knop) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, title, text, img ? img.buffer : null, type, now + hours * 36e5, now, b.knop ? 1 : 0).run();
      return json({ ok: true, id });
    }
    if (path === '/api/admin/news/delete' && req.method === 'POST') {
      const b = await body(req);
      await db.prepare('DELETE FROM news WHERE id = ?').bind(String(b.id || '')).run();
      return json({ ok: true });
    }
    // berichtknop achteraf aan- of uitzetten
    if (path === '/api/admin/news/knop' && req.method === 'POST') {
      const b = await body(req);
      await db.prepare('UPDATE news SET knop = ? WHERE id = ?').bind(b.knop ? 1 : 0, String(b.id || '')).run();
      return json({ ok: true });
    }
    if (path === '/api/admin/berichten' && req.method === 'GET') {
      const { results } = await db.prepare('SELECT id, player_id, name, text, news_title, ip, gelezen, created FROM berichten ORDER BY created DESC LIMIT 200').all();
      return json({ rows: results });
    }
    if (path === '/api/admin/berichten' && req.method === 'POST') {
      const b = await body(req);
      if (b.alles) await db.prepare('UPDATE berichten SET gelezen = 1').run();
      else if (b.verwijder) await db.prepare('DELETE FROM berichten WHERE id = ?').bind(String(b.id || '')).run();
      else await db.prepare('UPDATE berichten SET gelezen = ? WHERE id = ?').bind(b.gelezen ? 1 : 0, String(b.id || '')).run();
      return json({ ok: true });
    }
    if (path === '/api/admin/players' && req.method === 'GET') {
      const { results } = await db.prepare(`SELECT p.id, p.name, p.created, (SELECT email FROM accounts a WHERE a.player_id = p.id) AS email,
        (SELECT ip FROM seen WHERE seen.player_id = p.id) AS ip, (SELECT device FROM seen WHERE seen.player_id = p.id) AS device,
        MAX(CASE WHEN s.mode = 'fiets' THEN s.score END) AS fiets,
        MAX(CASE WHEN s.mode = 'telefoon' THEN s.score END) AS telefoon,
        MAX(CASE WHEN s.mode = 'terror' THEN s.score END) AS terror,
        MAX(CASE WHEN s.mode = 'school' THEN s.score END) AS school
        FROM players p LEFT JOIN scores s ON s.player_id = p.id GROUP BY p.id ORDER BY p.created DESC`).all();
      return json({ rows: results });
    }
    if (path === '/api/admin/config' && req.method === 'GET') {
      const rows = (await db.prepare('SELECT key, value FROM config').all()).results;
      return json(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)])));
    }
    if (path === '/api/admin/config' && req.method === 'POST') {
      const b = await body(req);
      if (Array.isArray(b.wedstrijden)) {
        const d = b.wedstrijden.map(String).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).slice(0, 200);
        await db.prepare("INSERT INTO config (key, value) VALUES ('wedstrijden', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(d)).run();
      }
      if (b.clearWall) await db.prepare("DELETE FROM config WHERE key = 'wall'").run();
      return json({ ok: true });
    }
    if (path === '/api/admin/password' && req.method === 'POST') {
      const b = await body(req);
      if (!ID_RE.test(b.id || '') || String(b.password || '').length < 8) return json({ error: 'ongeldig' }, 400);
      const { hash, salt } = await hashPassword(String(b.password));
      const r = await db.prepare('UPDATE accounts SET pass_hash = ?, salt = ? WHERE player_id = ?').bind(hash, salt, b.id).run();
      await db.prepare('DELETE FROM sessions WHERE player_id = ?').bind(b.id).run();
      return json({ ok: !!r.meta.changes });
    }
    if (path === '/api/admin/rename' && req.method === 'POST') {
      const b = await body(req);
      if (!ID_RE.test(b.id || '')) return json({ error: 'id' }, 400);
      const name = cleanName(b.name);
      if (!name) return json({ error: 'Naam moet 2 tot 16 tekens zijn (letters, cijfers, spatie).' }, 400);
      const key = name.toLowerCase();
      const taken = await db.prepare('SELECT 1 FROM players WHERE name_key = ? AND id != ?').bind(key, b.id).first();
      if (taken) return json({ error: 'Die naam is al bezet.' }, 409);
      // ook op de Wall of Fame meteen de nieuwe naam
      const r = await db.batch([
        db.prepare('UPDATE players SET name = ?, name_key = ? WHERE id = ?').bind(name, key, b.id),
        db.prepare('UPDATE fame SET name = ? WHERE player_id = ?').bind(name, b.id),
        db.prepare('UPDATE fame_nl SET name = ? WHERE player_id = ?').bind(name, b.id),
      ]);
      return r[0].meta.changes ? json({ name }) : json({ error: 'onbekend' }, 404);
    }
    if (path === '/api/admin/fame' && req.method === 'GET') {
      const { results } = await db.prepare(`SELECT player_id AS id, name, score, created, 'nijmegen' AS c FROM fame UNION ALL SELECT player_id, name, score, created, 'nl' FROM fame_nl ORDER BY created ASC`).all();
      return json({ rows: results });
    }
    if (path === '/api/admin/fame/delete' && req.method === 'POST') {
      const b = await body(req);
      if (!ID_RE.test(b.id || '')) return json({ error: 'id' }, 400);
      await db.prepare(`DELETE FROM ${b.c === 'nl' ? 'fame_nl' : 'fame'} WHERE player_id = ?`).bind(b.id).run();
      return json({ ok: true });
    }
    if (path === '/api/admin/schoolpas' && req.method === 'GET') {
      const { results } = await db.prepare('SELECT * FROM schoolpas ORDER BY created DESC').all();
      const ip = ipOf(req);
      return json({ rows: results, aan: await schoolAan(db), nu: schoolUur(), now: Date.now(), netten: await schoolNetten(db),
        hier: { ip, net: ip ? netVan(ip) : '', org: req.cf?.asOrganization || '', school: await opSchoolNet(req, db) } });
    }
    if (path === '/api/admin/schoolpas' && req.method === 'POST') {
      const b = await body(req);
      if (b.net !== undefined || b.netWeg !== undefined) {
        let netten = await schoolNetten(db);
        if (b.netWeg !== undefined) netten = netten.filter((n) => n.net !== b.netWeg);
        else {
          const ip = ipOf(req);
          const net = String(b.net === 'hier' ? (ip ? netVan(ip) : '') : b.net).trim();
          const [adres, len] = net.split('/'), bits = ipBits(adres || '');
          if (net.startsWith('org:') ? net.length < 8 : !bits || (len !== undefined && !(Number(len) >= 8 && Number(len) <= bits.length))) return json({ error: 'Dat is geen geldig IP-adres, blok of org:naam (bijv. 145.100.1.2, 2001:610:1::/48 of org:Montessori).' }, 400);
          if (!netten.some((n) => n.net === net)) netten.push({ net, label: String(b.label || (b.net === 'hier' ? req.cf?.asOrganization : '') || '').slice(0, 60), added: Date.now() });
        }
        await db.prepare("INSERT INTO config (key, value) VALUES ('schoolnet', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(netten.slice(0, 50))).run();
        return json({ ok: true });
      }
      if (typeof b.aan === 'boolean') {
        await db.prepare("INSERT INTO config (key, value) VALUES ('schooltijd', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(b.aan)).run();
        return json({ ok: true });
      }
      const code = pasCode(b.code);
      if (code.length < 4) return json({ error: 'Het wachtwoord moet minstens 4 tekens zijn.' }, 400);
      const dagen = Number(b.dagen);
      const until = Number.isFinite(dagen) && dagen > 0 ? Date.now() + Math.min(dagen, 3660) * 864e5 : null;
      const r = await db.prepare('INSERT INTO schoolpas (code, label, until, created) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO NOTHING')
        .bind(code, String(b.label || '').trim().slice(0, 60) || null, until, Date.now()).run();
      return r.meta.changes ? json({ ok: true, code }) : json({ error: 'Dat wachtwoord bestaat al.' }, 409);
    }
    if (path === '/api/admin/schoolpas/delete' && req.method === 'POST') {
      await db.prepare('DELETE FROM schoolpas WHERE code = ?').bind(pasCode((await body(req)).code)).run();
      return json({ ok: true });
    }
    if (path === '/api/admin/bans' && req.method === 'GET') {
      // actieve bans en time-outs, plus wat de afgelopen week verlopen is
      const { results } = await db.prepare('SELECT * FROM bans WHERE until IS NULL OR until > ? ORDER BY created DESC LIMIT 200').bind(Date.now() - 7 * 864e5).all();
      return json({ rows: results, now: Date.now() });
    }
    if (path === '/api/admin/ban' && req.method === 'POST') {
      const b = await body(req);
      if (!ID_RE.test(b.id || '')) return json({ error: 'id' }, 400);
      const p = await db.prepare('SELECT p.name, s.device, s.ip FROM players p LEFT JOIN seen s ON s.player_id = p.id WHERE p.id = ?').bind(b.id).first();
      if (!p) return json({ error: 'onbekend' }, 404);
      const kind = b.kind === 'timeout' ? 'timeout' : 'ban';
      let until = null;
      if (kind === 'timeout') {
        const minutes = Number(b.minutes);
        if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 366 * 24 * 60) return json({ error: 'Kies hoe lang de time-out duurt.' }, 400);
        until = Date.now() + minutes * 60000;
      }
      const message = String(b.message || '').trim().slice(0, 300) || (kind === 'ban' ? 'Je bent verbannen uit Jens Run.' : 'Je hebt een time-out.');
      const device = b.device ? p.device : null, ip = b.ip ? p.ip : null;
      await db.prepare('INSERT INTO bans (id, kind, player_id, name, device, ip, message, until, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(hex(crypto.getRandomValues(new Uint8Array(8))), kind, b.id, p.name, device, ip, message, until, Date.now()).run();
      return json({ ok: true, device: !!device, ip: !!ip });
    }
    if (path === '/api/admin/unban' && req.method === 'POST') {
      const b = await body(req);
      await db.prepare('DELETE FROM bans WHERE id = ?').bind(String(b.id || '')).run();
      return json({ ok: true });
    }
    if (path === '/api/admin/delete' && req.method === 'POST') {
      const b = await body(req);
      if (!ID_RE.test(b.id || '')) return json({ error: 'id' }, 400);
      await db.batch([
        db.prepare('DELETE FROM scores WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM weekly WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM reactions WHERE target_id = ?1 OR from_id = ?1').bind(b.id),
        db.prepare('DELETE FROM friends WHERE player_id = ?1 OR friend_id = ?1').bind(b.id),
        db.prepare('DELETE FROM clan_members WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM notifs WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM accounts WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM sessions WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM saves WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM seen WHERE player_id = ?').bind(b.id),
        db.prepare('DELETE FROM players WHERE id = ?').bind(b.id),
      ]);
      return json({ ok: true });
    }
  }
  return json({ error: 'niet gevonden' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // uitdaging-links: de gewone pagina, maar met een eigen voorbeeld in WhatsApp e.d.
    if (url.pathname === '/daag') {
      const page = await env.ASSETS.fetch(new Request(new URL('/', url)));
      const n = (url.searchParams.get('n') || 'Iemand').slice(0, 20), s = parseInt(url.searchParams.get('s'), 10) || 0;
      const labels = { fiets: 'Fiets', telefoon: 'Telefoon', terror: 'Terror', school: 'School' };
      const m = labels[url.searchParams.get('m')] || 'Jens Run';
      const title = `${n} daagt je uit in Jens Run`, desc = `Haal meer dan ${s.toLocaleString('nl-NL')} punten in ${m}. Durf je?`;
      const set = (attr) => ({ element(el) { el.setAttribute('content', attr); } });
      return new HTMLRewriter()
        .on('meta[property="og:title"]', set(title))
        .on('meta[property="og:description"]', set(desc))
        .on('title', { element(el) { el.setInnerContent(title); } })
        .transform(new Response(page.body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }));
    }
    // opstartlog van de Windows 10 Mobile-versie (wp/boot.js): alleen naar de worker-log (wrangler tail), niets opgeslagen
    if (url.pathname === '/api/wplog' && req.method === 'POST') {
      const tekst = (await req.text()).slice(0, 8000);
      console.log('wplog', tekst);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.startsWith('/api/')) {
      try { return await api(req, env, url); }
      catch (e) { return json({ error: 'serverfout' }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
};

// =====================================================================
//  Live samen rennen: één kamer per code, berichten worden doorgestuurd
// =====================================================================
// iedereen in de race krijgt hetzelfde getal, en dus dezelfde kaart
const newSeed = () => 1 + Math.floor(Math.random() * 2147483646);
export class Room {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/info') {
      const n = this.players().length;
      const started = n > 0 && Date.now() - ((await this.state.storage.get('startedAt')) || 0) < 6 * 60000;
      return Response.json({ n, started });
    }
    const jachtKamer = /\/JP0\d$/.test(url.pathname);
    if (this.state.getWebSockets().length >= (jachtKamer ? 2 : 4)) return new Response('vol', { status: 409 });
    if (jachtKamer) await this.state.storage.put('pub', 'jacht'); // Shane jaagt: start zodra er twee zijn
    else if (/\/QP0\d$/.test(url.pathname)) await this.state.storage.put('pub', true); // openbare kamer: start vanzelf
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  players() {
    return this.state.getWebSockets().map((ws) => ws.deserializeAttachment()).filter((a) => a?.name);
  }
  send(data, except) {
    const msg = JSON.stringify(data);
    for (const ws of this.state.getWebSockets()) if (ws !== except) try { ws.send(msg); } catch { /* weg */ }
  }
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'hello') {
      const name = String(m.name || 'Speler').slice(0, 16), pid = String(m.pid || '').slice(0, 40);
      const host = this.players().length === 0;
      ws.serializeAttachment({ name, pid, host });
      const list = this.players();
      this.send({ t: 'players', list });
      // openbaar: vanaf twee spelers loopt de klok, vol = meteen
      const pub = await this.state.storage.get('pub');
      if (list.length >= 2 && pub) {
        const lopend = await this.state.storage.getAlarm();
        // Shane jaagt: de leider kiest wie Shane is; doet hij niks, dan kiest het lot na 12 seconden
        const at = pub === 'jacht' ? (lopend || Date.now() + 12000) : list.length >= 4 ? Date.now() + 1500 : (lopend || Date.now() + 10000);
        if (!lopend || at < lopend) await this.state.storage.setAlarm(at);
        this.send({ t: 'soon', at });
      }
      return;
    }
    const me = ws.deserializeAttachment();
    if (!me) return;
    if (m.t === 'start' && me.host) {
      await this.state.storage.put('startedAt', Date.now());
      await this.state.storage.deleteAlarm();
      // Shane jaagt: de host kiest wie Shane is
      const shane = m.mode === 'jacht' ? String(m.shane || '').slice(0, 40) : undefined;
      this.send({ t: 'go', mode: String(m.mode || 'fiets'), shane, seed: newSeed(), at: Date.now() + 3500 });
      return;
    }
    if (m.t === 'chat') { const txt = String(m.txt || '').trim().slice(0, 80); if (txt) this.send({ t: 'chat', txt, pid: me.pid, name: me.name }, ws); return; }
    if (m.t === 's' || m.t === 'dead' || m.t === 'j' || m.t === 'ev') this.send({ ...m, pid: me.pid, name: me.name }, ws);
  }
  async alarm() {
    const list = this.players();
    if (list.length < 2) return;
    await this.state.storage.put('startedAt', Date.now());
    if (await this.state.storage.get('pub') === 'jacht') {
      // het lot bepaalt wie Shane is
      const shane = list[Math.floor(Math.random() * list.length)].pid;
      this.send({ t: 'go', mode: 'jacht', shane, seed: newSeed(), at: Date.now() + 3500 });
      return;
    }
    this.send({ t: 'go', mode: 'telefoon', seed: newSeed(), at: Date.now() + 3500 });
  }
  async webSocketClose(ws) { await this.afterLeave(ws); }
  async webSocketError(ws) { await this.afterLeave(ws); }
  async afterLeave(ws) {
    // als de host weggaat, wordt de volgende host
    const rest = this.state.getWebSockets().filter((x) => x !== ws);
    if (rest.length && !rest.some((x) => x.deserializeAttachment()?.host)) { const a = rest[0].deserializeAttachment(); if (a) rest[0].serializeAttachment({ ...a, host: true }); }
    const list = rest.map((x) => x.deserializeAttachment()).filter((a) => a?.name);
    if (list.length === 0) await this.state.storage.delete('startedAt');
    if (list.length < 2 && await this.state.storage.getAlarm()) { await this.state.storage.deleteAlarm(); this.send({ t: 'soon', at: 0 }, ws); }
    this.send({ t: 'players', list }, ws);
  }
}
