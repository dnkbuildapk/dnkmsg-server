#!/usr/bin/env node
'use strict';
/*
 * GAS MANAGER — gestionnaire local d'environnement Google Apps Script (web apps, Drive, Feuilles, Formulaires)
 * Node >= 14, aucune dépendance.
 *
 *   gas-manager [dossier]                    lance l'éditeur web + le Drive (défaut : ./projet à côté de gas_manager.js)
 *   node gas_manager.js init   [dossier]     crée un projet démo
 *   node gas_manager.js check  [dossier]     vérifie la cohérence avant déploiement
 *   node gas_manager.js run <fonction> ['[args json]'] [--dir dossier]
 *
 * Options : --port 8080  --lan  --host 127.0.0.1  --data <dossier d'état>
 *           --tz Africa/Brazzaville  --email x@y  --timeout 60000
 *           --funnel (accès Internet / Tailscale Funnel : seules les apps déployées sont publiques)
 *           --strict-ids  --redirect  --reseed  --no-badge  --quiet
 *
 * Dossier projet : fichiers .gs (ou .js) + .html (+ appsscript.json, seed.json).
 * Les suffixes .gs.txt / .html.txt sont acceptés (fichiers téléchargés en .txt).
 */
const fs = require('fs'), path = require('path'), http = require('http'), vm = require('vm');
const crypto = require('crypto'), zlib = require('zlib'), cp = require('child_process'), os = require('os');

// ───────────────────────── Options ─────────────────────────
function parseArgs(argv) {
  const o = { _: [], port: 8080, host: '127.0.0.1', data: null, tz: null, email: 'utilisateur@dnk.loc',
    timeout: 60000, funnel: false, cloud: false, out: null, strictIds: false, redirect: false, reseed: false, badge: true, quiet: false, dir: null };
  const EV = process.env; let hostSet = false;
  if (EV.PORT) o.port = +EV.PORT; if (EV.GAS_MANAGER_DIR) o.dir = EV.GAS_MANAGER_DIR; if (EV.GAS_MANAGER_DATA) o.data = EV.GAS_MANAGER_DATA; if (EV.GAS_MANAGER_TZ) o.tz = EV.GAS_MANAGER_TZ;
  if (EV.GAS_MANAGER_CLOUD === '1' || EV.GAS_MANAGER_CLOUD === 'true') o.cloud = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cloud') o.cloud = true;
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--port') o.port = +argv[++i];
    else if (a === '--host') { o.host = argv[++i]; hostSet = true; }
    else if (a === '--lan') o.host = '0.0.0.0';
    else if (a === '--data') o.data = argv[++i];
    else if (a === '--dir') o.dir = argv[++i];
    else if (a === '--tz') o.tz = argv[++i];
    else if (a === '--email') o.email = argv[++i];
    else if (a === '--timeout') o.timeout = +argv[++i];
    else if (a === '--strict-ids') o.strictIds = true;
    else if (a === '--funnel' || a === '--public') o.funnel = true;
    else if (a === '--redirect') o.redirect = true;
    else if (a === '--reseed') o.reseed = true;
    else if (a === '--no-badge') o.badge = false;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('--')) { console.error('Option inconnue : ' + a); process.exit(2); }
    else o._.push(a);
  }
  if (o.cloud) { o.funnel = true; if (!hostSet) o.host = '0.0.0.0'; }
  return o;
}
Object.keys(process.env).forEach(k => { if (/^GAS_SIM_/.test(k) && process.env['GAS_MANAGER_' + k.slice(8)] === undefined) process.env['GAS_MANAGER_' + k.slice(8)] = process.env[k]; });
// Hébergeurs « fonctions » (Vercel, AWS Lambda) : système de fichiers en lecture seule hors /tmp → mode cloud automatique, aucun réglage requis.
if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NOW_REGION) { const E = process.env; E.GAS_MANAGER_CLOUD = E.GAS_MANAGER_CLOUD || '1'; E.GAS_MANAGER_DIR = E.GAS_MANAGER_DIR || path.join(os.tmpdir(), 'projet'); E.GAS_MANAGER_DATA = E.GAS_MANAGER_DATA || path.join(os.tmpdir(), 'gm_data'); E.GAS_MANAGER_SEED = E.GAS_MANAGER_SEED || path.join(__dirname, 'seed'); }
const OPT = parseArgs(require.main === module ? process.argv.slice(2) : []);
let CMD = 'serve';
if (['serve', 'check', 'run', 'init', 'kit'].includes(OPT._[0])) CMD = OPT._.shift();
if (OPT.help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '')); process.exit(0); }
let RUN_FN = null, RUN_ARGS = '[]';
if (CMD === 'run') { RUN_FN = OPT._.shift(); RUN_ARGS = OPT._.shift() || '[]'; }
let ROOT = path.resolve(OPT.dir || (CMD === 'kit' ? null : OPT._[0]) || path.join(path.dirname(fs.realpathSync(__filename)), 'projet'));
const BASE_ROOT = ROOT;
const DATA_DIR = path.resolve(OPT.data || path.join(ROOT, fs.existsSync(path.join(ROOT, 'gm_data')) ? 'gm_data' : 'gm_data'));
const SELF = fs.realpathSync(__filename);
const TTY = process.stdout.isTTY;
const col = (c, s) => TTY ? '\x1b[' + c + 'm' + s + '\x1b[0m' : s;

// ───────────────────────── Projet ─────────────────────────
function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'gm_data' || ent.name === 'sim_data') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out); else out.push(full);
  }
}
function scanProject() {
  const files = []; if (fs.existsSync(ROOT)) walk(ROOT, files); files.sort();
  const P = { gs: [], html: {}, manifest: null, seed: null };
  for (const f of files) {
    let real; try { real = fs.realpathSync(f); } catch (e) { continue; }
    if (real === SELF) continue;
    let rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (rel.endsWith('.txt') && /\.(gs|js|html|json)\.txt$/i.test(rel)) rel = rel.slice(0, -4);
    const ext = path.extname(rel).toLowerCase();
    const read = () => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
    if (rel === 'appsscript.json') { try { P.manifest = JSON.parse(read()); } catch (e) { P.manifestError = e.message; } }
    else if (rel === 'seed.json' || rel === 'sim_seed.json') { try { P.seed = JSON.parse(read()); } catch (e) { P.seedError = e.message; } }
    else if (ext === '.gs' || ext === '.js') P.gs.push({ name: rel, code: read() });
    else if (ext === '.html') P.html[rel.slice(0, -5)] = read();
  }
  return P;
}

// ───────────────────────── État persistant ─────────────────────────
const STATE_FILE = path.join(DATA_DIR, 'state.json');
let STATE_JSON = '{}';
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',' || ch === ';') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(v => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) ? Number(v) : v));
}
function buildSeedState(P) {
  const S = { spreadsheets: {}, props: { script: {}, user: {}, document: {} }, cache: { script: {}, user: {}, document: {} },
    drive: { files: {}, folders: {}, rootId: null }, mails: [], triggers: [], forms: {}, menus: {}, activeId: null };
  const seed = P.seed || {};
  for (const id of Object.keys(seed.spreadsheets || {})) {
    const def = seed.spreadsheets[id], sheets = [];
    for (const name of Object.keys(def.sheets || {})) {
      let data = def.sheets[name];
      if (typeof data === 'string') { try { data = parseCsv(fs.readFileSync(path.join(ROOT, data), 'utf8')); } catch (e) { data = []; } }
      sheets.push({ id: Math.floor(Math.random() * 1e9), name, data, maxRows: Math.max(1000, data.length + 100),
        maxCols: Math.max(26, ...data.map(r => r.length)), text: {} });
    }
    if (!sheets.length) sheets.push({ id: 0, name: 'Feuille 1', data: [], maxRows: 1000, maxCols: 26, text: {} });
    S.spreadsheets[id] = { id, name: def.name || id, tz: def.tz || null, sheets, activeIndex: 0 };
    if (!S.activeId || def.active) S.activeId = id;
  }
  if (seed.active && S.spreadsheets[seed.active]) S.activeId = seed.active;
  for (const scope of ['script', 'user', 'document']) Object.assign(S.props[scope], (seed.properties || {})[scope] || {});
  return S;
}
function loadState(P) {
  if (!OPT.reseed && fs.existsSync(STATE_FILE)) { try { STATE_JSON = fs.readFileSync(STATE_FILE, 'utf8'); JSON.parse(STATE_JSON); return; } catch (e) { /* reseed */ } }
  STATE_JSON = JSON.stringify(buildSeedState(P)); saveState();
}
function saveState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp'; fs.writeFileSync(tmp, STATE_JSON); fs.renameSync(tmp, STATE_FILE);
}

// ───────────────────────── Journal ─────────────────────────
const LOGBUF = []; let LOGID = 0, EXECID = 0;
function pushLog(kind, level, msg, exec) {
  const e = { id: ++LOGID, ts: Date.now(), exec: exec || 0, kind, level, msg: String(msg) };
  LOGBUF.push(e); if (LOGBUF.length > 1500) LOGBUF.shift();
  if (!OPT.quiet && CMD === 'serve') {
    const c = level === 'error' ? '31' : level === 'warn' ? '33' : level === 'exec' ? '36' : '2';
    console.log(col(c, '[' + new Date(e.ts).toTimeString().slice(0, 8) + '] ' + (level === 'exec' ? '' : level.toUpperCase() + ' ') + e.msg));
  }
}

// ───────────────────────── Pont hôte (chaînes uniquement) ─────────────────────────
let CURRENT = null;
const HOST = {
  readHtml(name) { const h = CURRENT.P.html; return Object.prototype.hasOwnProperty.call(h, name) ? h[name] : null; },
  sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(Math.max(+ms || 0, 0), 60000)); },
  tz(ms, tz) {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
      const p = {}; f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
      const sec = Math.floor(ms / 1000) * 1000;
      const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
      return JSON.stringify({ y: +p.year, M: +p.month, d: +p.day, H: +p.hour % 24, m: +p.minute, s: +p.second,
        ms: ((ms % 1000) + 1000) % 1000, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), off: Math.round((asUTC - sec) / 60000) });
    } catch (e) { throw new Error('Invalid timezone: ' + tz); }
  },
  digest(alg, b64) {
    const map = { MD5: 'md5', SHA_1: 'sha1', SHA_256: 'sha256', SHA_384: 'sha384', SHA_512: 'sha512' };
    if (!map[alg]) throw new Error('Unsupported digest algorithm: ' + alg);
    return crypto.createHash(map[alg]).update(Buffer.from(b64, 'base64')).digest('base64');
  },
  hmac(alg, vb64, kb64) {
    const map = { MD5: 'md5', SHA_1: 'sha1', SHA_256: 'sha256', SHA_384: 'sha384', SHA_512: 'sha512' };
    if (!map[alg]) throw new Error('Unsupported digest algorithm: ' + alg);
    return crypto.createHmac(map[alg], Buffer.from(kb64, 'base64')).update(Buffer.from(vb64, 'base64')).digest('base64');
  },
  mailExt(json) {
    const o = JSON.parse(json), c = extCfg(), g = extSend(c), d = loadUsers();
    const toks = v => (Array.isArray(v) ? v.join(',') : String(v || '')).split(/[,;]+/).map(t => t.trim()).filter(Boolean);
    const isUser = t => d.users.some(u => !u.disabled && ((u.email || '').toLowerCase() === addrOf(t) || u.username === addrOf(t)));
    const ext = v => [...new Set(toks(v).filter(t => !isUser(t) && /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$|<[^>]+@[^>]+>/.test(t)).map(addrOf))];
    let to = ext(o.to), cc = ext(o.cc); const bcc = ext(o.bcc); if (!to.length) { to = cc; cc = []; } if (!to.length) to = bcc.splice(0, 1);
    if (!to.length) return JSON.stringify({ sent: 0 });
    if (!g.url) return JSON.stringify({ sent: 0, skipped: to.concat(cc, bcc).length });
    const pl = { key: g.key, action: 'send', to: to.join(','), cc: cc.join(','), bcc: bcc.join(','), subject: o.subject || '', body: o.body || '', html: o.html || '', fromName: o.name || '', replyTo: o.replyTo || '', attachments: o.attachments || [] };
    let rr; try { rr = JSON.parse(HOST.fetch(JSON.stringify({ url: g.url, method: 'POST', headers: { 'Content-Type': 'application/json' }, payload: Buffer.from(JSON.stringify(pl)).toString('base64'), follow: true }))); } catch (e) { return JSON.stringify({ error: 'Failed to send email: ' + e.message }); }
    if (rr.error) return JSON.stringify({ error: 'Failed to send email: ' + rr.error });
    let j; try { j = JSON.parse(Buffer.from(rr.body, 'base64').toString('utf8')); } catch (e) { return JSON.stringify({ error: 'Failed to send email: réponse invalide de la passerelle (HTTP ' + rr.code + ')' }); }
    if (!j || !j.ok) return JSON.stringify({ error: 'Failed to send email: ' + ((j && j.error) || 'refusé par la passerelle') });
    return JSON.stringify({ sent: to.length + cc.length + bcc.length });
  },
  fetch(json) {
    const o = JSON.parse(json), u = new URL(o.url);
    if ((['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname) && +(u.port || 80) === OPT.port) || (REQ_HOST && u.host === REQ_HOST)) {
      // appel vers GAS Manager lui-même : traité en interne (le serveur est bloqué pendant l'exécution)
      const hd = {}; Object.keys(o.headers || {}).forEach(k => { hd[k.toLowerCase()] = o.headers[k]; });
      let r = dispatch(o.method || 'GET', u, hd, o.payload ? Buffer.from(o.payload, 'base64') : Buffer.alloc(0));
      for (let n = 0; n < 5 && r.status >= 300 && r.status < 400 && r.headers.Location && o.follow; n++)
        r = dispatch('GET', new URL(r.headers.Location, u), {}, Buffer.alloc(0));
      const hh = {}; Object.keys(r.headers).forEach(k => { hh[k.toLowerCase()] = String(r.headers[k]); });
      return JSON.stringify({ code: r.status, headers: hh, body: r.body.toString('base64') });
    }
    const code = [
      "const o=JSON.parse(require('fs').readFileSync(0,'utf8'));",
      "function go(urlStr,method,body,left){const u=new URL(urlStr);const m=u.protocol==='https:'?require('https'):require('http');",
      "const h=Object.assign({},o.headers||{});if(body&&!Object.keys(h).some(k=>k.toLowerCase()==='content-length'))h['Content-Length']=body.length;",
      "const rq=m.request(u,{method,headers:h},r=>{const c=[];r.on('data',d=>c.push(d));r.on('end',()=>{",
      "if(o.follow&&left>0&&[301,302,303,307,308].includes(r.statusCode)&&r.headers.location){const nm=(r.statusCode===307||r.statusCode===308)?method:'GET';return go(new URL(r.headers.location,u).href,nm,nm==='GET'?null:body,left-1);}",
      "process.stdout.write(JSON.stringify({code:r.statusCode,headers:r.headers,body:Buffer.concat(c).toString('base64')}));});});",
      "rq.on('error',e=>process.stdout.write(JSON.stringify({error:e.message})));if(body)rq.write(body);rq.end();}",
      "go(o.url,o.method||'GET',o.payload?Buffer.from(o.payload,'base64'):null,10);"
    ].join('');
    const r = cp.spawnSync(process.execPath, ['-e', code], { input: json, timeout: (o.timeout || 60000) + 1500, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || !r.stdout || !r.stdout.length) return JSON.stringify({ error: 'Address unavailable: ' + o.url });
    return r.stdout.toString();
  }
};

// ───────────────────────── Moteur de formules (partagé Node / vm GAS) ─────────────────────────
function ENGINE_FACTORY() {
  var E = {}, tz = 'Africa/Brazzaville', cache = new Map(), busy = new Map(), parsed = new Map(), fmtC = {};
  function XErr(c) { this.c = c; }
  XErr.prototype.toString = function () { return this.c; };
  var isErr = function (v) { return v instanceof XErr; };
  function Rng(v) { this.v = v; }
  function first(r) { return r.v.length && r.v[0].length ? r.v[0][0] : null; }
  function colToNum(s) { var n = 0; s = s.toUpperCase(); for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64); return n; }
  function numToCol(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
  E.colToNum = colToNum; E.numToCol = numToCol; E.XErr = XErr;
  E.setTz = function (z) { if (z) tz = z; };
  var spillMap = new Map(), spillState = new Map(), currentCx = null;
  E.reset = function () { cache = new Map(); busy = new Map(); spillMap = new Map(); spillState = new Map(); };

  // ── dates ──
  var MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  var DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  function fmt() { if (!fmtC[tz]) fmtC[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); return fmtC[tz]; }
  function parts(ms) { var p = {}; fmt().formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; }); return { y: +p.year, M: +p.month, d: +p.day, H: +p.hour % 24, m: +p.minute, s: +p.second }; }
  function serialDay(y, m, d) { return Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569; }
  function toSerial(dt) { var p = parts(dt.getTime()); return serialDay(p.y, p.M, p.d) + (p.H * 3600 + p.m * 60 + p.s) / 86400; }
  function wallToInstant(wallMs) { var p = parts(wallMs), asUtc = Date.UTC(p.y, p.M - 1, p.d, p.H, p.m, p.s); return wallMs - (asUtc - Math.floor(wallMs / 1000) * 1000); }
  function fromSerial(n) { return new Date(wallToInstant(Math.round(((n - 25569) * 86400000) / 1000) * 1000)); }
  function toDate(v) { if (v instanceof Date) return v; return fromSerial(num(v)); }
  function pad(n, w) { n = String(n); while (n.length < w) n = '0' + n; return n; }

  // ── conversions ──
  function numStr(n) { if (!isFinite(n)) throw new XErr('#NUM!'); return String(parseFloat(n.toPrecision(15))); }
  function num(v) {
    if (isErr(v)) throw v;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v === null || v === undefined || v === '') return 0;
    if (v instanceof Date) return toSerial(v);
    if (v instanceof Rng) return num(first(v));
    var s = String(v).trim().replace(',', '.');
    if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i.test(s)) { var n = parseFloat(s); return /%$/.test(s) ? n / 100 : n; }
    throw new XErr('#VALUE!');
  }
  function str(v) {
    if (isErr(v)) throw v;
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return numStr(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v instanceof Date) return E.display(v);
    if (v instanceof Rng) return str(first(v));
    return String(v);
  }
  function bool(v) {
    if (isErr(v)) throw v;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (v === null || v === '' || v === undefined) return false;
    if (v instanceof Rng) return bool(first(v));
    if (/^true$/i.test(v)) return true; if (/^false$/i.test(v)) return false;
    throw new XErr('#VALUE!');
  }
  function scalar(v) { if (v instanceof Rng) v = first(v); if (isErr(v)) throw v; return v; }
  function typeRank(v) { return typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : 0; }
  function cmp(a, b) {
    if (a === null || a === undefined) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
    if (b === null || b === undefined) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
    if (a instanceof Date) a = toSerial(a); if (b instanceof Date) b = toSerial(b);
    var ra = typeRank(a), rb = typeRank(b); if (ra !== rb) return ra - rb;
    if (typeof a === 'string') { a = a.toLowerCase(); b = b.toLowerCase(); return a < b ? -1 : a > b ? 1 : 0; }
    if (typeof a === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
    var da = parseFloat(a.toPrecision(15)), db = parseFloat(b.toPrecision(15)); return da - db;
  }
  function wild(s) { return new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i'); }
  function mkCrit(c) {
    c = scalar(c); var op = '=', val = c;
    if (typeof c === 'string') {
      var m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(c); op = m[1] || '='; val = m[2];
      var nv = Number(val.replace(',', '.'));
      if (val.trim() !== '' && !isNaN(nv)) val = nv; else if (/^(true|false)$/i.test(val)) val = val.toLowerCase() === 'true';
    } else if (c instanceof Date) val = toSerial(c);
    return function (x) {
      if (x instanceof Date) x = toSerial(x);
      if (isErr(x)) return false;
      if (op === '=' || op === '<>') {
        var eq;
        if (typeof val === 'string') eq = val === '' ? (x === null || x === '') : (typeof x === 'string' && wild(val).test(x));
        else if (typeof val === 'number') eq = (typeof x === 'number' && x === val) || (typeof x === 'string' && x.trim() !== '' && Number(x.replace(',', '.')) === val);
        else eq = x === val;
        return op === '=' ? eq : !eq;
      }
      if (typeof val === 'number') { if (typeof x !== 'number') return false; return op === '<' ? x < val : op === '>' ? x > val : op === '<=' ? x <= val : x >= val; }
      if (typeof val === 'string') { if (typeof x !== 'string') return false; var a = x.toLowerCase(), b = val.toLowerCase(); return op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b; }
      return false;
    };
  }

  // ── affichage / saisie ──
  E.display = function (v) {
    if (v === null || v === undefined || v === '') return '';
    if (isErr(v)) return v.c;
    if (typeof v === 'number') return isFinite(v) ? dispNum(v) : '#NUM!';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v instanceof Date) { var p = parts(v.getTime()); var d = pad(p.d, 2) + '/' + pad(p.M, 2) + '/' + p.y; return (p.H || p.m || p.s) ? d + ' ' + pad(p.H, 2) + ':' + pad(p.m, 2) + ':' + pad(p.s, 2) : d; }
    return String(v);
  };
  E.parseInput = function (t) {
    if (t === null || t === undefined) return '';
    t = String(t);
    if (t.charAt(0) === "'") return t.slice(1);
    if (t.charAt(0) === '=' && t.length > 1) return t;
    var s = t.trim(); if (s === '') return '';
    if (/^[-+]?(\d+([.,]\d+)?|[.,]\d+)$/.test(s)) return parseFloat(s.replace(',', '.'));
    if (/^[-+]?\d+([.,]\d+)?%$/.test(s)) return parseFloat(s.replace(',', '.')) / 100;
    if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
    var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s), y, mo, d, h, mi, se;
    if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; h = +m[4] || 0; mi = +m[5] || 0; se = +m[6] || 0; }
    else if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; h = +m[4] || 0; mi = +m[5] || 0; se = +m[6] || 0; }
    if (m && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return new Date(wallToInstant(Date.UTC(y, mo - 1, d, h, mi, se)));
    return t;
  };
  E.shift = function (f, dr, dc) {
    return f.split(/("(?:[^"]|"")*")/).map(function (seg, i) {
      if (i % 2) return seg;
      return seg.replace(/(^|[^A-Za-z0-9_.'À-ɏ])(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![\w(])/g, function (m, pre, d1, col, d2, row) {
        var c = colToNum(col), r = +row; if (!d1) c += dc; if (!d2) r += dr;
        if (c < 1 || r < 1) return pre + '#REF!';
        return pre + d1 + numToCol(c) + d2 + r;
      });
    }).join('');
  };

  // ── ajustement des références (insertion / suppression de lignes / colonnes, renommage de feuille) ──
  function adjPos(a, b, at, n) {
    if (n > 0) return [a >= at ? a + n : a, b >= at ? b + n : b];
    var k = -n, end = at + k - 1, na = a < at ? a : a > end ? a - k : at, nb = b < at ? b : b > end ? b - k : at - 1;
    return na > nb ? null : [na, nb];
  }
  function unq(p) { p = p.slice(0, -1); return p.charAt(0) === "'" ? p.slice(1, -1).replace(/''/g, "'") : p; }
  E.adjust = function (f, own, target, axis, at, n) {
    var tl = String(target).toLowerCase(), ol = String(own).toLowerCase();
    return f.split(/("(?:[^"]|"")*")/).map(function (seg, i) {
      if (i % 2) return seg;
      seg = seg.replace(/(^|[^A-Za-z0-9_.'À-ɏ!])((?:'(?:[^']|'')+'|[A-Za-z_À-ɏ][\wÀ-ɏ.]*)!)?(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?::(\$?)([A-Za-z]{1,3})(\$?)(\d+))?(?![\w(])/g, function (m, pre, pf, d1, c1, d2, r1, d3, c2, d4, r2) {
        if ((pf ? unq(pf) : own).toLowerCase() !== tl) return m;
        var A = axis === 'r' ? +r1 : colToNum(c1), B = c2 === undefined ? A : (axis === 'r' ? +r2 : colToNum(c2)), res = adjPos(A, B, at, n);
        if (!res) return pre + '#REF!';
        var nr1 = axis === 'r' ? res[0] : +r1, nc1 = axis === 'c' ? numToCol(res[0]) : c1.toUpperCase();
        var out = pre + (pf || '') + d1 + nc1 + d2 + nr1;
        if (c2 !== undefined) out += ':' + d3 + (axis === 'c' ? numToCol(res[1]) : c2.toUpperCase()) + d4 + (axis === 'r' ? res[1] : r2);
        return out;
      });
      if (axis === 'c') seg = seg.replace(/(^|[^A-Za-z0-9_.'À-ɏ!:])((?:'(?:[^']|'')+'|[A-Za-z_À-ɏ][\wÀ-ɏ.]*)!)?(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\w(])/g, function (m, pre, pf, d1, c1, d2, c2) {
        if ((pf ? unq(pf) : own).toLowerCase() !== tl) return m;
        var res = adjPos(colToNum(c1), colToNum(c2), at, n); if (!res) return pre + '#REF!';
        return pre + (pf || '') + d1 + numToCol(res[0]) + ':' + d2 + numToCol(res[1]);
      });
      return seg;
    }).join('');
  };
  function shiftKeys(sh, key, axis, at, n) {
    var o = sh[key]; if (!o) return; var out = {};
    Object.keys(o).forEach(function (k) {
      var p = k.split(','), v = +p[axis === 'r' ? 0 : 1];
      if (n > 0) { if (v >= at) v += n; } else { var kk = -n; if (v >= at && v < at + kk) return; if (v >= at + kk) v -= kk; }
      if (axis === 'r') p[0] = v; else p[1] = v; out[p[0] + ',' + p[1]] = o[k];
    });
    sh[key] = out;
  }
  E.adjustAll = function (ssm, shm, axis, at, n) {
    ssm.sheets.forEach(function (sh) {
      sh.data.forEach(function (row) { for (var j = 0; j < row.length; j++) { var v = row[j]; if (typeof v === 'string' && v.length > 1 && v.charAt(0) === '=') { var nv = E.adjust(v, sh.name, shm.name, axis, at, n); if (nv !== v) row[j] = nv; } } });
    });
    shiftKeys(shm, 'fmt', axis, at, n); shiftKeys(shm, 'text', axis, at, n);
    var ox = axis === 'r' ? 'r' : 'c', hk = axis === 'r' ? 'hrows' : 'hcols';
    if (shm[hk]) shm[hk] = shm[hk].map(function (x) { if (n > 0) return x >= at ? x + n : x; var k = -n; if (x >= at && x < at + k) return null; return x >= at + k ? x - k : x; }).filter(function (x) { return x !== null; });
    if (shm.filter) { var fo1 = axis === 'r' ? 'r1' : 'c1', fo2 = axis === 'r' ? 'r2' : 'c2', fr = adjPos(shm.filter[fo1], shm.filter[fo2], at, n); if (!fr) delete shm.filter; else { shm.filter[fo1] = fr[0]; shm.filter[fo2] = fr[1]; if (axis === 'c' && shm.filter.cols) { var nco = {}; Object.keys(shm.filter.cols).forEach(function (k) { var kk = +k; if (n > 0) nco[kk >= at ? kk + n : kk] = shm.filter.cols[k]; else if (kk < at) nco[kk] = shm.filter.cols[k]; else if (kk >= at - n) nco[kk + n] = shm.filter.cols[k]; }); shm.filter.cols = nco; } } }
    if (ssm.names) ssm.names.forEach(function (nm) { if (String(nm.sheet).toLowerCase() === String(shm.name).toLowerCase()) { var o1 = axis === 'r' ? 'r1' : 'c1', o2 = axis === 'r' ? 'r2' : 'c2', rr = adjPos(nm[o1], nm[o2], at, n); if (rr) { nm[o1] = rr[0]; nm[o2] = rr[1]; } else nm.dead = 1; } });
    if (ssm.names) ssm.names = ssm.names.filter(function (nm) { return !nm.dead; });
    ['merges', 'dv', 'cf', 'tables', 'charts'].forEach(function (k) {
      if (!shm[k]) return; var o1 = axis === 'r' ? 'r1' : 'c1', o2 = axis === 'r' ? 'r2' : 'c2';
      shm[k] = shm[k].map(function (m) { var r = adjPos(m[o1], m[o2], at, n); if (!r) return null; m[o1] = r[0]; m[o2] = r[1]; return m; }).filter(Boolean);
    });
    if (axis === 'c' && shm.colw) { var nw = {}; Object.keys(shm.colw).forEach(function (k) { k = +k; var w = shm.colw[k]; if (n > 0) nw[k >= at ? k + n : k] = w; else if (k < at) nw[k] = w; else if (k >= at - n) nw[k + n] = w; }); shm.colw = nw; }
  };
  E.renameSheetRefs = function (ssm, oldN, newN) {
    var q = /^[A-Za-z_][\w.]*$/.test(newN) ? newN : "'" + newN.replace(/'/g, "''") + "'";
    (ssm.names || []).forEach(function (nm) { if (String(nm.sheet).toLowerCase() === String(oldN).toLowerCase()) nm.sheet = newN; });
    ssm.sheets.forEach(function (sh) {
      sh.data.forEach(function (row) { for (var j = 0; j < row.length; j++) { var v = row[j]; if (typeof v === 'string' && v.length > 1 && v.charAt(0) === '=' && v.indexOf('!') > 0) {
        row[j] = v.split(/("(?:[^"]|"")*")/).map(function (seg, i) { return i % 2 ? seg : seg.replace(/(^|[^A-Za-z0-9_.'À-ɏ])('(?:[^']|'')+'|[A-Za-z_À-ɏ][\wÀ-ɏ.]*)!/g, function (m, pre, nm) { return unq(nm + '!').toLowerCase() === String(oldN).toLowerCase() ? pre + q + '!' : m; }); }).join(''); } } });
    });
  };
  E.format = function (v, nf) { return text(v, nf); };

  // ── analyse ──
  function tokenize(src) {
    var out = [], i = 0, n = src.length, m, rest;
    while (i < n) {
      var ch = src.charAt(i);
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '"') {
        var j = i + 1, s = '';
        for (;;) { if (j >= n) throw new XErr('#ERROR!'); var c2 = src.charAt(j); if (c2 === '"') { if (src.charAt(j + 1) === '"') { s += '"'; j += 2; continue; } break; } s += c2; j++; }
        out.push({ t: 'str', v: s }); i = j + 1; continue;
      }
      rest = src.slice(i);
      if ((m = /^(?:'((?:[^']|'')+)'|([A-Za-z_À-ɏ][\wÀ-ɏ.]*))!/.exec(rest))) { out.push({ t: 'sheet', v: m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2] }); i += m[0].length; continue; }
      if ((m = /^(\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest))) { out.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue; }
      if ((m = /^\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?(?![\w(.])/.exec(rest))) { out.push({ t: 'ref', v: m[0] }); i += m[0].length; continue; }
      if ((m = /^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![\w(])/.exec(rest))) { out.push({ t: 'cols', v: m[0] }); i += m[0].length; continue; }
      if ((m = /^[A-Za-z_À-ɏ][\wÀ-ɏ.]*/.exec(rest))) {
        var nm = m[0]; i += nm.length;
        if (src.charAt(i) === '(') out.push({ t: 'fn', v: nm.toUpperCase() });
        else if (/^(TRUE|FALSE)$/i.test(nm)) out.push({ t: 'bool', v: nm.toUpperCase() === 'TRUE' });
        else out.push({ t: 'name', v: nm });
        continue;
      }
      if ((m = /^(<=|>=|<>|[=<>+\-*\/^&(),;%])/.exec(rest))) { out.push({ t: 'op', v: m[1] }); i += m[1].length; continue; }
      throw new XErr('#ERROR!');
    }
    return out;
  }
  function refNode(s, sheet) {
    var m = /^\$?([A-Za-z]+)\$?(\d+)(?::\$?([A-Za-z]+)\$?(\d+))?$/.exec(s);
    var c1 = colToNum(m[1]), r1 = +m[2], c2 = m[3] ? colToNum(m[3]) : c1, r2 = m[4] ? +m[4] : r1;
    return { k: 'ref', sheet: sheet, r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2), range: !!m[3] };
  }
  function colsNode(s, sheet) {
    var m = /^\$?([A-Za-z]+):\$?([A-Za-z]+)$/.exec(s), a = colToNum(m[1]), b = colToNum(m[2]);
    return { k: 'ref', sheet: sheet, r1: 1, c1: Math.min(a, b), r2: -1, c2: Math.max(a, b), range: true };
  }
  function parse(src) {
    var toks = tokenize(src), p = 0;
    var isOp = function (v) { var t = toks[p]; return !!t && t.t === 'op' && t.v === v; };
    function cmpE() { var a = concatE(); while (toks[p] && toks[p].t === 'op' && /^(=|<>|<=|>=|<|>)$/.test(toks[p].v)) { var op = toks[p++].v; a = { k: 'bin', op: op, a: a, b: concatE() }; } return a; }
    function concatE() { var a = addE(); while (isOp('&')) { p++; a = { k: 'bin', op: '&', a: a, b: addE() }; } return a; }
    function addE() { var a = mulE(); while (isOp('+') || isOp('-')) { var op = toks[p++].v; a = { k: 'bin', op: op, a: a, b: mulE() }; } return a; }
    function mulE() { var a = powE(); while (isOp('*') || isOp('/')) { var op = toks[p++].v; a = { k: 'bin', op: op, a: a, b: powE() }; } return a; }
    function powE() { var a = unE(); while (isOp('^')) { p++; a = { k: 'bin', op: '^', a: a, b: unE() }; } return a; }
    function unE() { if (isOp('-') || isOp('+')) { var op = toks[p++].v; return { k: 'un', op: op, a: unE() }; } return pctE(); }
    function pctE() { var a = prim(); while (isOp('%')) { p++; a = { k: 'pct', a: a }; } return a; }
    function prim() {
      var t = toks[p++], sheet = null; if (!t) throw new XErr('#ERROR!');
      if (t.t === 'sheet') { sheet = t.v; t = toks[p++]; if (!t || (t.t !== 'ref' && t.t !== 'cols')) throw new XErr('#ERROR!'); }
      if (t.t === 'num') return { k: 'num', v: t.v };
      if (t.t === 'str') return { k: 'str', v: t.v };
      if (t.t === 'bool') return { k: 'bool', v: t.v };
      if (t.t === 'ref') return refNode(t.v, sheet);
      if (t.t === 'cols') return colsNode(t.v, sheet);
      if (t.t === 'name') return { k: 'name', v: t.v };
      if (t.t === 'fn') {
        if (!isOp('(')) throw new XErr('#ERROR!'); p++;
        var args = [];
        if (isOp(')')) { p++; return { k: 'fn', name: t.v, args: args }; }
        for (;;) {
          args.push((isOp(',') || isOp(';') || isOp(')')) ? { k: 'empty' } : cmpE());
          if (isOp(',') || isOp(';')) { p++; continue; }
          if (isOp(')')) { p++; break; }
          throw new XErr('#ERROR!');
        }
        return { k: 'fn', name: t.v, args: args };
      }
      if (t.t === 'op' && t.v === '(') { var e = cmpE(); if (!isOp(')')) throw new XErr('#ERROR!'); p++; return e; }
      throw new XErr('#ERROR!');
    }
    var ast = cmpE(); if (p < toks.length) throw new XErr('#ERROR!'); return ast;
  }
  function expandNames(f, ss) {
    var ns = ss && ss.names; if (!ns || !ns.length) return f; var map = {}; ns.forEach(function (n) { map[n.name.toLowerCase()] = n; });
    return f.split(/("(?:[^"]|"")*")/).map(function (seg, i) {
      if (i % 2) return seg;
      return seg.replace(/(^|[^A-Za-z0-9_.'!À-ɏ])([A-Za-z_][A-Za-z0-9_.]*)(?![A-Za-z0-9_.(!])/g, function (m, pre, id) {
        var n = map[id.toLowerCase()]; if (!n) return m;
        return pre + "'" + String(n.sheet).replace(/'/g, "''") + "'!" + numToCol(n.c1) + n.r1 + ((n.r1 === n.r2 && n.c1 === n.c2) ? '' : ':' + numToCol(n.c2) + n.r2);
      });
    }).join('');
  }
  function getAst(f) { var a = parsed.get(f); if (!a) { a = parse(f); parsed.set(f, a); if (parsed.size > 5000) parsed.clear(); } return a; }

  // ── cellules ──
  function lastRow(sh) { for (var i = sh.data.length - 1; i >= 0; i--) if (sh.data[i].some(function (v) { return v !== '' && v !== null && v !== undefined; })) return i + 1; return 1; }
  function findSheet(ss, name) { var l = String(name).toLowerCase(); for (var i = 0; i < ss.sheets.length; i++) if (ss.sheets[i].name === name) return ss.sheets[i]; for (i = 0; i < ss.sheets.length; i++) if (ss.sheets[i].name.toLowerCase() === l) return ss.sheets[i]; return null; }
  var SPILLRE = /ARRAYFORMULA|QUERY|IMPORTRANGE|IMPORTDATA|IMPORTHTML|IMPORTXML|FILTER|SORT|UNIQUE|SEQUENCE|TRANSPOSE|SPLIT|FLATTEN|MMULT|ARRAY_CONSTRAIN|\{/i;
  function settleSpill(ss, sh) {
    if (spillState.get(sh)) return; spillState.set(sh, 1);
    for (var i = 0; i < sh.data.length; i++) { var row = sh.data[i]; for (var j = 0; j < row.length; j++) { var v = row[j]; if (typeof v === 'string' && v.charAt(0) === '=' && SPILLRE.test(v)) cellVal(ss, sh, i + 1, j + 1); } }
    spillState.set(sh, 2);
  }
  function cellVal(ss, sh, r, c) {
    var row = sh.data[r - 1], raw = row ? row[c - 1] : undefined;
    if (typeof raw === 'string' && raw.charAt(0) === '=' && raw.length > 1) {
      var m = cache.get(sh); if (!m) { m = new Map(); cache.set(sh, m); }
      var key = r * 100000 + c;
      if (m.has(key)) return m.get(key);
      var b = busy.get(sh); if (!b) { b = new Set(); busy.set(sh, b); }
      if (b.has(key)) return new XErr('#REF!');
      b.add(key);
      var val, prevCx = currentCx;
      try {
        currentCx = { ss: ss, sh: sh, r: r, c: c };
        val = ev(getAst(expandNames(raw.slice(1), ss)), currentCx);
        if (val instanceof Rng) {
          var h = val.v.length, w = h ? val.v[0].length : 0, blocked = false;
          if (h * w > 1) {
            for (var i = 0; i < h && !blocked; i++) for (var j = 0; j < w; j++) { if (i === 0 && j === 0) continue; var rr = sh.data[r - 1 + i], x = rr ? rr[c - 1 + j] : undefined; if (x !== undefined && x !== null && x !== '') { blocked = true; break; } if (spillMap.has(sh) && spillMap.get(sh).has((r + i) * 100000 + c + j)) { blocked = true; break; } }
            if (blocked) val = new XErr('#REF!');
            else { var sm = spillMap.get(sh); if (!sm) { sm = new Map(); spillMap.set(sh, sm); } for (var i2 = 0; i2 < h; i2++) for (var j2 = 0; j2 < w; j2++) if (i2 || j2) sm.set((r + i2) * 100000 + c + j2, val.v[i2][j2]); val = val.v[0][0]; }
          } else val = first(val);
        }
        if (val === undefined) val = null;
      }
      catch (e) { if (e instanceof XErr) val = e; else if (e instanceof RangeError) val = new XErr('#ERROR!'); else throw e; }
      finally { currentCx = prevCx; }
      b.delete(key); m.set(key, val); return val;
    }
    if (raw === undefined || raw === null || raw === '') {
      if (spillState.get(sh) !== 1) { if (!spillState.get(sh)) settleSpill(ss, sh); var sm2 = spillMap.get(sh); if (sm2 && sm2.has(r * 100000 + c)) { var sv = sm2.get(r * 100000 + c); return sv === undefined ? null : sv; } }
    }
    return raw === undefined ? null : raw;
  }
  E.evalText = function (ss, sh, r, c, f) {
    var prev = currentCx;
    try { currentCx = { ss: ss, sh: sh, r: r, c: c }; var v = ev(getAst(expandNames(f, ss)), currentCx); if (v instanceof Rng) v = first(v); if (v === undefined || v === null) v = ''; return isErr(v) ? v.c : v; }
    catch (e) { if (e instanceof XErr) return e.c; throw e; } finally { currentCx = prev; }
  };
  E.get = function (ss, sh, r, c) { var v = cellVal(ss, sh, r, c); if (isErr(v)) return v.c; return v === null || v === undefined ? '' : v; };
  E.isFormula = function (v) { return typeof v === 'string' && v.charAt(0) === '=' && v.length > 1; };
  E.type = function (ss, sh, r, c) {
    var v = cellVal(ss, sh, r, c);
    return isErr(v) ? 'e' : typeof v === 'number' ? 'n' : typeof v === 'boolean' ? 'b' : v instanceof Date ? 'd' : v === null || v === '' ? '' : 's';
  };

  // ── évaluation ──
  function refVal(n, cx) {
    var sh = n.sheet ? findSheet(cx.ss, n.sheet) : cx.sh;
    if (!sh) throw new XErr('#REF!');
    if (!n.range) return cellVal(cx.ss, sh, n.r1, n.c1);
    var r2 = n.r2 === -1 ? lastRow(sh) : n.r2, out = [];
    if ((r2 - n.r1 + 1) * (n.c2 - n.c1 + 1) > 400000) throw new XErr('#NUM!');
    for (var r = n.r1; r <= r2; r++) { var row = []; for (var c = n.c1; c <= n.c2; c++) row.push(cellVal(cx.ss, sh, r, c)); out.push(row); }
    return new Rng(out);
  }
  function ev(n, cx) {
    switch (n.k) {
      case 'num': case 'str': case 'bool': return n.v;
      case 'empty': return null;
      case 'name': throw new XErr('#NAME?');
      case 'un': { var uv = ev(n.a, cx); if (cx.arr && uv instanceof Rng) return bcast([uv], function (xs) { var q = num(scalar(xs[0])); return n.op === '-' ? -q : q; }); var v = num(scalar(uv)); return n.op === '-' ? -v : v; }
      case 'pct': { var pv = ev(n.a, cx); if (cx.arr && pv instanceof Rng) return bcast([pv], function (xs) { return num(scalar(xs[0])) / 100; }); return num(scalar(pv)) / 100; }
      case 'ref': return refVal(n, cx);
      case 'fn': return callFn(n, cx);
      case 'bin': {
        var A = ev(n.a, cx), B = ev(n.b, cx);
        if (cx.arr && (A instanceof Rng || B instanceof Rng)) return bcast([A, B], function (xs) { return binop(n.op, scalar(xs[0]), scalar(xs[1])); });
        return binop(n.op, scalar(A), scalar(B));
      }
    }
    throw new XErr('#ERROR!');
  }
  var ARRCTX = { FILTER: 1, SORT: 1, SORTN: 1, UNIQUE: 1, SUMPRODUCT: 1, TRANSPOSE: 1, MMULT: 1, FLATTEN: 1, COUNTUNIQUE: 1 };
  var LAZY = { IF: 1, IFERROR: 1, IFNA: 1, IFS: 1, SWITCH: 1, CHOOSE: 1 };
  function callFn(n, cx) {
    var f = F[n.name]; if (!f) throw new XErr('#NAME?');
    if (LAZY[n.name]) return f(n.args, cx, true);
    if (ARRCTX[n.name] && !cx.arr) cx = { ss: cx.ss, sh: cx.sh, r: cx.r, c: cx.c, arr: true };
    var args = n.args.map(function (a) { return ev(a, cx); });
    if (cx.arr) {
      if (LIFT[n.name] && args.some(function (a) { return a instanceof Rng; })) return bcast(args, function (xs) { return f(xs, cx, false); });
      var la = LIFTARG[n.name];
      if (la && la.some(function (i) { return args[i] instanceof Rng; })) return bcast(la.map(function (i) { return args[i]; }), function (xs) { var a2 = args.slice(); la.forEach(function (i, k) { a2[i] = xs[k]; }); return f(a2, cx, false); });
    }
    return f(args, cx, false);
  }
  function flat(args, skipEmpty) { var o = []; args.forEach(function (a) { if (a instanceof Rng) a.v.forEach(function (r) { r.forEach(function (x) { if (isErr(x)) throw x; o.push(x); }); }); else { if (isErr(a)) throw a; o.push(a); } }); return skipEmpty ? o.filter(function (x) { return x !== null && x !== ''; }) : o; }
  function eachNum(args, cb) {
    args.forEach(function (a) {
      if (a instanceof Rng) a.v.forEach(function (row) { row.forEach(function (x) { if (isErr(x)) throw x; if (typeof x === 'number') cb(x); else if (x instanceof Date) cb(toSerial(x)); }); });
      else { if (isErr(a)) throw a; if (a === null) return; cb(num(a)); }
    });
  }
  function nums(args) { var o = []; eachNum(args, function (x) { o.push(x); }); return o; }
  function mat(a) { if (a instanceof Rng) return a.v; return [[a]]; }
  function pairsMatch(rangeCrit) {
    var base = mat(rangeCrit[0][0]), rows = base.length, cols = base[0] ? base[0].length : 0, out = [];
    var tests = rangeCrit.map(function (rc) { var m = mat(rc[0]); if (m.length !== rows || (m[0] ? m[0].length : 0) !== cols) throw new XErr('#VALUE!'); return { m: m, t: mkCrit(rc[1]) }; });
    for (var i = 0; i < rows; i++) for (var j = 0; j < cols; j++) if (tests.every(function (t) { return t.t(t.m[i][j]); })) out.push([i, j]);
    return out;
  }
  function pick(a, pos) { var m = mat(a); return m[pos[0]] ? m[pos[0]][pos[1]] : null; }
  function roundTo(x, d, mode) { var f = Math.pow(10, d); var v = parseFloat((x * f).toPrecision(15)); v = mode === 'up' ? (v < 0 ? Math.floor(v) : Math.ceil(v)) : mode === 'down' ? Math.trunc(v) : (v < 0 ? -Math.round(-v) : Math.round(v)); return v / f; }
  function eps(x) { return parseFloat(x.toPrecision(15)); }
  function text(v, f) {
    v = scalar(v); f = str(f);
    if (typeof v === 'string') return v;
    var bare = f.replace(/"[^"]*"/g, '');
    if (/[ydhs]/i.test(bare) || (/m/i.test(bare) && !/[#0]/.test(bare))) {
      var d = toDate(v), p = parts(d.getTime()), prevH = false;
      return f.replace(/"([^"]*)"|yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|AM\/PM|am\/pm/g, function (t, lit, off) {
        if (lit !== undefined) return lit;
        var wd = new Date(Date.UTC(p.y, p.M - 1, p.d)).getUTCDay();
        switch (t) {
          case 'yyyy': return pad(p.y, 4); case 'yy': return pad(p.y % 100, 2);
          case 'mmmm': return MONTHS[p.M - 1]; case 'mmm': return MONTHS[p.M - 1].slice(0, 3);
          case 'mm': case 'm': { var isMin = prevH || /^:ss?/i.test(f.slice(off + t.length)); var r = isMin ? p.m : p.M; return t === 'mm' ? pad(r, 2) : String(r); }
          case 'dddd': return DAYS[wd]; case 'ddd': return DAYS[wd].slice(0, 3);
          case 'dd': return pad(p.d, 2); case 'd': return String(p.d);
          case 'hh': prevH = true; return pad(/am\/pm/i.test(f) ? (p.H % 12 || 12) : p.H, 2);
          case 'h': prevH = true; return String(/am\/pm/i.test(f) ? (p.H % 12 || 12) : p.H);
          case 'ss': return pad(p.s, 2); case 's': return String(p.s);
          default: return p.H < 12 ? 'AM' : 'PM';
        }
      });
    }
    if (f === '@') return String(v);
    var x = num(v), m = /^([^#0,.]*)([#0,.]+)(.*)$/.exec(f);
    if (!m) return f.replace(/"([^"]*)"/g, '$1');
    m[1] = m[1].replace(/"([^"]*)"/g, '$1'); m[3] = m[3].replace(/"([^"]*)"/g, '$1');
    var pct = /%/.test(m[3]) || /%/.test(m[1]); if (pct) x *= 100;
    var run = m[2], dp = run.indexOf('.'), intPart = dp < 0 ? run : run.slice(0, dp), decPart = dp < 0 ? '' : run.slice(dp + 1);
    var dec = decPart.replace(/,/g, '').length, minDec = (decPart.match(/0/g) || []).length, minInt = (intPart.match(/0/g) || []).length;
    var s = Math.abs(roundTo(x, dec)).toFixed(dec), ip = s.split('.')[0], fp = s.split('.')[1] || '';
    while (fp.length > minDec && fp.charAt(fp.length - 1) === '0') fp = fp.slice(0, -1);
    while (ip.length < minInt) ip = '0' + ip;
    if (/,/.test(intPart)) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (x < 0 && eps(x) !== 0 ? '-' : '') + m[1] + ip + (fp ? '.' + fp : '') + m[3];
  }

  var F = {};
  // math
  F.SUM = function (a) { var s = 0; eachNum(a, function (x) { s += x; }); return eps(s); };
  F.PRODUCT = function (a) { var s = 1; eachNum(a, function (x) { s *= x; }); return s; };
  F.AVERAGE = function (a) { var v = nums(a); if (!v.length) throw new XErr('#DIV/0!'); return eps(v.reduce(function (x, y) { return x + y; }, 0) / v.length); };
  F.MIN = function (a) { var v = nums(a); return v.length ? Math.min.apply(null, v) : 0; };
  F.MAX = function (a) { var v = nums(a); return v.length ? Math.max.apply(null, v) : 0; };
  F.MEDIAN = function (a) { var v = nums(a).sort(function (x, y) { return x - y; }); if (!v.length) throw new XErr('#NUM!'); var h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; };
  F.LARGE = function (a) { var v = nums([a[0]]).sort(function (x, y) { return y - x; }), k = num(a[1]); if (k < 1 || k > v.length) throw new XErr('#NUM!'); return v[k - 1]; };
  F.SMALL = function (a) { var v = nums([a[0]]).sort(function (x, y) { return x - y; }), k = num(a[1]); if (k < 1 || k > v.length) throw new XErr('#NUM!'); return v[k - 1]; };
  F.COUNT = function (a) { var c = 0; a.forEach(function (x) { if (x instanceof Rng) x.v.forEach(function (r) { r.forEach(function (y) { if (typeof y === 'number' || y instanceof Date) c++; }); }); else if (!isErr(x) && x !== null) { try { num(x); c++; } catch (e) { } } }); return c; };
  F.COUNTA = function (a) { var c = 0; a.forEach(function (x) { if (x instanceof Rng) x.v.forEach(function (r) { r.forEach(function (y) { if (y !== null && y !== '') c++; }); }); else if (x !== null) c++; }); return c; };
  F.COUNTBLANK = function (a) { var c = 0; a.forEach(function (x) { mat(x).forEach(function (r) { r.forEach(function (y) { if (y === null || y === '') c++; }); }); }); return c; };
  F.COUNTIF = function (a) { return pairsMatch([[a[0], a[1]]]).length; };
  F.COUNTIFS = function (a) { var rc = []; for (var i = 0; i + 1 < a.length; i += 2) rc.push([a[i], a[i + 1]]); return pairsMatch(rc).length; };
  F.SUMIF = function (a) { var hits = pairsMatch([[a[0], a[1]]]), tgt = a[2] || a[0], s = 0; hits.forEach(function (p) { var x = pick(tgt, p); if (typeof x === 'number') s += x; else if (x instanceof Date) s += toSerial(x); }); return eps(s); };
  F.SUMIFS = function (a) { var rc = []; for (var i = 1; i + 1 < a.length; i += 2) rc.push([a[i], a[i + 1]]); var s = 0; pairsMatch(rc).forEach(function (p) { var x = pick(a[0], p); if (typeof x === 'number') s += x; }); return eps(s); };
  F.AVERAGEIF = function (a) { var hits = pairsMatch([[a[0], a[1]]]), tgt = a[2] || a[0], s = 0, c = 0; hits.forEach(function (p) { var x = pick(tgt, p); if (typeof x === 'number') { s += x; c++; } }); if (!c) throw new XErr('#DIV/0!'); return eps(s / c); };
  F.SUMPRODUCT = function (a) { var ms = a.map(mat), rows = ms[0].length, cols = ms[0][0] ? ms[0][0].length : 0, s = 0; ms.forEach(function (m) { if (m.length !== rows || (m[0] ? m[0].length : 0) !== cols) throw new XErr('#VALUE!'); }); for (var i = 0; i < rows; i++) for (var j = 0; j < cols; j++) { var p = 1; ms.forEach(function (m) { var x = m[i][j]; if (isErr(x)) throw x; p *= (typeof x === 'number' ? x : 0); }); s += p; } return eps(s); };
  F.ROUND = function (a) { return roundTo(num(a[0]), a[1] === undefined ? 0 : num(a[1])); };
  F.ROUNDUP = function (a) { return roundTo(num(a[0]), a[1] === undefined ? 0 : num(a[1]), 'up'); };
  F.ROUNDDOWN = function (a) { return roundTo(num(a[0]), a[1] === undefined ? 0 : num(a[1]), 'down'); };
  F.TRUNC = F.ROUNDDOWN;
  F.CEILING = function (a) { var s = a[1] === undefined ? 1 : num(a[1]); return s === 0 ? 0 : eps(Math.ceil(num(a[0]) / s) * s); };
  F.FLOOR = function (a) { var s = a[1] === undefined ? 1 : num(a[1]); return s === 0 ? 0 : eps(Math.floor(num(a[0]) / s) * s); };
  F.INT = function (a) { return Math.floor(num(a[0])); };
  F.ABS = function (a) { return Math.abs(num(a[0])); };
  F.SIGN = function (a) { return Math.sign(num(a[0])); };
  F.MOD = function (a) { var d = num(a[1]); if (d === 0) throw new XErr('#DIV/0!'); var x = num(a[0]); return eps(x - d * Math.floor(x / d)); };
  F.POWER = function (a) { return Math.pow(num(a[0]), num(a[1])); };
  F.SQRT = function (a) { var x = num(a[0]); if (x < 0) throw new XErr('#NUM!'); return Math.sqrt(x); };
  F.EXP = function (a) { return Math.exp(num(a[0])); };
  F.LN = function (a) { var x = num(a[0]); if (x <= 0) throw new XErr('#NUM!'); return Math.log(x); };
  F.LOG10 = function (a) { var x = num(a[0]); if (x <= 0) throw new XErr('#NUM!'); return Math.log10(x); };
  F.PI = function () { return Math.PI; };
  F.RAND = function () { return Math.random(); };
  F.RANDBETWEEN = function (a) { var lo = Math.ceil(num(a[0])), hi = Math.floor(num(a[1])); return lo + Math.floor(Math.random() * (hi - lo + 1)); };
  // logique
  F.IF = function (n, cx) { var c = bool(scalar(ev(n[0], cx))); if (c) return n[1] ? ev(n[1], cx) : true; return n[2] ? ev(n[2], cx) : false; };
  F.IFERROR = function (n, cx) { try { var v = ev(n[0], cx); if (v instanceof Rng) v = first(v); if (isErr(v)) throw v; return v; } catch (e) { if (e instanceof XErr) return n[1] ? ev(n[1], cx) : ''; throw e; } };
  F.IFNA = function (n, cx) { try { var v = ev(n[0], cx); if (isErr(v)) throw v; return v; } catch (e) { if (e instanceof XErr && e.c === '#N/A') return ev(n[1], cx); throw e; } };
  F.IFS = function (n, cx) { for (var i = 0; i + 1 < n.length; i += 2) if (bool(scalar(ev(n[i], cx)))) return ev(n[i + 1], cx); throw new XErr('#N/A'); };
  F.SWITCH = function (n, cx) { var v = scalar(ev(n[0], cx)); for (var i = 1; i + 1 < n.length; i += 2) if (cmp(v, scalar(ev(n[i], cx))) === 0) return ev(n[i + 1], cx); if ((n.length - 1) % 2 === 1) return ev(n[n.length - 1], cx); throw new XErr('#N/A'); };
  F.CHOOSE = function (n, cx) { var i = Math.floor(num(scalar(ev(n[0], cx)))); if (i < 1 || i >= n.length) throw new XErr('#VALUE!'); return ev(n[i], cx); };
  F.AND = function (a) { var r = true; flat(a, true).forEach(function (y) { if (!bool(y)) r = false; }); return r; };
  F.OR = function (a) { var r = false; flat(a, true).forEach(function (y) { if (bool(y)) r = true; }); return r; };
  F.NOT = function (a) { return !bool(scalar(a[0])); };
  F.TRUE = function () { return true; }; F.FALSE = function () { return false; };
  F.ISBLANK = function (a) { var v = a[0] instanceof Rng ? first(a[0]) : a[0]; return v === null || v === ''; };
  F.ISNUMBER = function (a) { var v = scalar(a[0]); return typeof v === 'number' || v instanceof Date; };
  F.ISTEXT = function (a) { var v = scalar(a[0]); return typeof v === 'string' && v !== ''; };
  F.ISERROR = function (a) { var v = a[0] instanceof Rng ? first(a[0]) : a[0]; return isErr(v); };
  F.ISNA = function (a) { var v = a[0] instanceof Rng ? first(a[0]) : a[0]; return isErr(v) && v.c === '#N/A'; };
  // texte
  F.CONCATENATE = function (a) { return flat(a).map(str).join(''); }; F.CONCAT = F.CONCATENATE;
  F.TEXTJOIN = function (a) { var d = str(a[0]), skip = bool(a[1]); return flat(a.slice(2), skip).map(str).join(d); };
  F.LEFT = function (a) { return str(a[0]).slice(0, a[1] === undefined ? 1 : Math.max(0, num(a[1]))); };
  F.RIGHT = function (a) { var s = str(a[0]), n = a[1] === undefined ? 1 : Math.max(0, num(a[1])); return n === 0 ? '' : s.slice(-n); };
  F.MID = function (a) { var st = num(a[1]); if (st < 1) throw new XErr('#VALUE!'); return str(a[0]).substr(st - 1, Math.max(0, num(a[2]))); };
  F.LEN = function (a) { return str(a[0]).length; };
  F.UPPER = function (a) { return str(a[0]).toUpperCase(); };
  F.LOWER = function (a) { return str(a[0]).toLowerCase(); };
  F.PROPER = function (a) { return str(a[0]).toLowerCase().replace(/(^|[^A-Za-zÀ-ɏ])([A-Za-zÀ-ɏ])/g, function (m, p, c) { return p + c.toUpperCase(); }); };
  F.TRIM = function (a) { return str(a[0]).replace(/\s+/g, ' ').trim(); };
  F.REPT = function (a) { return new Array(Math.max(0, num(a[1])) + 1).join(str(a[0])); };
  F.EXACT = function (a) { return str(a[0]) === str(a[1]); };
  F.SUBSTITUTE = function (a) { var s = str(a[0]), o = str(a[1]), nw = str(a[2]); if (o === '') return s; if (a[3] === undefined) return s.split(o).join(nw); var k = num(a[3]), i = -1, idx = -1; while (k-- > 0) { idx = s.indexOf(o, i + 1); if (idx < 0) return s; i = idx; } return s.slice(0, idx) + nw + s.slice(idx + o.length); };
  F.REPLACE = function (a) { var s = str(a[0]), p = num(a[1]) - 1, l = num(a[2]); return s.slice(0, p) + str(a[3]) + s.slice(p + l); };
  F.FIND = function (a) { var i = str(a[1]).indexOf(str(a[0]), a[2] === undefined ? 0 : num(a[2]) - 1); if (i < 0) throw new XErr('#VALUE!'); return i + 1; };
  F.SEARCH = function (a) { var i = str(a[1]).toLowerCase().indexOf(str(a[0]).toLowerCase(), a[2] === undefined ? 0 : num(a[2]) - 1); if (i < 0) throw new XErr('#VALUE!'); return i + 1; };
  F.VALUE = function (a) { var v = scalar(a[0]); return num(v); };
  F.TEXT = function (a) { return text(a[0], a[1]); };
  // recherche
  F.VLOOKUP = function (a) {
    var key = scalar(a[0]), m = mat(a[1]), ci = num(a[2]), exact = a[3] !== undefined && a[3] !== null && !bool(a[3]);
    if (ci < 1 || ci > (m[0] ? m[0].length : 0)) throw new XErr('#REF!');
    var found = -1;
    for (var i = 0; i < m.length; i++) {
      var k = m[i][0]; if (isErr(k)) continue;
      if (exact) { if (typeof key === 'string' && typeof k === 'string' ? wild(key).test(k) : cmp(k, key) === 0 && (k !== null && k !== '')) { found = i; break; } }
      else if (typeof k === typeof key || (k instanceof Date) || (key instanceof Date)) { if (cmp(k, key) <= 0) found = i; else break; }
    }
    if (found < 0) throw new XErr('#N/A');
    var res = m[found][ci - 1]; if (isErr(res)) throw res; return res;
  };
  F.HLOOKUP = function (a) {
    var key = scalar(a[0]), m = mat(a[1]), ri = num(a[2]), exact = a[3] !== undefined && !bool(a[3]);
    var found = -1; for (var j = 0; j < m[0].length; j++) { var k = m[0][j]; if (exact ? cmp(k, key) === 0 : cmp(k, key) <= 0) { found = j; if (exact) break; } else if (!exact) break; }
    if (found < 0 || ri < 1 || ri > m.length) throw new XErr('#N/A'); return m[ri - 1][found];
  };
  F.INDEX = function (a) {
    var m = mat(a[0]), r = a[1] === undefined || a[1] === null ? 1 : num(a[1]), c = a[2] === undefined || a[2] === null ? 1 : num(a[2]);
    if (m.length === 1 && a[2] === undefined) { c = r; r = 1; }
    if (r < 1 || c < 1 || r > m.length || c > (m[0] ? m[0].length : 0)) throw new XErr('#REF!');
    var v = m[r - 1][c - 1]; if (isErr(v)) throw v; return v;
  };
  F.MATCH = function (a) {
    var key = scalar(a[0]), flatv = flat([a[1]]).length === 0 ? [] : mat(a[1]).reduce(function (x, y) { return x.concat(y); }, []), t = a[2] === undefined ? 1 : num(a[2]), idx = -1;
    if (t === 0) { for (var i = 0; i < flatv.length; i++) if (typeof key === 'string' && typeof flatv[i] === 'string' ? wild(key).test(flatv[i]) : cmp(flatv[i], key) === 0 && flatv[i] !== null) { idx = i; break; } }
    else if (t > 0) { for (i = 0; i < flatv.length; i++) { if (cmp(flatv[i], key) <= 0) idx = i; else break; } }
    else { for (i = 0; i < flatv.length; i++) { if (cmp(flatv[i], key) >= 0) idx = i; else break; } }
    if (idx < 0) throw new XErr('#N/A'); return idx + 1;
  };
  F.ROWS = function (a) { return mat(a[0]).length; };
  F.COLUMNS = function (a) { var m = mat(a[0]); return m[0] ? m[0].length : 0; };
  // dates
  F.TODAY = function () { var p = parts(Date.now()); return new Date(wallToInstant(Date.UTC(p.y, p.M - 1, p.d))); };
  F.NOW = function () { return new Date(); };
  F.DATE = function (a) { return new Date(wallToInstant(Date.UTC(num(a[0]), num(a[1]) - 1, num(a[2])))); };
  F.YEAR = function (a) { return parts(toDate(scalar(a[0])).getTime()).y; };
  F.MONTH = function (a) { return parts(toDate(scalar(a[0])).getTime()).M; };
  F.DAY = function (a) { return parts(toDate(scalar(a[0])).getTime()).d; };
  F.HOUR = function (a) { return parts(toDate(scalar(a[0])).getTime()).H; };
  F.MINUTE = function (a) { return parts(toDate(scalar(a[0])).getTime()).m; };
  F.SECOND = function (a) { return parts(toDate(scalar(a[0])).getTime()).s; };
  F.WEEKDAY = function (a) { var p = parts(toDate(scalar(a[0])).getTime()), wd = new Date(Date.UTC(p.y, p.M - 1, p.d)).getUTCDay(), t = a[1] === undefined ? 1 : num(a[1]); return t === 2 ? (wd + 6) % 7 + 1 : t === 3 ? (wd + 6) % 7 : wd + 1; };
  F.DAYS = function (a) { var e = toDate(scalar(a[0])), s = toDate(scalar(a[1])), pe = parts(e.getTime()), ps = parts(s.getTime()); return serialDay(pe.y, pe.M, pe.d) - serialDay(ps.y, ps.M, ps.d); };
  F.EDATE = function (a) { var p = parts(toDate(scalar(a[0])).getTime()), mo = p.M - 1 + num(a[1]), last = new Date(Date.UTC(p.y, mo + 1, 0)).getUTCDate(); return new Date(wallToInstant(Date.UTC(p.y, mo, Math.min(p.d, last)))); };
  F.EOMONTH = function (a) { var p = parts(toDate(scalar(a[0])).getTime()); return new Date(wallToInstant(Date.UTC(p.y, p.M - 1 + num(a[1]) + 1, 0))); };
  F.DATEDIF = function (a) {
    var s = parts(toDate(scalar(a[0])).getTime()), e = parts(toDate(scalar(a[1])).getTime()), u = str(a[2]).toUpperCase();
    var months = (e.y - s.y) * 12 + (e.M - s.M) - (e.d < s.d ? 1 : 0);
    if (u === 'D') return serialDay(e.y, e.M, e.d) - serialDay(s.y, s.M, s.d);
    if (u === 'M') return months; if (u === 'Y') return Math.floor(months / 12);
    throw new XErr('#NUM!');
  };
  // ───────── Tableaux : diffusion (ARRAYFORMULA) et fonctions étendues ─────────
  function bcast(args, f) {
    var rows = 1, cols = 1;
    args.forEach(function (a) { if (a instanceof Rng) { rows = Math.max(rows, a.v.length); cols = Math.max(cols, a.v[0] ? a.v[0].length : 1); } });
    var out = [];
    for (var i = 0; i < rows; i++) {
      var row = [];
      for (var j = 0; j < cols; j++) {
        var xs = args.map(function (a) { if (!(a instanceof Rng)) return a; var r = a.v.length === 1 ? 0 : i, c = (a.v[0] && a.v[0].length === 1) ? 0 : j; return (a.v[r] && a.v[r][c] !== undefined) ? a.v[r][c] : new XErr('#N/A'); });
        try { row.push(f(xs)); } catch (e) { if (e instanceof XErr) row.push(e); else throw e; }
      }
      out.push(row);
    }
    return new Rng(out);
  }
  function binop(op, a, b) {
    switch (op) {
      case '+': { var x1 = num(a), y1 = num(b), r1 = x1 + y1; return Math.abs(r1) <= 9.2e-16 * Math.max(Math.abs(x1), Math.abs(y1)) ? 0 : r1; }
      case '-': { var x2 = num(a), y2 = num(b), r2 = x2 - y2; return Math.abs(r2) <= 9.2e-16 * Math.max(Math.abs(x2), Math.abs(y2)) ? 0 : r2; }
      case '*': return num(a) * num(b);
      case '/': { var d = num(b); if (d === 0) throw new XErr('#DIV/0!'); return num(a) / d; }
      case '^': { var r = Math.pow(num(a), num(b)); if (!isFinite(r)) throw new XErr('#NUM!'); return r; }
      case '&': return str(a) + str(b);
      case '=': return cmp(a, b) === 0; case '<>': return cmp(a, b) !== 0;
      case '<': return cmp(a, b) < 0; case '>': return cmp(a, b) > 0;
      case '<=': return cmp(a, b) <= 0; case '>=': return cmp(a, b) >= 0;
    }
    throw new XErr('#ERROR!');
  }
  var LIFT = {}; 'ABS ROUND ROUNDUP ROUNDDOWN INT SQRT LEFT RIGHT MID LEN UPPER LOWER PROPER TRIM TEXT VALUE SUBSTITUTE ISBLANK ISNUMBER ISTEXT ISERROR ISNA NOT YEAR MONTH DAY HOUR MINUTE SECOND WEEKDAY DATE REPT EXACT FIND SEARCH MOD POWER SIGN EDATE EOMONTH DATEVALUE CODE CHAR REGEXMATCH REGEXEXTRACT REGEXREPLACE ISEVEN ISODD ISLOGICAL ISNONTEXT TO_TEXT CLEAN T N'.split(' ').forEach(function (k) { LIFT[k] = 1; });
  var LIFTARG = { VLOOKUP: [0], HLOOKUP: [0], MATCH: [0], COUNTIF: [1], SUMIF: [1], AVERAGEIF: [1] };

  function isRng(x) { return x instanceof Rng; }
  function sc(x) { return num(scalar(x)); }
  function vec(a) { var m = mat(a), o = []; m.forEach(function (r) { r.forEach(function (x) { o.push(x); }); }); return o; }
  function numVec(a) { return nums([a]); }
  function mean(v) { return v.reduce(function (x, y) { return x + y; }, 0) / v.length; }
  function varS(v, pop) { if (v.length < (pop ? 1 : 2)) throw new XErr('#DIV/0!'); var m = mean(v), s = 0; v.forEach(function (x) { s += (x - m) * (x - m); }); return s / (v.length - (pop ? 0 : 1)); }
  F.SUMSQ = function (a) { var s = 0; eachNum(a, function (x) { s += x * x; }); return eps(s); };
  function ifsMatch(a, first) { var rc = []; for (var i = first; i + 1 < a.length; i += 2) rc.push([a[i], a[i + 1]]); return pairsMatch(rc); }
  F.MAXIFS = function (a) { var m = null; ifsMatch(a, 1).forEach(function (p) { var x = pick(a[0], p); if (typeof x === 'number' && (m === null || x > m)) m = x; }); return m === null ? 0 : m; };
  F.MINIFS = function (a) { var m = null; ifsMatch(a, 1).forEach(function (p) { var x = pick(a[0], p); if (typeof x === 'number' && (m === null || x < m)) m = x; }); return m === null ? 0 : m; };
  F.AVERAGEIFS = function (a) { var s = 0, c = 0; ifsMatch(a, 1).forEach(function (p) { var x = pick(a[0], p); if (typeof x === 'number') { s += x; c++; } }); if (!c) throw new XErr('#DIV/0!'); return eps(s / c); };
  F.COUNTUNIQUE = function (a) { var seen = {}, c = 0; flat(a, true).forEach(function (x) { if (x === null || x === '') return; var k = typeof x + ':' + (typeof x === 'string' ? x.toLowerCase() : (x instanceof Date ? +x : x)); if (!seen[k]) { seen[k] = 1; c++; } }); return c; };
  F.SUBTOTAL = function (a) {
    var code = Math.floor(sc(a[0])); if (code > 100) code -= 100; var rest = a.slice(1);
    switch (code) {
      case 1: return F.AVERAGE(rest); case 2: return F.COUNT(rest); case 3: return F.COUNTA(rest); case 4: return F.MAX(rest); case 5: return F.MIN(rest);
      case 6: return F.PRODUCT(rest); case 7: return Math.sqrt(varS(nums(rest), false)); case 8: return Math.sqrt(varS(nums(rest), true)); case 9: return F.SUM(rest);
      case 10: return varS(nums(rest), false); case 11: return varS(nums(rest), true);
    }
    throw new XErr('#VALUE!');
  };
  F.MROUND = function (a) { var x = sc(a[0]), m = sc(a[1]); if (m === 0) return 0; if (x * m < 0) throw new XErr('#NUM!'); return eps(roundTo(x / m, 0) * m); };
  F.ODD = function (a) { var x = sc(a[0]), s = x < 0 ? -1 : 1, v = Math.ceil(Math.abs(x)); if (v % 2 === 0) v++; return s * v; };
  F.EVEN = function (a) { var x = sc(a[0]), s = x < 0 ? -1 : 1, v = Math.ceil(Math.abs(x)); if (v % 2 === 1) v++; return s * v; };
  F.FACT = function (a) { var n = Math.floor(sc(a[0])); if (n < 0 || n > 170) throw new XErr('#NUM!'); var r = 1; for (var i = 2; i <= n; i++) r *= i; return r; };
  F.COMBIN = function (a) { var n = Math.floor(sc(a[0])), k = Math.floor(sc(a[1])); if (n < 0 || k < 0 || k > n) throw new XErr('#NUM!'); var r = 1; for (var i = 1; i <= k; i++) r = r * (n - k + i) / i; return Math.round(r); };
  function gcd2(x, y) { x = Math.abs(x); y = Math.abs(y); while (y) { var t = x % y; x = y; y = t; } return x; }
  F.GCD = function (a) { var v = nums(a).map(Math.floor); return v.reduce(gcd2, 0); };
  F.LCM = function (a) { var v = nums(a).map(Math.floor); return v.reduce(function (x, y) { return x === 0 || y === 0 ? 0 : Math.abs(x * y) / gcd2(x, y); }, 1); };
  F.QUOTIENT = function (a) { var d = sc(a[1]); if (d === 0) throw new XErr('#DIV/0!'); return Math.trunc(sc(a[0]) / d); };
  F.LOG = function (a) { var x = sc(a[0]), b = a[1] === undefined ? 10 : sc(a[1]); if (x <= 0 || b <= 0 || b === 1) throw new XErr('#NUM!'); return eps(Math.log(x) / Math.log(b)); };
  F.SIN = function (a) { return Math.sin(sc(a[0])); }; F.COS = function (a) { return Math.cos(sc(a[0])); }; F.TAN = function (a) { return Math.tan(sc(a[0])); };
  F.ASIN = function (a) { var x = sc(a[0]); if (x < -1 || x > 1) throw new XErr('#NUM!'); return Math.asin(x); }; F.ACOS = function (a) { var x = sc(a[0]); if (x < -1 || x > 1) throw new XErr('#NUM!'); return Math.acos(x); };
  F.ATAN = function (a) { return Math.atan(sc(a[0])); }; F.ATAN2 = function (a) { return Math.atan2(sc(a[1]), sc(a[0])); };
  F.DEGREES = function (a) { return sc(a[0]) * 180 / Math.PI; }; F.RADIANS = function (a) { return sc(a[0]) * Math.PI / 180; };
  F.STDEV = function (a) { return Math.sqrt(varS(nums(a), false)); }; F['STDEV.S'] = F.STDEV; F.STDEVP = function (a) { return Math.sqrt(varS(nums(a), true)); }; F['STDEV.P'] = F.STDEVP;
  F.VAR = function (a) { return varS(nums(a), false); }; F['VAR.S'] = F.VAR; F.VARP = function (a) { return varS(nums(a), true); }; F['VAR.P'] = F.VARP;
  F.MODE = function (a) { var v = nums(a), best = null, bc = 1, cnt = {}; v.forEach(function (x) { cnt[x] = (cnt[x] || 0) + 1; }); v.forEach(function (x) { if (cnt[x] > bc) { bc = cnt[x]; best = x; } }); if (best === null) throw new XErr('#N/A'); return best; };
  function pct(v, k) { v = v.slice().sort(function (x, y) { return x - y; }); if (!v.length || k < 0 || k > 1) throw new XErr('#NUM!'); var p = k * (v.length - 1), lo = Math.floor(p), hi = Math.ceil(p); return eps(v[lo] + (v[hi] - v[lo]) * (p - lo)); }
  F.PERCENTILE = function (a) { return pct(numVec(a[0]), sc(a[1])); };
  F.QUARTILE = function (a) { var q = Math.floor(sc(a[1])); if (q < 0 || q > 4) throw new XErr('#NUM!'); return pct(numVec(a[0]), q / 4); };
  F.RANK = function (a) { var x = sc(a[0]), v = numVec(a[1]), asc = a[2] !== undefined && a[2] !== null && bool(a[2]); if (v.indexOf(x) < 0) throw new XErr('#N/A'); return 1 + v.filter(function (y) { return asc ? y < x : y > x; }).length; };
  function pairsXY(a, b) { var x = vec(a), y = vec(b); if (x.length !== y.length) throw new XErr('#N/A'); var X = [], Y = []; for (var i = 0; i < x.length; i++) if (typeof x[i] === 'number' && typeof y[i] === 'number') { X.push(x[i]); Y.push(y[i]); } if (X.length < 2) throw new XErr('#DIV/0!'); return [X, Y]; }
  function reg(a, b) { var p = pairsXY(a, b), mx = mean(p[0]), my = mean(p[1]), sxy = 0, sxx = 0, syy = 0; p[0].forEach(function (x, i) { sxy += (x - mx) * (p[1][i] - my); sxx += (x - mx) * (x - mx); syy += (p[1][i] - my) * (p[1][i] - my); }); return { mx: mx, my: my, sxy: sxy, sxx: sxx, syy: syy }; }
  F.CORREL = function (a) { var r = reg(a[0], a[1]); if (!r.sxx || !r.syy) throw new XErr('#DIV/0!'); return eps(r.sxy / Math.sqrt(r.sxx * r.syy)); };
  F.SLOPE = function (a) { var r = reg(a[1], a[0]); if (!r.sxx) throw new XErr('#DIV/0!'); return eps(r.sxy / r.sxx); };
  F.INTERCEPT = function (a) { var r = reg(a[1], a[0]); if (!r.sxx) throw new XErr('#DIV/0!'); return eps(r.my - (r.sxy / r.sxx) * r.mx); };
  F.XOR = function (a) { var c = 0; flat(a, true).forEach(function (x) { if (typeof x === 'string') return; if (bool(x)) c++; }); return c % 2 === 1; };
  F.AND = function (a) { var r = true, any = false; a.forEach(function (x) { if (x instanceof Rng) x.v.forEach(function (row) { row.forEach(function (y) { if (isErr(y)) throw y; if (y === null || y === '' || typeof y === 'string') return; any = true; if (!bool(y)) r = false; }); }); else { any = true; if (!bool(scalar(x))) r = false; } }); if (!any) throw new XErr('#VALUE!'); return r; };
  F.OR = function (a) { var r = false, any = false; a.forEach(function (x) { if (x instanceof Rng) x.v.forEach(function (row) { row.forEach(function (y) { if (isErr(y)) throw y; if (y === null || y === '' || typeof y === 'string') return; any = true; if (bool(y)) r = true; }); }); else { any = true; if (bool(scalar(x))) r = true; } }); if (!any) throw new XErr('#VALUE!'); return r; };
  // texte
  F.CHAR = function (a) { var n = Math.floor(sc(a[0])); if (n < 1 || n > 1114111) throw new XErr('#VALUE!'); return String.fromCodePoint(n); }; F.UNICHAR = F.CHAR;
  F.CODE = function (a) { var s = str(scalar(a[0])); if (!s) throw new XErr('#VALUE!'); return s.codePointAt(0); }; F.UNICODE = F.CODE;
  F.CLEAN = function (a) { return str(scalar(a[0])).replace(/[\x00-\x1f]/g, ''); };
  F.T = function (a) { var v = scalar(a[0]); return typeof v === 'string' ? v : ''; };
  F.N = function (a) { var v = scalar(a[0]); return typeof v === 'number' ? v : v instanceof Date ? toSerial(v) : v === true ? 1 : 0; };
  F.TO_TEXT = function (a) { return str(scalar(a[0])); };
  F.JOIN = function (a) { return flat(a.slice(1)).map(str).join(str(a[0])); };
  function numify(s) { return /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ? parseFloat(s) : s; }
  F.SPLIT = function (a) {
    var s = str(scalar(a[0])), d = str(scalar(a[1])), each = a[2] === undefined ? true : bool(a[2]), rm = a[3] === undefined ? true : bool(a[3]);
    if (d === '') return new Rng([[s]]);
    var parts2; if (each && d.length > 1) { var cls = d.split('').map(function (ch) { return ch.replace(/[\\\]\[\^-]/g, '\\$&'); }).join(''); parts2 = s.split(new RegExp('[' + cls + ']')); } else parts2 = s.split(d);
    if (rm) parts2 = parts2.filter(function (x) { return x !== ''; }); if (!parts2.length) parts2 = [''];
    return new Rng([parts2.map(numify)]);
  };
  function mkRe(p, f) { try { return new RegExp(str(p), f || ''); } catch (e) { throw new XErr('#VALUE!'); } }
  F.REGEXMATCH = function (a) { return mkRe(a[1]).test(str(scalar(a[0]))); };
  F.REGEXEXTRACT = function (a) { var m = mkRe(a[1]).exec(str(scalar(a[0]))); if (!m) throw new XErr('#N/A'); if (m.length === 1) return numify(m[0]); if (m.length === 2) return numify(m[1] === undefined ? '' : m[1]); return new Rng([m.slice(1).map(function (x) { return numify(x === undefined ? '' : x); })]); };
  F.REGEXREPLACE = function (a) { return str(scalar(a[0])).replace(mkRe(a[1], 'g'), str(scalar(a[2]))); };
  F.ISEMAIL = function (a) { return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(str(scalar(a[0]))); };
  F.ISURL = function (a) { return /^(https?|ftp):\/\/[^\s/$.?#][^\s]*$/i.test(str(scalar(a[0]))); };
  F.FIXED = function (a) { var d = a[1] === undefined ? 2 : Math.floor(sc(a[1])), x = roundTo(sc(a[0]), d), s = Math.abs(x).toFixed(Math.max(0, d)); if (!(a[2] !== undefined && bool(a[2]))) s = s.replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, ','); return (x < 0 ? '-' : '') + s; };
  F.NUMBERVALUE = function (a) { var dec = a[1] === undefined ? '.' : str(a[1]), grp = a[2] === undefined ? ',' : str(a[2]), s = str(scalar(a[0])).replace(/\s/g, ''); if (grp) s = s.split(grp).join(''); if (dec !== '.') s = s.split(dec).join('.'); var pc = /%+$/.exec(s); if (pc) s = s.slice(0, -pc[0].length); if (s === '') return 0; if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) throw new XErr('#VALUE!'); var v = parseFloat(s); if (pc) v /= Math.pow(100, pc[0].length); return v; };
  F.HYPERLINK = function (a) { return a[1] === undefined || a[1] === null ? str(scalar(a[0])) : str(scalar(a[1])); };
  // recherche
  function approxIdx(keys, key, mode) {
    var found = -1;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i]; if (isErr(k) || k === null || k === '') continue;
      var c = typeof k === 'string' && typeof key === 'string' ? (mode === 2 ? (wild(key).test(k) ? 0 : 1) : cmp(k, key)) : (typeRank(k) !== typeRank(key) && !(k instanceof Date) && !(key instanceof Date) ? NaN : cmp(k, key));
      if (c === 0) return i;
      if (mode === -1 && c < 0 && (found < 0 || cmp(k, keys[found]) > 0)) found = i;
      if (mode === 1 && c > 0 && (found < 0 || cmp(k, keys[found]) < 0)) found = i;
    }
    return mode === -1 || mode === 1 ? found : -1;
  }
  F.XLOOKUP = function (a) {
    var key = scalar(a[0]), lk = mat(a[1]), res = mat(a[2]), mode = a[4] === undefined || a[4] === null ? 0 : sc(a[4]), back = a[5] !== undefined && a[5] !== null && sc(a[5]) < 0;
    var horiz = lk.length === 1 && lk[0].length > 1, keys = horiz ? lk[0] : lk.map(function (r) { return r[0]; }), idx = -1;
    if (back) { var rk = keys.slice().reverse(), j = approxIdx(rk, key, mode); idx = j < 0 ? -1 : keys.length - 1 - j; if (mode === 0 || mode === 2) { for (var i = keys.length - 1; i >= 0; i--) if (approxIdx([keys[i]], key, mode) === 0) { idx = i; break; } } }
    else idx = approxIdx(keys, key, mode);
    if (idx < 0) { if (a[3] !== undefined && a[3] !== null) return a[3]; throw new XErr('#N/A'); }
    if (horiz) { if (res.length === 1) return res[0][idx]; return new Rng(res.map(function (r) { return [r[idx]]; })); }
    var row = res[idx]; if (!row) throw new XErr('#N/A'); return row.length === 1 ? row[0] : new Rng([row]);
  };
  F.LOOKUP = function (a) {
    var key = scalar(a[0]), sm = mat(a[1]), horiz = sm.length === 1, keys = horiz ? sm[0] : sm.map(function (r) { return r[0]; }), idx = -1;
    for (var i = 0; i < keys.length; i++) { if (keys[i] === null || keys[i] === '' || isErr(keys[i])) continue; if (typeRank(keys[i]) !== typeRank(key)) continue; if (cmp(keys[i], key) <= 0) idx = i; else break; }
    if (idx < 0) throw new XErr('#N/A');
    var rv = a[2] === undefined ? sm : mat(a[2]), rh = rv.length === 1 && (horiz || a[2] !== undefined && rv[0].length > 1); var out = (a[2] === undefined) ? (horiz ? sm[0][keys.length - 1] : sm[idx][sm[0].length - 1]) : (rh ? rv[0][idx] : (rv[idx] || [])[0]);
    if (out === undefined) throw new XErr('#N/A'); return out;
  };
  F.TRANSPOSE = function (a) { var m = mat(a[0]), out = []; for (var j = 0; j < (m[0] ? m[0].length : 0); j++) { var r = []; for (var i = 0; i < m.length; i++) r.push(m[i][j]); out.push(r); } return new Rng(out); };
  F.SEQUENCE = function (a) { var R = Math.floor(sc(a[0])), C = a[1] === undefined || a[1] === null ? 1 : Math.floor(sc(a[1])), st = a[2] === undefined || a[2] === null ? 1 : sc(a[2]), sp = a[3] === undefined || a[3] === null ? 1 : sc(a[3]); if (R < 1 || C < 1 || R * C > 100000) throw new XErr('#VALUE!'); var out = [], v = st; for (var i = 0; i < R; i++) { var row = []; for (var j = 0; j < C; j++) { row.push(v); v += sp; } out.push(row); } return new Rng(out); };
  F.FLATTEN = function (a) { var out = []; a.forEach(function (x) { mat(x).forEach(function (r) { r.forEach(function (y) { if (y !== null && y !== '') out.push([y]); }); }); }); if (!out.length) out.push(['']); return new Rng(out); };
  // ── IMPORTRANGE / QUERY / IMPORT* ──
  E.resolver = null; E.net = {}; E.pending = {};
  function netGet(url) { var h = E.net[url]; if (h && Date.now() - h.t < 300000) { if (h.err) throw new XErr('#N/A'); return h.body; } E.pending[url] = 1; throw new XErr('#N/A'); }
  F.IMPORTRANGE = function (a) {
    var key = str(a[0]), id = (/\/d\/([\w-]+)/.exec(key) || [0, key])[1].trim(), ss2 = E.resolver ? E.resolver(id) : null;
    if (!ss2) throw new XErr('#REF!');
    var m = /^(?:(?:'((?:[^']|'')+)'|([^!]+))!)?\$?([A-Za-z]{1,3})\$?(\d*)(?::\$?([A-Za-z]{1,3})\$?(\d*))?$/.exec(str(a[1]).trim());
    if (!m) throw new XErr('#REF!');
    var sn = m[1] ? m[1].replace(/''/g, "'") : m[2], sh2 = sn ? findSheet(ss2, sn) : ss2.sheets[0]; if (!sh2) throw new XErr('#REF!');
    var c1 = colToNum(m[3]), r1 = m[4] ? +m[4] : 1, c2 = m[5] ? colToNum(m[5]) : c1, r2 = m[6] ? +m[6] : (m[5] ? lastRow(sh2) : (m[4] ? r1 : lastRow(sh2)));
    if (!m[5] && m[4]) { c2 = c1; r2 = r1; }
    if (r2 < r1 || c2 < c1 || (r2 - r1 + 1) * (c2 - c1 + 1) > 400000) throw new XErr('#REF!');
    var out = []; for (var r = r1; r <= r2; r++) { var row = []; for (var c = c1; c <= c2; c++) { var v = cellVal(ss2, sh2, r, c); row.push(v === null || v === undefined ? '' : v); } out.push(row); }
    return new Rng(out);
  };
  function parseCSV(t, sep) {
    var rows = [], row = [], cur = '', q = false, i = 0;
    if (!sep) { var l1 = t.split('\n')[0]; sep = (l1.split(';').length > l1.split(',').length) ? ';' : (l1.split('\t').length > 1 ? '\t' : ','); }
    for (; i < t.length; i++) {
      var ch = t.charAt(i);
      if (q) { if (ch === '"') { if (t.charAt(i + 1) === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true; else if (ch === sep) { row.push(cur); cur = ''; } else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (ch !== '\r') cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    var w = 0; rows.forEach(function (r) { if (r.length > w) w = r.length; });
    return rows.map(function (r) { var o = r.map(function (x) { var n = x.trim() !== '' && isFinite(Number(x.replace(',', '.'))) ? Number(x.replace(',', '.')) : x; return n; }); while (o.length < w) o.push(''); return o; });
  }
  F.IMPORTDATA = function (a) { return new Rng(parseCSV(netGet(str(a[0])), a[1] ? str(a[1]) : null)); };
  function htmlText(h) { return h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim(); }
  function cellNum(x) { var n = x.replace(/\s/g, '').replace(',', '.'); return n !== '' && isFinite(Number(n)) ? Number(n) : x; }
  F.IMPORTHTML = function (a) {
    var html = netGet(str(a[0])), kind = str(a[1]).toLowerCase(), idx = Math.max(1, Math.floor(num(a[2] === undefined ? 1 : a[2])));
    if (kind === 'table') {
      var tabs = html.match(/<table[\s\S]*?<\/table>/gi) || []; if (!tabs[idx - 1]) throw new XErr('#N/A');
      var rows = (tabs[idx - 1].match(/<tr[\s\S]*?<\/tr>/gi) || []).map(function (tr) { return (tr.match(/<t[hd][\s\S]*?<\/t[hd]>/gi) || []).map(function (td) { return cellNum(htmlText(td)); }); });
      var w = 0; rows.forEach(function (r) { if (r.length > w) w = r.length; }); rows.forEach(function (r) { while (r.length < w) r.push(''); }); if (!rows.length) throw new XErr('#N/A'); return new Rng(rows);
    }
    var ls = html.match(/<[uo]l[\s\S]*?<\/[uo]l>/gi) || []; if (!ls[idx - 1]) throw new XErr('#N/A');
    return new Rng((ls[idx - 1].match(/<li[\s\S]*?<\/li>/gi) || []).map(function (li) { return [htmlText(li)]; }));
  };
  F.IMPORTXML = function (a) {
    var html = netGet(str(a[0])), xp = str(a[1]).trim(), m, out = [];
    if ((m = /^\/\/(\w+|\*)(?:\[@(\w+)=['"]([^'"]*)['"]\])?(?:\/@(\w+)|\/text\(\))?$/.exec(xp))) {
      var tag = m[1], re = new RegExp('<' + (tag === '*' ? '[a-zA-Z][\\w:-]*' : tag) + '(\\s[^>]*)?>([\\s\\S]*?)<\\/' + (tag === '*' ? '[a-zA-Z][\\w:-]*' : tag) + '>|<' + (tag === '*' ? '[a-zA-Z][\\w:-]*' : tag) + '(\\s[^>]*)?\\/?>', 'gi'), x;
      while ((x = re.exec(html))) {
        var attrs = x[1] || x[3] || '';
        if (m[2]) { var am = new RegExp('\\b' + m[2] + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(attrs); if (!am || am[1] !== m[3]) continue; }
        if (m[4]) { var vm = new RegExp('\\b' + m[4] + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(attrs); if (vm) out.push([vm[1]]); }
        else out.push([cellNum(htmlText(x[2] || ''))]);
      }
    } else throw new XErr('#VALUE!');
    if (!out.length) throw new XErr('#N/A'); return new Rng(out);
  };
  F.QUERY = function (a) {
    var data = mat(a[0]).map(function (r) { return r.slice(); }), q = str(a[1]), w = data.length ? data[0].length : 0;
    var hdr = (a.length > 2 && a[2] !== '' && a[2] !== undefined && a[2] !== null) ? Math.max(0, Math.floor(num(a[2]))) : (data.length > 1 && data[0].every(function (x) { return typeof x === 'string' && x !== ''; }) ? 1 : 0);
    var head = hdr ? data[0] : null, rows = data.slice(hdr);
    function ci(t) { t = t.trim(); var m = /^col(\d+)$/i.exec(t); if (m) return +m[1] - 1; if (/^[A-Za-z]{1,3}$/.test(t)) return colToNum(t) - 1; throw new XErr('#VALUE!'); }
    function lbl(i) { return head && head[i] !== '' && head[i] !== undefined ? head[i] : numToCol(i + 1); }
    // découpage en clauses (hors guillemets)
    var KW = ['select', 'where', 'group by', 'pivot', 'order by', 'limit', 'offset', 'label', 'format'], cl = {}, pos = [], inq = null, i;
    for (i = 0; i < q.length; i++) { var ch = q.charAt(i); if (inq) { if (ch === inq) inq = null; continue; } if (ch === '"' || ch === "'") { inq = ch; continue; }
      if (i === 0 || /\s/.test(q.charAt(i - 1))) { var rest = q.slice(i).toLowerCase(); for (var k = 0; k < KW.length; k++) if (rest.indexOf(KW[k]) === 0 && /\s|$/.test(rest.charAt(KW[k].length) || ' ')) { pos.push([i, KW[k]]); i += KW[k].length - 1; break; } } }
    pos.forEach(function (p, j) { cl[p[1]] = q.slice(p[0] + p[1].length, j + 1 < pos.length ? pos[j + 1][0] : q.length).trim(); });
    function splitTop(t, sep) { var out = [], cur = '', iq = null, d = 0; for (var z = 0; z < t.length; z++) { var c = t.charAt(z); if (iq) { cur += c; if (c === iq) iq = null; continue; } if (c === '"' || c === "'") { iq = c; cur += c; continue; } if (c === '(') d++; if (c === ')') d--; if (c === sep && !d) { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; }
    function lit(t) { t = t.trim(); if (/^(['"])[\s\S]*\1$/.test(t)) return t.slice(1, -1); if (/^date\s+['"]/i.test(t)) return new Date(t.replace(/^date\s+['"]|['"]$/gi, '') + 'T00:00:00Z'); if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true'; if (isFinite(Number(t))) return Number(t); throw new XErr('#VALUE!'); }
    function cmpv(x) { return x instanceof Date ? x.getTime() : x; }
    function cond(t) {
      t = t.trim(); var m;
      if ((m = /^(.+?)\s+is\s+not\s+null$/i.exec(t))) { var c1 = ci(m[1]); return function (r) { return r[c1] !== '' && r[c1] !== null && r[c1] !== undefined; }; }
      if ((m = /^(.+?)\s+is\s+null$/i.exec(t))) { var c2 = ci(m[1]); return function (r) { return r[c2] === '' || r[c2] === null || r[c2] === undefined; }; }
      if ((m = /^(\S+)\s+(contains|starts\s+with|ends\s+with|matches|like)\s+([\s\S]+)$/i.exec(t))) { var c3 = ci(m[1]), op = m[2].toLowerCase().replace(/\s+/g, ' '), v = String(lit(m[3])).toLowerCase(), re = (op === 'matches') ? new RegExp('^(?:' + v + ')$', 'i') : (op === 'like' ? new RegExp('^' + v.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i') : null);
        return function (r) { var x = String(r[c3] === null || r[c3] === undefined ? '' : (r[c3] instanceof Date ? r[c3].toISOString() : r[c3])).toLowerCase(); return op === 'contains' ? x.indexOf(v) >= 0 : op === 'starts with' ? x.indexOf(v) === 0 : op === 'ends with' ? x.slice(-v.length) === v : re.test(x); }; }
      m = /^(\S+?)\s*(<=|>=|!=|<>|=|<|>)\s*([\s\S]+)$/.exec(t); if (!m) throw new XErr('#VALUE!');
      var c4 = ci(m[1]), o = m[2], rv = lit(m[3]);
      return function (r) { var x = r[c4]; if (x === '' || x === null || x === undefined) return o === '!=' || o === '<>' ? true : false; x = cmpv(x); var y = cmpv(rv); if (typeof x === 'string' && typeof y === 'string') { x = x.toLowerCase(); y = y.toLowerCase(); } else if (typeof x !== typeof y) return o === '!=' || o === '<>';
        return o === '=' ? x === y : (o === '!=' || o === '<>') ? x !== y : o === '<' ? x < y : o === '>' ? x > y : o === '<=' ? x <= y : x >= y; };
    }
    function parseWhere(t) { var ors = splitWord(t, 'or').map(function (p) { var ands = splitWord(p, 'and').map(function (c) { c = c.trim(); var neg = false; if (/^not\s+/i.test(c)) { neg = true; c = c.replace(/^not\s+/i, ''); } if (c.charAt(0) === '(' && c.slice(-1) === ')') { var inner = parseWhere(c.slice(1, -1)); return neg ? function (r) { return !inner(r); } : inner; } var f = cond(c); return neg ? function (r) { return !f(r); } : f; }); return function (r) { return ands.every(function (f) { return f(r); }); }; }); return function (r) { return ors.some(function (f) { return f(r); }); }; }
    function splitWord(t, w) { var out = [], cur = '', iq = null, d = 0, re = new RegExp('^\\s' + w + '\\s', 'i'); for (var z = 0; z < t.length; z++) { var c = t.charAt(z); if (iq) { cur += c; if (c === iq) iq = null; continue; } if (c === '"' || c === "'") { iq = c; cur += c; continue; } if (c === '(') d++; if (c === ')') d--; if (!d && re.test(t.slice(z - 1 < 0 ? 0 : z - 1 + 0)) && z > 0 && /\s/.test(t.charAt(z - 1)) === false) { /* garde */ } if (!d && z > 0 && /\s/.test(t.charAt(z)) && re.test(t.slice(z))) { out.push(cur); cur = ''; z += w.length + 1; continue; } cur += c; } out.push(cur); return out; }
    if (cl.where) { var wf = parseWhere(cl.where); rows = rows.filter(wf); }
    // select
    var items = cl.select && cl.select !== '*' ? splitTop(cl.select, ',').map(function (x) { return x.trim(); }) : null, AG = /^(sum|avg|count|max|min)\s*\(\s*(\S+?)\s*\)$/i;
    var sel = items ? items.map(function (t) { var m = AG.exec(t); return m ? { agg: m[1].toLowerCase(), col: ci(m[2]) } : { col: ci(t) }; }) : Array.apply(null, Array(w)).map(function (_, j) { return { col: j }; });
    var hasAgg = sel.some(function (x) { return x.agg; }), outRows;
    function aggf(g, x) { var vals = g.map(function (r) { return r[x.col]; }).filter(function (v) { return v !== '' && v !== null && v !== undefined; }), nums = vals.filter(function (v) { return typeof v === 'number'; });
      switch (x.agg) { case 'count': return vals.length; case 'sum': return nums.reduce(function (p, c) { return p + c; }, 0); case 'avg': return nums.length ? nums.reduce(function (p, c) { return p + c; }, 0) / nums.length : ''; case 'max': return vals.length ? vals.reduce(function (p, c) { return cmpv(c) > cmpv(p) ? c : p; }) : ''; case 'min': return vals.length ? vals.reduce(function (p, c) { return cmpv(c) < cmpv(p) ? c : p; }) : ''; } }
    var groups;
    if (cl['group by'] || hasAgg) {
      var gcols = cl['group by'] ? splitTop(cl['group by'], ',').map(ci) : [], map = {}, order = [];
      rows.forEach(function (r) { var k = gcols.map(function (g) { return typeof r[g] + ':' + String(cmpv(r[g])); }).join('|'); if (!map[k]) { map[k] = []; order.push(k); } map[k].push(r); });
      if (!order.length && !gcols.length) { order = ['']; map[''] = []; }
      groups = order.map(function (k) { return map[k]; });
      outRows = groups.map(function (g) { return sel.map(function (x) { return x.agg ? aggf(g, x) : (g[0] ? g[0][x.col] : ''); }); });
    } else { outRows = rows.map(function (r) { return sel.map(function (x) { return r[x.col] === undefined ? '' : r[x.col]; }); }); }
    if (cl['order by']) {
      var ob = splitTop(cl['order by'], ',').map(function (t) { var m = /^(.+?)(?:\s+(asc|desc))?$/i.exec(t.trim()), e = m[1].trim(), am = AG.exec(e), idx; if (am) idx = sel.findIndex(function (x) { return x.agg === am[1].toLowerCase() && x.col === ci(am[2]); }); else { var cc = ci(e); idx = sel.findIndex(function (x) { return !x.agg && x.col === cc; }); } if (idx < 0) throw new XErr('#VALUE!'); return { i: idx, d: (m[2] || '').toLowerCase() === 'desc' ? -1 : 1 }; });
      outRows = outRows.map(function (r, n) { return { r: r, n: n }; }).sort(function (p, q2) { for (var z = 0; z < ob.length; z++) { var x = cmpv(p.r[ob[z].i]), y = cmpv(q2.r[ob[z].i]); if (x === y) continue; if (x === '' || x === undefined) return 1; if (y === '' || y === undefined) return -1; if (typeof x === 'string' && typeof y === 'string') { x = x.toLowerCase(); y = y.toLowerCase(); } var c = x < y ? -1 : 1; return c * ob[z].d; } return p.n - q2.n; }).map(function (o) { return o.r; });
    }
    if (cl.offset) outRows = outRows.slice(Math.max(0, parseInt(cl.offset, 10) || 0));
    if (cl.limit) outRows = outRows.slice(0, Math.max(0, parseInt(cl.limit, 10) || 0));
    var labels = {}; if (cl.label) splitTop(cl.label, ',').forEach(function (t) { var m = /^\s*(.+?)\s+(['"])([\s\S]*)\2\s*$/.exec(t); if (m) labels[m[1].trim().toLowerCase()] = m[3]; });
    var heads = sel.map(function (x, j) { var key = x.agg ? x.agg + '(' + numToCol(x.col + 1).toLowerCase() + ')' : numToCol(x.col + 1).toLowerCase(), k2 = items ? items[j].toLowerCase().replace(/\s+/g, '') : key; var lb = labels[k2] || labels[key] || labels[items ? items[j].toLowerCase() : key]; return lb !== undefined ? lb : (x.agg ? x.agg + ' ' + lbl(x.col) : lbl(x.col)); });
    if (!outRows.length && !hdr) throw new XErr('#N/A');
    return new Rng(hdr ? [heads].concat(outRows) : outRows);
  };
  F.FILTER = function (a) {
    var m = mat(a[0]), out;
    var conds = a.slice(1).map(mat); if (!conds.length) throw new XErr('#N/A');
    var vertical = conds[0].length === m.length && (conds[0][0] ? conds[0][0].length : 0) === 1;
    var horizontal = conds[0].length === 1 && conds[0][0].length === (m[0] ? m[0].length : 0);
    if (!vertical && !horizontal) throw new XErr('#VALUE!');
    if (vertical && !horizontal || vertical) {
      out = m.filter(function (row, i) { return conds.every(function (c) { if (c.length !== m.length) throw new XErr('#VALUE!'); var x = c[i][0]; if (isErr(x)) throw x; return typeof x === 'boolean' ? x : (typeof x === 'number' ? x !== 0 : false); }); });
    } else {
      var keep = []; for (var j = 0; j < m[0].length; j++) { if (conds.every(function (c) { var x = c[0][j]; if (isErr(x)) throw x; return typeof x === 'boolean' ? x : (typeof x === 'number' ? x !== 0 : false); })) keep.push(j); }
      out = keep.length ? m.map(function (row) { return keep.map(function (j2) { return row[j2]; }); }) : [];
    }
    if (!out.length || !out[0].length) throw new XErr('#N/A'); return new Rng(out);
  };
  F.SORT = function (a) {
    var m = mat(a[0]).map(function (r) { return r.slice(); }), keys = [];
    for (var i = 1; i < a.length; i += 2) { var col = Math.floor(sc(a[i])), asc = a[i + 1] === undefined || a[i + 1] === null ? true : (typeof scalar(a[i + 1]) === 'number' ? sc(a[i + 1]) !== 0 : bool(a[i + 1])); if (col < 1 || col > (m[0] ? m[0].length : 0)) throw new XErr('#VALUE!'); keys.push([col - 1, asc]); }
    if (!keys.length) keys.push([0, true]);
    var idx = m.map(function (r, i2) { return i2; });
    var blank = function (x) { return x === null || x === '' || x === undefined; };
    idx.sort(function (p, q) { for (var k = 0; k < keys.length; k++) { var x = m[p][keys[k][0]], y = m[q][keys[k][0]]; if (blank(x) || blank(y)) { if (blank(x) && blank(y)) continue; return blank(x) ? 1 : -1; } var c = cmp(x, y); if (c !== 0) return keys[k][1] ? c : -c; } return p - q; });
    return new Rng(idx.map(function (i3) { return m[i3]; }));
  };
  F.UNIQUE = function (a) { var m = mat(a[0]), seen = {}, out = []; m.forEach(function (row) { var k = row.map(function (x) { return typeof x + ':' + (typeof x === 'string' ? x.toLowerCase() : (x instanceof Date ? +x : (x === null ? '' : x))); }).join('\u0001'); if (!seen[k]) { seen[k] = 1; out.push(row); } }); return new Rng(out); };
  F.ADDRESS = function (a) {
    var r = Math.floor(sc(a[0])), c = Math.floor(sc(a[1])), ab = a[2] === undefined || a[2] === null ? 1 : sc(a[2]); if (r < 1 || c < 1) throw new XErr('#VALUE!');
    var s = ((ab === 1 || ab === 3) ? '$' : '') + numToCol(c) + ((ab === 1 || ab === 2) ? '$' : '') + r;
    if (a[4] !== undefined && a[4] !== null) { var sn = str(a[4]); s = (/^[A-Za-z_]\w*$/.test(sn) ? sn : "'" + sn.replace(/'/g, "''") + "'") + '!' + s; } return s;
  };
  F.INDIRECT = function (a, cx) {
    var t = str(scalar(a[0])).trim(), m = /^(?:'((?:[^']|'')+)'|([^!']+))!(.+)$/.exec(t), sheet = null;
    if (m) { sheet = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]; t = m[3]; }
    if (/^\$?[A-Za-z]{1,3}\$?\d+(:\$?[A-Za-z]{1,3}\$?\d+)?$/.test(t)) return refVal(refNode(t, sheet), cx || currentCx);
    if (/^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}$/.test(t)) return refVal(colsNode(t, sheet), cx || currentCx);
    throw new XErr('#REF!');
  };
  F.OFFSET = function (n, cx) {
    var b = n[0]; if (!b || b.k !== 'ref') throw new XErr('#VALUE!');
    var dr = sc(ev(n[1], cx)), dc = sc(ev(n[2], cx)), sh = b.sheet ? findSheet(cx.ss, b.sheet) : cx.sh; if (!sh) throw new XErr('#REF!');
    var r1 = b.r1 + dr, c1 = b.c1 + dc, h = n[3] && n[3].k !== 'empty' ? sc(ev(n[3], cx)) : (b.r2 === -1 ? lastRow(sh) : b.r2) - b.r1 + 1, w = n[4] && n[4].k !== 'empty' ? sc(ev(n[4], cx)) : b.c2 - b.c1 + 1;
    if (h < 1 || w < 1 || r1 < 1 || c1 < 1) throw new XErr('#REF!');
    return refVal({ k: 'ref', sheet: b.sheet, r1: r1, c1: c1, r2: r1 + h - 1, c2: c1 + w - 1, range: h * w > 1 }, cx);
  };
  F.ROW = function (n, cx) {
    if (!n.length || n[0].k === 'empty') { if (!cx.r) throw new XErr('#N/A'); return cx.r; }
    if (n[0].k !== 'ref') throw new XErr('#VALUE!');
    var b = n[0]; if (cx.arr && b.range) { var h = (b.r2 === -1 ? lastRow(cx.sh) : b.r2) - b.r1 + 1, o = []; for (var i = 0; i < h; i++) o.push([b.r1 + i]); return new Rng(o); } return b.r1;
  };
  F.COLUMN = function (n, cx) {
    if (!n.length || n[0].k === 'empty') { if (!cx.c) throw new XErr('#N/A'); return cx.c; }
    if (n[0].k !== 'ref') throw new XErr('#VALUE!');
    var b = n[0]; if (cx.arr && b.range) { var o = []; for (var j = b.c1; j <= b.c2; j++) o.push(j); return new Rng([o]); } return b.c1;
  };
  F.ISREF = function (n) { return !!n[0] && n[0].k === 'ref'; };
  F.ARRAYFORMULA = function (n, cx) { return ev(n[0], { ss: cx.ss, sh: cx.sh, r: cx.r, c: cx.c, arr: true }); };
  var LAZY2 = { OFFSET: 1, ROW: 1, COLUMN: 1, ISREF: 1, ARRAYFORMULA: 1 };
  Object.keys(LAZY2).forEach(function (k) { LAZY[k] = 1; });
  F.IF = function (n, cx) {
    var cv = ev(n[0], cx);
    if (cx.arr && cv instanceof Rng) { var t = n[1] ? ev(n[1], cx) : true, e = n[2] ? ev(n[2], cx) : false; return bcast([cv, t, e], function (xs) { return bool(xs[0]) ? xs[1] : xs[2]; }); }
    if (bool(scalar(cv))) return n[1] ? ev(n[1], cx) : true; return n[2] ? ev(n[2], cx) : false;
  };
  F.IFERROR = function (n, cx) {
    try { var v = ev(n[0], cx); if (cx.arr && v instanceof Rng) { var fb = n[1] ? ev(n[1], cx) : ''; return bcast([v, fb], function (xs) { return isErr(xs[0]) ? xs[1] : xs[0]; }); } if (v instanceof Rng) v = first(v); if (isErr(v)) throw v; return v; }
    catch (e) { if (e instanceof XErr) return n[1] ? ev(n[1], cx) : ''; throw e; }
  };
  // dates
  F.DATEVALUE = function (a) { var s = str(scalar(a[0])), v = E.parseInput(s); if (!(v instanceof Date)) throw new XErr('#VALUE!'); var p = parts(v.getTime()); return new Date(wallToInstant(Date.UTC(p.y, p.M - 1, p.d))); };
  F.TIMEVALUE = function (a) { var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(str(scalar(a[0])).trim()); if (!m) throw new XErr('#VALUE!'); return (+m[1] * 3600 + +m[2] * 60 + (+m[3] || 0)) / 86400; };
  F.TIME = function (a) { var s = Math.floor(sc(a[0])) * 3600 + Math.floor(sc(a[1])) * 60 + Math.floor(sc(a[2])); if (s < 0) throw new XErr('#NUM!'); return eps((s % 86400) / 86400); };
  function ymd(v) { var p = parts(toDate(scalar(v)).getTime()); return serialDay(p.y, p.M, p.d); }
  function dowOf(serial) { return ((Math.floor(serial) - 25569) % 7 + 11) % 7; /* 0 = dimanche */ }
  F.WEEKNUM = function (a) {
    var t = a[1] === undefined ? 1 : sc(a[1]); if (t === 21) return F.ISOWEEKNUM(a);
    var s = ymd(a[0]), p = parts(toDate(scalar(a[0])).getTime()), j1 = serialDay(p.y, 1, 1), startDow = t === 2 || t === 11 ? 1 : t === 12 ? 2 : t === 13 ? 3 : t === 14 ? 4 : t === 15 ? 5 : t === 16 ? 6 : t === 17 ? 0 : 0;
    var off = (dowOf(j1) - startDow + 7) % 7; return Math.floor((s - j1 + off) / 7) + 1;
  };
  F.ISOWEEKNUM = function (a) { var s = ymd(a[0]), d = (dowOf(s) + 6) % 7, th = s - d + 3, py = parts(fromSerial(th).getTime()).y, j1 = serialDay(py, 1, 1); return Math.floor((th - j1) / 7) + 1; };
  function holidaySet(h) { var set = {}; if (h !== undefined && h !== null) flat([h], true).forEach(function (x) { if (x !== null && x !== '') set[ymd(x)] = 1; }); return set; }
  F.NETWORKDAYS = function (a) {
    var s = ymd(a[0]), e = ymd(a[1]), hol = holidaySet(a[2]), sign = 1; if (s > e) { var t = s; s = e; e = t; sign = -1; }
    var c = 0; for (var d = s; d <= e; d++) { var w = dowOf(d); if (w !== 0 && w !== 6 && !hol[d]) c++; } return sign * c;
  };
  F.WORKDAY = function (a) {
    var d = ymd(a[0]), n = Math.floor(sc(a[1])), hol = holidaySet(a[2]), step = n < 0 ? -1 : 1, left = Math.abs(n);
    while (left > 0) { d += step; var w = dowOf(d); if (w !== 0 && w !== 6 && !hol[d]) left--; }
    return fromSerial(d);
  };
  F.YEARFRAC = function (a) {
    var s = toDate(scalar(a[0])), e = toDate(scalar(a[1])), basis = a[2] === undefined ? 0 : Math.floor(sc(a[2])), ps = parts(s.getTime()), pe = parts(e.getTime());
    var ds = serialDay(ps.y, ps.M, ps.d), de = serialDay(pe.y, pe.M, pe.d); if (ds > de) { var t = ds; ds = de; de = t; t = ps; ps = pe; pe = t; }
    var leap = function (y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; };
    if (basis === 0 || basis === 4) {
      var d1 = ps.d, d2 = pe.d, m1 = ps.M, m2 = pe.M;
      if (basis === 0) {
        var lastFeb = function (y, m, d) { return m === 2 && d === (leap(y) ? 29 : 28); };
        if (lastFeb(ps.y, m1, d1) && lastFeb(pe.y, m2, d2)) d2 = 30; if (lastFeb(ps.y, m1, d1)) d1 = 30; if (d2 === 31 && d1 >= 30) d2 = 30; if (d1 === 31) d1 = 30;
      } else { if (d1 === 31) d1 = 30; if (d2 === 31) d2 = 30; }
      return eps(((pe.y - ps.y) * 360 + (m2 - m1) * 30 + (d2 - d1)) / 360);
    }
    if (basis === 2) return eps((de - ds) / 360); if (basis === 3) return eps((de - ds) / 365);
    if (basis === 1) {
      var yrs = pe.y - ps.y, days = de - ds, denom;
      if (yrs === 0 || (yrs === 1 && (pe.M < ps.M || (pe.M === ps.M && pe.d <= ps.d)))) { var ly = yrs === 0 ? leap(ps.y) : (leap(ps.y) && (ps.M < 3)) || (leap(pe.y) && (pe.M > 2 || (pe.M === 2 && pe.d === 29))); denom = ly ? 366 : 365; }
      else { var tot = 0; for (var y = ps.y; y <= pe.y; y++) tot += leap(y) ? 366 : 365; denom = tot / (pe.y - ps.y + 1); }
      return eps(days / denom);
    }
    throw new XErr('#NUM!');
  };
  // information
  F.ISLOGICAL = function (a) { return typeof scalar(a[0]) === 'boolean'; };
  F.ISNONTEXT = function (a) { return typeof scalar(a[0]) !== 'string'; };
  F.ISEVEN = function (a) { return Math.abs(Math.trunc(sc(a[0]))) % 2 === 0; }; F.ISODD = function (a) { return Math.abs(Math.trunc(sc(a[0]))) % 2 === 1; };
  F.ISERR = function (a) { var v = a[0] instanceof Rng ? first(a[0]) : a[0]; return isErr(v) && v.c !== '#N/A'; };
  F.NA = function () { throw new XErr('#N/A'); };
  F.TYPE = function (a) { var v = a[0]; if (v instanceof Rng) return 64; return isErr(v) ? 16 : typeof v === 'string' ? 2 : typeof v === 'boolean' ? 4 : 1; };
  // finance
  F.PMT = function (a) {
    var r = sc(a[0]), n = sc(a[1]), pv = sc(a[2]), fv = a[3] === undefined || a[3] === null ? 0 : sc(a[3]), ty = a[4] === undefined || a[4] === null ? 0 : sc(a[4]);
    if (n === 0) throw new XErr('#NUM!'); if (r === 0) return -(pv + fv) / n;
    var p = Math.pow(1 + r, n); return eps(-(r * (pv * p + fv)) / ((1 + r * ty) * (p - 1)));
  };
  F.FV = function (a) { var r = sc(a[0]), n = sc(a[1]), pm = sc(a[2]), pv = a[3] === undefined || a[3] === null ? 0 : sc(a[3]), ty = a[4] === undefined || a[4] === null ? 0 : sc(a[4]); if (r === 0) return -(pv + pm * n); var p = Math.pow(1 + r, n); return eps(-(pv * p + pm * (1 + r * ty) * (p - 1) / r)); };
  F.PV = function (a) { var r = sc(a[0]), n = sc(a[1]), pm = sc(a[2]), fv = a[3] === undefined || a[3] === null ? 0 : sc(a[3]), ty = a[4] === undefined || a[4] === null ? 0 : sc(a[4]); if (r === 0) return -(fv + pm * n); var p = Math.pow(1 + r, n); return eps(-(fv + pm * (1 + r * ty) * (p - 1) / r) / p); };
  F.NPER = function (a) {
    var r = sc(a[0]), pm = sc(a[1]), pv = sc(a[2]), fv = a[3] === undefined || a[3] === null ? 0 : sc(a[3]), ty = a[4] === undefined || a[4] === null ? 0 : sc(a[4]);
    if (r === 0) { if (pm === 0) throw new XErr('#NUM!'); return eps(-(pv + fv) / pm); }
    var z = pm * (1 + r * ty) / r, x = (z - fv) / (z + pv); if (x <= 0) throw new XErr('#NUM!'); return eps(Math.log(x) / Math.log(1 + r));
  };
  F.NPV = function (a) { var r = sc(a[0]), v = nums(a.slice(1)), s = 0; v.forEach(function (x, i) { s += x / Math.pow(1 + r, i + 1); }); return eps(s); };
  F.IRR = function (a) {
    var v = numVec(a[0]), g = a[1] === undefined || a[1] === null ? 0.1 : sc(a[1]); if (!v.some(function (x) { return x > 0; }) || !v.some(function (x) { return x < 0; })) throw new XErr('#NUM!');
    for (var it = 0; it < 200; it++) { var f = 0, d = 0; v.forEach(function (x, i) { f += x / Math.pow(1 + g, i); d -= i * x / Math.pow(1 + g, i + 1); }); if (d === 0) break; var ng = g - f / d; if (!isFinite(ng)) break; if (Math.abs(ng - g) < 1e-12) return eps(ng); g = ng; }
    throw new XErr('#NUM!');
  };
  F.RATE = function (a) {
    var n = sc(a[0]), pm = sc(a[1]), pv = sc(a[2]), fv = a[3] === undefined || a[3] === null ? 0 : sc(a[3]), ty = a[4] === undefined || a[4] === null ? 0 : sc(a[4]), g = a[5] === undefined || a[5] === null ? 0.1 : sc(a[5]);
    var f = function (r) { if (Math.abs(r) < 1e-12) return pv + pm * n + fv; var p = Math.pow(1 + r, n); return pv * p + pm * (1 + r * ty) * (p - 1) / r + fv; };
    for (var it = 0; it < 200; it++) { var h = 1e-7, y = f(g), d = (f(g + h) - y) / h; if (d === 0) break; var ng = g - y / d; if (!isFinite(ng)) break; if (Math.abs(ng - g) < 1e-12) return eps(ng); g = ng; }
    throw new XErr('#NUM!');
  };
  // ───────── localisation des formules (FR) ─────────
  var FRN = { SUM: 'SOMME', SUMIF: 'SOMME.SI', SUMIFS: 'SOMME.SI.ENS', SUMPRODUCT: 'SOMMEPROD', SUMSQ: 'SOMME.CARRES', PRODUCT: 'PRODUIT', AVERAGE: 'MOYENNE', AVERAGEIF: 'MOYENNE.SI', AVERAGEIFS: 'MOYENNE.SI.ENS', MEDIAN: 'MEDIANE',
    LARGE: 'GRANDE.VALEUR', SMALL: 'PETITE.VALEUR', COUNT: 'NB', COUNTA: 'NBVAL', COUNTBLANK: 'NB.VIDE', COUNTIF: 'NB.SI', COUNTIFS: 'NB.SI.ENS', MAXIFS: 'MAX.SI.ENS', MINIFS: 'MIN.SI.ENS',
    ROUND: 'ARRONDI', ROUNDUP: 'ARRONDI.SUP', ROUNDDOWN: 'ARRONDI.INF', TRUNC: 'TRONQUE', CEILING: 'PLAFOND', FLOOR: 'PLANCHER', INT: 'ENT', SIGN: 'SIGNE', POWER: 'PUISSANCE', SQRT: 'RACINE',
    RAND: 'ALEA', RANDBETWEEN: 'ALEA.ENTRE.BORNES', IF: 'SI', IFERROR: 'SIERREUR', IFNA: 'SI.NON.DISP', IFS: 'SI.CONDITIONS', SWITCH: 'SI.MULTIPLE', CHOOSE: 'CHOISIR', AND: 'ET', OR: 'OU', NOT: 'NON', XOR: 'OUX',
    TRUE: 'VRAI', FALSE: 'FAUX', ISBLANK: 'ESTVIDE', ISNUMBER: 'ESTNUM', ISTEXT: 'ESTTEXTE', ISERROR: 'ESTERREUR', ISNA: 'ESTNA', ISERR: 'ESTERR', ISLOGICAL: 'ESTLOGIQUE', ISNONTEXT: 'ESTNONTEXTE', ISEVEN: 'EST.PAIR', ISODD: 'EST.IMPAIR',
    CONCATENATE: 'CONCATENER', TEXTJOIN: 'JOINDRE.TEXTE', LEFT: 'GAUCHE', RIGHT: 'DROITE', MID: 'STXT', LEN: 'NBCAR', UPPER: 'MAJUSCULE', LOWER: 'MINUSCULE', PROPER: 'NOMPROPRE', TRIM: 'SUPPRESPACE',
    SUBSTITUTE: 'SUBSTITUE', REPLACE: 'REMPLACER', FIND: 'TROUVE', SEARCH: 'CHERCHE', VALUE: 'CNUM', TEXT: 'TEXTE', CHAR: 'CAR', CLEAN: 'EPURAGE', VLOOKUP: 'RECHERCHEV', HLOOKUP: 'RECHERCHEH', LOOKUP: 'RECHERCHE', XLOOKUP: 'RECHERCHEX',
    MATCH: 'EQUIV', ROWS: 'LIGNES', COLUMNS: 'COLONNES', ROW: 'LIGNE', COLUMN: 'COLONNE', OFFSET: 'DECALER', ADDRESS: 'ADRESSE', TODAY: 'AUJOURDHUI', NOW: 'MAINTENANT', YEAR: 'ANNEE', MONTH: 'MOIS', DAY: 'JOUR',
    HOUR: 'HEURE', SECOND: 'SECONDE', WEEKDAY: 'JOURSEM', WEEKNUM: 'NO.SEMAINE', ISOWEEKNUM: 'NO.SEMAINE.ISO', DAYS: 'JOURS', EDATE: 'MOIS.DECALER', EOMONTH: 'FIN.MOIS', DATEVALUE: 'DATEVAL', TIMEVALUE: 'TEMPSVAL', TIME: 'TEMPS',
    NETWORKDAYS: 'NB.JOURS.OUVRES', WORKDAY: 'SERIE.JOUR.OUVRE', YEARFRAC: 'FRACTION.ANNEE', STDEV: 'ECARTYPE', 'STDEV.S': 'ECARTYPE.STANDARD', 'STDEV.P': 'ECARTYPE.PEARSON', PERCENTILE: 'CENTILE', RANK: 'RANG',
    CORREL: 'COEFFICIENT.CORRELATION', SLOPE: 'PENTE', INTERCEPT: 'ORDONNEE.ORIGINE', GCD: 'PGCD', LCM: 'PPCM', MROUND: 'ARRONDI.AU.MULTIPLE', ODD: 'IMPAIR', EVEN: 'PAIR', DEGREES: 'DEGRES', SUBTOTAL: 'SOUS.TOTAL',
    PMT: 'VPM', FV: 'VC', PV: 'VA', NPV: 'VAN', IRR: 'TRI', NPER: 'NPM', RATE: 'TAUX', FILTER: 'FILTRE', SORT: 'TRIER', HYPERLINK: 'LIEN_HYPERTEXTE', UNICHAR: 'UNICAR', NUMBERVALUE: 'VALEURNOMBRE', FIXED: 'CTXT' };
  var ENN = {}, strip = function (s) { return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase(); };
  Object.keys(FRN).forEach(function (k) { ENN[strip(FRN[k])] = k; });
  function outside(f, fn) { return f.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/).map(function (seg, i) { return i % 2 ? seg : fn(seg); }).join(''); }
  E.toEnglish = function (f) {
    var semi = false; outside(f, function (s) { if (s.indexOf(';') >= 0) semi = true; return s; });
    return outside(f, function (s) {
      if (semi) s = s.replace(/(?<![A-Za-z0-9_$.])(\d+),(\d+)/g, '$1.$2').replace(/;/g, ',');
      s = s.replace(/([A-Za-zÀ-ɏ_][A-Za-z0-9À-ɏ_.]*)(\s*\()/g, function (m, nm, p) { var k = strip(nm); return (ENN[k] || nm.toUpperCase() === k && F[k] && nm || (ENN[k] ? ENN[k] : nm)) + p; });
      return s.replace(/\b(VRAI|FAUX)\b(?!\s*\()/gi, function (m) { return m.toUpperCase() === 'VRAI' ? 'TRUE' : 'FALSE'; });
    });
  };
  E.toLocal = function (f, loc) {
    if (loc !== 'fr') return f;
    return outside(f, function (s) {
      s = s.replace(/([A-Za-z][A-Za-z0-9.]*)(\s*\()/g, function (m, nm, p) { var k = nm.toUpperCase(); return (FRN[k] || nm) + p; });
      s = s.replace(/\b(TRUE|FALSE)\b(?!\s*\()/g, function (m) { return FRN[m]; });
      return s.replace(/,/g, ';').replace(/(?<![A-Za-z0-9_$.])(\d+)\.(\d+)/g, '$1,$2');
    });
  };
  function dispNum(n) {
    if (n === 0) return '0'; var a = Math.abs(n);
    if (Number.isInteger(n) && a < 1e15) return String(n);
    if (a >= 1e15 || a < 1e-9) { var m = /^(-?[\d.]+)e([+-])(\d+)$/.exec(n.toExponential(5)); return m[1].replace(/\.?0+$/, '') + 'E' + m[2] + m[3]; }
    var s = String(parseFloat(n.toPrecision(10)));
    if (/e/i.test(s)) s = parseFloat(n.toPrecision(10)).toFixed(18).replace(/0+$/, '');
    return s;
  };
  E.dispNum = dispNum;

  return E;
}
const ENGINE = ENGINE_FACTORY();

// ───────────────────────── Prélude : services GAS (exécuté DANS le contexte vm) ─────────────────────────
function PRELUDE(__host, __stateJson, __cfgJson) {
  var G = globalThis, CFG = JSON.parse(__cfgJson), ENG = G.__engine;
  ENG.resolver = function (id) { return S.spreadsheets[id] || null; };
  try { delete G.__engine; } catch (e) { }
  var STJ = __stateJson;
  try { delete G.__stateJson; delete G.__cfgJson; delete G.__host; } catch (e) { }
  var LOGS = [], WARNED = {}, dirty = false;
  function fmtv(v) {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return v.message;
    try { return (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v); } catch (e) { return String(v); }
  }
  function logLine(level, msg) { LOGS.push({ level: level, msg: msg }); }
  function warn(m) { if (WARNED[m]) return; WARNED[m] = 1; logLine('warn', '[GM] ' + m); }
  function note(m) { if (WARNED[m]) return; WARNED[m] = 1; logLine('info', '[GM] ' + m); }
  function err(m) { throw new Error(m); }
  function errMsg(e) { return (e && e.message !== undefined) ? String(e.message) : String(e); }
  function errStack(e) { return (e && e.stack ? String(e.stack) : '').split('\n').filter(function (l) { return !/gas-manager:|evalmachine|node:|gas_manager\.js/.test(l); }).slice(0, 6).join('\n'); }

  // console / Logger
  var cl = function (lvl) { return function () { logLine(lvl, [].map.call(arguments, fmtv).join(' ')); }; };
  G.console = { log: cl('info'), info: cl('info'), warn: cl('warn'), error: cl('error'), debug: cl('info'), time: function () { }, timeEnd: function () { } };
  var LOGGER = [];
  G.Logger = {
    log: function (a) {
      var args = [].slice.call(arguments), s;
      if (args.length > 1 && typeof a === 'string') { var i = 1; s = a.replace(/%[sdf]/g, function (m) { return i < args.length ? fmtv(args[i++]) : m; }); }
      else s = fmtv(a);
      LOGGER.push(s); logLine('info', s); return G.Logger;
    },
    getLog: function () { return LOGGER.join('\n'); }, clear: function () { LOGGER = []; }
  };

  // état
  var S = JSON.parse(STJ, function (k, v) { return (v && typeof v === 'object' && typeof v.__date === 'string') ? new Date(v.__date) : v; });
  function ens(o, k, d) { if (o[k] === undefined || o[k] === null) o[k] = d; return o[k]; }
  ens(S, 'spreadsheets', {}); ens(S, 'props', {}); ens(S, 'cache', {}); ens(S, 'drive', {}); ens(S, 'mails', []); ens(S, 'triggers', []); ens(S, 'forms', {}); ens(S, 'menus', {});
  ['script', 'user', 'document'].forEach(function (k) { ens(S.props, k, {}); ens(S.cache, k, {}); });
  ens(S.drive, 'files', {}); ens(S.drive, 'folders', {});
  function dumpState() { return JSON.stringify(S, function (k, v) { var raw = this[k]; return raw instanceof Date ? { __date: raw.toISOString() } : v; }); }
  function uid(n) { var c = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_', s = ''; for (var i = 0; i < (n || 44); i++) s += c.charAt(Math.floor(Math.random() * c.length)); return s; }
  function pad(n, w) { n = String(n); while (n.length < w) n = '0' + n; return n; }

  // ── octets / base64 / utf8 ──
  function utf8(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) { c = 0x10000 + ((c - 0xd800) << 10) + (str.charCodeAt(++i) - 0xdc00); }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out.map(function (b) { return b > 127 ? b - 256 : b; });
  }
  function fromUtf8(bytes) {
    var s = '', i = 0, b = bytes.map(function (x) { return x & 255; });
    while (i < b.length) {
      var c = b[i++], cp;
      if (c < 0x80) cp = c;
      else if (c < 0xe0) cp = ((c & 31) << 6) | (b[i++] & 63);
      else if (c < 0xf0) { cp = ((c & 15) << 12) | ((b[i++] & 63) << 6); cp |= (b[i++] & 63); }
      else { cp = ((c & 7) << 18) | ((b[i++] & 63) << 12); cp |= ((b[i++] & 63) << 6); cp |= (b[i++] & 63); }
      if (cp >= 0x10000) { cp -= 0x10000; s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); } else s += String.fromCharCode(cp);
    }
    return s;
  }
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64enc(bytes) {
    var b = bytes.map(function (x) { return x & 255; }), o = '';
    for (var i = 0; i < b.length; i += 3) {
      var n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
      o += B64.charAt(n >> 18 & 63) + B64.charAt(n >> 12 & 63) + (i + 1 < b.length ? B64.charAt(n >> 6 & 63) : '=') + (i + 2 < b.length ? B64.charAt(n & 63) : '=');
    }
    return o;
  }
  function b64dec(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+\/]/g, '');
    var o = [];
    for (var i = 0; i < s.length; i += 4) {
      var a = B64.indexOf(s.charAt(i)), b = B64.indexOf(s.charAt(i + 1)), c = i + 2 < s.length ? B64.indexOf(s.charAt(i + 2)) : -1, d = i + 3 < s.length ? B64.indexOf(s.charAt(i + 3)) : -1;
      o.push(((a << 2) | (b >> 4)) & 255);
      if (c >= 0) o.push(((b << 4) | (c >> 2)) & 255);
      if (d >= 0) o.push(((c << 6) | d) & 255);
    }
    return o.map(function (x) { return x > 127 ? x - 256 : x; });
  }
  function toBytes(v) { return typeof v === 'string' ? utf8(v) : v; }

  // ── Blob ──
  function Blob(bytes, mime, name) { this._b = bytes || []; this._m = mime || 'application/octet-stream'; this._n = name || ''; }
  Blob.prototype = {
    getBytes: function () { return this._b.slice(); }, setBytes: function (b) { this._b = b; return this; },
    getDataAsString: function () { return fromUtf8(this._b); }, getContentType: function () { return this._m; },
    setContentType: function (m) { this._m = m; return this; }, getName: function () { return this._n; },
    setName: function (n) { this._n = n; return this; }, copyBlob: function () { return new Blob(this._b.slice(), this._m, this._n); },
    getAs: function (m) { return new Blob(this._b.slice(), m, this._n); }, isGoogleType: function () { return false; }
  };
  var ALG = { MD2: 'MD2', MD5: 'MD5', SHA_1: 'SHA_1', SHA_256: 'SHA_256', SHA_384: 'SHA_384', SHA_512: 'SHA_512' };

  // ── dates ──
  var MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  function tzParts(ms, tz) { return JSON.parse(__host.tz(ms, tz || CFG.tz)); }
  function fmtDate(date, tz, pat) {
    if (!(date instanceof Date)) err('Cannot convert to Date: ' + fmtv(date));
    var p = tzParts(date.getTime(), tz), out = '', i = 0;
    function sign(o, colon) { var a = Math.abs(o); return (o < 0 ? '-' : '+') + pad(Math.floor(a / 60), 2) + (colon ? ':' : '') + pad(a % 60, 2); }
    while (i < pat.length) {
      var ch = pat.charAt(i);
      if (ch === "'") { var j = pat.indexOf("'", i + 1); if (j === i + 1) { out += "'"; i += 2; continue; } if (j < 0) j = pat.length; out += pat.slice(i + 1, j); i = j + 1; continue; }
      if (/[A-Za-z]/.test(ch)) {
        var k = i; while (k < pat.length && pat.charAt(k) === ch) k++;
        var n = k - i, t;
        switch (ch) {
          case 'y': t = n === 2 ? pad(p.y % 100, 2) : pad(p.y, n); break;
          case 'M': t = n >= 4 ? MN[p.M - 1] : n === 3 ? MN[p.M - 1].slice(0, 3) : pad(p.M, n); break;
          case 'd': t = pad(p.d, n); break;
          case 'H': t = pad(p.H, n); break;
          case 'h': t = pad(p.H % 12 || 12, n); break;
          case 'm': t = pad(p.m, n); break;
          case 's': t = pad(p.s, n); break;
          case 'S': t = pad(p.ms, 3).slice(0, n); break;
          case 'a': t = p.H < 12 ? 'AM' : 'PM'; break;
          case 'E': t = n >= 4 ? DN[p.dow] : DN[p.dow].slice(0, 3); break;
          case 'u': t = String(p.dow === 0 ? 7 : p.dow); break;
          case 'D': t = pad(Math.round((Date.UTC(p.y, p.M - 1, p.d) - Date.UTC(p.y, 0, 1)) / 86400000) + 1, n); break;
          case 'Z': t = sign(p.off, false); break;
          case 'X': t = p.off === 0 ? 'Z' : sign(p.off, n >= 3).slice(0, n === 1 ? 3 : n === 2 ? 5 : 6); break;
          case 'z': t = 'GMT' + sign(p.off, true); break;
          default: t = new Array(n + 1).join(ch);
        }
        out += t; i = k; continue;
      }
      out += ch; i++;
    }
    return out;
  }
  function makeDate(y, mo, d, h, mi, s, tz) {
    var guess = Date.UTC(y, mo - 1, d, h || 0, mi || 0, s || 0), off = tzParts(guess, tz || CFG.tz).off;
    return new Date(guess - off * 60000);
  }
  function parseDatePattern(str, tz, pat) {
    var re = '', keys = [], i = 0;
    while (i < pat.length) {
      var ch = pat.charAt(i), k = i; while (k < pat.length && pat.charAt(k) === ch) k++;
      if (/[yMdHhmsS]/.test(ch)) { re += '(\\d+)'; keys.push(ch); } else re += pat.slice(i, k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i = k;
    }
    var m = new RegExp('^' + re + '$').exec(String(str).trim());
    if (!m) err('Unparseable date: "' + str + '"');
    var v = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0 };
    keys.forEach(function (key, ix) { var x = +m[ix + 1]; if (key === 'y') v.y = x < 100 ? 2000 + x : x; else if (key === 'M') v.M = x; else if (key === 'd') v.d = x; else if (key === 'H' || key === 'h') v.H = x; else if (key === 'm') v.m = x; else if (key === 's') v.s = x; });
    return makeDate(v.y, v.M, v.d, v.H, v.m, v.s, tz);
  }

  // ── Utilities ──
  G.Utilities = {
    DigestAlgorithm: ALG, Charset: { US_ASCII: 'US_ASCII', UTF_8: 'UTF_8' },
    MacAlgorithm: { HMAC_MD5: 'MD5', HMAC_SHA_1: 'SHA_1', HMAC_SHA_256: 'SHA_256', HMAC_SHA_384: 'SHA_384', HMAC_SHA_512: 'SHA_512' },
    getUuid: function () { var h = '0123456789abcdef', s = ''; for (var i = 0; i < 36; i++) s += (i === 8 || i === 13 || i === 18 || i === 23) ? '-' : i === 14 ? '4' : h.charAt(Math.floor(Math.random() * 16)); return s; },
    sleep: function (ms) { __host.sleep(ms); },
    formatDate: fmtDate,
    parseDate: parseDatePattern,
    base64Encode: function (d) { return b64enc(toBytes(d)); },
    base64EncodeWebSafe: function (d) { return b64enc(toBytes(d)).replace(/\+/g, '-').replace(/\//g, '_'); },
    base64Decode: function (s) { return b64dec(s); }, base64DecodeWebSafe: function (s) { return b64dec(s); },
    newBlob: function (data, mime, name) { return new Blob(toBytes(data), mime || (typeof data === 'string' ? 'text/plain' : 'application/octet-stream'), name); },
    computeDigest: function (alg, value) { return b64dec(__host.digest(alg, b64enc(toBytes(value)))); },
    computeHmacSha256Signature: function (value, key) { return b64dec(__host.hmac('SHA_256', b64enc(toBytes(value)), b64enc(toBytes(key)))); },
    computeHmacSignature: function (alg, value, key) { return b64dec(__host.hmac(alg, b64enc(toBytes(value)), b64enc(toBytes(key)))); },
    jsonStringify: function (o) { return JSON.stringify(o); }, jsonParse: function (s) { return JSON.parse(s); },
    parseCsv: function (str, delim) {
      delim = delim || ','; var rows = [], row = [], cell = '', q = false;
      for (var i = 0; i < str.length; i++) {
        var ch = str.charAt(i);
        if (q) { if (ch === '"') { if (str.charAt(i + 1) === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
        else if (ch === '"') q = true; else if (ch === delim) { row.push(cell); cell = ''; }
        else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
      }
      if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
      return rows;
    },
    formatString: function (f) {
      var args = [].slice.call(arguments, 1), ix = 0;
      return f.replace(/%([-0 ]*)(\d+)?(?:\.(\d+))?([sdfxX%])/g, function (m, fl, w, pr, t) {
        if (t === '%') return '%'; var v = args[ix++], s;
        if (t === 's') s = String(v); else if (t === 'd') s = String(Math.trunc(Number(v))); else if (t === 'f') s = Number(v).toFixed(pr === undefined ? 6 : +pr);
        else s = Math.trunc(Number(v)).toString(16); if (t === 'X') s = s.toUpperCase();
        if (w) { w = +w; while (s.length < w) s = fl.indexOf('-') >= 0 ? s + ' ' : (fl.indexOf('0') >= 0 && t !== 's' ? '0' : ' ') + s; }
        return s;
      });
    }
  };

  // ── Session / ScriptApp ──
  var userObj = function () { return { getEmail: function () { return CFG.email; }, getUserLoginId: function () { return CFG.email; } }; };
  G.Session = {
    getActiveUser: userObj, getEffectiveUser: userObj,
    getScriptTimeZone: function () { return CFG.tz; }, getActiveUserLocale: function () { return 'fr'; },
    getTemporaryActiveUserKey: function () { return 'gm-user-key'; }
  };
  function lenientObj(obj, label, re) {
    return new Proxy(obj, { get: function (t, k, r) {
      if (k in t) return t[k];
      if (typeof k === 'string' && re.test(k)) return function () { note(label + '.' + k + ' ignoré (non pris en charge)'); return r; };
      return undefined;
    } });
  }
  var NOOP = /^(set|auto|hide|show|activate|protect|toast|freeze|check|uncheck|insertCheckboxes|createFilter|applyRowBanding|trim|expand|collapse)/;
  function TriggerBuilder(fn) { this.fn = fn; this.ev = null; this.src = null; this.srcKind = null; this.cfg = []; }
  var tbProxy = function (tb) {
    return new Proxy(tb, { get: function (t, k, r) {
      if (k === 'forForm') return function (f) { t.srcKind = 'form'; t.src = (f && f.getId) ? f.getId() : String(f); return r; };
      if (k === 'forSpreadsheet') return function (s) { t.srcKind = 'sheet'; t.src = (s && s.getId) ? s.getId() : String(s); return r; };
      if (k === 'onFormSubmit') return function () { t.ev = 'FORM_SUBMIT'; return r; };
      if (k === 'onEdit') return function () { t.ev = 'EDIT'; return r; };
      if (k === 'onOpen') return function () { t.ev = 'OPEN'; return r; };
      if (k === 'onChange') return function () { t.ev = 'CHANGE'; return r; };
      if (k === 'timeBased') return function () { t.ev = 'CLOCK'; return r; };
      if (k === 'create') return function () {
        var id = uid(12); S.triggers.push({ id: id, fn: t.fn, ev: t.ev || 'OTHER', src: t.src, srcKind: t.srcKind, cfg: t.cfg }); dirty = true;
        if (t.ev === 'CLOCK' || !t.ev || t.ev === 'CHANGE') note('Déclencheur enregistré (' + t.fn + ', ' + (t.ev || 'inconnu') + ') mais non exécuté automatiquement par GAS Manager : lancez la fonction avec « Exécuter ».');
        else note('Déclencheur installé : ' + t.fn + ' ← ' + t.ev + (t.src ? ' (' + t.srcKind + ' ' + t.src.slice(0, 8) + '…)' : ''));
        return { getUniqueId: function () { return id; }, getHandlerFunction: function () { return t.fn; }, getEventType: function () { return t.ev; }, getTriggerSourceId: function () { return t.src; } };
      };
      if (typeof k === 'string') return function () { t.cfg.push(k); return r; };
    } });
  };
  G.ScriptApp = {
    AuthMode: { FULL: 'FULL', LIMITED: 'LIMITED', NONE: 'NONE' }, EventType: { CLOCK: 'CLOCK', FORM_SUBMIT: 'FORM_SUBMIT', EDIT: 'EDIT', OPEN: 'OPEN', ON_CHANGE: 'ON_CHANGE' }, TriggerSource: {},
    getService: function () { return { getUrl: function () { return CFG.webUrl; } }; },
    getScriptId: function () { return 'GM_SCRIPT_ID'; },
    getOAuthToken: function () { return 'gm-oauth-token'; },
    newTrigger: function (fn) { return tbProxy(new TriggerBuilder(fn)); },
    getProjectTriggers: function () { return S.triggers.map(function (t) { return { getUniqueId: function () { return t.id; }, getHandlerFunction: function () { return t.fn; }, getEventType: function () { return t.ev; }, getTriggerSourceId: function () { return t.src; } }; }); },
    deleteTrigger: function (tr) { S.triggers = S.triggers.filter(function (t) { return t.id !== tr.getUniqueId(); }); dirty = true; }
  };

  // ── PropertiesService ──
  function propStore(scope) {
    var o = {
      getProperty: function (k) { var v = S.props[scope][k]; return v === undefined ? null : v; },
      setProperty: function (k, v) { S.props[scope][k] = String(v); dirty = true; return o; },
      setProperties: function (obj, del) { if (del) S.props[scope] = {}; for (var k in obj) S.props[scope][k] = String(obj[k]); dirty = true; return o; },
      getProperties: function () { return JSON.parse(JSON.stringify(S.props[scope])); },
      getKeys: function () { return Object.keys(S.props[scope]); },
      deleteProperty: function (k) { delete S.props[scope][k]; dirty = true; return o; },
      deleteAllProperties: function () { S.props[scope] = {}; dirty = true; return o; }
    };
    return o;
  }
  G.PropertiesService = { getScriptProperties: function () { return propStore('script'); }, getUserProperties: function () { return propStore('user'); }, getDocumentProperties: function () { return propStore('document'); } };

  // ── CacheService / LockService ──
  function cacheStore(scope) {
    var c = S.cache[scope];
    function chk(k) { if (typeof k !== 'string') err('Invalid argument: key'); if (k.length > 250) err('Argument too large: key'); }
    function get(k) { chk(k); var e = c[k]; if (!e) return null; if (e.exp < Date.now()) { delete c[k]; dirty = true; return null; } return e.v; }
    return {
      get: get,
      put: function (k, v, ttl) { chk(k); v = String(v); if (v.length > 100000) err('Argument too large: value'); c[k] = { v: v, exp: Date.now() + Math.min(ttl || 600, 21600) * 1000 }; dirty = true; },
      putAll: function (o, ttl) { for (var k in o) this.put(k, o[k], ttl); },
      getAll: function (keys) { var r = {}; keys.forEach(function (k) { var v = get(k); if (v !== null) r[k] = v; }); return r; },
      remove: function (k) { delete c[k]; dirty = true; },
      removeAll: function (keys) { keys.forEach(function (k) { delete c[k]; }); dirty = true; }
    };
  }
  G.CacheService = { getScriptCache: function () { return cacheStore('script'); }, getUserCache: function () { return cacheStore('user'); }, getDocumentCache: function () { return cacheStore('document'); } };
  var lockObj = function () { var held = false; var l = {
    tryLock: function () { held = true; return true; }, waitLock: function () { held = true; }, releaseLock: function () { held = false; }, hasLock: function () { return held; } }; return l; };
  G.LockService = { getScriptLock: lockObj, getUserLock: lockObj, getDocumentLock: lockObj };

  // ── Mail ──
  function sendMail(a, b, c, d) {
    var m = (typeof a === 'object' && a) ? a : { to: a, subject: b, body: c, options: d || {} };
    var o = m.options || m, to = m.to || o.to;
    if (!to || !String(to).trim()) err('Exception: Failed to send email: no recipient');
    var atts = (o.attachments || []).map(function (a) { var bl = a && a.getBlob ? a.getBlob() : a; return { name: bl.getName() || 'piece-jointe', type: bl.getContentType(), b64: b64enc(bl.getBytes()) }; });
    var rec = { ts: Date.now(), to: to, subject: m.subject || o.subject, body: m.body || o.body, html: o.htmlBody || null, cc: o.cc || null };
    var rx = JSON.parse(__host.mailExt(JSON.stringify({ to: to, cc: o.cc || '', bcc: o.bcc || '', subject: rec.subject || '', body: rec.body || '', html: o.htmlBody || '', name: o.name || '', replyTo: o.replyTo || '', attachments: atts })));
    if (rx.error) err('Exception: ' + rx.error);
    if (rx.sent) rec.xs = 1;
    S.mails.push(rec);
    dirty = true; note('E-mail → ' + to + (rx.sent ? ' (envoyé pour de vrai à ' + rx.sent + ' adresse(s) externe(s) via la passerelle e-mail ; les utilisateurs locaux le reçoivent dans la messagerie interne)' : rx.skipped ? ' (adresse externe : NON envoyé, passerelle e-mail non configurée dans Administration)' : ' (remis dans la messagerie interne)'));
  }
  G.MailApp = { sendEmail: sendMail, getRemainingDailyQuota: function () { return 100; } };
  G.GmailApp = { sendEmail: sendMail, getAliases: function () { return []; } };

  // ── ContentService / HtmlService ──
  function TextOutput(c) { this._c = c === undefined ? '' : String(c); this._mime = 'text/plain'; this._file = null; }
  TextOutput.prototype = {
    getContent: function () { return this._c; }, setContent: function (c) { this._c = String(c); return this; }, append: function (c) { this._c += String(c); return this; },
    clear: function () { this._c = ''; return this; }, setMimeType: function (m) { this._mime = m; return this; }, getMimeType: function () { return this._mime; },
    downloadAsFile: function (n) { this._file = n; return this; }, getFileName: function () { return this._file; }
  };
  G.ContentService = {
    MimeType: { CSV: 'text/csv', ICAL: 'text/calendar', JAVASCRIPT: 'application/javascript', JSON: 'application/json', TEXT: 'text/plain', VCARD: 'text/x-vcard', XML: 'application/xml' },
    createTextOutput: function (c) { return new TextOutput(c); }
  };
  function HtmlOutput(c) { this._c = c === undefined ? '' : String(c); this._title = ''; this._favicon = ''; this._meta = []; this._xf = 'DEFAULT'; }
  HtmlOutput.prototype = {
    getContent: function () { return this._c; }, setContent: function (c) { this._c = String(c); return this; },
    append: function (c) { this._c += String(c); return this; }, appendUntrusted: function (c) { this._c += esc(c); return this; },
    setTitle: function (t) { this._title = String(t); return this; }, getTitle: function () { return this._title; },
    setFaviconUrl: function (u) { this._favicon = u; return this; }, addMetaTag: function (n, c) { this._meta.push([n, c]); return this; },
    setXFrameOptionsMode: function (m) { this._xf = m; return this; }, setSandboxMode: function () { note('setSandboxMode est obsolète (ignoré)'); return this; },
    setHeight: function (h) { this._h = h; return this; }, setWidth: function (w) { this._w = w; return this; },
    asTemplate: function () { return makeTemplate(this._c, '(sortie)'); }
  };
  function esc(v, js) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object' && typeof v.getContent === 'function') v = v.getContent();
    v = String(v);
    if (js) return v.replace(/[\\'"<>&\n\r\u2028\u2029]/g, function (c) { return '\\x' + pad(c.charCodeAt(0).toString(16), 2); });
    return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function raw(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object' && typeof v.getContent === 'function') return v.getContent();
    return String(v);
  }
  function compileTemplate(src, name) {
    var body = 'var __o=[];', re = /<\?(!=|=|#)?([\s\S]*?)\?>/g, last = 0, m;
    while ((m = re.exec(src))) {
      body += '__o.push(' + JSON.stringify(src.slice(last, m.index)) + ');';
      var before = src.slice(0, m.index), inJs = before.lastIndexOf('<script') > before.lastIndexOf('</script');
      var code = m[2];
      if (m[1] === '!=') body += '\n__o.push(__raw(' + code.replace(/[;\s]+$/, '') + '));\n';
      else if (m[1] === '=') body += '\n__o.push(__esc(' + code.replace(/[;\s]+$/, '') + ',' + inJs + '));\n';
      else if (m[1] === '#') { /* commentaire */ }
      else body += '\n' + code + '\n;';
      last = re.lastIndex;
    }
    body += '__o.push(' + JSON.stringify(src.slice(last)) + ');return __o.join("");';
    try { return new Function('__esc', '__raw', 'with(this){' + body + '}'); }
    catch (e) { throw new Error('Syntax error in template "' + name + '": ' + e.message); }
  }
  function makeTemplate(src, name) {
    var fn = null, t = {};
    Object.defineProperty(t, 'evaluate', { enumerable: false, value: function () { if (!fn) fn = compileTemplate(src, name); return new HtmlOutput(fn.call(t, esc, raw)); } });
    Object.defineProperty(t, 'getRawContent', { enumerable: false, value: function () { return src; } });
    Object.defineProperty(t, 'getCode', { enumerable: false, value: function () { return String(compileTemplate(src, name)); } });
    return t;
  }
  function htmlFile(name) {
    var c = __host.readHtml(String(name));
    if (c === null) err('No HTML file named ' + name + ' was found.' + (/\.html$/i.test(name) ? ' (retirez l\'extension : GAS attend le nom sans .html)' : ''));
    return c;
  }
  G.HtmlService = {
    XFrameOptionsMode: { ALLOWALL: 'ALLOWALL', DEFAULT: 'DEFAULT' }, SandboxMode: { IFRAME: 'IFRAME', EMULATED: 'EMULATED', NATIVE: 'NATIVE' },
    createHtmlOutput: function (c) { if (c && typeof c === 'object') return c; return new HtmlOutput(c); },
    createHtmlOutputFromFile: function (n) { return new HtmlOutput(htmlFile(n)); },
    createTemplate: function (s) { return makeTemplate(String(s), '(chaîne)'); },
    createTemplateFromFile: function (n) { return makeTemplate(htmlFile(n), n); }
  };

  // ── Spreadsheet (formules évaluées par le moteur ENG) ──
  var ACTIVE = null, SEL = null, UIEV = [];
  function colToNum(s) { return ENG.colToNum(s); }
  function numToCol(n) { return ENG.numToCol(n); }
  function newSheetModel(name) { return { id: Math.floor(Math.random() * 1e9), name: name, data: [], maxRows: 1000, maxCols: 26, text: {} }; }
  function newSS(name, id) {
    id = id || uid(44);
    var now = Date.now(), ss = { id: id, name: name || 'Feuille de calcul sans titre', tz: null, sheets: [newSheetModel(CFG.defaultSheet)], activeIndex: 0, created: now, updated: now };
    S.spreadsheets[id] = ss; if (!S.activeId) S.activeId = id; dirty = true; return ss;
  }
  function isEmpty(v) { return v === '' || v === null || v === undefined; }
  function cellGet(m, r, c) { var row = m.data[r - 1]; if (!row) return ''; var v = row[c - 1]; return (v === undefined || v === null) ? '' : v; }
  var COLORS = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#00ff00', blue: '#0000ff', yellow: '#ffff00', orange: '#ff9900', gray: '#999999', grey: '#999999', purple: '#9900ff', cyan: '#00ffff', magenta: '#ff00ff', pink: '#ff00ff', brown: '#783f04' };
  function normColor(c) {
    if (c === null || c === undefined || c === '') return null; c = String(c).trim().toLowerCase();
    if (COLORS[c]) return COLORS[c]; var m = /^#([0-9a-f]{3})$/.exec(c); if (m) return '#' + m[1].split('').map(function (x) { return x + x; }).join('');
    if (/^#[0-9a-f]{6}$/.test(c)) return c; err('Invalid color: ' + c);
  }
  function fmtPut(rg, k, v) { var m = rg._m; m.fmt = m.fmt || {}; for (var i = 0; i < rg._nr; i++) for (var j = 0; j < rg._nc; j++) { var key = (rg._r + i) + ',' + (rg._c + j), cur = m.fmt[key] || {}; if (v === null || v === undefined || v === '') delete cur[k]; else cur[k] = v; if (Object.keys(cur).length) m.fmt[key] = cur; else delete m.fmt[key]; } dirty = true; return rg; }
  function fmtMat(rg, k, a, f) { if (!Array.isArray(a) || a.length !== rg._nr) err('The number of rows in the data does not match the number of rows in the range.'); var m = rg._m; m.fmt = m.fmt || {}; for (var i = 0; i < rg._nr; i++) { if (!Array.isArray(a[i]) || a[i].length !== rg._nc) err('The number of columns in the data does not match the number of columns in the range.'); for (var j = 0; j < rg._nc; j++) { var v = f ? f(a[i][j]) : a[i][j], key = (rg._r + i) + ',' + (rg._c + j), cur = m.fmt[key] || {}; if (v === null || v === undefined || v === '' || v === 'General') delete cur[k]; else cur[k] = v; if (Object.keys(cur).length) m.fmt[key] = cur; else delete m.fmt[key]; } } dirty = true; return rg; }
  function fmtGet(rg, k) { var f = rg._m.fmt && rg._m.fmt[rg._r + ',' + rg._c]; return f ? f[k] : undefined; }
  function fmtGetMat(rg, k, def, f) { var o = []; for (var i = 0; i < rg._nr; i++) { var row = []; for (var j = 0; j < rg._nc; j++) { var e = rg._m.fmt && rg._m.fmt[(rg._r + i) + ',' + (rg._c + j)], v = e ? e[k] : undefined; row.push(f ? f(v) : (v === undefined ? def : v)); } o.push(row); } return o; }
  function cellSet(m, r, c, v) {
    while (m.data.length < r) m.data.push([]);
    var row = m.data[r - 1]; while (row.length < c - 1) row.push(''); row[c - 1] = v; dirty = true;
    if (r > m.maxRows) m.maxRows = r; if (c > m.maxCols) m.maxCols = c;
  }
  function lastRowOf(m) { for (var i = m.data.length - 1; i >= 0; i--) if (m.data[i].some(function (v) { return !isEmpty(v); })) return i + 1; return 0; }
  function lastColOf(m) { var mx = 0; m.data.forEach(function (row) { for (var j = row.length - 1; j >= 0; j--) if (!isEmpty(row[j])) { if (j + 1 > mx) mx = j + 1; break; } }); return mx; }
  function coerce(m, r, c, v) {
    if (v === undefined || v === null) return '';
    if (typeof v === 'string') {
      if (m.text[r + ',' + c]) return v;
      if (v.charAt(0) === "'") return v.slice(1);
      var t = v.trim();
      if (t !== '' && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) {
        var n = Number(t);
        if (String(n) !== t) warn('Chaîne numérique « ' + v + ' » convertie en nombre ' + n + ' (comportement Sheets : zéros de tête perdus). Utilisez setNumberFormat("@") avant, ou préfixez par une apostrophe.');
        return n;
      }
      if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
      var dm = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(t) || null, dd;
      if (dm) dd = makeDate(+dm[1], +dm[2], +dm[3], +dm[4] || 0, +dm[5] || 0, +dm[6] || 0, m._tz);
      else { var fm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(t); if (fm) dd = makeDate(+fm[3], +fm[2], +fm[1], +fm[4] || 0, +fm[5] || 0, +fm[6] || 0, m._tz); }
      if (dd) { warn('Chaîne de date « ' + v + ' » convertie en objet Date par Sheets (getValues renverra un Date, non sérialisable vers google.script.run).'); return dd; }
      return v;
    }
    if (typeof v === 'object' && !(v instanceof Date)) { warn('Objet écrit dans une cellule : converti en texte.'); return String(v); }
    return v;
  }
  function resolveRange(sh, a, b, c, d) {
    var m = sh._m, r, cc, nr, nc;
    if (typeof a === 'string') {
      var s = a, ix = s.lastIndexOf('!'); if (ix >= 0) s = s.slice(ix + 1); s = s.replace(/\$/g, '');
      var mm = /^([A-Za-z]*)(\d*)(?::([A-Za-z]*)(\d*))?$/.exec(s);
      if (!mm || (mm[1] === '' && mm[2] === '')) err('Range not found');
      var c1 = mm[1] ? colToNum(mm[1]) : 1, r1 = mm[2] ? +mm[2] : 1, c2, r2;
      if (mm[3] === undefined) { c2 = c1; r2 = r1; }
      else { c2 = mm[3] ? colToNum(mm[3]) : (mm[1] === '' ? m.maxCols : c1); r2 = mm[4] ? +mm[4] : m.maxRows; if (!mm[1] && !mm[3]) { c1 = 1; c2 = m.maxCols; } }
      r = Math.min(r1, r2); cc = Math.min(c1, c2); nr = Math.abs(r2 - r1) + 1; nc = Math.abs(c2 - c1) + 1;
    } else {
      r = a; cc = b; nr = c === undefined ? 1 : c; nc = d === undefined ? 1 : d;
      if (typeof r !== 'number' || typeof cc !== 'number' || typeof nr !== 'number' || typeof nc !== 'number') err('The parameters (' + [].slice.call(arguments, 1).map(function (x) { return typeof x; }).join(',') + ') don\'t match the method signature for SpreadsheetApp.Sheet.getRange.');
    }
    if (r < 1 || cc < 1 || nr < 1 || nc < 1) err('The coordinates or dimensions of the range are invalid.');
    if (r + nr - 1 > m.maxRows) err('Those rows are out of bounds.');
    if (cc + nc - 1 > m.maxCols) err('Those columns are out of bounds.');
    return new Range(sh, r, cc, nr, nc);
  }
  function cmpVals(a, b) {
    var ea = isEmpty(a), eb = isEmpty(b); if (ea || eb) return ea && eb ? 0 : ea ? 1 : -1;
    if (a instanceof Date) a = a.getTime(); if (b instanceof Date) b = b.getTime();
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'number') return -1; if (typeof b === 'number') return 1;
    return String(a).toLowerCase() < String(b).toLowerCase() ? -1 : String(a).toLowerCase() > String(b).toLowerCase() ? 1 : 0;
  }
  function prep(ss) { ENG.reset(); ENG.setTz(ss._tz()); }
  function selRange(sh) { if (SEL && SEL.sheet === sh._m.name) return resolveRange(sh, SEL.r, SEL.c, SEL.nr || 1, SEL.nc || 1); return resolveRange(sh, 1, 1, 1, 1); }
  function Range(sh, r, c, nr, nc) { this._s = sh; this._m = sh._m; this._r = r; this._c = c; this._nr = nr; this._nc = nc; return lenientObj(this, 'Range', NOOP); }
  Range.prototype = {
    _raw: function () { var o = []; for (var i = 0; i < this._nr; i++) { var row = []; for (var j = 0; j < this._nc; j++) row.push(cellGet(this._m, this._r + i, this._c + j)); o.push(row); } return o; },
    getValues: function () { var ss = this._s._ss; prep(ss); var o = []; for (var i = 0; i < this._nr; i++) { var row = []; for (var j = 0; j < this._nc; j++) row.push(ENG.get(ss._m, this._m, this._r + i, this._c + j)); o.push(row); } return o; },
    getValue: function () { var ss = this._s._ss; prep(ss); return ENG.get(ss._m, this._m, this._r, this._c); },
    getDisplayValues: function () { var tz = this._s._ss._tz(), vals = this.getValues(); ENG.setTz(tz); return vals.map(function (row) { return row.map(function (v) { return ENG.display(v); }); }); },
    getDisplayValue: function () { var v = this.getValue(); ENG.setTz(this._s._ss._tz()); return ENG.display(v); },
    getFormulas: function () { return this._raw().map(function (row) { return row.map(function (v) { return ENG.isFormula(v) ? v : ''; }); }); },
    getFormula: function () { var v = cellGet(this._m, this._r, this._c); return ENG.isFormula(v) ? v : ''; },
    setValues: function (vals) {
      if (!Array.isArray(vals) || !vals.every(Array.isArray)) err('The parameters (' + typeof vals + ') don\'t match the method signature for SpreadsheetApp.Range.setValues.');
      if (vals.length !== this._nr) err('The number of rows in the data does not match the number of rows in the range. The data has ' + vals.length + ' but the range has ' + this._nr + '.');
      for (var i = 0; i < vals.length; i++) if (vals[i].length !== this._nc) err('The number of columns in the data does not match the number of columns in the range. The data has ' + vals[i].length + ' but the range has ' + this._nc + '.');
      for (var i2 = 0; i2 < vals.length; i2++) for (var j = 0; j < this._nc; j++) cellSet(this._m, this._r + i2, this._c + j, coerce(this._m, this._r + i2, this._c + j, vals[i2][j]));
      return this;
    },
    setValue: function (v) {
      for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) cellSet(this._m, this._r + i, this._c + j, coerce(this._m, this._r + i, this._c + j, v));
      return this;
    },
    setFormula: function (f) { if (typeof f !== 'string' || f.charAt(0) !== '=') err('Formula must start with "="'); return this.setValue(f); },
    setFormulas: function (f) { return this.setValues(f); },
    setFormulaR1C1: function () { note('setFormulaR1C1 non pris en charge'); return this; },
    setNumberFormat: function (f) { f = String(f); if (f === '@') for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) this._m.text[(this._r + i) + ',' + (this._c + j)] = 1; return fmtPut(this, 'nf', f === 'General' || f === 'Automatic' ? null : f); },
    setNumberFormats: function (a) { return fmtMat(this, 'nf', a); }, getNumberFormat: function () { return fmtGet(this, 'nf') || 'General'; }, getNumberFormats: function () { return fmtGetMat(this, 'nf', 'General'); },
    setBackground: function (c) { return fmtPut(this, 'bg', normColor(c)); }, setBackgrounds: function (a) { return fmtMat(this, 'bg', a, normColor); },
    getBackground: function () { return fmtGet(this, 'bg') || '#ffffff'; }, getBackgrounds: function () { return fmtGetMat(this, 'bg', '#ffffff'); },
    setFontColor: function (c) { return fmtPut(this, 'fc', normColor(c)); }, setFontColors: function (a) { return fmtMat(this, 'fc', a, normColor); },
    getFontColor: function () { return fmtGet(this, 'fc') || '#000000'; }, getFontColors: function () { return fmtGetMat(this, 'fc', '#000000'); },
    setFontWeight: function (w) { return fmtPut(this, 'b', w === 'bold' ? 1 : null); }, setFontWeights: function (a) { return fmtMat(this, 'b', a, function (w) { return w === 'bold' ? 1 : null; }); },
    getFontWeight: function () { return fmtGet(this, 'b') ? 'bold' : 'normal'; }, getFontWeights: function () { return fmtGetMat(this, 'b', 'normal', function (v) { return v ? 'bold' : 'normal'; }); },
    setFontStyle: function (w) { return fmtPut(this, 'i', w === 'italic' ? 1 : null); }, getFontStyle: function () { return fmtGet(this, 'i') ? 'italic' : 'normal'; },
    setFontLine: function (w) { fmtPut(this, 'u', w === 'underline' ? 1 : null); return fmtPut(this, 's', w === 'line-through' ? 1 : null); },
    getFontLine: function () { return fmtGet(this, 'u') ? 'underline' : fmtGet(this, 's') ? 'line-through' : 'none'; },
    setFontSize: function (n) { n = Math.floor(+n); return fmtPut(this, 'fs', n >= 6 && n <= 72 && n !== 10 ? n : null); }, getFontSize: function () { return fmtGet(this, 'fs') || 10; },
    setHorizontalAlignment: function (a) { return fmtPut(this, 'ha', a === 'left' || a === 'center' || a === 'right' ? a : null); }, getHorizontalAlignment: function () { return fmtGet(this, 'ha') || 'general'; },
    setHorizontalAlignments: function (a) { return fmtMat(this, 'ha', a); },
    setWrap: function (b) { return fmtPut(this, 'wrap', b ? 1 : null); }, getWrap: function () { return !!fmtGet(this, 'wrap'); },
    setWrapStrategy: function (w) { return fmtPut(this, 'wrap', w === 'WRAP' || w === 'wrap' ? 1 : null); },
    merge: function () { var m = this._m; m.merges = (m.merges || []).filter(function (x) { return x.r2 < this._r || x.r1 > this._r + this._nr - 1 || x.c2 < this._c || x.c1 > this._c + this._nc - 1; }, this); if (this._nr > 1 || this._nc > 1) m.merges.push({ r1: this._r, c1: this._c, r2: this._r + this._nr - 1, c2: this._c + this._nc - 1 }); dirty = true; return this; },
    mergeAcross: function () { return this.merge(); }, mergeVertically: function () { return this.merge(); },
    breakApart: function () { var m = this._m; m.merges = (m.merges || []).filter(function (x) { return x.r2 < this._r || x.r1 > this._r + this._nr - 1 || x.c2 < this._c || x.c1 > this._c + this._nc - 1; }, this); dirty = true; return this; },
    isPartOfMerge: function () { var self = this; return (this._m.merges || []).some(function (x) { return self._r >= x.r1 && self._r <= x.r2 && self._c >= x.c1 && self._c <= x.c2; }); },
    setBorder: function (t, l, b, r) { var m = this._m; m.fmt = m.fmt || {}; for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) { var key = (this._r + i) + ',' + (this._c + j), cur = m.fmt[key] || {}, sd = cur.bd || ''; function setS(ch, on) { if (on === null || on === undefined) return; sd = sd.replace(ch, ''); if (on && ((ch === 't' && i === 0) || (ch === 'b' && i === this._nr - 1) || (ch === 'l' && j === 0) || (ch === 'r' && j === this._nc - 1))) sd += ch; } var me = this; setS = setS.bind(me); setS('t', t); setS('l', l); setS('b', b); setS('r', r); if (sd) cur.bd = sd; else delete cur.bd; if (Object.keys(cur).length) m.fmt[key] = cur; else delete m.fmt[key]; } dirty = true; return this; },
    setDataValidation: function (rule) { var m = this._m, R = { r1: this._r, c1: this._c, r2: this._r + this._nr - 1, c2: this._c + this._nc - 1 }; m.dv = (m.dv || []).filter(function (x) { return !(x.r1 >= R.r1 && x.r2 <= R.r2 && x.c1 >= R.c1 && x.c2 <= R.c2); }); if (rule && rule._list) m.dv.push({ r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2, list: rule._list.map(String) }); dirty = true; return this; },
    clearDataValidations: function () { return this.setDataValidation(null); },
    getDataValidation: function () { var self = this, x = (this._m.dv || []).filter(function (d) { return self._r >= d.r1 && self._r <= d.r2 && self._c >= d.c1 && self._c <= d.c2; })[0]; return x ? DVB(x.list) : null; },
    createFilter: function () { var m = this._m; m.filter = { r1: this._r, c1: this._c, r2: this._r + Math.max(this._nr, 2) - 1, c2: this._c + this._nc - 1, cols: {} }; dirty = true; return this.getSheet ? this : this; },
    clearFormat: function () { var m = this._m; if (m.fmt) for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) delete m.fmt[(this._r + i) + ',' + (this._c + j)]; dirty = true; return this; },
    clear: function () { var self = this; this.clearContent(); for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) { delete self._m.text[(self._r + i) + ',' + (self._c + j)]; if (self._m.fmt) delete self._m.fmt[(self._r + i) + ',' + (self._c + j)]; } return this; },
    clearContent: function () { for (var i = 0; i < this._nr; i++) for (var j = 0; j < this._nc; j++) if (cellGet(this._m, this._r + i, this._c + j) !== '') cellSet(this._m, this._r + i, this._c + j, ''); return this; },
    clearNote: function () { return this; },
    getRow: function () { return this._r; }, getColumn: function () { return this._c; }, getNumRows: function () { return this._nr; }, getNumColumns: function () { return this._nc; },
    getLastRow: function () { return this._r + this._nr - 1; }, getLastColumn: function () { return this._c + this._nc - 1; },
    getSheet: function () { return this._s; },
    getA1Notation: function () { var a = numToCol(this._c) + this._r; return (this._nr === 1 && this._nc === 1) ? a : a + ':' + numToCol(this._c + this._nc - 1) + (this._r + this._nr - 1); },
    getCell: function (r, c) { return resolveRange(this._s, this._r + r - 1, this._c + c - 1, 1, 1); },
    offset: function (ro, co, nr, nc) { return resolveRange(this._s, this._r + ro, this._c + co, nr === undefined ? this._nr : nr, nc === undefined ? this._nc : nc); },
    isBlank: function () { return this._raw().every(function (r) { return r.every(isEmpty); }); },
    setNote: function () { return this; }, getNote: function () { return ''; },
    activate: function () { SEL = { sheet: this._m.name, r: this._r, c: this._c, nr: this._nr, nc: this._nc }; return this; },
    copyTo: function (dest) { var vals = this._raw(), dr = dest._r - this._r, dc = dest._c - this._c; for (var i = 0; i < vals.length; i++) for (var j = 0; j < vals[i].length; j++) { var v = vals[i][j]; cellSet(dest._m, dest._r + i, dest._c + j, ENG.isFormula(v) ? ENG.shift(v, dr, dc) : v); } return this; },
    sort: function (spec) {
      var specs = Array.isArray(spec) ? spec : [spec], self = this, off = this._c;
      specs = specs.map(function (s) { return typeof s === 'number' ? { column: s, ascending: true } : { column: s.column, ascending: s.ascending !== false }; });
      var raw = this._raw(), vals = this.getValues(), idx = raw.map(function (_, i) { return i; });
      idx.sort(function (a, b) { for (var i = 0; i < specs.length; i++) { var k = specs[i].column - off, c = cmpVals(vals[a][k], vals[b][k]); if (c) return specs[i].ascending ? c : -c; } return a - b; });
      var fm0 = self._m.fmt || {}, fsnap = idx.map(function (o) { var row = []; for (var j = 0; j < self._nc; j++) row.push(fm0[(self._r + o) + ',' + (self._c + j)]); return row; });
      for (var i = 0; i < idx.length; i++) for (var j = 0; j < raw[idx[i]].length; j++) { cellSet(self._m, self._r + i, self._c + j, raw[idx[i]][j]); var kf = (self._r + i) + ',' + (self._c + j); if (fsnap[i][j]) { self._m.fmt = self._m.fmt || {}; self._m.fmt[kf] = fsnap[i][j]; } else if (self._m.fmt) delete self._m.fmt[kf]; }
      return this;
    }
  };
  function Sheet(ss, m) { this._ss = ss; this._m = m; m._tz = ss._tz(); return lenientObj(this, 'Sheet', NOOP); }
  Sheet.prototype = {
    getName: function () { return this._m.name; },
    setName: function (n) { this._m.name = n; dirty = true; return this; },
    getSheetId: function () { return this._m.id; }, getIndex: function () { return this._ss._m.sheets.indexOf(this._m) + 1; },
    getParent: function () { return this._ss; },
    getLastRow: function () { return lastRowOf(this._m); }, getLastColumn: function () { return lastColOf(this._m); },
    getMaxRows: function () { return this._m.maxRows; }, getMaxColumns: function () { return this._m.maxCols; },
    getRange: function (a, b, c, d) { return resolveRange(this, a, b, c, d); },
    getDataRange: function () { return resolveRange(this, 1, 1, Math.max(lastRowOf(this._m), 1), Math.max(lastColOf(this._m), 1)); },
    getSheetValues: function (r, c, nr, nc) { return resolveRange(this, r, c, nr, nc).getValues(); },
    getActiveRange: function () { return selRange(this); }, getActiveCell: function () { return selRange(this).getCell(1, 1); },
    getCurrentCell: function () { return selRange(this).getCell(1, 1); }, getCharts: function () { var self = this; return (this._m.charts || []).map(function (c) { return mkChart(c, self); }); },
    newChart: function () { return chartBuilder(); },
    insertChart: function (ch) { var d = ch._d, m = this._m; m.charts = m.charts || []; m.charts.push({ id: 'ch' + Math.random().toString(16).slice(2, 10), type: d.type, r1: d.r1, c1: d.c1, r2: d.r2, c2: d.c2, hdr: d.hdr, lbl: d.lbl, title: d.title, x: d.x, y: d.y, w: d.w, h: d.h }); dirty = true; return this; },
    removeChart: function (ch) { var id = ch._d && ch._d.id; this._m.charts = (this._m.charts || []).filter(function (c) { return c.id !== id; }); dirty = true; return this; },
    hideRows: function (r, n) { var m = this._m; m.hrows = m.hrows || []; for (var i = 0; i < (n || 1); i++) if (m.hrows.indexOf(r + i) < 0) m.hrows.push(r + i); dirty = true; return this; },
    showRows: function (r, n) { var m = this._m; m.hrows = (m.hrows || []).filter(function (x) { return x < r || x >= r + (n || 1); }); dirty = true; return this; },
    hideColumns: function (c, n) { var m = this._m; m.hcols = m.hcols || []; for (var i = 0; i < (n || 1); i++) if (m.hcols.indexOf(c + i) < 0) m.hcols.push(c + i); dirty = true; return this; },
    showColumns: function (c, n) { var m = this._m; m.hcols = (m.hcols || []).filter(function (x) { return x < c || x >= c + (n || 1); }); dirty = true; return this; },
    hideRow: function (rg) { return this.hideRows(rg._r, rg._nr); }, showRow: function (rg) { return this.showRows(rg._r, rg._nr); },
    hideColumn: function (rg) { return this.hideColumns(rg._c, rg._nc); }, showColumn: function (rg) { return this.showColumns(rg._c, rg._nc); },
    isRowHiddenByUser: function (r) { return (this._m.hrows || []).indexOf(r) >= 0; }, isColumnHiddenByUser: function (c) { return (this._m.hcols || []).indexOf(c) >= 0; },
    getFilter: function () { var m = this._m; if (!m.filter) return null; return { remove: function () { delete m.filter; dirty = true; }, getRange: function () { return null; } }; },
    getConditionalFormatRules: function () { return (this._m.cf || []).map(function (r) { return cfRuleObj(r); }); },
    setConditionalFormatRules: function (rules) { var m = this._m; m.cf = []; (rules || []).forEach(function (x) { (x._rules || []).forEach(function (r) { m.cf.push(r); }); }); dirty = true; return this; },
    appendRow: function (arr) {
      if (!Array.isArray(arr)) err('The parameters (' + typeof arr + ') don\'t match the method signature for SpreadsheetApp.Sheet.appendRow.');
      var m = this._m, r = lastRowOf(m) + 1;
      if (r > m.maxRows) m.maxRows = r; if (arr.length > m.maxCols) m.maxCols = arr.length;
      for (var j = 0; j < arr.length; j++) cellSet(m, r, j + 1, coerce(m, r, j + 1, arr[j]));
      return this;
    },
    insertRowBefore: function (n) { return this.insertRows(n, 1); }, insertRowAfter: function (n) { return this.insertRows(n + 1, 1); },
    insertRows: function (pos, num) { num = num || 1; var m = this._m; while (m.data.length < pos - 1) m.data.push([]); for (var i = 0; i < num; i++) m.data.splice(pos - 1, 0, []); m.maxRows += num; ENG.adjustAll(this._ss._m, m, 'r', pos, num); dirty = true; return this; },
    insertRowsAfter: function (pos, num) { return this.insertRows(pos + 1, num); }, insertRowsBefore: function (pos, num) { return this.insertRows(pos, num); },
    insertColumns: function (pos, num) { num = num || 1; var m = this._m; m.data.forEach(function (row) { while (row.length < pos - 1) row.push(''); for (var i = 0; i < num; i++) row.splice(pos - 1, 0, ''); }); m.maxCols += num; ENG.adjustAll(this._ss._m, m, 'c', pos, num); dirty = true; return this; },
    insertColumnBefore: function (p) { return this.insertColumns(p, 1); }, insertColumnAfter: function (p) { return this.insertColumns(p + 1, 1); },
    deleteRow: function (n) { return this.deleteRows(n, 1); },
    deleteRows: function (pos, num) { num = num || 1; var m = this._m; if (pos < 1 || pos > m.maxRows) err('Those rows are out of bounds.'); m.data.splice(pos - 1, num); m.maxRows = Math.max(1, m.maxRows - num); ENG.adjustAll(this._ss._m, m, 'r', pos, -num); dirty = true; return this; },
    deleteColumn: function (n) { return this.deleteColumns(n, 1); },
    deleteColumns: function (pos, num) { num = num || 1; var m = this._m; m.data.forEach(function (row) { row.splice(pos - 1, num); }); m.maxCols = Math.max(1, m.maxCols - num); ENG.adjustAll(this._ss._m, m, 'c', pos, -num); dirty = true; return this; },
    clear: function () { this._m.data = []; this._m.text = {}; this._m.fmt = {}; dirty = true; return this; },
    clearContents: function () { this._m.data = []; dirty = true; return this; },
    getFrozenRows: function () { return this._m.frozenRows || 0; }, getFrozenColumns: function () { return this._m.frozenCols || 0; }, setFrozenRows: function (n) { this._m.frozenRows = Math.max(0, n | 0); dirty = true; return this; }, setFrozenColumns: function (n) { this._m.frozenCols = Math.max(0, n | 0); dirty = true; return this; },
    sort: function (col, asc) { var lr = lastRowOf(this._m); if (lr > 1) resolveRange(this, 2, 1, lr - 1, Math.max(lastColOf(this._m), 1)).sort({ column: col, ascending: asc !== false }); return this; },
    activate: function () { this._ss._m.activeIndex = this._ss._m.sheets.indexOf(this._m); dirty = true; return this; },
    copyTo: function (target) { var m2 = JSON.parse(JSON.stringify(this._m)); m2.id = Math.floor(Math.random() * 1e9); m2.name = 'Copie de ' + m2.name; target._m.sheets.push(m2); dirty = true; return new Sheet(target, m2); }
  };
  // ── UI : menus, alertes, boîtes de dialogue (rendus par l'éditeur de feuilles de GAS Manager) ──
  var UI_BS = { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO', YES_NO_CANCEL: 'YES_NO_CANCEL' };
  var UI_B = { OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO', CLOSE: 'CLOSE' };
  function menuObj(name) {
    var m = { name: name, items: [] };
    var o = {
      _m: m,
      addItem: function (label, fn) { m.items.push({ label: label, fn: fn }); return o; },
      addSeparator: function () { m.items.push({ sep: true }); return o; },
      addSubMenu: function (sub) { m.items.push({ label: sub._m.name, sub: sub._m.items }); return o; },
      addToUi: function () { var id = ACTIVE || S.activeId; ens(S, 'menus', {}); ens(S.menus, id, []); S.menus[id] = S.menus[id].filter(function (x) { return x.name !== m.name; }).concat([m]); dirty = true; return o; }
    };
    return o;
  }
  var UI = {
    Button: UI_B, ButtonSet: UI_BS,
    createMenu: menuObj, createAddonMenu: menuObj,
    alert: function (a, b, c) {
      var title = '', msg = a;
      if (c !== undefined) { title = a; msg = b; } else if (typeof b === 'string' && !UI_BS[b]) { title = a; msg = b; }
      UIEV.push({ kind: 'alert', title: String(title), msg: String(msg) }); return UI_B.OK;
    },
    prompt: function (a, b) { UIEV.push({ kind: 'alert', title: 'Invite (non interactif dans GAS Manager)', msg: String(typeof b === 'string' && !UI_BS[b] ? b : a) }); return { getSelectedButton: function () { return UI_B.OK; }, getResponseText: function () { return ''; } }; },
    showModalDialog: function (h, title) { UIEV.push({ kind: 'dialog', title: String(title || h._title || ''), html: h.getContent(), w: h._w, h: h._h }); },
    showModelessDialog: function (h, title) { UI.showModalDialog(h, title); },
    showSidebar: function (h) { UIEV.push({ kind: 'sidebar', title: String(h._title || ''), html: h.getContent() }); }
  };
  function Spreadsheet(m) { this._m = m; return this; }
  Spreadsheet.prototype = {
    _tz: function () { return this._m.tz || CFG.tz; },
    getId: function () { return this._m.id; }, getName: function () { return this._m.name; },
    setName: function (n) { this._m.name = n; dirty = true; return this; }, rename: function (n) { return this.setName(n); },
    getUrl: function () { return CFG.origin + '/spreadsheets/d/' + this._m.id + '/edit'; },
    getSheets: function () { var self = this; return this._m.sheets.map(function (s) { return new Sheet(self, s); }); },
    getNumSheets: function () { return this._m.sheets.length; },
    getSheetByName: function (n) { for (var i = 0; i < this._m.sheets.length; i++) if (this._m.sheets[i].name === n) return new Sheet(this, this._m.sheets[i]); return null; },
    getRangeByName: function (n) { var nm = (this._m.names || []).filter(function (x) { return x.name.toLowerCase() === String(n).toLowerCase(); })[0]; if (!nm) return null; var sh = this.getSheetByName(nm.sheet); return sh ? sh.getRange(nm.r1, nm.c1, nm.r2 - nm.r1 + 1, nm.c2 - nm.c1 + 1) : null; },
    setNamedRange: function (n, rg) { var m = this._m; if (!/^[A-Za-z_][A-Za-z0-9_.]{0,59}$/.test(n)) err('Invalid named range name: ' + n); m.names = (m.names || []).filter(function (x) { return x.name.toLowerCase() !== n.toLowerCase(); }); m.names.push({ name: n, sheet: rg._m.name, r1: rg._r, c1: rg._c, r2: rg._r + rg._nr - 1, c2: rg._c + rg._nc - 1 }); dirty = true; },
    removeNamedRange: function (n) { this._m.names = (this._m.names || []).filter(function (x) { return x.name.toLowerCase() !== String(n).toLowerCase(); }); dirty = true; },
    getNamedRanges: function () { var self = this; return (this._m.names || []).map(function (x) { return { getName: function () { return x.name; }, getRange: function () { return self.getRangeByName(x.name); }, remove: function () { self.removeNamedRange(x.name); } }; }); },
    getSheetById: function (id) { for (var i = 0; i < this._m.sheets.length; i++) if (this._m.sheets[i].id === id) return new Sheet(this, this._m.sheets[i]); return null; },
    getActiveSheet: function () { return new Sheet(this, this._m.sheets[this._m.activeIndex] || this._m.sheets[0]); },
    setActiveSheet: function (s) { this._m.activeIndex = this._m.sheets.indexOf(s._m); dirty = true; return s; },
    getActiveRange: function () { var sh = (SEL && this.getSheetByName(SEL.sheet)) || this.getActiveSheet(); return selRange(sh); },
    getCurrentCell: function () { return this.getActiveRange().getCell(1, 1); },
    getSelection: function () { var self = this; return { getActiveRange: function () { return self.getActiveRange(); }, getCurrentCell: function () { return self.getCurrentCell(); } }; },
    setActiveSelection: function (a) { var rg = typeof a === 'string' ? this.getActiveSheet().getRange(a) : a; rg.activate(); return rg; },
    insertSheet: function (name) {
      if (typeof name !== 'string') name = 'Feuille ' + (this._m.sheets.length + 1);
      if (this.getSheetByName(name)) err('A sheet with the name "' + name + '" already exists. Please enter another name.');
      var m = newSheetModel(name); this._m.sheets.push(m); dirty = true; return new Sheet(this, m);
    },
    deleteSheet: function (s) { if (this._m.sheets.length < 2) err('You can\'t delete all the visible sheets in a document.'); this._m.sheets.splice(this._m.sheets.indexOf(s._m), 1); dirty = true; },
    getRange: function (a1) { var ix = String(a1).indexOf('!'); var sh = ix >= 0 ? this.getSheetByName(a1.slice(0, ix).replace(/^'|'$/g, '')) : this.getActiveSheet(); if (!sh) err('Range not found'); return sh.getRange(a1); },
    getSpreadsheetTimeZone: function () { return this._tz(); }, setSpreadsheetTimeZone: function (tz) { this._m.tz = tz; dirty = true; },
    getFormUrl: function () { var id = this._m.id, u = null; Object.keys(S.forms).forEach(function (k) { if (S.forms[k].destId === id) u = CFG.origin + '/forms/d/' + k + '/viewform'; }); return u; },
    toast: function (msg, title) { UIEV.push({ kind: 'toast', msg: String(msg), title: title ? String(title) : '' }); },
    addMenu: function (name, items) { var mo = menuObj(name); (items || []).forEach(function (it) { if (it) mo.addItem(it.name, it.functionName); else mo.addSeparator(); }); mo.addToUi(); },
    flush: function () { }, getOwner: function () { return userObj(); }, getEditors: function () { return [userObj()]; }
  };
  function wrapSS(m) { return lenientObj(new Spreadsheet(m), 'Spreadsheet', NOOP); }
  function openSS(id) {
    var m = S.spreadsheets[id];
    if (!m) {
      if (CFG.strictIds) err('Unexpected error while getting the method or property openById on object SpreadsheetApp.');
      warn('Classeur « ' + id + ' » absent de l\'état : créé vide automatiquement (en prod, un ID invalide lève une exception). Créez-le dans « Mon Drive » de GAS Manager ou utilisez --strict-ids.');
      m = newSS(id, id);
    }
    return wrapSS(m);
  }
  var CHT = { COLUMN: 'column', BAR: 'bar', LINE: 'line', PIE: 'pie', AREA: 'area', SCATTER: 'scatter', STACKED: 'stacked', COMBO: 'column', BUBBLE: 'scatter', TABLE: 'column' };
  function chartBuilder() {
    var d = { type: 'column', r1: 1, c1: 1, r2: 1, c2: 1, hdr: true, lbl: true, title: '', x: 60, y: 60, w: 440, h: 280 }, o = {};
    o.setChartType = function (t) { d.type = CHT[String(t).toUpperCase()] || 'column'; return o; };
    o.addRange = function (rg) { d.r1 = rg._r; d.c1 = rg._c; d.r2 = rg._r + rg._nr - 1; d.c2 = rg._c + rg._nc - 1; return o; };
    o.setPosition = function (row, col) { d.y = Math.max(0, (row - 1) * 24); d.x = Math.max(0, (col - 1) * 96); return o; };
    o.setOption = function (k, v) { if (k === 'title') d.title = String(v); else if (k === 'width') d.w = +v; else if (k === 'height') d.h = +v; return o; };
    o.setNumHeaders = function (n) { d.hdr = n > 0; return o; }; o.setTitle = function (t) { d.title = String(t); return o; };
    o.build = function () { return mkChart(d); };
    ['setMergeStrategy', 'setTransposeRowsAndColumns', 'asColumnChart', 'asBarChart', 'asLineChart', 'asPieChart'].forEach(function (k) { o[k] = function () { return o; }; });
    return o;
  }
  function mkChart(d) { var o = { _d: d, getChartId: function () { return d.id || null; }, getOptions: function () { return { get: function (k) { return k === 'title' ? d.title : null; } }; }, modify: function () { return chartBuilder().setChartType(d.type.toUpperCase()).setTitle(d.title); } }; return o; }
  function cfRuleObj(r) { return { getBooleanCondition: function () { return { getBackground: function () { return r.bg || null; }, getCriteriaType: function () { return r.type; }, getCriteriaValues: function () { return [r.v1, r.v2]; } }; }, getRanges: function () { return []; }, _rules: [r] }; }
  function cfBuilder() {
    var base = { type: 'empty', v1: '', v2: '', bg: '', fc: '', b: 0, i: 0, s: 0, sc: [] }, ranges = [], o = {};
    function w(type) { return function (a, b) { base.type = type; base.v1 = a === undefined ? '' : a; base.v2 = b === undefined ? '' : b; return o; }; }
    o.whenNumberGreaterThan = w('gt'); o.whenNumberGreaterThanOrEqualTo = w('ge'); o.whenNumberLessThan = w('lt'); o.whenNumberLessThanOrEqualTo = w('le'); o.whenNumberEqualTo = w('eq'); o.whenNumberNotEqualTo = w('ne'); o.whenNumberBetween = w('between'); o.whenNumberNotBetween = w('notbetween');
    o.whenTextContains = w('contains'); o.whenTextDoesNotContain = w('notcontains'); o.whenTextStartsWith = w('starts'); o.whenTextEndsWith = w('ends'); o.whenTextEqualTo = w('eq'); o.whenCellEmpty = w('empty'); o.whenCellNotEmpty = w('notempty'); o.whenFormulaSatisfied = w('formula');
    o.setBackground = function (c) { base.bg = normColor(c) || ''; return o; }; o.setFontColor = function (c) { base.fc = normColor(c) || ''; return o; };
    o.setBold = function (v) { base.b = v ? 1 : 0; return o; }; o.setItalic = function (v) { base.i = v ? 1 : 0; return o; }; o.setStrikethrough = function (v) { base.s = v ? 1 : 0; return o; };
    o.setGradientMinpointWithColor = function (c) { base.type = 'scale'; base.sc[0] = normColor(c); return o; }; o.setGradientMaxpointWithColor = function (c) { base.type = 'scale'; base.sc[2] = normColor(c); return o; }; o.setGradientMidpointWithColor = function (c) { base.type = 'scale'; base.sc[1] = normColor(c); return o; };
    o.setRanges = function (a) { ranges = a || []; return o; };
    o.build = function () { var rules = ranges.map(function (rg) { return Object.assign({ id: 'cf' + Math.random().toString(16).slice(2, 10), r1: rg._r, c1: rg._c, r2: rg._r + rg._nr - 1, c2: rg._c + rg._nc - 1 }, base, { sc: base.sc.slice() }); }); return { _rules: rules, getRanges: function () { return ranges; } }; };
    return o;
  }
  function DVB(list) { var o = { _list: list, build: function () { return o; }, getCriteriaType: function () { return 'VALUE_IN_LIST'; }, getCriteriaValues: function () { return [o._list]; }, requireValueInList: function (l) { o._list = (l || []).slice(); return o; }, setAllowInvalid: function () { return o; }, setHelpText: function () { return o; }, requireNumberBetween: function () { return o; }, requireCheckbox: function () { return o; } }; return o; }
  G.Charts = { ChartType: { COLUMN: 'COLUMN', BAR: 'BAR', LINE: 'LINE', PIE: 'PIE', AREA: 'AREA', SCATTER: 'SCATTER', STACKED: 'STACKED', COMBO: 'COMBO', BUBBLE: 'BUBBLE', TABLE: 'TABLE' } };
  G.SpreadsheetApp = {
    newDataValidation: function () { return DVB(null); },
    newConditionalFormatRule: function () { return cfBuilder(); },
    openById: openSS,
    openByUrl: function (u) { var mm = /\/d\/([A-Za-z0-9_-]+)/.exec(u); if (!mm) err('Invalid argument: url'); return openSS(mm[1]); },
    getActiveSpreadsheet: function () { var id = ACTIVE || S.activeId; if (!id || !S.spreadsheets[id]) return null; return wrapSS(S.spreadsheets[id]); },
    getActive: function () { return G.SpreadsheetApp.getActiveSpreadsheet(); },
    getActiveSheet: function () { return G.SpreadsheetApp.getActiveSpreadsheet().getActiveSheet(); },
    getActiveRange: function () { return G.SpreadsheetApp.getActiveSpreadsheet().getActiveRange(); },
    getCurrentCell: function () { return G.SpreadsheetApp.getActiveSpreadsheet().getCurrentCell(); },
    getSelection: function () { return G.SpreadsheetApp.getActiveSpreadsheet().getSelection(); },
    create: function (name) { return wrapSS(newSS(name)); },
    flush: function () { }, getUi: function () { return UI; },
    Dimension: { ROWS: 'ROWS', COLUMNS: 'COLUMNS' }, SortOrder: { ASCENDING: 'ASCENDING', DESCENDING: 'DESCENDING' }
  };

  // ── Forms ──
  function newForm(title) {
    var id = uid(44), now = Date.now();
    S.forms[id] = { id: id, title: title || 'Formulaire sans titre', description: '', questions: [], responses: [], destId: null, destSheet: null, accepting: true, confirmation: 'Votre réponse a été enregistrée.', nextNid: 1, created: now, updated: now };
    dirty = true; return S.forms[id];
  }
  function qs(f) { return f.questions.filter(function (q) { return q.type !== 'SECTION_HEADER'; }); }
  function destSheet(f) {
    var ssm = f.destId && S.spreadsheets[f.destId]; if (!ssm) return null;
    var name = f.destSheet || (f.destSheet = 'Réponses au formulaire 1'), sh = null;
    ssm.sheets.forEach(function (s) { if (s.name === name) sh = s; });
    if (!sh) { sh = newSheetModel(name); if (ssm.sheets.length === 1 && lastRowOf(ssm.sheets[0]) === 0 && ssm.sheets[0].name === CFG.defaultSheet) ssm.sheets[0] = sh; else ssm.sheets.push(sh); dirty = true; }
    return { ssm: ssm, sh: sh };
  }
  function writeHeader(f, d) { ['Horodateur'].concat(qs(f).map(function (q) { return q.title; })).forEach(function (h, j) { cellSet(d.sh, 1, j + 1, h); }); }
  function ansCell(q, v) {
    if (v === undefined || v === null) return '';
    if (Array.isArray(v)) return v.join(', ');
    if (q.type === 'SCAN') return String(v);
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && !/^0\d/.test(v)) return Number(v);
    return v;
  }
  function appendResp(f, resp) {
    var d = destSheet(f); if (!d) return null;
    writeHeader(f, d);
    var row = [new Date(resp.ts)].concat(qs(f).map(function (q) { return q.type === 'SIGNATURE' ? (resp.answers[q.id] ? CFG.origin + '/forms/d/' + f.id + '/sig/' + resp.id + '/' + q.id + '.png' : '') : ansCell(q, resp.answers[q.id]); })), r = lastRowOf(d.sh) + 1;
    row.forEach(function (v, j) { cellSet(d.sh, r, j + 1, v); });
    return { ssm: d.ssm, sh: d.sh, r: r, row: row };
  }
  function validateAnswers(f, a) {
    var errs = [];
    qs(f).forEach(function (q) {
      var v = a[q.id], empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
      if (q.required && empty) errs.push('La question « ' + q.title + ' » est obligatoire.');
      if (!empty && (q.type === 'MULTIPLE_CHOICE' || q.type === 'LIST') && q.options.length && q.options.indexOf(String(v)) < 0) errs.push('Choix invalide pour « ' + q.title + ' ».');
    });
    return errs;
  }
  function fireFormTriggers(f, resp, app) {
    var n = 0; S.triggers.forEach(function (t) { if (t.ev === 'FORM_SUBMIT' && (t.src === f.id || (f.destId && t.src === f.destId))) { n++; runHandler(t.fn, formEvent(f, resp, app, t)); } });
    return n;
  }
  function submitResp(f, answers, email) {
    if (!f.accepting) err('Le formulaire n\'accepte plus de réponses.');
    var errs = validateAnswers(f, answers); if (errs.length) err(errs[0]);
    var resp = { id: uid(24), ts: Date.now(), email: email || '', answers: answers };
    f.responses.push(resp); f.updated = Date.now(); dirty = true;
    var app = appendResp(f, resp); resp._row = app ? app.r : 0;
    var n = fireFormTriggers(f, resp, app);
    if (!n && fnType('onFormSubmit') === 'function') note('onFormSubmit() existe mais aucun déclencheur installable n\'est configuré (ScriptApp.newTrigger("onFormSubmit").forForm(form).onFormSubmit().create()) : comme en production, elle n\'est pas appelée.');
    return resp;
  }
  function runHandler(fn, e) {
    try { if (fnType(fn) !== 'function') err('Script function not found: ' + fn); (0, eval)(fn)(e); logLine('info', '[GM] Déclencheur exécuté : ' + fn + '()'); }
    catch (x) { logLine('error', '[GM] Erreur dans le déclencheur ' + fn + ' : ' + errMsg(x)); }
  }
  function mkIR(f, q, v) { return { _q: q, _v: v, getItem: function () { return new ItemObj(f, q); }, getResponse: function () { return v; }, getScore: function () { return null; } }; }
  function frResp(f, resp) {
    return {
      getId: function () { return resp.id; }, getTimestamp: function () { return new Date(resp.ts); }, getRespondentEmail: function () { return resp.email || ''; },
      getItemResponses: function () { return qs(f).filter(function (q) { return resp.answers[q.id] !== undefined; }).map(function (q) { return mkIR(f, q, resp.answers[q.id]); }); },
      getResponseForItem: function (it) { var q = it._q; return resp.answers[q.id] === undefined ? null : mkIR(f, q, resp.answers[q.id]); },
      getEditResponseUrl: function () { return CFG.origin + '/forms/d/' + f.id + '/viewform?edit=' + resp.id; }
    };
  }
  function formEvent(f, resp, app, t) {
    var e = { authMode: 'FULL', triggerUid: t.id, user: userObj(), response: frResp(f, resp), source: new FormObj(f) };
    if (app) {
      var ssw = wrapSS(app.ssm), shw = new Sheet(ssw, app.sh); ENG.setTz(ssw._tz());
      var disp = app.row.map(function (v) { return ENG.display(v); }), titles = ['Horodateur'].concat(qs(f).map(function (q) { return q.title; }));
      e.values = disp; e.namedValues = {}; titles.forEach(function (tt, i) { e.namedValues[tt] = [disp[i]]; });
      e.range = resolveRange(shw, app.r, 1, 1, app.row.length);
      if (t.srcKind === 'sheet') e.source = ssw;
    }
    return e;
  }
  function Choice(v) { this._v = v; }
  Choice.prototype = { getValue: function () { return this._v; } };
  function ItemObj(f, q) { this._f = f; this._q = q; return lenientObj(this, 'Item', /^(set|show|hide|enable|disable|require)/); }
  ItemObj.prototype = {
    getId: function () { return this._q.nid; }, getType: function () { return this._q.type; },
    getTitle: function () { return this._q.title; }, setTitle: function (t) { this._q.title = String(t); dirty = true; return this; },
    getHelpText: function () { return this._q.help || ''; }, setHelpText: function (t) { this._q.help = String(t); dirty = true; return this; },
    isRequired: function () { return !!this._q.required; }, setRequired: function (b) { this._q.required = !!b; dirty = true; return this; },
    getIndex: function () { return this._f.questions.indexOf(this._q); },
    setChoiceValues: function (vals) { this._q.options = vals.map(String); dirty = true; return this; },
    setChoices: function (cs) { this._q.options = cs.map(function (c) { return String(c._v); }); dirty = true; return this; },
    getChoices: function () { return this._q.options.map(function (o) { return new Choice(o); }); },
    createChoice: function (v) { return new Choice(v); },
    setBounds: function (lo, hi) { this._q.low = lo; this._q.high = hi; dirty = true; return this; },
    setLabels: function (lo, hi) { this._q.lowLabel = lo; this._q.highLabel = hi; dirty = true; return this; },
    createResponse: function (v) { return mkIR(this._f, this._q, v); },
    duplicate: function () { return this; }
  };
  ['Text', 'ParagraphText', 'MultipleChoice', 'Checkbox', 'List', 'Date', 'Scale', 'Time', 'Signature', 'Scan', 'SectionHeader', 'PageBreak'].forEach(function (n) { ItemObj.prototype['as' + n + 'Item'] = function () { return this; }; });
  var QT = { Text: 'TEXT', ParagraphText: 'PARAGRAPH_TEXT', MultipleChoice: 'MULTIPLE_CHOICE', Checkbox: 'CHECKBOX', List: 'LIST', Date: 'DATE', Time: 'TIME', Scale: 'SCALE', Signature: 'SIGNATURE', Scan: 'SCAN', SectionHeader: 'SECTION_HEADER', PageBreak: 'SECTION_HEADER' };
  function FormObj(f) { this._f = f; return lenientObj(this, 'Form', /^(set|show|hide|enable|disable|allow|collect|require|publish|unpublish|add(?!Item)|shuffle)/); }
  FormObj.prototype = {
    getId: function () { return this._f.id; },
    getTitle: function () { return this._f.title; }, setTitle: function (t) { this._f.title = String(t); dirty = true; return this; },
    getDescription: function () { return this._f.description || ''; }, setDescription: function (t) { this._f.description = String(t); dirty = true; return this; },
    getEditUrl: function () { return CFG.origin + '/forms/d/' + this._f.id + '/edit'; },
    getPublishedUrl: function () { return CFG.origin + '/forms/d/' + this._f.id + '/viewform'; },
    getSummaryUrl: function () { return CFG.origin + '/forms/d/' + this._f.id + '/edit#responses'; },
    shortenFormUrl: function (u) { return u; },
    isAcceptingResponses: function () { return !!this._f.accepting; }, setAcceptingResponses: function (b) { this._f.accepting = !!b; dirty = true; return this; },
    getConfirmationMessage: function () { return this._f.confirmation; }, setConfirmationMessage: function (m) { this._f.confirmation = String(m); dirty = true; return this; },
    getItems: function (type) { var f = this._f; return f.questions.filter(function (q) { return !type || q.type === type; }).map(function (q) { return new ItemObj(f, q); }); },
    getItemById: function (id) { var f = this._f, q = null; f.questions.forEach(function (x) { if (x.nid === id) q = x; }); return q ? new ItemObj(f, q) : null; },
    deleteItem: function (it) { var f = this._f, i = typeof it === 'number' ? it : f.questions.indexOf(it._q); if (i < 0 || i >= f.questions.length) err('Item not found'); f.questions.splice(i, 1); dirty = true; },
    moveItem: function (a, b) { var f = this._f, i = typeof a === 'number' ? a : f.questions.indexOf(a._q), q = f.questions.splice(i, 1)[0]; f.questions.splice(b, 0, q); dirty = true; return this; },
    setDestination: function (type, id) { var f = this._f; if (!S.spreadsheets[id]) err('Spreadsheet not found'); f.destId = id; var d = destSheet(f); writeHeader(f, d); f.responses.forEach(function (r) { appendResp(f, r); }); dirty = true; return this; },
    getDestinationId: function () { return this._f.destId; }, getDestinationType: function () { return this._f.destId ? 'SPREADSHEET' : null; },
    removeDestination: function () { this._f.destId = null; dirty = true; },
    getResponses: function (after) { var f = this._f, ts = after ? after.getTime() : 0; return f.responses.filter(function (r) { return r.ts > ts; }).map(function (r) { return frResp(f, r); }); },
    getResponse: function (id) { var f = this._f, r = null; f.responses.forEach(function (x) { if (x.id === id) r = x; }); if (!r) err('Response not found'); return frResp(f, r); },
    deleteAllResponses: function () { this._f.responses = []; dirty = true; return this; },
    deleteResponse: function (id) { this._f.responses = this._f.responses.filter(function (r) { return r.id !== id; }); dirty = true; return this; },
    createResponse: function () {
      var f = this._f, items = {};
      var b = { withItemResponse: function (ir) { items[ir._q.id] = ir._v; return b; }, submit: function () { return frResp(f, submitResp(f, items, CFG.email)); } };
      return b;
    }
  };
  Object.keys(QT).forEach(function (n) {
    FormObj.prototype['add' + n + 'Item'] = function () {
      var f = this._f, q = { id: 'q' + uid(8), nid: f.nextNid++, type: QT[n], title: '', help: '', required: false, options: [] };
      if (QT[n] === 'SCALE') { q.low = 1; q.high = 5; q.lowLabel = ''; q.highLabel = ''; }
      f.questions.push(q); f.updated = Date.now(); dirty = true; return new ItemObj(f, q);
    };
  });
  function openForm(id) { var f = S.forms[id]; if (!f) err('No item with the given ID could be found, or you do not have permission to access it.'); return new FormObj(f); }
  G.FormApp = {
    create: function (title) { return new FormObj(newForm(title)); },
    openById: openForm,
    openByUrl: function (u) { var mm = /\/d\/([A-Za-z0-9_-]+)/.exec(u); if (!mm) err('Invalid argument: url'); return openForm(mm[1]); },
    getActiveForm: function () { return null; }, getUi: function () { return UI; },
    ItemType: { TEXT: 'TEXT', PARAGRAPH_TEXT: 'PARAGRAPH_TEXT', MULTIPLE_CHOICE: 'MULTIPLE_CHOICE', CHECKBOX: 'CHECKBOX', LIST: 'LIST', DATE: 'DATE', TIME: 'TIME', SCALE: 'SCALE', SIGNATURE: 'SIGNATURE', SCAN: 'SCAN', SECTION_HEADER: 'SECTION_HEADER' },
    DestinationType: { SPREADSHEET: 'SPREADSHEET' }
  };

  // ── Déclencheurs (entrées exécutées par GAS Manager) ──
  var TRIG = function (pl) {
    ACTIVE = pl.active || null; SEL = pl.sel || null;
    try {
      if (pl.type === 'formsubmit') {
        var f = S.forms[pl.formId]; if (!f) return JSON.stringify({ ok: false, error: 'Formulaire introuvable' });
        var r = submitResp(f, pl.answers || {}, pl.email || ''); return JSON.stringify({ ok: true, id: r.id, row: r._row || 0 });
      }
      if (pl.type === 'formtriggers') {
        var f2 = S.forms[pl.formId], rs2 = f2 && f2.responses.find(function (x) { return x.id === pl.respId; }); if (!rs2) return JSON.stringify({ ok: false });
        var d2 = destSheet(f2), ap2 = d2 && pl.row ? { ssm: d2.ssm, sh: d2.sh, r: pl.row, row: (d2.sh.data[pl.row - 1] || []).slice(0, qs(f2).length + 1) } : null;
        return JSON.stringify({ ok: true, n: fireFormTriggers(f2, rs2, ap2) });
      }
      if (pl.type === 'formdest') {
        var ff = S.forms[pl.formId]; if (!ff) return JSON.stringify({ ok: false, error: 'Formulaire introuvable' });
        if (!pl.ssId && !pl.newName) { new FormObj(ff).removeDestination(); return JSON.stringify({ ok: true, ssId: null }); }
        var sid = pl.ssId; if (!sid) sid = newSS(pl.newName).id;
        new FormObj(ff).setDestination('SPREADSHEET', sid); return JSON.stringify({ ok: true, ssId: sid });
      }
      var ssm = S.spreadsheets[pl.ss]; if (!ssm) return JSON.stringify({ ok: false, error: 'Classeur introuvable' });
      var ssw = wrapSS(ssm);
      if (pl.type === 'edit') {
        var sm = null; ssm.sheets.forEach(function (s) { if (s.name === pl.sheet) sm = s; }); if (!sm) return '{"ok":false}';
        prep(ssw); var e = { range: resolveRange(new Sheet(ssw, sm), pl.r, pl.c, pl.nr || 1, pl.nc || 1), source: ssw, user: userObj(), authMode: 'LIMITED', oldValue: pl.old, value: pl.value, triggerUid: null };
        if (fnType('onEdit') === 'function') runHandler('onEdit', e);
        S.triggers.forEach(function (t) { if (t.ev === 'EDIT' && t.src === pl.ss) runHandler(t.fn, e); });
      } else if (pl.type === 'open') {
        ens(S, 'menus', {}); S.menus[pl.ss] = []; dirty = true;
        var eo = { source: ssw, user: userObj(), authMode: 'LIMITED' };
        if (fnType('onOpen') === 'function') runHandler('onOpen', eo);
        S.triggers.forEach(function (t) { if (t.ev === 'OPEN' && t.src === pl.ss) runHandler(t.fn, eo); });
      }
      return '{"ok":true}';
    } catch (x) { return JSON.stringify({ ok: false, error: errMsg(x) }); }
  };

  // ── Drive (fichiers simples + classeurs et formulaires de GAS Manager) ──
  function rootFolder() {
    if (!S.drive.rootId) { var id = uid(33); S.drive.folders[id] = { id: id, name: 'Mon Drive', parent: null, created: Date.now(), trashed: false }; S.drive.rootId = id; dirty = true; }
    return S.drive.folders[S.drive.rootId];
  }
  function iter(arr) { var i = 0; return { hasNext: function () { return i < arr.length; }, next: function () { if (i >= arr.length) err('Iterator has no more items'); return arr[i++]; } }; }
  var MT_SHEET = 'application/vnd.google-apps.spreadsheet', MT_FORM = 'application/vnd.google-apps.form';
  G.MimeType = { GOOGLE_SHEETS: MT_SHEET, GOOGLE_FORMS: MT_FORM, GOOGLE_DOCS: 'application/vnd.google-apps.document', GOOGLE_SLIDES: 'application/vnd.google-apps.presentation', FOLDER: 'application/vnd.google-apps.folder', PDF: 'application/pdf', PLAIN_TEXT: 'text/plain', CSV: 'text/csv', HTML: 'text/html', JPEG: 'image/jpeg', PNG: 'image/png', MICROSOFT_EXCEL: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  function VFile(kind, m) { this._k = kind; this._m = m; }
  VFile.prototype = {
    getId: function () { return this._m.id; }, getName: function () { return this._k === 'form' ? this._m.title : this._m.name; },
    setName: function (n) { if (this._k === 'form') this._m.title = n; else this._m.name = n; dirty = true; return this; },
    getMimeType: function () { return this._k === 'form' ? MT_FORM : MT_SHEET; }, getSize: function () { return 0; },
    getUrl: function () { return this._k === 'form' ? CFG.origin + '/forms/d/' + this._m.id + '/edit' : CFG.origin + '/spreadsheets/d/' + this._m.id + '/edit'; },
    setTrashed: function (t) { if (t) { if (this._k === 'form') delete S.forms[this._m.id]; else delete S.spreadsheets[this._m.id]; dirty = true; } return this; }, isTrashed: function () { return false; },
    getDateCreated: function () { return new Date(this._m.created || Date.now()); }, getLastUpdated: function () { return new Date(this._m.updated || Date.now()); },
    getParents: function () { return iter([new DFolder(rootFolder())]); },
    makeCopy: function (name) { var c = JSON.parse(JSON.stringify(this._m)); c.id = uid(44); if (this._k === 'form') { c.title = name || ('Copie de ' + c.title); c.responses = []; c.destId = null; S.forms[c.id] = c; } else { c.name = name || ('Copie de ' + c.name); S.spreadsheets[c.id] = c; } dirty = true; return new VFile(this._k, c); }
  };
  function vfiles() { return Object.keys(S.spreadsheets).map(function (k) { return new VFile('sheet', S.spreadsheets[k]); }).concat(Object.keys(S.forms).map(function (k) { return new VFile('form', S.forms[k]); })); }
  function DFile(m) { this._m = m; return lenientObj(this, 'File', /^(set(?!Content|Name|Trashed)|add|remove)/); }
  DFile.prototype = {
    getId: function () { return this._m.id; }, getName: function () { return this._m.name; }, setName: function (n) { this._m.name = n; dirty = true; return this; },
    getMimeType: function () { return this._m.mime; }, getSize: function () { return b64dec(this._m.data).length; },
    getBlob: function () { return new Blob(b64dec(this._m.data), this._m.mime, this._m.name); }, getAs: function (m) { return new Blob(b64dec(this._m.data), m, this._m.name); },
    setContent: function (s) { this._m.data = b64enc(utf8(String(s))); this._m.updated = Date.now(); dirty = true; return this; },
    getUrl: function () { return 'https://drive.google.com/file/d/' + this._m.id + '/view'; }, getDownloadUrl: function () { return 'https://drive.google.com/uc?id=' + this._m.id + '&export=download'; },
    setTrashed: function (t) { this._m.trashed = !!t; dirty = true; return this; }, isTrashed: function () { return !!this._m.trashed; },
    getDateCreated: function () { return new Date(this._m.created); }, getLastUpdated: function () { return new Date(this._m.updated); },
    makeCopy: function (name, folder) { return mkFile(name || ('Copie de ' + this._m.name), b64dec(this._m.data), this._m.mime, folder ? folder._m.id : this._m.parent); },
    getParents: function () { var p = S.drive.folders[this._m.parent]; return iter(p ? [new DFolder(p)] : []); }
  };
  function DFolder(m) { this._m = m; return lenientObj(this, 'Folder', /^(set(?!Name|Trashed)|add|remove)/); }
  DFolder.prototype = {
    getId: function () { return this._m.id; }, getName: function () { return this._m.name; }, setName: function (n) { this._m.name = n; dirty = true; return this; },
    getUrl: function () { return 'https://drive.google.com/drive/folders/' + this._m.id; },
    createFile: function (a, b, c) { return crtFile(a, b, c, this._m.id); },
    createFolder: function (n) { var id = uid(33); S.drive.folders[id] = { id: id, name: n, parent: this._m.id, created: Date.now(), trashed: false }; dirty = true; return new DFolder(S.drive.folders[id]); },
    getFiles: function () { var id = this._m.id; return iter(Object.keys(S.drive.files).map(function (k) { return S.drive.files[k]; }).filter(function (f) { return f.parent === id && !f.trashed; }).map(function (f) { return new DFile(f); })); },
    getFolders: function () { var id = this._m.id; return iter(Object.keys(S.drive.folders).map(function (k) { return S.drive.folders[k]; }).filter(function (f) { return f.parent === id && !f.trashed; }).map(function (f) { return new DFolder(f); })); },
    getFilesByName: function (n) { var id = this._m.id; return iter(Object.keys(S.drive.files).map(function (k) { return S.drive.files[k]; }).filter(function (f) { return f.parent === id && f.name === n && !f.trashed; }).map(function (f) { return new DFile(f); })); },
    getFoldersByName: function (n) { var id = this._m.id; return iter(Object.keys(S.drive.folders).map(function (k) { return S.drive.folders[k]; }).filter(function (f) { return f.parent === id && f.name === n && !f.trashed; }).map(function (f) { return new DFolder(f); })); },
    setTrashed: function (t) { this._m.trashed = !!t; dirty = true; return this; }
  };
  function mkFile(name, bytes, mime, parent) { var id = uid(33); S.drive.files[id] = { id: id, name: name, mime: mime || 'text/plain', data: b64enc(bytes), parent: parent || rootFolder().id, created: Date.now(), updated: Date.now(), trashed: false }; dirty = true; return new DFile(S.drive.files[id]); }
  function crtFile(a, b, c, parent) { if (a && typeof a === 'object' && a.getBytes) return mkFile(a.getName() || 'Sans titre', a.getBytes(), a.getContentType(), parent); return mkFile(a, utf8(String(b === undefined ? '' : b)), c, parent); }
  function allOf(kind) { return Object.keys(S.drive[kind]).map(function (k) { return S.drive[kind][k]; }).filter(function (f) { return !f.trashed; }); }
  G.DriveApp = {
    Access: {}, Permission: {},
    getRootFolder: function () { return new DFolder(rootFolder()); },
    getFolderById: function (id) { var f = S.drive.folders[id]; if (!f) err('No item with the given ID could be found, or you do not have permission to access it.'); return new DFolder(f); },
    getFileById: function (id) {
      var f = S.drive.files[id]; if (f) return new DFile(f);
      if (S.spreadsheets[id]) return new VFile('sheet', S.spreadsheets[id]);
      if (S.forms[id]) return new VFile('form', S.forms[id]);
      err('No item with the given ID could be found, or you do not have permission to access it.');
    },
    createFile: function (a, b, c) { return crtFile(a, b, c, null); },
    createFolder: function (n) { return new DFolder(rootFolder()).createFolder(n); },
    getFilesByName: function (n) { return iter(allOf('files').filter(function (f) { return f.name === n; }).map(function (f) { return new DFile(f); }).concat(vfiles().filter(function (v) { return v.getName() === n; }))); },
    getFilesByType: function (mime) { return iter(allOf('files').filter(function (f) { return f.mime === mime; }).map(function (f) { return new DFile(f); }).concat(vfiles().filter(function (v) { return v.getMimeType() === mime; }))); },
    getFoldersByName: function (n) { return iter(allOf('folders').filter(function (f) { return f.name === n && f.id !== S.drive.rootId; }).map(function (f) { return new DFolder(f); })); },
    getFiles: function () { return iter(allOf('files').map(function (f) { return new DFile(f); }).concat(vfiles())); },
    getFolders: function () { return iter(allOf('folders').filter(function (f) { return f.id !== S.drive.rootId; }).map(function (f) { return new DFolder(f); })); }
  };

  // ── UrlFetchApp ──
  function fetchOne(url, opts) {
    opts = opts || {};
    var method = String(opts.method || 'get').toUpperCase(), headers = {}, k, payload = null;
    for (k in (opts.headers || {})) headers[k] = opts.headers[k];
    if (opts.payload !== undefined && opts.payload !== null) {
      var p = opts.payload;
      if (typeof p === 'string') payload = b64enc(utf8(p));
      else if (p && p.getBytes) payload = b64enc(p.getBytes());
      else if (Array.isArray(p)) payload = b64enc(p);
      else { var parts = []; for (k in p) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(p[k])); payload = b64enc(utf8(parts.join('&'))); if (!opts.contentType) headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
      if (method === 'GET') method = 'POST';
    }
    if (opts.contentType) headers['Content-Type'] = opts.contentType;
    var rr = JSON.parse(__host.fetch(JSON.stringify({ url: url, method: method, headers: headers, payload: payload, follow: opts.followRedirects !== false })));
    if (rr.error) err('Exception: ' + rr.error);
    var bytes = b64dec(rr.body), text = fromUtf8(bytes);
    if (rr.code >= 400 && !opts.muteHttpExceptions) err('Request failed for ' + url + ' returned code ' + rr.code + '. Truncated server response: ' + text.slice(0, 200) + ' (use muteHttpExceptions option to examine full response)');
    return {
      getResponseCode: function () { return rr.code; }, getContentText: function () { return text; }, getContent: function () { return bytes; },
      getHeaders: function () { return rr.headers; }, getAllHeaders: function () { return rr.headers; },
      getBlob: function () { return new Blob(bytes, rr.headers['content-type'] || 'application/octet-stream'); }
    };
  }
  G.UrlFetchApp = { fetch: fetchOne, fetchAll: function (reqs) { return reqs.map(function (r) { return typeof r === 'string' ? fetchOne(r) : fetchOne(r.url, r); }); } };

  // ── Exécution ──
  var BUILTIN = {}; Object.getOwnPropertyNames(G).forEach(function (n) { BUILTIN[n] = 1; });
  function findBad(v, path, depth) {
    if (depth > 40) return null;
    if (v instanceof Date) return { t: 'Date', p: path };
    if (typeof v === 'function') return { t: 'Function', p: path };
    if (v && typeof v === 'object') for (var k in v) { var r = findBad(v[k], path + '.' + k, depth + 1); if (r) return r; }
    return null;
  }
  function fnType(name) { try { return (0, eval)('typeof ' + name); } catch (e) { return 'undefined'; } }
  function finishWeb(res, fname) {
    if (res instanceof HtmlOutput) return { type: 'html', content: res._c, title: res._title, favicon: res._favicon, meta: res._meta, xf: res._xf };
    if (res instanceof TextOutput) return { type: 'text', content: res._c, mime: res._mime, filename: res._file };
    if (res && typeof res.evaluate === 'function') return { type: 'error', message: fname + ' a renvoyé un HtmlTemplate : appelez .evaluate() avant de retourner.' };
    return { type: 'error', message: 'The script completed but the returned value is not a supported return type (' + fname + ' doit renvoyer HtmlOutput ou TextOutput ; reçu : ' + (res === undefined ? 'undefined' : typeof res) + ').' };
  }
  Object.defineProperty(G, '__gm', { enumerable: false, value: {
    invoke: function (kind, payloadJson) {
      var pl = JSON.parse(payloadJson);
      if (kind === 'trigger') return TRIG(pl);
      if (kind === 'web') {
        var fname = pl.fn;
        if (fnType(fname) !== 'function') return JSON.stringify({ type: 'error', message: 'Script function not found: ' + fname });
        try { return JSON.stringify(finishWeb((0, eval)(fname).call(G, pl.e), fname)); }
        catch (e) { return JSON.stringify({ type: 'error', message: errMsg(e), stack: errStack(e) }); }
      }
      var fn = pl.fn; if (pl.active) ACTIVE = pl.active; if (pl.sel) SEL = pl.sel;
      if (!/^[A-Za-z_$][\w$]*$/.test(fn) || /_$/.test(fn) || BUILTIN[fn] || fnType(fn) !== 'function')
        return JSON.stringify({ ok: false, error: 'Script function not found: ' + fn });
      var v;
      try { v = (0, eval)(fn).apply(G, pl.args || []); }
      catch (e) { return JSON.stringify({ ok: false, error: errMsg(e), stack: errStack(e) }); }
      var bad = findBad(v, 'résultat', 0);
      if (bad) { warn('google.script.run : la valeur retournée par ' + fn + '() contient un objet ' + bad.t + ' (' + bad.p + '). En prod le client reçoit null. Convertissez-le (toISOString / Utilities.formatDate) avant de le retourner.'); v = null; }
      var out; try { out = JSON.stringify(v === undefined ? null : v); } catch (e) { return JSON.stringify({ ok: false, error: 'Failed due to illegal value : ' + errMsg(e) }); }
      return '{"ok":true,"result":' + out + '}';
    },
    finalize: function () { return JSON.stringify({ logs: LOGS, state: dirty ? dumpState() : null, ui: UIEV }); }
  } });
}

// ───────────────────────── Shim client (google.script.*) ─────────────────────────
function SHIM(cfg) {
  if (window.google && window.google.script && window.google.script.run) return;
  function toWire(a) {
    if (typeof HTMLFormElement !== 'undefined' && a instanceof HTMLFormElement) {
      var o = {}; new FormData(a).forEach(function (v, k) { if (typeof v !== 'string') return; if (k in o) { if (!Array.isArray(o[k])) o[k] = [o[k]]; o[k].push(v); } else o[k] = v; }); return o;
    }
    if (typeof a === 'function') throw new Error('Un argument de type Function ne peut pas être passé à google.script.run (refusé en prod).');
    if (a instanceof Date) throw new Error('Un argument de type Date ne peut pas être passé à google.script.run (refusé en prod).');
    return a;
  }
  function mk(ok, fail, user) {
    var base = {
      withSuccessHandler: function (f) { return mk(f, fail, user); },
      withFailureHandler: function (f) { return mk(ok, f, user); },
      withUserObject: function (u) { return mk(ok, fail, u); }
    };
    return new Proxy(base, { get: function (t, k) {
      if (k in t) return t[k];
      if (typeof k !== 'string') return undefined;
      return function () {
        var args = [].slice.call(arguments).map(toWire);
        fetch(cfg.runUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn: k, args: args }) })
          .then(function (r) { return r.json(); })
          .then(function (r) {
            if (r.ok) { if (ok) ok(r.result, user); }
            else { var e = new Error(r.error); e.name = 'Error'; if (fail) fail(e, user); else console.error('Erreur serveur (' + k + ') : ' + r.error); }
          })
          .catch(function (e) { if (fail) fail(e, user); else console.error(e); });
      };
    } });
  }
  var qs = function () { var p = {}, pp = {}; new URLSearchParams(location.search).forEach(function (v, k) { p[k] = v; (pp[k] = pp[k] || []).push(v); }); return { parameter: p, parameters: pp, hash: location.hash.slice(1) }; };
  window.google = window.google || {};
  window.google.script = {
    run: mk(null, null, undefined),
    host: { close: function () { console.info('[GM] google.script.host.close()'); }, setHeight: function () { }, setWidth: function () { }, editor: { focus: function () { } } },
    url: { getLocation: function (cb) { cb(qs()); } },
    history: {
      push: function (s, p, h) { history.pushState(s, '', (p ? '?' + new URLSearchParams(p).toString() : location.search) + (h ? '#' + h : '')); },
      replace: function (s, p, h) { history.replaceState(s, '', (p ? '?' + new URLSearchParams(p).toString() : location.search) + (h ? '#' + h : '')); },
      setChangeHandler: function (f) { window.addEventListener('popstate', function (e) { f({ state: e.state, location: qs() }); }); }
    }
  };
  if (cfg.badge) {
    document.addEventListener('DOMContentLoaded', function () {
      var b = document.createElement('a'); b.href = cfg.panelUrl; b.target = '_blank'; b.textContent = cfg.label || 'GAS MANAGER';
      b.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:2147483647;background:#fff;color:#1a73e8;border:1px solid #d5dbe3;font:11px/1 system-ui,sans-serif;padding:5px 8px;border-radius:6px;opacity:.85;text-decoration:none';
      document.body.appendChild(b);
    });
  }
}

// ───────────────────────── Exécution d'une requête GAS ─────────────────────────
// ── Projets (comme dans Apps Script : chaque projet a ses fichiers, ses déploiements, ses propriétés et ses déclencheurs) ──
const PROJ_FILE = path.join(DATA_DIR, 'projects.json');
let PROJS = null, CURPROJ = null;
function saveProjs() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); const tmp = PROJ_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ list: PROJS })); fs.renameSync(tmp, PROJ_FILE); } catch (e) { console.error('projects.json :', e.message); } }
function loadProjs() {
  if (PROJS) return PROJS;
  let o = null; try { o = JSON.parse(fs.readFileSync(PROJ_FILE, 'utf8')); } catch (e) { /* neuf */ }
  PROJS = o && Array.isArray(o.list) ? o.list : [];
  if (!PROJS.some(p => p.id === 'main')) { let act = null; try { act = JSON.parse(STATE_JSON).activeId || null; } catch (e) { /* */ } PROJS.unshift({ id: 'main', name: 'Projet principal', boundTo: act, created: Date.now() }); saveProjs(); }
  return PROJS;
}
const findProj = id => loadProjs().find(p => p.id === id) || null;
const projDir = p => p.id === 'main' ? BASE_ROOT : path.join(DATA_DIR, 'projets', p.id);
const projFor = ssId => loadProjs().find(p => p.boundTo === ssId) || null;
function selectProject(id) { CURPROJ = findProj(id) || findProj('main'); ROOT = projDir(CURPROJ); return CURPROJ; }
function withProj(pr, fn) { const r0 = ROOT, c0 = CURPROJ; ROOT = projDir(pr); CURPROJ = pr; try { return fn(); } finally { ROOT = r0; CURPROJ = c0; } }
const projTriggers = (S, pr) => (S.pstate && S.pstate[pr.id]) ? S.pstate[pr.id].triggers : (pr.id === 'main' ? (S.triggers || []) : []);
function projSwapIn(S, pr) {
  S.props = S.props || { script: {}, user: {}, document: {} }; const ps = (S.pstate = S.pstate || {});
  if (!ps[pr.id]) ps[pr.id] = pr.id === 'main' ? { script: S.props.script || {}, triggers: S.triggers || [] } : { script: {}, triggers: [] };
  const stash = { script: S.props.script, triggers: S.triggers, activeId: S.activeId };
  S.props.script = ps[pr.id].script; S.triggers = ps[pr.id].triggers; S.activeId = pr.boundTo || null; return stash;
}
function projSwapOut(S, pr, stash) { S.pstate = S.pstate || {}; S.pstate[pr.id] = { script: S.props.script, triggers: S.triggers || [] }; S.props.script = stash.script; S.triggers = stash.triggers; S.activeId = stash.activeId; }
const dateRep = function (k, v) { const raw = this[k]; return raw instanceof Date ? { __date: raw.toISOString() } : v; };
function newProject(name, boundTo) {
  loadProjs(); const id = 'p' + crypto.randomBytes(5).toString('hex'), pr = { id, name: String(name || '').trim().slice(0, 80) || 'Projet sans titre', boundTo: boundTo || null, created: Date.now() };
  if (boundTo) PROJS.forEach(p => { if (p.boundTo === boundTo) p.boundTo = null; });
  const dir = projDir(pr); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Code.gs'), 'function myFunction() {\n  \n}\n');
  fs.writeFileSync(path.join(dir, 'appsscript.json'), JSON.stringify({ timeZone: defaultTz(), dependencies: {}, exceptionLogging: 'STACKDRIVER', runtimeVersion: 'V8' }, null, 2));
  PROJS.push(pr); saveProjs(); return pr;
}
function execute(label, kind, payload, dep, proj) {
  const pr = proj || (dep && findProj(dep.proj || 'main')) || CURPROJ || findProj('main'), r0 = ROOT, c0 = CURPROJ; ROOT = projDir(pr); CURPROJ = pr;
  try { return execute0(label, kind, payload, dep, pr); } finally { ROOT = r0; CURPROJ = c0; }
}
function execute0(label, kind, payload, dep, pr) {
  const t0 = Date.now(), execId = ++EXECID, P = dep ? dep.P : scanProject();
  const prev = CURRENT; CURRENT = { P };
  const tz = OPT.tz || (P.manifest && P.manifest.timeZone) || 'Africa/Brazzaville';
  const cfg = { tz, email: (CUR && CUR.email) || OPT.email, origin: REQ_ORIGIN || BASE_URL, webUrl: dep ? (REQ_ORIGIN || BASE_URL) + '/macros/s/' + dep.id + '/exec' : (REQ_ORIGIN || BASE_URL) + '/dev', strictIds: OPT.strictIds, defaultSheet: 'Feuille 1' };
  let out = null, logs = [], ui = [];
  try {
    const Sx = parseS(), stash = projSwapIn(Sx, pr), swapped = JSON.stringify(Sx, dateRep);
    const sandbox = { __host: HOST, __stateJson: swapped, __cfgJson: JSON.stringify(cfg) };
    const ctx = vm.createContext(sandbox, { name: 'gas' });
    vm.runInContext('globalThis.__engine = (' + ENGINE_FACTORY.toString() + ')()', ctx, { filename: 'gas-manager:engine', timeout: 10000 });
    vm.runInContext('(' + PRELUDE.toString() + ')(__host, __stateJson, __cfgJson)', ctx, { filename: 'gas-manager:prelude', timeout: 10000 });
    let loadErr = null;
    for (const f of P.gs) {
      try { vm.runInContext(f.code, ctx, { filename: f.name, timeout: OPT.timeout }); }
      catch (e) { loadErr = { file: f.name, message: e && e.message || String(e), stack: e && e.stack }; break; }
    }
    if (loadErr) {
      out = kind === 'web' ? { type: 'error', message: 'Erreur au chargement de ' + loadErr.file + ' : ' + loadErr.message, stack: (loadErr.stack || '').split('\n').slice(0, 5).join('\n') }
        : { ok: false, error: 'Erreur au chargement de ' + loadErr.file + ' : ' + loadErr.message };
    } else {
      ctx.__kind = kind; ctx.__payload = JSON.stringify(payload);
      try { out = JSON.parse(vm.runInContext('__gm.invoke(__kind,__payload)', ctx, { timeout: OPT.timeout })); }
      catch (e) {
        const msg = /timed out/i.test(e.message) ? 'Exceeded maximum execution time (GAS Manager : ' + OPT.timeout + ' ms ; limite prod : 6 min)' : (e.message || String(e));
        out = kind === 'web' ? { type: 'error', message: msg } : { ok: false, error: msg };
      }
    }
    try {
      const fin = JSON.parse(vm.runInContext('__gm.finalize()', ctx, { timeout: 10000 }));
      logs = fin.logs || []; ui = fin.ui || [];
      if (fin.state) { const S2 = JSON.parse(fin.state, dateRev); projSwapOut(S2, pr, stash); saveS(S2); }
    } catch (e) { /* contexte inutilisable */ }
  } catch (e) {
    out = kind === 'web' ? { type: 'error', message: 'Erreur interne de GAS Manager : ' + (e.message || e) } : { ok: false, error: 'Erreur interne de GAS Manager : ' + (e.message || e) };
  } finally { CURRENT = prev; }
  const ms = Date.now() - t0;
  for (const l of logs) pushLog('script', l.level, l.msg, execId);
  const failed = (out.type === 'error') || (out.ok === false);
  const summary = (dep ? '[v' + dep.version + '] ' : '[dev] ') + label + ' → ' + (failed ? 'ERREUR' : out.type || 'ok') + ' (' + ms + ' ms)';
  pushLog('exec', failed ? 'error' : 'exec', summary + (failed ? ' : ' + (out.message || out.error) : ''), execId);
  if (failed && out.stack) pushLog('script', 'error', out.stack, execId);
  return { out, ms, execId, ui };
}

// ───────────────────────── Routage HTTP ─────────────────────────
let BASE_URL = 'http://localhost:' + OPT.port;
let REQ_REMOTE = false, REQ_ORIGIN = null, REQ_HOST = null, REQ_HEADERS = null;
const ECHO = new Map();
function resp(status, headers, body) { return { status, headers, body: Buffer.isBuffer(body) ? body : Buffer.from(String(body === undefined ? '' : body)) }; }
function json(obj, status) { return resp(status || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(obj)); }
function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function errorPage(msg, stack) {
  return '<!doctype html><meta charset="utf-8"><title>Erreur</title><body style="font:14px system-ui;padding:24px;max-width:760px;margin:auto"><h2 style="color:#b00020">Erreur (GAS Manager)</h2><p>' +
    escHtml(msg) + '</p>' + (stack ? '<pre style="background:#f5f5f5;padding:10px;overflow:auto">' + escHtml(stack) + '</pre>' : '') + '<p><a href="/__gm">Ouvrir l\'éditeur</a></p>';
}
function injectShim(html, o, dep) {
  const cfg = { runUrl: '/__gas/run' + (dep ? '?dep=' + dep.id : '?p=' + (CURPROJ ? CURPROJ.id : 'main')), panelUrl: '/', badge: false, label: dep ? 'GAS Manager · v' + dep.version : 'GAS Manager · dev' };
  let head = '<script>(' + SHIM.toString() + ')(' + JSON.stringify(cfg) + ');</script>';
  if (o.title && !/<title[\s>]/i.test(html)) head += '<title>' + escHtml(o.title) + '</title>';
  if (o.favicon) head += '<link rel="icon" href="' + escHtml(o.favicon) + '">';
  (o.meta || []).forEach(m => { head += '<meta name="' + escHtml(m[0]) + '" content="' + escHtml(m[1]) + '">'; });
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + head);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, m => m + '<head><meta charset="utf-8">' + head + '</head>');
  return '<!doctype html><html><head><meta charset="utf-8">' + head + '</head><body>' + html + '</body></html>';
}
function handleWeb(method, u, headers, body, subPath, dep) {
  const fname = method === 'POST' ? 'doPost' : 'doGet';
  const parameters = {};
  u.searchParams.forEach((v, k) => { (parameters[k] = parameters[k] || []).push(v); });
  const e = { queryString: u.search.slice(1), contextPath: '', contentLength: body && body.length ? body.length : -1, pathInfo: subPath || '' };
  if (method === 'POST') {
    const ct = (headers['content-type'] || '').split(';')[0].trim(), txt = body.toString('utf8');
    e.postData = { contents: txt, length: body.length, name: 'postData', type: ct };
    if (ct === 'application/x-www-form-urlencoded') new URLSearchParams(txt).forEach((v, k) => { (parameters[k] = parameters[k] || []).push(v); });
  }
  e.parameters = parameters; e.parameter = {}; Object.keys(parameters).forEach(k => { e.parameter[k] = parameters[k][0]; });
  const { out } = execute(fname + (u.search || ''), 'web', { fn: fname, e }, dep);
  if (out.type === 'html') return resp(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, injectShim(out.content, out, dep));
  if (out.type === 'text') {
    const h = { 'Content-Type': out.mime + '; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    if (out.filename) h['Content-Disposition'] = 'attachment; filename="' + out.filename + '"';
    if (OPT.redirect) { const id = crypto.randomBytes(12).toString('hex'); ECHO.set(id, resp(200, h, out.content)); return resp(302, { Location: '/macros/echo?user_content_key=' + id }, ''); }
    return resp(200, h, out.content);
  }
  return resp(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-GAS-Manager-Error': '1' }, errorPage(out.message, out.stack));
}
// ── Déploiements (instantanés versionnés du projet) ──
const DEP_FILE = path.join(DATA_DIR, 'deployments.json');
let DEPS = [], DEP_COUNTER = 0;
function loadDeps() {
  try { const o = JSON.parse(fs.readFileSync(DEP_FILE, 'utf8')); DEPS = o.list || []; DEP_COUNTER = o.counter || 0; } catch (e) { DEPS = []; DEP_COUNTER = 0; }
}
function saveDeps() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DEP_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ counter: DEP_COUNTER, list: DEPS })); fs.renameSync(tmp, DEP_FILE);
}
const findDep = id => DEPS.find(d => d.id === id) || null;
const latestDep = () => DEPS.slice().sort((a, b) => b.updated - a.updated)[0] || null;
function depSummary(d) {
  return { id: d.id, version: d.version, description: d.description, ts: d.ts, updated: d.updated, url: '/macros/s/' + d.id + '/exec',
    files: d.P.gs.length + Object.keys(d.P.html).length };
}
function snapshot() { const P = scanProject(); return { gs: P.gs, html: P.html, manifest: P.manifest }; }
function newDepId() { return 'AKfycb' + crypto.randomBytes(30).toString('base64').replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c])).slice(0, 44); }

// ── Fichiers du projet (éditeur) ──
const NAME_RE = /^[A-Za-z0-9_\-][A-Za-z0-9_\-. ]*\.(?:gs|js|html|json)$/;
const TEMPLATES = {
  gs: 'function myFunction() {\n  \n}\n',
  html: '<!DOCTYPE html>\n<html>\n  <head>\n    <base target="_top">\n  </head>\n  <body>\n    \n  </body>\n</html>\n'
};
function listProjectFiles() {
  const files = []; if (fs.existsSync(ROOT)) walk(ROOT, files); files.sort();
  const out = [];
  for (const f of files) {
    let real; try { real = fs.realpathSync(f); } catch (e) { continue; }
    if (real === SELF) continue;
    const actual = path.relative(ROOT, f).split(path.sep).join('/');
    let name = actual;
    if (/\.(gs|js|html|json)\.txt$/i.test(name)) name = name.slice(0, -4);
    if (!/\.(gs|js|html|json)$/i.test(name)) continue;
    out.push({ name, actual });
  }
  return out;
}
const findFile = name => listProjectFiles().find(f => f.name === name) || null;
function inRoot(rel) {
  const full = path.resolve(ROOT, rel);
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) throw new Error('Chemin invalide');
  return full;
}
function writeProjectFile(name, content) {
  const ex = findFile(name), full = inRoot(ex ? ex.actual : name);
  fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content);
}
function trashFile(name) {
  const ex = findFile(name); if (!ex) throw new Error('Fichier introuvable : ' + name);
  const dir = path.join(ROOT, '.corbeille'); fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(inRoot(ex.actual), path.join(dir, Date.now() + '_' + path.basename(ex.actual)));
}
function ensureStarter() {
  fs.mkdirSync(ROOT, { recursive: true });
  const P = scanProject();
  if (P.gs.length || Object.keys(P.html).length) return;
  fs.writeFileSync(path.join(ROOT, 'Code.gs'), "function doGet(e) {\n  return HtmlService.createHtmlOutput('<h1>Projet GAS Manager</h1><p>Remplacez ce code par le vôtre dans l\\'éditeur, puis cliquez sur Déployer.</p>');\n}\n");
  if (!fs.existsSync(path.join(ROOT, 'appsscript.json')))
    fs.writeFileSync(path.join(ROOT, 'appsscript.json'), JSON.stringify({ timeZone: 'Africa/Brazzaville', runtimeVersion: 'V8', webapp: { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' } }, null, 2) + '\n');
}

// ── Routage ──
function infoPage(title, html) {
  return resp(200, { 'Content-Type': 'text/html; charset=utf-8' }, '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtml(title) +
    '</title><body style="font:15px system-ui;padding:28px;max-width:640px;margin:auto;color:#1f2933"><h2>' + escHtml(title) + '</h2>' + html + '</body>');
}
function dispatch(method, u, headers, body) {
  const p = u.pathname; REQ_HEADERS = headers; CUR = getUser(headers); selectProject(u.searchParams.get('p') || headers['x-project'] || 'main');
  const web = /^(?:\/macros\/s\/([^/]+))?\/(exec|dev)(\/.*)?$/.exec(p);
  if (p === '/healthz') return resp(200, { 'Content-Type': 'text/plain' }, 'ok');
  if (REQ_REMOTE) {
    const pub = (OPT.cloud && CUR && CUR.role === 'admin') || (web && web[2] === 'exec') || p === '/macros/echo' || (p === '/__gas/run' && method === 'POST' && u.searchParams.get('dep')) || /^\/forms\/d\/[^/]+\/(viewform|formdef\.json|formResponse)$/.test(p) || /^\/(login|drive|admin|mail|)$/.test(p) || /^\/(spreadsheets|forms)\/d\/[^/]+\/edit$/.test(p) || (/^\/__(?:gm|ide)\/api\//.test(p) && AUTH_API.test(p.replace(/^\/__(?:gm|ide)\/api\//, '')));
    if (!pub && OPT.cloud && !CUR && (method === 'GET' || method === 'HEAD') && !p.startsWith('/__') && !p.startsWith('/macros/')) return resp(302, { Location: '/login?next=' + encodeURIComponent(p + u.search) }, '');
    if (!pub) return resp(403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Accès refusé : seules les applications déployées (/exec), les formulaires publics et le Drive (connexion requise) sont accessibles. L\'éditeur est accessible uniquement en local (http://localhost:' + OPT.port + ').');
  }
  if (method === 'OPTIONS') {
    if (web) return resp(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': '*' }, '');
    return resp(403, {}, '');
  }
  if (p === '/' || p === '/__gm') { if (!CUR) return resp(302, { Location: '/login?next=%2F' }, ''); return htmlPage(SHELL_PAGE()); }
  if (p === '/__ui/code') {
    if (!CUR) return resp(302, { Location: '/login?next=%2F' }, '');
    if (CUR.role !== 'admin') return infoPage('Accès refusé', '<p>L\'éditeur de code est réservé au super administrateur.</p>');
    return resp(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, PANEL());
  }
  { let m;
    if ((m = /^\/forms\/d\/([^/]+)\/sig\/([^/]+)\/([\w-]+)\.png$/.exec(p))) {
      if (!CUR) return resp(401, { 'Content-Type': 'text/plain' }, 'Connexion requise');
      const S0s = parseS(), fm = modelOf(S0s, m[1]); if (!fm || !can(fm, 'viewer')) return resp(403, { 'Content-Type': 'text/plain' }, 'Accès refusé');
      const rr = (S0s.forms[m[1]].responses || []).find(x => x.id === m[2]), dv = rr && rr.answers[m[3]];
      if (!dv || !/^data:image\/png;base64,/.test(dv)) return resp(404, { 'Content-Type': 'text/plain' }, 'Introuvable');
      return resp(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' }, Buffer.from(dv.slice(22), 'base64'));
    }
    if ((m = /^\/forms\/d\/([^/]+)\/(viewform|formdef\.json|formResponse)$/.exec(p))) return formPublic(method, u, headers, body, m[1], m[2]);
    if (p === '/login') return htmlPage(loginHtml());
    if (p === '/drive' || p === '/admin' || p === '/mail' || /^\/(spreadsheets|forms)\/d\/[^/]+\/edit$/.test(p)) {
      if (!CUR) return resp(302, { Location: '/login?next=' + encodeURIComponent(p) }, '');
      if (p === '/admin') return CUR.role === 'admin' ? htmlPage(ADMIN_PAGE()) : infoPage('Accès refusé', '<p>Réservé au super administrateur.</p>');
      if (p === '/drive') return htmlPage(DRIVE_PAGE());
      if (p === '/mail') return htmlPage(MAIL_PAGE());
      return htmlPage(p.startsWith('/forms') ? FORM_EDIT_PAGE() : SHEET_PAGE());
    }
  }
  if (p === '/__gas/run' && method === 'POST') {
    let r; try { r = JSON.parse(body.toString('utf8')); } catch (e) { return json({ ok: false, error: 'JSON invalide' }, 400); }
    const depId = u.searchParams.get('dep'), dep = depId ? findDep(depId) : null;
    if (depId && !dep) return json({ ok: false, error: 'Déploiement introuvable' }, 404);
    const { out } = execute('run ' + r.fn + '(' + JSON.stringify(r.args || []).slice(1, -1).slice(0, 80) + ')', 'run', { fn: String(r.fn), args: r.args || [] }, dep);
    return json(out);
  }
  if (p.startsWith('/__gm/api/') || p.startsWith('/__ide/api/')) {
    if (method !== 'GET' && headers['x-gm'] !== '1') return json({ error: 'En-tête X-GM manquant' }, 403);
    return api(method, p.replace(/^\/__(?:gm|ide)\/api\//, ''), u, body);
  }
  if (p === '/macros/echo') { const r = ECHO.get(u.searchParams.get('user_content_key')); return r || resp(404, {}, 'introuvable'); }
  if (web && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
    const depId = web[1], kind = web[2], sub = (web[3] || '').replace(/^\//, '');
    let dep = null;
    if (kind === 'exec') {
      if (depId) {
        dep = findDep(depId);
        if (!dep) return infoPage('Déploiement introuvable', '<p>Aucun déploiement « ' + escHtml(depId) + ' » dans GAS Manager. Ouvrez <a href="/">l\'éditeur</a>, onglet Déploiements.</p>');
      } else {
        dep = latestDep();
        if (!dep) return infoPage('Aucun déploiement', '<p>Rien n\'est encore déployé. Dans <a href="/">l\'éditeur</a>, cliquez sur « Déployer… ».</p><p>Pour tester le code courant sans déployer : <a href="/dev">/dev</a>.</p>');
      }
    }
    return handleWeb(method === 'HEAD' ? 'GET' : method, u, headers, body, sub, dep);
  }
  return resp(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Introuvable : ' + p + ' (éditeur : /, test : /dev, déployé : /exec)');
}
function api(method, name, u, body) {
  try { return apiInner(method, name, u, body); }
  catch (e) { return json({ ok: false, error: e && e.message || String(e) }, 500); }
}
function apiInner(method, name, u, body) {
  const bj = () => JSON.parse(body.toString('utf8') || '{}');
  if (name === 'logs') {
    const since = +u.searchParams.get('since') || 0;
    return json({ logs: LOGBUF.filter(l => l.id > since), next: LOGID });
  }
  if (name === 'info') return json({ root: ROOT, project: { id: CURPROJ.id, name: CURPROJ.name }, port: OPT.port, tz: OPT.tz || 'Africa/Brazzaville' });
  if (name === 'state' && method === 'GET') { const S = parseS(); projSwapIn(S, CURPROJ); return json(S); }
  if (name === 'state' && method === 'POST') { const s = bj(), S0 = parseS(); S0.pstate = S0.pstate || {}; S0.pstate[CURPROJ.id] = { script: (s.props || {}).script || {}, triggers: s.triggers || [] }; if (s.props) { delete s.props.script; } if (s.triggers) delete s.triggers; const keep = { props: Object.assign({}, S0.props, s.props || {}), pstate: S0.pstate }; saveS(Object.assign(S0, s, keep)); return json({ ok: true }); }
  if (name === 'projects' && method === 'GET') { const S = parseS(); return json({ current: CURPROJ.id, list: loadProjs().map(p => ({ id: p.id, name: p.name, boundTo: p.boundTo || null, boundName: p.boundTo && S.spreadsheets[p.boundTo] ? S.spreadsheets[p.boundTo].name : null, files: (() => { try { return withProj(p, () => listProjectFiles().length); } catch (e) { return 0; } })() })) }); }
  if (name === 'project_new' && method === 'POST') { const b = bj(); if (b.boundTo && !parseS().spreadsheets[b.boundTo]) return json({ error: 'Classeur introuvable' }, 404); const pr = newProject(b.name, b.boundTo || null); ulog('projet créé', pr.name); return json({ ok: true, id: pr.id }); }
  if (name === 'project_rename' && method === 'POST') { const b = bj(), pr = findProj(b.id), n = String(b.name || '').trim(); if (!pr || !n) return json({ error: 'Projet ou nom invalide' }, 400); pr.name = n.slice(0, 80); saveProjs(); return json({ ok: true }); }
  if (name === 'project_bind' && method === 'POST') { const b = bj(), pr = findProj(b.id); if (!pr) return json({ error: 'Projet introuvable' }, 404); if (b.boundTo && !parseS().spreadsheets[b.boundTo]) return json({ error: 'Classeur introuvable' }, 404); if (b.boundTo) loadProjs().forEach(p => { if (p.boundTo === b.boundTo) p.boundTo = null; }); pr.boundTo = b.boundTo || null; saveProjs(); return json({ ok: true }); }
  if (name === 'project_delete' && method === 'POST') {
    const id = bj().id, pr = findProj(id); if (!pr || id === 'main') return json({ error: 'Le projet principal ne peut pas être supprimé' }, 400);
    try { fs.rmSync(projDir(pr), { recursive: true, force: true }); } catch (e) { /* */ }
    PROJS = PROJS.filter(p => p.id !== id); saveProjs(); DEPS = DEPS.filter(d => d.proj !== id); saveDeps(); const S = parseS(); if (S.pstate) delete S.pstate[id]; saveS(S); ulog('projet supprimé', pr.name); return json({ ok: true });
  }
  if (name === 'reset' && method === 'POST') { STATE_JSON = JSON.stringify(buildSeedState(scanProject())); saveState(); pushLog('exec', 'warn', 'État réinitialisé depuis seed.json'); return json({ ok: true }); }
  if (name === 'clearlogs' && method === 'POST') { LOGBUF.length = 0; return json({ ok: true }); }
  if (name === 'check') return json(checkProject(scanProject()));
  if (name === 'functions') return json(serverFunctions(scanProject()).filter(f => !f.endsWith('_')));
  if (name === 'call' && method === 'POST') {
    const r = bj();
    const { out, ms, execId } = execute('console ' + r.fn + '()', 'run', { fn: String(r.fn), args: r.args || [] }, null);
    return json({ out, ms, logs: LOGBUF.filter(l => l.exec === execId && l.kind === 'script').map(l => ({ level: l.level, msg: l.msg })) });
  }
  // fichiers
  if (name === 'files') return json(listProjectFiles().map(f => ({ name: f.name })));
  if (name === 'file' && method === 'GET') {
    const n = u.searchParams.get('name'), f = findFile(n);
    if (!f) return json({ error: 'Fichier introuvable' }, 404);
    return json({ name: n, content: fs.readFileSync(inRoot(f.actual), 'utf8').replace(/^﻿/, '') });
  }
  if (name === 'file' && method === 'POST') {
    const r = bj();
    if (typeof r.content !== 'string') return json({ error: 'Contenu invalide' }, 400);
    if (!findFile(r.name) && !NAME_RE.test(String(r.name))) return json({ error: 'Nom de fichier invalide' }, 400);
    writeProjectFile(r.name, r.content); return json({ ok: true });
  }
  if (name === 'newfile' && method === 'POST') {
    const r = bj();
    if (!NAME_RE.test(String(r.name))) return json({ error: 'Nom invalide (lettres, chiffres, _ - . ; extensions .gs .html .js .json)' }, 400);
    if (findFile(r.name)) return json({ error: 'Ce fichier existe déjà' }, 400);
    writeProjectFile(r.name, r.name.endsWith('.json') ? '{}\n' : r.name.endsWith('.html') ? TEMPLATES.html : TEMPLATES.gs);
    return json({ ok: true });
  }
  if (name === 'rename' && method === 'POST') {
    const r = bj(), ex = findFile(r.from);
    if (!ex) return json({ error: 'Fichier introuvable' }, 404);
    if (!NAME_RE.test(String(r.to))) return json({ error: 'Nouveau nom invalide' }, 400);
    if (findFile(r.to)) return json({ error: 'Un fichier porte déjà ce nom' }, 400);
    fs.renameSync(inRoot(ex.actual), inRoot(r.to)); return json({ ok: true });
  }
  if (name === 'delete' && method === 'POST') { trashFile(bj().name); return json({ ok: true }); }
  if (name === 'import' && method === 'POST') {
    const r = bj(), written = [], skipped = [];
    for (const f of (r.files || [])) {
      let n = String(f.name || '').replace(/^.*[\\/]/, '');
      if (/\.(gs|js|html|json)\.txt$/i.test(n)) n = n.slice(0, -4);
      if (!NAME_RE.test(n) || typeof f.content !== 'string') { skipped.push(String(f.name)); continue; }
      writeProjectFile(n, f.content.replace(/^﻿/, '')); written.push(n);
    }
    return json({ ok: true, written, skipped });
  }
  // déploiements
  if (name === 'deployments' && method === 'GET') return json(DEPS.filter(d => (d.proj || 'main') === CURPROJ.id).slice().sort((a, b) => b.updated - a.updated).map(depSummary));
  if (name === 'deploy' && method === 'POST') {
    const r = bj(), snap = snapshot();
    if (!snap.gs.length && !Object.keys(snap.html).length) return json({ error: 'Projet vide : rien à déployer' }, 400);
    const now = Date.now(); let d;
    if (r.id) {
      d = findDep(r.id); if (!d) return json({ error: 'Déploiement introuvable' }, 404);
      d.version = ++DEP_COUNTER; d.P = snap; d.updated = now; if (typeof r.description === 'string' && r.description) d.description = r.description;
    } else {
      d = { id: newDepId(), proj: CURPROJ.id, version: ++DEP_COUNTER, description: String(r.description || ''), ts: now, updated: now, P: snap };
      DEPS.push(d);
    }
    saveDeps(); pushLog('exec', 'warn', 'Déploiement v' + d.version + (r.id ? ' (mise à jour)' : ' créé') + ' → /macros/s/' + d.id + '/exec');
    return json(Object.assign({ ok: true }, depSummary(d)));
  }
  if (name === 'undeploy' && method === 'POST') {
    const id = bj().id; DEPS = DEPS.filter(d => d.id !== id); saveDeps(); return json({ ok: true });
  }
  const r2 = apiExtra(method, name, u, body); if (r2) return r2;
  return json({ error: 'API inconnue : ' + name }, 404);
}

// ───────────────────────── Drive / Feuilles / Formulaires (serveur) ─────────────────────────
// ───────────────────────── Drive / Feuilles / Formulaires (côté serveur) ─────────────────────────
const dateRev = (k, v) => (v && typeof v === 'object' && typeof v.__date === 'string') ? new Date(v.__date) : v;
let UF = {};
function parseS() {
  const S = JSON.parse(STATE_JSON, dateRev); S.ufolders = S.ufolders || {}; UF = S.ufolders;
  S.spreadsheets = S.spreadsheets || {}; S.forms = S.forms || {}; S.menus = S.menus || {}; S.triggers = S.triggers || [];
  S.props = S.props || { script: {}, user: {}, document: {} }; S.mails = S.mails || []; S.drive = S.drive || { files: {}, folders: {}, rootId: null };
  return S;
}
function saveS(S) { try { deliverMails(S); } catch (e) { console.error('messagerie :', e.message); } STATE_JSON = JSON.stringify(S, function (k, v) { const raw = this[k]; return raw instanceof Date ? { __date: raw.toISOString() } : v; }); saveState(); }
function newId() { return '1' + crypto.randomBytes(33).toString('base64').replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c])).slice(0, 43); }
function defaultTz() { return OPT.tz || ((scanProject().manifest || {}).timeZone) || 'Africa/Brazzaville'; }
const tzOf = ss => ss.tz || defaultTz();
function emptySheet(name) { return { id: Math.floor(Math.random() * 1e9), name, data: [], maxRows: 1000, maxCols: 26, text: {} }; }
function newSpreadsheetModel(S, name) {
  const id = newId(), now = Date.now();
  S.spreadsheets[id] = { id, name: name || 'Feuille de calcul sans titre', tz: null, sheets: [emptySheet('Feuille 1')], activeIndex: 0, created: now, updated: now };
  if (!S.activeId) S.activeId = id; return S.spreadsheets[id];
}
function newFormModel(S, title) {
  const id = newId(), now = Date.now();
  S.forms[id] = { id, title: title || 'Formulaire sans titre', description: '', questions: [{ id: 'q' + crypto.randomBytes(4).toString('hex'), nid: 1, type: 'TEXT', title: 'Question sans titre', help: '', required: false, options: [] }],
    responses: [], destId: null, destSheet: null, accepting: true, confirmation: 'Votre réponse a été enregistrée.', nextNid: 2, created: now, updated: now };
  return S.forms[id];
}
const QTYPES = ['TEXT', 'PARAGRAPH_TEXT', 'MULTIPLE_CHOICE', 'CHECKBOX', 'LIST', 'DATE', 'TIME', 'SCALE', 'SIGNATURE', 'SCAN', 'SECTION_HEADER'];
const fIn = t => (typeof t === 'string' && t.charAt(0) === '=' && t.length > 1) ? ENGINE.toEnglish(t) : t;
const pIn = t => ENGINE.parseInput(fIn(t));
function rawText(v, ss) {
  if (v === null || v === undefined || v === '') return '';
  const fr = !ss || ss.locale !== 'en';
  if (typeof v === 'string') { if (ENGINE.isFormula(v)) return fr ? ENGINE.toLocal(v, 'fr') : v; return (typeof ENGINE.parseInput(v) !== 'string' || /^['=]/.test(v)) ? "'" + v : v; }
  if (typeof v === 'number') { const t = String(parseFloat(v.toPrecision(15))); return fr ? t.replace('.', ',') : t; }
  return ENGINE.display(v);
}
const FN_CAT = String.raw`
Math|SUM|valeur1; [valeur2; ...]|Additionne des nombres ou des plages.|SUM(A1:A10)
Math|SUMIF|plage; critère; [plage_somme]|Additionne les cellules qui respectent un critère.|SUMIF(A1:A10;">5";B1:B10)
Math|SUMIFS|plage_somme; plage_critère1; critère1; ...|Additionne selon plusieurs critères.|SUMIFS(C:C;A:A;"Congo";B:B;">0")
Math|SUMPRODUCT|tableau1; [tableau2; ...]|Somme des produits terme à terme.|SUMPRODUCT(A1:A5;B1:B5)
Math|SUMSQ|valeur1; [valeur2; ...]|Somme des carrés.|SUMSQ(A1:A5)
Math|PRODUCT|valeur1; [valeur2; ...]|Multiplie des nombres.|PRODUCT(A1:A5)
Math|ROUND|valeur; [décimales]|Arrondit au nombre de décimales indiqué.|ROUND(3.14159;2)
Math|ROUNDUP|valeur; [décimales]|Arrondit vers le haut (loin de zéro).|ROUNDUP(3.141;2)
Math|ROUNDDOWN|valeur; [décimales]|Arrondit vers le bas (vers zéro).|ROUNDDOWN(3.149;2)
Math|TRUNC|valeur; [décimales]|Tronque les décimales.|TRUNC(8.9)
Math|CEILING|valeur; [pas]|Arrondit au multiple supérieur.|CEILING(2.3;0.5)
Math|FLOOR|valeur; [pas]|Arrondit au multiple inférieur.|FLOOR(2.7;0.5)
Math|MROUND|valeur; multiple|Arrondit au multiple le plus proche.|MROUND(10;3)
Math|INT|valeur|Partie entière (arrondi inférieur).|INT(8.9)
Math|ABS|valeur|Valeur absolue.|ABS(-5)
Math|SIGN|valeur|Signe : 1, 0 ou -1.|SIGN(-3)
Math|MOD|dividende; diviseur|Reste de la division.|MOD(10;3)
Math|QUOTIENT|dividende; diviseur|Quotient entier.|QUOTIENT(10;3)
Math|POWER|base; exposant|Puissance.|POWER(2;10)
Math|SQRT|valeur|Racine carrée.|SQRT(81)
Math|EXP|valeur|e élevé à la puissance.|EXP(1)
Math|LN|valeur|Logarithme népérien.|LN(10)
Math|LOG10|valeur|Logarithme décimal.|LOG10(1000)
Math|LOG|valeur; [base]|Logarithme dans une base.|LOG(8;2)
Math|PI||Valeur de pi.|PI()
Math|RAND||Nombre aléatoire entre 0 et 1.|RAND()
Math|RANDBETWEEN|bas; haut|Entier aléatoire dans un intervalle.|RANDBETWEEN(1;100)
Math|ODD|valeur|Arrondit à l'entier impair supérieur.|ODD(4)
Math|EVEN|valeur|Arrondit à l'entier pair supérieur.|EVEN(3)
Math|FACT|valeur|Factorielle.|FACT(5)
Math|COMBIN|n; k|Nombre de combinaisons.|COMBIN(5;2)
Math|GCD|valeur1; valeur2; ...|Plus grand diviseur commun.|GCD(12;18)
Math|LCM|valeur1; valeur2; ...|Plus petit commun multiple.|LCM(4;6)
Math|SUBTOTAL|code; plage1; ...|Sous-total (9 = somme, 1 = moyenne, 2 = nombre…).|SUBTOTAL(9;A1:A10)
Math|DEGREES|angle_radians|Convertit des radians en degrés.|DEGREES(PI())
Math|SIN|angle|Sinus (radians).|SIN(PI()/2)
Math|ASIN|valeur|Arc sinus.|ASIN(1)
Math|ATAN|valeur|Arc tangente.|ATAN(1)
Statistiques|AVERAGE|valeur1; [valeur2; ...]|Moyenne arithmétique.|AVERAGE(A1:A10)
Statistiques|AVERAGEIF|plage; critère; [plage_moyenne]|Moyenne selon un critère.|AVERAGEIF(A:A;"Oui";B:B)
Statistiques|AVERAGEIFS|plage_moyenne; plage_critère1; critère1; ...|Moyenne selon plusieurs critères.|AVERAGEIFS(C:C;A:A;"X";B:B;">0")
Statistiques|MIN|valeur1; [valeur2; ...]|Plus petite valeur.|MIN(A1:A10)
Statistiques|MAX|valeur1; [valeur2; ...]|Plus grande valeur.|MAX(A1:A10)
Statistiques|MINIFS|plage_min; plage_critère1; critère1; ...|Minimum selon critères.|MINIFS(C:C;A:A;"X")
Statistiques|MAXIFS|plage_max; plage_critère1; critère1; ...|Maximum selon critères.|MAXIFS(C:C;A:A;"X")
Statistiques|MEDIAN|valeur1; [valeur2; ...]|Médiane.|MEDIAN(A1:A10)
Statistiques|MODE|valeur1; [valeur2; ...]|Valeur la plus fréquente.|MODE(A1:A10)
Statistiques|LARGE|plage; n|N-ième plus grande valeur.|LARGE(A1:A10;2)
Statistiques|SMALL|plage; n|N-ième plus petite valeur.|SMALL(A1:A10;2)
Statistiques|COUNT|valeur1; [valeur2; ...]|Nombre de cellules numériques.|COUNT(A1:A10)
Statistiques|COUNTA|valeur1; [valeur2; ...]|Nombre de cellules non vides.|COUNTA(A1:A10)
Statistiques|COUNTBLANK|plage|Nombre de cellules vides.|COUNTBLANK(A1:A10)
Statistiques|COUNTIF|plage; critère|Compte selon un critère.|COUNTIF(A1:A10;">=10")
Statistiques|COUNTIFS|plage1; critère1; ...|Compte selon plusieurs critères.|COUNTIFS(A:A;"X";B:B;">5")
Statistiques|COUNTUNIQUE|valeur1; ...|Nombre de valeurs distinctes.|COUNTUNIQUE(A1:A10)
Statistiques|STDEV|valeur1; ...|Écart type (échantillon).|STDEV(A1:A10)
Statistiques|VAR|valeur1; ...|Variance (échantillon).|VAR(A1:A10)
Statistiques|PERCENTILE|plage; centile|Centile d'un jeu de données.|PERCENTILE(A1:A10;0.9)
Statistiques|QUARTILE|plage; quartile|Quartile.|QUARTILE(A1:A10;1)
Statistiques|RANK|valeur; plage; [ordre]|Rang d'une valeur.|RANK(A1;A1:A10)
Statistiques|CORREL|plage1; plage2|Coefficient de corrélation.|CORREL(A1:A10;B1:B10)
Statistiques|SLOPE|y; x|Pente de la régression linéaire.|SLOPE(B1:B10;A1:A10)
Statistiques|INTERCEPT|y; x|Ordonnée à l'origine.|INTERCEPT(B1:B10;A1:A10)
Logique|IF|test; si_vrai; [si_faux]|Renvoie une valeur selon un test.|IF(A1>10;"Grand";"Petit")
Logique|IFS|test1; valeur1; test2; valeur2; ...|Teste plusieurs conditions dans l'ordre.|IFS(A1<5;"Bas";A1<10;"Moyen";TRUE;"Haut")
Logique|IFERROR|valeur; [si_erreur]|Remplace une erreur par une valeur.|IFERROR(A1/B1;0)
Logique|IFNA|valeur; si_nd|Remplace #N/A par une valeur.|IFNA(VLOOKUP(A1;D:E;2;FALSE);"inconnu")
Logique|SWITCH|expression; cas1; valeur1; ...; [défaut]|Compare à une liste de cas.|SWITCH(A1;1;"Un";2;"Deux";"Autre")
Logique|CHOOSE|index; valeur1; valeur2; ...|Choisit une valeur par son numéro.|CHOOSE(2;"a";"b";"c")
Logique|AND|test1; [test2; ...]|VRAI si tous les tests sont vrais.|AND(A1>0;B1>0)
Logique|OR|test1; [test2; ...]|VRAI si un test est vrai.|OR(A1>0;B1>0)
Logique|XOR|test1; [test2; ...]|OU exclusif.|XOR(A1>0;B1>0)
Logique|NOT|test|Inverse un booléen.|NOT(A1>0)
Logique|TRUE||Valeur logique VRAI.|TRUE()
Logique|ISBLANK|valeur|VRAI si la cellule est vide.|ISBLANK(A1)
Logique|ISNUMBER|valeur|VRAI si c'est un nombre.|ISNUMBER(A1)
Logique|ISTEXT|valeur|VRAI si c'est du texte.|ISTEXT(A1)
Logique|ISERROR|valeur|VRAI si erreur.|ISERROR(A1/B1)
Logique|ISNA|valeur|VRAI si #N/A.|ISNA(A1)
Logique|ISEMAIL|valeur|VRAI si adresse e-mail valide.|ISEMAIL(A1)
Logique|ISURL|valeur|VRAI si URL valide.|ISURL(A1)
Texte|CONCATENATE|texte1; [texte2; ...]|Assemble des textes.|CONCATENATE(A1;" ";B1)
Texte|TEXTJOIN|séparateur; ignorer_vides; texte1; ...|Assemble avec un séparateur.|TEXTJOIN(", ";TRUE;A1:A5)
Texte|JOIN|séparateur; plage|Assemble une plage avec un séparateur.|JOIN("-";A1:A5)
Texte|SPLIT|texte; séparateur|Découpe un texte en colonnes.|SPLIT(A1;",")
Texte|LEFT|texte; [nombre]|Premiers caractères.|LEFT(A1;3)
Texte|RIGHT|texte; [nombre]|Derniers caractères.|RIGHT(A1;3)
Texte|MID|texte; début; longueur|Extrait au milieu d'un texte.|MID(A1;2;4)
Texte|LEN|texte|Nombre de caractères.|LEN(A1)
Texte|UPPER|texte|Met en majuscules.|UPPER(A1)
Texte|LOWER|texte|Met en minuscules.|LOWER(A1)
Texte|PROPER|texte|Première lettre de chaque mot en majuscule.|PROPER(A1)
Texte|TRIM|texte|Supprime les espaces superflus.|TRIM(A1)
Texte|CLEAN|texte|Supprime les caractères non imprimables.|CLEAN(A1)
Texte|REPT|texte; nombre|Répète un texte.|REPT("-";10)
Texte|EXACT|texte1; texte2|Comparaison sensible à la casse.|EXACT(A1;B1)
Texte|SUBSTITUTE|texte; ancien; nouveau; [occurrence]|Remplace du texte par son contenu.|SUBSTITUTE(A1;"a";"b")
Texte|REPLACE|texte; début; longueur; nouveau|Remplace par position.|REPLACE(A1;1;3;"XYZ")
Texte|FIND|cherché; dans; [début]|Position (sensible à la casse).|FIND("a";A1)
Texte|SEARCH|cherché; dans; [début]|Position (insensible à la casse).|SEARCH("a";A1)
Texte|VALUE|texte|Convertit un texte en nombre.|VALUE("12,5")
Texte|NUMBERVALUE|texte; [déc]; [milliers]|Convertit avec séparateurs précisés.|NUMBERVALUE("1.234,5";",";".")
Texte|TEXT|nombre; format|Formate un nombre en texte.|TEXT(A1;"dd/mm/yyyy")
Texte|FIXED|nombre; [décimales]; [sans_sép]|Nombre avec décimales fixes en texte.|FIXED(1234.567;1)
Texte|CHAR|code|Caractère d'un code.|CHAR(65)
Texte|CODE|texte|Code du premier caractère.|CODE("A")
Texte|T|valeur|Renvoie le texte, sinon vide.|T(A1)
Texte|N|valeur|Renvoie le nombre, sinon 0.|N(A1)
Texte|TO_TEXT|valeur|Convertit en texte.|TO_TEXT(A1)
Texte|REGEXMATCH|texte; expression|VRAI si le texte correspond à l'expression.|REGEXMATCH(A1;"^[0-9]+$")
Texte|REGEXEXTRACT|texte; expression|Extrait la partie correspondante.|REGEXEXTRACT(A1;"[0-9]+")
Texte|REGEXREPLACE|texte; expression; remplacement|Remplace via une expression régulière.|REGEXREPLACE(A1;"[0-9]";"#")
Texte|HYPERLINK|url; [libellé]|Crée un lien cliquable.|HYPERLINK("https://exemple.com";"Site")
Date|TODAY||Date du jour.|TODAY()
Date|NOW||Date et heure actuelles.|NOW()
Date|DATE|année; mois; jour|Construit une date.|DATE(2026;12;25)
Date|YEAR|date|Année d'une date.|YEAR(A1)
Date|MONTH|date|Mois d'une date.|MONTH(A1)
Date|DAY|date|Jour d'une date.|DAY(A1)
Date|HOUR|heure|Heure d'une heure.|HOUR(NOW())
Date|MINUTE|heure|Minutes.|MINUTE(NOW())
Date|SECOND|heure|Secondes.|SECOND(NOW())
Date|TIME|heure; minute; seconde|Construit une heure.|TIME(14;30;0)
Date|WEEKDAY|date; [type]|Jour de la semaine (1 = dimanche par défaut).|WEEKDAY(A1;2)
Date|WEEKNUM|date; [type]|Numéro de semaine.|WEEKNUM(A1)
Date|ISOWEEKNUM|date|Numéro de semaine ISO.|ISOWEEKNUM(A1)
Date|DAYS|fin; début|Nombre de jours entre deux dates.|DAYS(B1;A1)
Date|DATEDIF|début; fin; unité|Écart en "Y", "M" ou "D".|DATEDIF(A1;B1;"M")
Date|EDATE|date; mois|Date décalée de n mois.|EDATE(A1;3)
Date|EOMONTH|date; mois|Dernier jour du mois.|EOMONTH(A1;0)
Date|DATEVALUE|texte|Convertit un texte en date.|DATEVALUE("25/12/2026")
Date|TIMEVALUE|texte|Convertit un texte en heure.|TIMEVALUE("14:30")
Date|NETWORKDAYS|début; fin; [fériés]|Jours ouvrés entre deux dates.|NETWORKDAYS(A1;B1)
Date|WORKDAY|début; jours; [fériés]|Date après n jours ouvrés.|WORKDAY(A1;10)
Date|YEARFRAC|début; fin; [base]|Fraction d'année entre deux dates.|YEARFRAC(A1;B1)
Recherche|VLOOKUP|clé; plage; colonne; [trié]|Recherche verticale.|VLOOKUP(A1;E:F;2;FALSE)
Recherche|HLOOKUP|clé; plage; ligne; [trié]|Recherche horizontale.|HLOOKUP(A1;E1:H2;2;FALSE)
Recherche|XLOOKUP|clé; recherche; résultat; [si_absent]|Recherche moderne.|XLOOKUP(A1;E:E;F:F;"-")
Recherche|LOOKUP|clé; recherche; [résultat]|Recherche simple.|LOOKUP(A1;E:E;F:F)
Recherche|INDEX|plage; [ligne]; [colonne]|Valeur à une position.|INDEX(A1:C10;2;3)
Recherche|MATCH|clé; plage; [type]|Position d'une valeur.|MATCH("x";A1:A10;0)
Recherche|ROW|[réf]|Numéro de ligne.|ROW(A5)
Recherche|COLUMN|[réf]|Numéro de colonne.|COLUMN(C1)
Recherche|ROWS|plage|Nombre de lignes.|ROWS(A1:A10)
Recherche|COLUMNS|plage|Nombre de colonnes.|COLUMNS(A1:C1)
Recherche|OFFSET|réf; lignes; colonnes; [h]; [l]|Référence décalée.|OFFSET(A1;2;1)
Recherche|INDIRECT|texte_réf|Référence à partir d'un texte.|INDIRECT("A"&B1)
Recherche|ADDRESS|ligne; colonne; [abs]|Adresse de cellule en texte.|ADDRESS(2;3)
Matrice|ARRAYFORMULA|formule|Applique une formule à toute une plage.|ARRAYFORMULA(A1:A5*B1:B5)
Matrice|FILTER|plage; condition1; ...|Filtre une plage.|FILTER(A1:B10;B1:B10>5)
Matrice|SORT|plage; colonne; croissant|Trie une plage.|SORT(A1:B10;1;TRUE)
Matrice|UNIQUE|plage|Valeurs distinctes.|UNIQUE(A1:A10)
Matrice|TRANSPOSE|plage|Transpose lignes et colonnes.|TRANSPOSE(A1:C2)
Matrice|SEQUENCE|lignes; [colonnes]; [début]; [pas]|Génère une suite de nombres.|SEQUENCE(5;1;1;1)
Matrice|FLATTEN|plage1; ...|Aplatit en une colonne.|FLATTEN(A1:C3)
Finance|PMT|taux; npm; va; [vc]; [type]|Mensualité d'un prêt.|PMT(0.05/12;60;-10000)
Finance|FV|taux; npm; vpm; [va]; [type]|Valeur future.|FV(0.05/12;60;-100)
Finance|PV|taux; npm; vpm; [vc]; [type]|Valeur actuelle.|PV(0.05/12;60;-200)
Finance|NPER|taux; vpm; va; [vc]; [type]|Nombre de périodes.|NPER(0.05/12;-200;5000)
Finance|NPV|taux; valeur1; ...|Valeur actuelle nette.|NPV(0.1;A1:A5)
Finance|IRR|flux; [estimation]|Taux de rendement interne.|IRR(A1:A5)
Finance|RATE|npm; vpm; va; [vc]; [type]|Taux par période.|RATE(60;-200;10000)
Importation|IMPORTRANGE|url_ou_id; plage|Importe une plage d'une autre feuille de calcul de votre Drive (droits de lecture requis).|IMPORTRANGE("ID_DU_FICHIER";"Feuille 1!A1:C10")
Importation|QUERY|données; requête; [en-têtes]|Interroge des données avec un langage proche de SQL (select, where, group by, order by, limit, label).|QUERY(A1:C20;"select A, sum(C) where B > 5 group by A order by sum(C) desc";1)
Importation|IMPORTDATA|url; [séparateur]|Importe un fichier CSV ou TSV depuis une adresse web.|IMPORTDATA("https://exemple.com/donnees.csv")
Importation|IMPORTHTML|url; "table" ou "list"; numéro|Importe un tableau ou une liste d'une page web.|IMPORTHTML("https://exemple.com";"table";1)
Importation|IMPORTXML|url; xpath|Importe des données d'une page (chemins simples : //balise, //balise/@attribut).|IMPORTXML("https://exemple.com";"//h1")
Info|TYPE|valeur|Type de la valeur (1 nombre, 2 texte…).|TYPE(A1)
Info|NA||Renvoie l'erreur #N/A.|NA()
Info|ISREF|valeur|VRAI si c'est une référence.|ISREF(A1)
Info|ISEVEN|valeur|VRAI si pair.|ISEVEN(A1)
`;
function fnList(loc) {
  return FN_CAT.split('\n').filter(Boolean).map(l => {
    const p = l.split('|'), en = p[1], fr = loc === 'fr', ex = fr ? ENGINE.toLocal(p[4].replace(/;/g, ','), 'fr') : p[4].replace(/;/g, ',');
    return { cat: p[0], n: fr ? ENGINE.toLocal(en + '(', 'fr').slice(0, -1) : en, en, syn: fr ? p[2] : p[2].replace(/; /g, ', '), desc: p[3], ex };
  });
}
function fmtDisp(ss, sh, r, c, rv, v, ty) {
  const f = sh.fmt && sh.fmt[r + ',' + c]; let nf = f && f.nf;
  if (!nf && typeof rv === 'string' && /^=\s*(TIME|TIMEVALUE)\s*\(/i.test(rv)) nf = 'hh:mm:ss';
  const fr = ss.locale !== 'en';
  if (nf && nf !== '@' && (typeof v === 'number' || v instanceof Date)) {
    try { let o = ENGINE.format(v, nf); if (fr && /[#0]/.test(nf.replace(/"[^"]*"/g, '')) && !/[ymdhs]/i.test(nf.replace(/"[^"]*"/g, ''))) o = o.replace(/[,.]/g, x => x === ',' ? '\u202f' : ','); return o; } catch (e) { /* format invalide : affichage normal */ }
  }
  const d = ENGINE.display(v); return (ty === 'n' && fr) ? d.replace('.', ',') : d;
}
const NETBUSY = {};
function privHost(h) { h = h.replace(/^\[|\]$/g, '').toLowerCase(); return h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || h.startsWith('fe80:'); }
function startNet() {
  const urls = Object.keys(ENGINE.pending); ENGINE.pending = {};
  urls.forEach(u => {
    if (NETBUSY[u]) return; NETBUSY[u] = 1;
    const fail = () => { ENGINE.net[u] = { t: Date.now(), err: 1, body: '' }; delete NETBUSY[u]; };
    const get = (cur, left) => {
      let url; try { url = new URL(cur); } catch (e) { return fail(); }
      if (!/^https?:$/.test(url.protocol) || privHost(url.hostname)) return fail();
      const lib = url.protocol === 'https:' ? require('https') : require('http');
      const req = lib.get(cur, { headers: { 'User-Agent': 'GAS-Manager', 'Accept': '*/*' }, timeout: 10000 }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) { res.resume(); return get(new URL(res.headers.location, cur).href, left - 1); }
        let n = 0; const ch = []; res.on('data', d => { n += d.length; if (n > 2e6) req.destroy(); else ch.push(d); });
        res.on('end', () => { ENGINE.net[u] = { t: Date.now(), body: Buffer.concat(ch).toString('utf8'), err: res.statusCode >= 400 }; delete NETBUSY[u]; });
        res.on('error', fail);
      });
      req.on('error', fail); req.on('timeout', () => req.destroy());
    };
    get(u, 3);
  });
}
function cellDispAt(ss, sh, r, c) { const row = sh.data[r - 1], rv = row ? row[c - 1] : undefined, v = ENGINE.get(ss, sh, r, c); return fmtDisp(ss, sh, r, c, rv === undefined ? '' : rv, v, ENGINE.type(ss, sh, r, c)); }
function filterHidden(ss, sh) {
  const f = sh.filter, out = []; if (!f || !f.cols) return out; const cs = Object.keys(f.cols); if (!cs.length) return out;
  for (let r = f.r1 + 1; r <= f.r2; r++) for (const c of cs) if (f.cols[c].includes(cellDispAt(ss, sh, r, +c))) { out.push(r); break; }
  return out;
}
function mixHex(a, b, t) { const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)), x = p(a), y = p(b); return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join(''); }
function cfCompute(ss, sh, nr, nc, disp) {
  const out = {}; (sh.cf || []).forEach(rule => {
    const R2 = Math.min(rule.r2, nr), C2 = Math.min(rule.c2, nc), num = x => typeof x === 'number' || x instanceof Date;
    if (rule.type === 'scale') {
      const vals = []; for (let r = rule.r1; r <= R2; r++) for (let c = rule.c1; c <= C2; c++) { const v = ENGINE.get(ss, sh, r, c); if (typeof v === 'number') vals.push(v); }
      // les bornes tiennent compte de toute la plage, pas seulement de la zone affichée
      if (!vals.length) return; const mn = Math.min(...vals), mx = Math.max(...vals), sc = rule.sc.length >= 2 ? rule.sc : ['#ffffff', '', '#57bb8a'];
      for (let r = rule.r1; r <= R2; r++) for (let c = rule.c1; c <= C2; c++) { const v = ENGINE.get(ss, sh, r, c); if (typeof v !== 'number') continue; const t = mx === mn ? 0 : (v - mn) / (mx - mn); let col; if (sc[1] && sc[0] && sc[2]) col = t < .5 ? mixHex(sc[0], sc[1], t * 2) : mixHex(sc[1], sc[2], (t - .5) * 2); else col = mixHex(sc[0] || '#ffffff', sc[2] || '#57bb8a', t); const k = r + ',' + c; if (!out[k]) out[k] = { bg: col }; }
      return;
    }
    const a = parseFloat(String(rule.v1).replace(',', '.')), a2 = parseFloat(String(rule.v2).replace(',', '.')), counts = {};
    if (rule.type === 'dup') for (let r = rule.r1; r <= R2; r++) for (let c = rule.c1; c <= C2; c++) { const d = (disp[r - 1] || [])[c - 1]; if (d !== '' && d !== undefined) counts[d] = (counts[d] || 0) + 1; }
    for (let r = rule.r1; r <= R2; r++) for (let c = rule.c1; c <= C2; c++) {
      const k = r + ',' + c; if (out[k] && out[k].done) continue; const v = ENGINE.get(ss, sh, r, c), d = String((disp[r - 1] || [])[c - 1] || ''), dl = d.toLowerCase(), t1 = String(rule.v1).toLowerCase(); let hit = false;
      switch (rule.type) {
        case 'gt': hit = num(v) && +v > a; break; case 'ge': hit = num(v) && +v >= a; break; case 'lt': hit = num(v) && +v < a; break; case 'le': hit = num(v) && +v <= a; break;
        case 'eq': hit = !isNaN(a) && num(v) ? +v === a : dl === t1; break; case 'ne': hit = !isNaN(a) && num(v) ? +v !== a : dl !== t1; break;
        case 'between': hit = num(v) && +v >= Math.min(a, a2) && +v <= Math.max(a, a2); break; case 'notbetween': hit = num(v) && (+v < Math.min(a, a2) || +v > Math.max(a, a2)); break;
        case 'contains': hit = t1 !== '' && dl.includes(t1); break; case 'notcontains': hit = !dl.includes(t1); break; case 'starts': hit = dl.startsWith(t1); break; case 'ends': hit = dl.endsWith(t1);  break;
        case 'empty': hit = v === '' || v === null; break; case 'notempty': hit = !(v === '' || v === null); break;
        case 'dup': hit = d !== '' && counts[d] > 1; break;
        case 'formula': { let f = String(rule.v1).trim().replace(/^=/, ''); f = ENGINE.shift(ENGINE.toEnglish(f), r - rule.r1, c - rule.c1); const z = ENGINE.evalText(ss, sh, r, c, f); hit = z === true || (typeof z === 'number' && z !== 0); break; }
      }
      if (hit) out[k] = { bg: rule.bg || undefined, fc: rule.fc || undefined, b: rule.b || undefined, i: rule.i || undefined, s: rule.s || undefined, done: 1 };
    }
  });
  Object.keys(out).forEach(k => { delete out[k].done; });
  return out;
}
function chartData(ss, sh, ch) {
  const val = (r, c) => ENGINE.get(ss, sh, r, c), dsp = (r, c) => cellDispAt(ss, sh, r, c), rs = ch.hdr ? ch.r1 + 1 : ch.r1, cs = ch.lbl ? ch.c1 + 1 : ch.c1, labels = [], series = [];
  for (let r = rs; r <= ch.r2; r++) labels.push(ch.lbl ? dsp(r, ch.c1) : String(r - rs + 1));
  for (let c = cs; c <= ch.c2; c++) { const vals = []; for (let r = rs; r <= ch.r2; r++) { const v = val(r, c); vals.push(typeof v === 'number' ? v : v instanceof Date ? v.getTime() : (v !== '' && !isNaN(parseFloat(String(v).replace(',', '.'))) ? parseFloat(String(v).replace(',', '.')) : 0)); } series.push({ name: ch.hdr ? dsp(ch.r1, c) : 'Série ' + (c - cs + 1), vals }); }
  return Object.assign({}, ch, { labels, series });
}
function sheetView(S, ss, idx, rows, cols) {
  const sh = ss.sheets[idx] || ss.sheets[0]; ENGINE.setTz(tzOf(ss)); ENGINE.reset(); ENGINE.resolver = id => { const m = S.spreadsheets[id]; return m && can(m, 'viewer') ? m : null; };
  let lr = 0, lc = 0;
  sh.data.forEach((row, i) => row.forEach((v, j) => { if (v !== '' && v !== null && v !== undefined) { if (i + 1 > lr) lr = i + 1; if (j + 1 > lc) lc = j + 1; } }));
  const nr = Math.min(Math.max(+rows || 0, lr + 15, 40), 2000), nc = Math.min(Math.max(+cols || 0, lc + 2, 12), 200);
  const disp = [], type = [], raw = [];
  for (let r = 1; r <= nr; r++) {
    const d = [], t = [], w = [];
    for (let c = 1; c <= nc; c++) {
      const row = sh.data[r - 1], rv = row ? row[c - 1] : undefined;
      if (rv === undefined || rv === null || rv === '') {
        const sv = ENGINE.get(ss, sh, r, c);
        if (sv === undefined || sv === null || sv === '') { d.push(''); t.push(''); w.push(''); continue; }
        const st = typeof sv === 'number' ? 'n' : typeof sv === 'boolean' ? 'b' : sv instanceof Date ? 'd' : (sv && sv.err) ? 'e' : 's'; const sd = fmtDisp(ss, sh, r, c, '', sv, st); d.push(sd); t.push(st); w.push(''); continue;
      }
      const ty = ENGINE.type(ss, sh, r, c), gv = ENGINE.get(ss, sh, r, c); let dv = fmtDisp(ss, sh, r, c, rv, gv, ty); d.push(dv); t.push(ty); w.push((sh.fmt && sh.fmt[r + ',' + c] && sh.fmt[r + ',' + c].hf && typeof rv === 'string' && rv.charAt(0) === '=' && !can(ss, 'owner')) ? dv : rawText(rv, ss));
    }
    disp.push(d); type.push(t); raw.push(w);
  }
  const mg = sh.merges || [], dvr = sh.dv || [], fm = {}; Object.keys(sh.fmt || {}).forEach(k => { const p = k.split(','); if (+p[0] <= nr && +p[1] <= nc) fm[k] = sh.fmt[k]; });
  return { id: ss.id, name: ss.name, tz: tzOf(ss), sheets: ss.sheets.map(s => ({ id: s.id, name: s.name })), active: ss.sheets.indexOf(sh), rows: nr, cols: nc, disp, type, raw, fm, mg, dv: dvr, colw: sh.colw || {}, cfm: cfCompute(ss, sh, nr, nc, disp), hr: [...new Set([...(sh.hrows || []), ...filterHidden(ss, sh)])], hrm: sh.hrows || [], hc: sh.hcols || [], flt: sh.filter || null, tb: sh.tables || [], pend: (startNet(), Object.keys(NETBUSY).length > 0), cfr: sh.cf || [], ch: (sh.charts || []).map(c => chartData(ss, sh, c)), names: ss.names || [],
    frozenRows: sh.frozenRows || 0, frozenCols: sh.frozenCols || 0, locale: ss.locale === 'en' ? 'en' : 'fr', prot: protView(ss, sh), link: ss.link || null, lock: ss.lock ? { open: !!ss.lock.open, edit: !!ss.lock.edit } : null,
    menus: S.menus[ss.id] || [], isActive: !!projFor(ss.id), scriptName: (projFor(ss.id) || {}).name || null, formUrl: Object.keys(S.forms).filter(k => S.forms[k].destId === ss.id).map(k => '/forms/d/' + k + '/edit')[0] || null };
}
function setCell(sh, r, c, v) {
  while (sh.data.length < r) sh.data.push([]);
  const row = sh.data[r - 1]; while (row.length < c - 1) row.push(''); row[c - 1] = v;
  if (r > sh.maxRows) sh.maxRows = r; if (c > sh.maxCols) sh.maxCols = c;
}
const getCell = (sh, r, c) => { const row = sh.data[r - 1]; const v = row ? row[c - 1] : undefined; return v === undefined || v === null ? '' : v; };
function processUi(ui) {
  return (ui || []).map(e => (e.kind === 'dialog' || e.kind === 'sidebar') ? Object.assign({}, e, { html: injectShim(e.html || '', { title: e.title, nobadge: true }, null) }) : e);
}
function sheetOp(S, ss, idx, b) {
  const sh = ss.sheets[idx] || ss.sheets[0]; ENGINE.setTz(tzOf(ss));
  const maxR = 5000, maxC = 200;
  const lastR = () => { let l = 0; sh.data.forEach((row, i) => { if (row.some(v => v !== '' && v !== null && v !== undefined)) l = i + 1; }); return l; };
  const lastC = () => { let l = 0; sh.data.forEach(row => { for (let j = row.length - 1; j >= 0; j--) if (row[j] !== '' && row[j] !== null && row[j] !== undefined) { if (j + 1 > l) l = j + 1; break; } }); return l; };
  let edited = null;
  switch (b.op) {
    case 'edit': {
      const e = (b.edits || [])[0];
      for (const x of (b.edits || [])) { if (x.r < 1 || x.c < 1 || x.r > maxR || x.c > maxC) continue; if (x === e) edited = { r: x.r, c: x.c, old: rawText(getCell(sh, x.r, x.c), ss), value: String(x.v) }; setCell(sh, x.r, x.c, (sh.fmt && sh.fmt[x.r + ',' + x.c] && sh.fmt[x.r + ',' + x.c].nf === '@' && String(x.v).charAt(0) !== '=') ? String(x.v) : pIn(x.v)); }
      break;
    }
    case 'paste': {
      const r0 = b.r, c0 = b.c;
      if (b.from) {
        const src = (ss.sheets.find(s => s.name === b.from.sheet) || sh), vals = [];
        for (let i = 0; i < b.from.nr; i++) { const row = []; for (let j = 0; j < b.from.nc; j++) row.push(getCell(src, b.from.r + i, b.from.c + j)); vals.push(row); }
        const dr = r0 - b.from.r, dc = c0 - b.from.c;
        vals.forEach((row, i) => row.forEach((v, j) => setCell(sh, r0 + i, c0 + j, ENGINE.isFormula(v) ? ENGINE.shift(v, dr, dc) : v)));
        if (b.cut) for (let i = 0; i < b.from.nr; i++) for (let j = 0; j < b.from.nc; j++) setCell(src, b.from.r + i, b.from.c + j, '');
      } else (b.rows || []).forEach((row, i) => row.forEach((t, j) => { if (r0 + i <= maxR && c0 + j <= maxC) setCell(sh, r0 + i, c0 + j, pIn(t)); }));
      break;
    }
    case 'clear': for (let r = b.r; r < b.r + b.nr; r++) for (let c = b.c; c < b.c + b.nc; c++) if (getCell(sh, r, c) !== '') setCell(sh, r, c, ''); break;
    case 'filldown': for (let r = b.r + 1; r < b.r + b.nr; r++) for (let c = b.c; c < b.c + b.nc; c++) { const v = getCell(sh, b.r, c); setCell(sh, r, c, ENGINE.isFormula(v) ? ENGINE.shift(v, r - b.r, 0) : v); } break;
    case 'fillright': for (let c = b.c + 1; c < b.c + b.nc; c++) for (let r = b.r; r < b.r + b.nr; r++) { const v = getCell(sh, r, b.c); setCell(sh, r, c, ENGINE.isFormula(v) ? ENGINE.shift(v, 0, c - b.c) : v); } break;
    case 'insrow': { const at = Math.max(1, b.at), n = Math.min(+b.n || 1, 500); while (sh.data.length < at - 1) sh.data.push([]); for (let i = 0; i < n; i++) sh.data.splice(at - 1, 0, []); sh.maxRows += n; ENGINE.adjustAll(ss, sh, 'r', at, n); break; }
    case 'delrow': { const at = Math.max(1, b.at), n = Math.min(+b.n || 1, 500); sh.data.splice(at - 1, n); sh.maxRows = Math.max(1, sh.maxRows - n); ENGINE.adjustAll(ss, sh, 'r', at, -n); break; }
    case 'inscol': { const at = Math.max(1, b.at), n = Math.min(+b.n || 1, 50); sh.data.forEach(row => { while (row.length < at - 1) row.push(''); for (let i = 0; i < n; i++) row.splice(at - 1, 0, ''); }); sh.maxCols += n; ENGINE.adjustAll(ss, sh, 'c', at, n); break; }
    case 'delcol': { const at = Math.max(1, b.at), n = Math.min(+b.n || 1, 50); sh.data.forEach(row => row.splice(at - 1, n)); sh.maxCols = Math.max(1, sh.maxCols - n); ENGINE.adjustAll(ss, sh, 'c', at, -n); break; }
    case 'cf_set': {
      const x = b.rule || {}, TY = ['gt', 'ge', 'lt', 'le', 'eq', 'ne', 'between', 'notbetween', 'contains', 'notcontains', 'starts', 'ends', 'empty', 'notempty', 'formula', 'dup', 'scale'], hex = v => /^#[0-9a-fA-F]{6}$/.test(v) ? v : '';
      if (!TY.includes(x.type)) break; const rule = { id: String(x.id || 'cf' + crypto.randomBytes(4).toString('hex')), type: x.type, r1: Math.max(1, +x.r1 || 1), c1: Math.max(1, +x.c1 || 1), r2: Math.min(5000, +x.r2 || 1), c2: Math.min(200, +x.c2 || 1), v1: String(x.v1 === undefined ? '' : x.v1).slice(0, 300), v2: String(x.v2 === undefined ? '' : x.v2).slice(0, 300), bg: hex(x.bg), fc: hex(x.fc), b: x.b ? 1 : 0, i: x.i ? 1 : 0, s: x.s ? 1 : 0, sc: Array.isArray(x.sc) ? x.sc.map(hex) : [] };
      if (rule.r2 < rule.r1 || rule.c2 < rule.c1) break; sh.cf = (sh.cf || []).filter(y => y.id !== rule.id); sh.cf.push(rule); break;
    }
    case 'cf_del': sh.cf = (sh.cf || []).filter(y => y.id !== b.id); break;
    case 'hide': {
      const row = b.axis === 'r', k = row ? 'hrows' : 'hcols', n = Math.min(+b.n || 1, 1000); sh[k] = sh[k] || [];
      for (let i = 0; i < n; i++) { const v = b.at + i; if (b.show) sh[k] = sh[k].filter(y => y !== v); else if (!sh[k].includes(v)) sh[k].push(v); }
      sh[k].sort((p, q) => p - q); break;
    }
    case 'showall': sh[b.axis === 'r' ? 'hrows' : 'hcols'] = []; break;
    case 'filter': {
      if (!b.on) { delete sh.filter; break; }
      const r1 = Math.max(1, +b.r1 || 1), c1 = Math.max(1, +b.c1 || 1), r2 = Math.max(r1 + 1, +b.r2 || r1 + 1), c2 = Math.max(c1, +b.c2 || c1); sh.filter = { r1, c1, r2: Math.min(r2, 5000), c2: Math.min(c2, 200), cols: {} }; break;
    }
    case 'filtercol': {
      if (!sh.filter) break; const cols = sh.filter.cols = sh.filter.cols || {}, ex = Array.isArray(b.excl) ? b.excl.map(String).slice(0, 2000) : [];
      if (ex.length) cols[b.col] = ex; else delete cols[b.col]; break;
    }
    case 'table': {
      const nr = +b.nr || 1, nc = +b.nc || 1, ST = ['blue', 'green', 'gray', 'orange', 'purple', 'red'], R = { r1: b.r, c1: b.c, r2: b.r + nr - 1, c2: b.c + nc - 1 };
      sh.tables = (sh.tables || []).filter(m => m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2);
      sh.tables.push(Object.assign({ id: 't' + crypto.randomBytes(4).toString('hex'), style: ST.includes(b.style) ? b.style : 'blue', header: b.header !== false }, R));
      if (b.filter && !sh.filter && nr > 1) sh.filter = { r1: R.r1, c1: R.c1, r2: R.r2, c2: R.c2, cols: {} }; break;
    }
    case 'tabledel': sh.tables = (sh.tables || []).filter(m => m.id !== b.id); break;
    case 'chart_add': case 'chart_edit': {
      const x = b.chart || {}, TY = ['column', 'bar', 'line', 'pie', 'area', 'scatter', 'stacked'];
      const ch = { id: b.op === 'chart_edit' ? String(x.id) : 'ch' + crypto.randomBytes(4).toString('hex'), type: TY.includes(x.type) ? x.type : 'column', r1: Math.max(1, +x.r1 || 1), c1: Math.max(1, +x.c1 || 1), r2: Math.min(5000, +x.r2 || 1), c2: Math.min(200, +x.c2 || 1), hdr: x.hdr !== false, lbl: x.lbl !== false, title: String(x.title || '').slice(0, 120), x: Math.max(0, +x.x || 60), y: Math.max(0, +x.y || 60), w: Math.min(900, Math.max(200, +x.w || 440)), h: Math.min(700, Math.max(140, +x.h || 280)) };
      if (ch.r2 < ch.r1 || ch.c2 < ch.c1) break; sh.charts = sh.charts || [];
      if (b.op === 'chart_edit') { const i = sh.charts.findIndex(y => y.id === ch.id); if (i >= 0) { ch.x = x.x === undefined ? sh.charts[i].x : ch.x; ch.y = x.y === undefined ? sh.charts[i].y : ch.y; sh.charts[i] = ch; } } else sh.charts.push(ch); break;
    }
    case 'chart_del': sh.charts = (sh.charts || []).filter(y => y.id !== b.id); break;
    case 'chart_move': { const y = (sh.charts || []).find(z => z.id === b.id); if (y) { y.x = Math.max(0, +b.x || 0); y.y = Math.max(0, +b.y || 0); if (b.w) y.w = Math.min(900, Math.max(200, +b.w)); if (b.h) y.h = Math.min(700, Math.max(140, +b.h)); } break; }
    case 'name_set': {
      const nm = String(b.name || '').trim(); if (!/^[A-Za-z_][A-Za-z0-9_.]{0,59}$/.test(nm) || /^[A-Za-z]{1,3}\d+$/.test(nm) || /^(TRUE|FALSE|VRAI|FAUX)$/i.test(nm)) break;
      ss.names = (ss.names || []).filter(y => y.name.toLowerCase() !== nm.toLowerCase());
      ss.names.push({ name: nm, sheet: sh.name, r1: Math.max(1, +b.r1 || 1), c1: Math.max(1, +b.c1 || 1), r2: Math.max(+b.r1 || 1, +b.r2 || 1), c2: Math.max(+b.c1 || 1, +b.c2 || 1) }); break;
    }
    case 'name_del': ss.names = (ss.names || []).filter(y => y.name.toLowerCase() !== String(b.name || '').toLowerCase()); break;
    case 'merge': {
      const nr = +b.nr || 1, nc = +b.nc || 1, R = { r1: b.r, c1: b.c, r2: b.r + nr - 1, c2: b.c + nc - 1 }; sh.merges = (sh.merges || []).filter(m => m.r2 < R.r1 || m.r1 > R.r2 || m.c2 < R.c1 || m.c1 > R.c2);
      if (!b.un && (nr > 1 || nc > 1)) {
        for (let r = R.r1; r <= R.r2; r++) for (let c = R.c1; c <= R.c2; c++) if ((r !== R.r1 || c !== R.c1) && getCell(sh, r, c) !== '') setCell(sh, r, c, '');
        sh.merges.push(R);
      }
      break;
    }
    case 'dv': {
      const nr = +b.nr || 1, nc = +b.nc || 1, R = { r1: b.r, c1: b.c, r2: b.r + nr - 1, c2: b.c + nc - 1 };
      sh.dv = (sh.dv || []).filter(m => !(m.r1 >= R.r1 && m.r2 <= R.r2 && m.c1 >= R.c1 && m.c2 <= R.c2));
      const L = Array.isArray(b.list) ? b.list.map(x => String(x).trim()).filter(Boolean).slice(0, 200) : [];
      if (L.length) sh.dv.push(Object.assign({ list: L }, R));
      break;
    }
    case 'border': {
      sh.fmt = sh.fmt || {}; const nr = Math.min(+b.nr || 1, 5000), nc = Math.min(+b.nc || 1, 200), r2 = b.r + nr - 1, c2 = b.c + nc - 1;
      for (let r = b.r; r <= r2; r++) for (let c = b.c; c <= c2; c++) {
        const key = r + ',' + c, cur = Object.assign({}, sh.fmt[key]); let sd = '';
        if (b.mode === 'all') sd = 'tblr'; else if (b.mode === 'out') { if (r === b.r) sd += 't'; if (r === r2) sd += 'b'; if (c === b.c) sd += 'l'; if (c === c2) sd += 'r'; }
        else if (b.mode === 'bottom') { if (r === r2) sd = 'b'; } else if (b.mode === 'top') { if (r === b.r) sd = 't'; }
        if (b.mode === 'none') delete cur.bd; else if (sd) cur.bd = [...new Set((cur.bd || '') + sd)].join('');
        if (Object.keys(cur).length) sh.fmt[key] = cur; else delete sh.fmt[key];
      }
      break;
    }
    case 'fmt': case 'clearfmt': {
      sh.fmt = sh.fmt || {}; const st = b.st || {}, nr = Math.min(+b.nr || 1, 5000), nc = Math.min(+b.nc || 1, 200), hex = v => /^#[0-9a-fA-F]{6}$/.test(v);
      if (nr * nc > 200000) break;
      for (let r = b.r; r < b.r + nr; r++) for (let c = b.c; c < b.c + nc; c++) {
        const key = r + ',' + c;
        if (b.op === 'clearfmt') { delete sh.fmt[key]; continue; }
        const cur = Object.assign({}, sh.fmt[key]);
        ['b', 'i', 'u', 's', 'wrap'].forEach(k => { if (k in st) { if (st[k]) cur[k] = 1; else delete cur[k]; } });
        if ('hf' in st) { if (st.hf) cur.hf = 1; else delete cur.hf; }
        ['fc', 'bg'].forEach(k => { if (k in st) { if (hex(st[k])) cur[k] = st[k]; else delete cur[k]; } });
        if ('ha' in st) { if (['left', 'center', 'right'].includes(st.ha)) cur.ha = st.ha; else delete cur.ha; }
        if ('nf' in st) { const nf = String(st.nf || '').slice(0, 80); if (nf && nf !== 'General') cur.nf = nf; else delete cur.nf; }
        if ('fs' in st) { const f = Math.floor(+st.fs); if (f >= 6 && f <= 72 && f !== 10) cur.fs = f; else delete cur.fs; }
        if (Object.keys(cur).length) sh.fmt[key] = cur; else delete sh.fmt[key];
      }
      break;
    }
    case 'sort': {
      const lr = b.r2 ? Math.min(+b.r2, 5000) : lastR(), lc = b.c2 ? Math.min(+b.c2, 200) : lastC(), c0 = b.c1 ? Math.max(1, +b.c1) : 1, from = b.r1 ? Math.max(1, +b.r1) : (b.header === false ? 1 : 2); if (lr >= from) {
        ENGINE.reset(); const rows = []; for (let r = from; r <= lr; r++) { const raw = []; for (let c = c0; c <= lc; c++) raw.push(getCell(sh, r, c)); rows.push({ raw, orig: r, key: ENGINE.get(ss, sh, r, b.col) }); }
        const rank = v => (v === '' || v === null) ? 3 : typeof v === 'number' ? 0 : v instanceof Date ? 0 : typeof v === 'string' ? 1 : 2;
        const val = v => v instanceof Date ? v.getTime() : typeof v === 'string' ? v.toLowerCase() : v;
        rows.sort((a, c) => { const ra = rank(a.key), rc = rank(c.key); if (ra === 3 || rc === 3) return ra - rc; if (ra !== rc) return ra - rc; const x = val(a.key), y = val(c.key); const d = x < y ? -1 : x > y ? 1 : 0; return b.asc === false ? -d : d; });
        const ofm = sh.fmt || {}, nfm = Object.assign({}, ofm); for (let r = from; r <= lr; r++) for (let c = c0; c <= lc; c++) delete nfm[r + ',' + c];
        rows.forEach((o, i) => { o.raw.forEach((v, j) => { setCell(sh, from + i, j + c0, v); const f = ofm[o.orig + ',' + (j + c0)]; if (f) nfm[(from + i) + ',' + (j + c0)] = f; }); });
        if (sh.fmt) sh.fmt = nfm;
      }
      break;
    }
    case 'addsheet': { let n = String(b.name || '').trim() || ('Feuille ' + (ss.sheets.length + 1)); while (ss.sheets.some(s => s.name === n)) n += ' (2)'; ss.sheets.push(emptySheet(n)); ss.activeIndex = ss.sheets.length - 1; break; }
    case 'delsheet': if (ss.sheets.length > 1) { ss.sheets.splice(idx, 1); ss.activeIndex = Math.max(0, Math.min(ss.activeIndex, ss.sheets.length - 1)); } break;
    case 'rename': { const n = String(b.name || '').trim(); if (n && !ss.sheets.some((s, i) => s.name === n && i !== idx)) { const on = sh.name; sh.name = n; ENGINE.renameSheetRefs(ss, on, n); } break; }
    case 'renamess': if (String(b.name || '').trim()) ss.name = String(b.name).trim(); break;
    case 'activate': ss.activeIndex = Math.max(0, Math.min(+b.index || 0, ss.sheets.length - 1)); break;
    case 'moresheet': break;
    case 'freeze': sh.frozenRows = Math.max(0, Math.min(Math.floor(+b.fr) || 0, 100)); sh.frozenCols = Math.max(0, Math.min(Math.floor(+b.fc) || 0, 26)); break;
    case 'locale': ss.locale = b.v === 'en' ? 'en' : 'fr'; break;
    default: throw new Error('Opération inconnue : ' + b.op);
  }
  ss.updated = Date.now();
  return edited;
}
function apiExtra0(method, name, u, body) {
  const bj = () => JSON.parse(body.toString('utf8') || '{}');
  // ── Drive ──
  if (name === 'drive_list') {
    const S = parseS(), items = [];
    Object.keys(S.spreadsheets).forEach(k => { const s = S.spreadsheets[k]; items.push({ type: 'sheet', id: s.id, name: s.name, updated: s.updated || s.created || 0, info: s.sheets.length + ' feuille(s)' }); });
    Object.keys(S.forms).forEach(k => { const f = S.forms[k]; items.push({ type: 'form', id: f.id, name: f.title, updated: f.updated || f.created || 0, info: f.responses.length + ' réponse(s)' }); });
    Object.keys((S.drive || {}).files || {}).forEach(k => { const f = S.drive.files[k]; if (!f.trashed) items.push({ type: 'file', id: f.id, name: f.name, updated: f.updated || 0, info: f.mime }); });
    items.sort((a, b) => b.updated - a.updated);
    return json({ items, activeId: S.activeId || null });
  }
  if (name === 'drive_create' && method === 'POST') {
    const b = bj(), S = parseS(); let id;
    if (b.type === 'form') id = newFormModel(S, b.name).id; else id = newSpreadsheetModel(S, b.name).id;
    saveS(S); return json({ ok: true, id, url: (b.type === 'form' ? '/forms/d/' : '/spreadsheets/d/') + id + '/edit' });
  }
  if (name === 'drive_delete' && method === 'POST') {
    const id = bj().id, S = parseS();
    if (S.spreadsheets[id]) { delete S.spreadsheets[id]; if (S.activeId === id) S.activeId = Object.keys(S.spreadsheets)[0] || null; Object.keys(S.forms).forEach(k => { if (S.forms[k].destId === id) S.forms[k].destId = null; }); delete S.menus[id]; }
    else if (S.forms[id]) delete S.forms[id]; else if (S.drive.files[id]) delete S.drive.files[id];
    saveS(S); return json({ ok: true });
  }
  if (name === 'drive_rename' && method === 'POST') {
    const b = bj(), S = parseS(), n = String(b.name || '').trim(); if (!n) return json({ error: 'Nom vide' }, 400);
    if (S.spreadsheets[b.id]) S.spreadsheets[b.id].name = n; else if (S.forms[b.id]) S.forms[b.id].title = n; else if (S.drive.files[b.id]) S.drive.files[b.id].name = n;
    saveS(S); return json({ ok: true });
  }
  if (name === 'drive_duplicate' && method === 'POST') {
    const id = bj().id, S = parseS(), now = Date.now();
    if (S.spreadsheets[id]) { const c = JSON.parse(JSON.stringify(S.spreadsheets[id]), dateRev); c.id = newId(); c.name = 'Copie de ' + c.name; c.created = c.updated = now; S.spreadsheets[c.id] = c; }
    else if (S.forms[id]) { const c = JSON.parse(JSON.stringify(S.forms[id])); c.id = newId(); c.title = 'Copie de ' + c.title; c.responses = []; c.destId = null; c.created = c.updated = now; S.forms[c.id] = c; }
    saveS(S); return json({ ok: true });
  }
  if (name === 'drive_setactive' && method === 'POST') { const id = bj().id, S = parseS(); if (!S.spreadsheets[id]) return json({ error: 'Classeur introuvable' }, 404); S.activeId = id; loadProjs().forEach(p => { if (p.boundTo === id) p.boundTo = null; }); findProj('main').boundTo = id; saveProjs(); saveS(S); return json({ ok: true }); }
  if (name === 'drive_importcsv' && method === 'POST') {
    const b = bj(), S = parseS(), ss = newSpreadsheetModel(S, String(b.name || 'Import').replace(/\.csv$/i, '')), rows = parseCsv(String(b.csv || '').replace(/^﻿/, ''));
    ENGINE.setTz(tzOf(ss));
    rows.slice(0, 5000).forEach((row, i) => row.slice(0, 200).forEach((v, j) => { if (v !== '') setCell(ss.sheets[0], i + 1, j + 1, typeof v === 'string' ? ENGINE.parseInput(v.charAt(0) === '=' ? "'" + v : v) : v); }));
    saveS(S); return json({ ok: true, id: ss.id });
  }
  // ── Feuilles ──
  if (name === 'sheet_get') {
    const S = parseS(), ss = S.spreadsheets[u.searchParams.get('ss')]; if (!ss) return json({ error: 'Classeur introuvable' }, 404);
    const idx = u.searchParams.has('sheet') ? +u.searchParams.get('sheet') : ss.activeIndex;
    return json(sheetView(S, ss, idx, u.searchParams.get('rows'), u.searchParams.get('cols')));
  }
  if (name === 'sheet_csv') {
    const S = parseS(), ss = S.spreadsheets[u.searchParams.get('ss')]; if (!ss) return json({ error: 'Classeur introuvable' }, 404);
    const v = sheetView(S, ss, +u.searchParams.get('sheet') || 0, 0, 0); let lr = 0, lc = 0;
    v.disp.forEach((row, i) => row.forEach((x, j) => { if (x !== '') { lr = Math.max(lr, i + 1); lc = Math.max(lc, j + 1); } }));
    const q = x => /[",\n;]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
    const csv = v.disp.slice(0, lr).map(row => row.slice(0, lc).map(q).join(',')).join('\n');
    return resp(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + ss.name.replace(/[^\w.-]+/g, '_') + '.csv"' }, '﻿' + csv);
  }
  if (name === 'sheet_fns') return json({ fns: fnList(u.searchParams.get('loc') === 'en' ? 'en' : 'fr') });
  if (name === 'sheet_op' && method === 'POST') {
    const b = bj(), S = parseS(), ss = S.spreadsheets[b.ss]; if (!ss) return json({ error: 'Classeur introuvable' }, 404);
    let idx = typeof b.sheet === 'number' ? b.sheet : ss.activeIndex;
    const edited = sheetOp(S, ss, idx, b);
    if (b.op === 'addsheet') idx = ss.sheets.length - 1; if (b.op === 'delsheet') idx = ss.activeIndex; if (b.op === 'activate') idx = ss.activeIndex;
    else ss.activeIndex = Math.max(0, Math.min(idx, ss.sheets.length - 1));
    saveS(S);
    let ui = [];
    if (edited && ss.sheets[idx]) {
      const pr = projFor(ss.id), P = pr ? withProj(pr, scanProject) : null, hasSimple = P && serverFunctions(P).includes('onEdit'), S2 = parseS();
      if (pr && (hasSimple || projTriggers(S2, pr).some(t => t.ev === 'EDIT' && t.src === ss.id))) {
        const r = execute('onEdit ' + ss.sheets[idx].name + '!' + ENGINE.numToCol(edited.c) + edited.r, 'trigger', { type: 'edit', ss: ss.id, sheet: ss.sheets[idx].name, r: edited.r, c: edited.c, nr: 1, nc: 1, value: edited.value, old: edited.old, active: ss.id }, null, pr);
        ui = processUi(r.ui);
      }
    }
    const S3 = parseS(), ss3 = S3.spreadsheets[b.ss];
    return json(Object.assign(sheetView(S3, ss3, idx, b.rows, b.cols), { ui }));
  }
  if (name === 'sheet_open') {
    const S = parseS(), ss = S.spreadsheets[u.searchParams.get('ss')]; if (!ss) return json({ error: 'Classeur introuvable' }, 404);
    let ui = [];
    const pr = projFor(ss.id);
    if (pr) {
      const hasOpen = serverFunctions(withProj(pr, scanProject)).includes('onOpen') || projTriggers(S, pr).some(t => t.ev === 'OPEN' && t.src === ss.id);
      if (hasOpen) { const r = execute('onOpen', 'trigger', { type: 'open', ss: ss.id, active: ss.id }, null, pr); ui = processUi(r.ui); }
    }
    return json({ menus: parseS().menus[ss.id] || [], ui, isActive: !!pr, project: pr ? { id: pr.id, name: pr.name } : null });
  }
  if (name === 'sheet_run' && method === 'POST') {
    const b = bj(), pr = projFor(b.ss); if (!pr) return json({ out: { ok: false, error: 'Aucun projet de script n\'est lié à ce classeur (menu Extensions → Apps Script).' }, ui: [], logs: [] });
    const r = execute('menu ' + b.fn + '()', 'run', { fn: String(b.fn), args: [], active: b.ss, sel: b.sel || null }, null, pr);
    return json({ out: r.out, ms: r.ms, ui: processUi(r.ui), logs: LOGBUF.filter(l => l.exec === r.execId && l.kind === 'script').map(l => ({ level: l.level, msg: l.msg })) });
  }
  // ── Formulaires ──
  if (name === 'form_get') { const f = parseS().forms[u.searchParams.get('id')]; return f ? json(f) : json({ error: 'Formulaire introuvable' }, 404); }
  if (name === 'form_save' && method === 'POST') {
    const b = bj(), S = parseS(), f = S.forms[b.id]; if (!f) return json({ error: 'Formulaire introuvable' }, 404);
    if (typeof b.title === 'string') f.title = b.title.slice(0, 300);
    if (typeof b.description === 'string') f.description = b.description.slice(0, 5000);
    if (typeof b.confirmation === 'string') f.confirmation = b.confirmation.slice(0, 1000);
    if (typeof b.accepting === 'boolean') f.accepting = b.accepting;
    if (b.afterSubmit === 'link' || b.afterSubmit === 'restart') f.afterSubmit = b.afterSubmit;
    if (b.restartDelay !== undefined) f.restartDelay = Math.max(1, Math.min(60, Math.floor(+b.restartDelay) || 3));
    const dt = v => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(v)) ? v : '', tm = v => (typeof v === 'string' && /^\d\d:\d\d$/.test(v)) ? v : '';
    if (b.openAt !== undefined) f.openAt = dt(b.openAt); if (b.closeAt !== undefined) f.closeAt = dt(b.closeAt); if (b.dailyFrom !== undefined) f.dailyFrom = tm(b.dailyFrom); if (b.dailyTo !== undefined) f.dailyTo = tm(b.dailyTo);
    if (Array.isArray(b.questions)) {
      const old = {}; f.questions.forEach(q => { old[q.id] = q; });
      f.questions = b.questions.slice(0, 200).map(q => {
        const type = QTYPES.includes(q.type) ? q.type : 'TEXT', prev = old[q.id];
        const o = { id: String(q.id || 'q' + crypto.randomBytes(4).toString('hex')).replace(/[^\w-]/g, '').slice(0, 40), nid: prev ? prev.nid : f.nextNid++, type, title: String(q.title || '').slice(0, 500), help: String(q.help || '').slice(0, 1000), required: type !== 'SECTION_HEADER' && !!q.required, options: Array.isArray(q.options) ? q.options.map(x => String(x).slice(0, 300)).filter(x => x !== '').slice(0, 200) : [] };
        if (type === 'SCALE') { o.low = Math.max(0, Math.min(1, +q.low || 1)); o.high = Math.max(2, Math.min(10, +q.high || 5)); o.lowLabel = String(q.lowLabel || '').slice(0, 100); o.highLabel = String(q.highLabel || '').slice(0, 100); }
        return o;
      });
    }
    f.updated = Date.now(); saveS(S); return json({ ok: true });
  }
  if (name === 'form_clear' && method === 'POST') { const b = bj(), S = parseS(), f = S.forms[b.id]; if (f) { f.responses = []; f.updated = Date.now(); saveS(S); } return json({ ok: true }); }
  if (name === 'form_dest' && method === 'POST') {
    const b = bj(), S = parseS(); if (!S.forms[b.id]) return json({ error: 'Formulaire introuvable' }, 404);
    const f = S.forms[b.id]; saveS(S);
    const r = execute('lier le formulaire', 'trigger', { type: 'formdest', formId: b.id, ssId: b.ssId || null, newName: b.newName || null }, null, findProj('main'));
    return json(r.out && r.out.ok ? { ok: true, ssId: r.out.ssId, title: f.title } : { error: (r.out && r.out.error) || 'Échec' }, r.out && r.out.ok ? 200 : 500);
  }
  return null;
}
function formState(f) {
  if (f.accepting === false) return { open: false, msg: 'Ce formulaire n\'accepte plus de réponses.' };
  const now = new Intl.DateTimeFormat('sv-SE', { timeZone: defaultTz(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).replace(' ', 'T');
  const fm = t => String(t).replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d).*/, '$3/$2/$1 à $4');
  if (f.openAt && now < f.openAt) return { open: false, msg: 'Ce formulaire ouvrira le ' + fm(f.openAt) + '.' };
  if (f.closeAt && now >= f.closeAt) return { open: false, msg: 'Ce formulaire a fermé le ' + fm(f.closeAt) + '.' };
  if (f.dailyFrom && f.dailyTo) { const t = now.slice(11, 16), ins = f.dailyFrom <= f.dailyTo ? (t >= f.dailyFrom && t < f.dailyTo) : (t >= f.dailyFrom || t < f.dailyTo); if (!ins) return { open: false, msg: 'Ce formulaire est ouvert chaque jour de ' + f.dailyFrom + ' à ' + f.dailyTo + '.' }; }
  return { open: true };
}
function formPublic(method, u, headers, body, id, what) {
  const f = parseS().forms[id];
  if (!f) return infoPage('Formulaire introuvable', '<p>Ce formulaire n\'existe pas dans GAS Manager.</p>');
  if (f.requireLogin && !CUR) { if (what === 'viewform') return resp(302, { Location: '/login?next=' + encodeURIComponent('/forms/d/' + id + '/viewform') }, ''); return json({ ok: false, error: 'Connexion requise' }, 401); }
  if (what === 'viewform') return resp(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, FORM_VIEW_PAGE());
  if (what === 'formdef.json') return json({ id: f.id, title: f.title, description: f.description, accepting: f.accepting, confirmation: f.confirmation, afterSubmit: f.afterSubmit || 'link', restartDelay: f.restartDelay || 3, state: formState(f), questions: f.questions });
  if (what === 'formResponse' && method === 'POST') {
    if (!formState(f).open) return json({ ok: false, error: formState(f).msg }, 403);
    if (body.length > 2e6) return json({ ok: false, error: 'Réponse trop volumineuse' }, 413);
    let b; try { b = JSON.parse(body.toString('utf8')); } catch (e) { return json({ ok: false, error: 'JSON invalide' }, 400); }
    const answers = {}, a = b.answers || {};
    f.questions.forEach(q => { const v = a[q.id]; if (v === undefined || v === null) return; if (q.type === 'SIGNATURE') { const sv = String(v); if (/^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(sv) && sv.length < 400000) answers[q.id] = sv; return; } answers[q.id] = Array.isArray(v) ? v.map(x => String(x).slice(0, 5000)) : String(v).slice(0, 20000); });
    const S9 = parseS(), tp = loadProjs().filter(p => projTriggers(S9, p).some(t => t.ev === 'FORM_SUBMIT' && (t.src === id || (f.destId && t.src === f.destId)))), first = tp[0] || findProj('main');
    const r = execute('formulaire « ' + f.title + ' »', 'trigger', { type: 'formsubmit', formId: id, answers, email: CUR ? CUR.email : '' }, null, first);
    if (r.out && r.out.ok) tp.slice(1).forEach(p => { try { execute('formulaire « ' + f.title + ' » (déclencheurs de ' + p.name + ')', 'trigger', { type: 'formtriggers', formId: id, respId: r.out.id, row: r.out.row }, null, p); } catch (e) { /* un projet en échec ne bloque pas les autres */ } });
    return json(r.out && r.out.ok ? { ok: true, confirmation: f.confirmation } : { ok: false, error: (r.out && (r.out.error || r.out.message)) || 'Échec' }, r.out && r.out.ok ? 200 : 400);
  }
  return resp(405, {}, 'Méthode non autorisée');
}
const htmlPage = h => resp(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, h);


// ───────────────────────── Pages : Mon Drive, Feuilles, Formulaires (thème clair) ─────────────────────────
const PAGE_CSS = String.raw`
[hidden]{display:none!important}
:root{--bg:#f4f6f8;--card:#fff;--line:#d5dbe3;--txt:#1f2933;--mut:#6b7785;--acc:#1a73e8;--accbg:#e8f0fe;--ok:#188038;--warn:#b06000;--err:#c5221f}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--txt);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--acc)}button,.btn,select,input,textarea{font:inherit;color:var(--txt)}
button,.btn{background:#fff;border:1px solid var(--line);border-radius:6px;padding:5px 11px;cursor:pointer;text-decoration:none;display:inline-block}
button:hover,.btn:hover{background:#eef1f5}button.primary,.btn.primary{background:var(--acc);border-color:var(--acc);color:#fff}button.primary:hover{background:#1558b8}
button:disabled{opacity:.5;cursor:default}
select,input,textarea{background:#fff;border:1px solid var(--line);border-radius:6px;padding:5px 8px}
.top{display:flex;align-items:center;gap:10px;padding:8px 14px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}
.logo{font-weight:700;color:var(--acc);font-size:15px;text-decoration:none}.sep{flex:1}.mut{color:var(--mut)}
.tag{display:inline-block;padding:0 7px;border-radius:4px;font-size:11px;font-weight:600}
#modal,.overlay{position:fixed;inset:0;background:rgba(31,41,51,.35);display:flex;align-items:center;justify-content:center;z-index:50}
.card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:18px;width:min(520px,94vw);box-shadow:0 8px 30px rgba(0,0,0,.15)}
`;

function DRIVE_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mon Drive — GAS Manager</title><style>__CSS__
body{display:flex;flex-direction:column}
#wrap{flex:1;display:flex;min-height:0}
#side{width:210px;background:var(--card);border-right:1px solid var(--line);padding:12px 8px;display:flex;flex-direction:column;gap:4px}
#side .nv{padding:8px 12px;border-radius:18px;cursor:pointer}#side .nv:hover{background:#eef1f5}#side .nv.on{background:var(--accbg);color:#0b57d0;font-weight:600}
#newb{position:relative;margin-bottom:10px}#newb>button{width:100%;padding:10px;font-weight:600;border-radius:22px;box-shadow:0 1px 3px rgba(0,0,0,.2)}
#newm{display:none;position:absolute;top:100%;left:0;right:0;background:#fff;border:1px solid var(--line);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.15);z-index:20;padding:4px 0}#newm.on{display:block}#newm div{padding:8px 14px;cursor:pointer}#newm div:hover{background:#eef1f5}
main{flex:1;overflow:auto;padding:14px 18px}
#crumbs{display:flex;gap:4px;align-items:center;font-size:18px;margin-bottom:10px;flex-wrap:wrap}#crumbs a{color:var(--txt);text-decoration:none;padding:2px 8px;border-radius:14px}#crumbs a:hover{background:#eef1f5}#crumbs a.drop,tr.drop{background:#e8f0fe!important}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:8px;overflow:hidden}
th,td{padding:8px 10px;border-bottom:1px solid #eef1f5;text-align:left;vertical-align:middle}th{background:#f1f3f6;font-size:12px;color:var(--mut)}tr[draggable]{cursor:default}tbody tr:hover{background:#f8fafc}
.mi{vertical-align:middle}.ic{font-weight:700;font-size:11px;padding:2px 6px;border-radius:4px;margin-right:6px}.ic.sheet{background:#e6f4ea;color:#188038}.ic.form{background:#f3e8fd;color:#7b1fa2}.ic.file{background:#eef1f5;color:#44505c}.ic.folder{background:#fef3e0;color:#b06000}
.id{font:11px ui-monospace,Menlo,monospace;color:var(--mut)}.nm{cursor:pointer;font-weight:600;color:var(--txt);text-decoration:none}.nm:hover{text-decoration:underline}
.hint{background:var(--accbg);border-radius:8px;padding:8px 12px;margin:0 0 10px;color:#174ea6;font-size:12px}
.acts button{padding:2px 8px;font-size:12px;margin-right:2px}
.chip{display:inline-block;padding:3px 12px;border:1px solid var(--line);border-radius:16px;margin:0 6px 10px 0;cursor:pointer;background:#fff;font-size:12px}.chip.on{background:var(--accbg);color:#0b57d0;border-color:#a8c7fa;font-weight:600}
</style></head><body>
<div class="top nav"><a class="logo" href="/drive">GAS Manager · Drive</a><input id="sq" type="search" placeholder="Rechercher un fichier, un dossier, un ID…   ( / )" autocomplete="off" style="flex:2;min-width:170px;max-width:560px;padding:8px 14px;border-radius:22px;background:#eef1f5;border-color:transparent"><span class="sep"></span><a class="btn" href="/">Accueil</a></div>
<div id="wrap"><div id="side"><div id="newb"><button class="primary" id="nb">+ Nouveau</button><div id="newm"><div data-n="folder">Dossier</div><div data-n="sheet">Feuille de calcul</div><div data-n="form" id="nForm">Formulaire</div><div data-n="csv">Importer un CSV…</div></div></div>
<div class="nv on" data-v="mine">Mon Drive</div><div class="nv" data-v="shared">Partagés avec moi</div><div class="nv" id="nvGr">Groupes</div><div class="nv" id="nvTr">Corbeille</div><div class="nv" data-v="all" id="vAll" hidden>Tous les fichiers (admin)</div><input type="file" id="csvIn" accept=".csv,.txt,text/csv" hidden></div>
<main><div class="hint" id="hint" hidden>Dans votre code Apps Script, utilisez l'<b>ID</b> du fichier : <code>SpreadsheetApp.openById('ID')</code>, <code>FormApp.openById('ID')</code>, <code>DriveApp.getFileById('ID')</code>.</div>
<div id="chips" hidden><span class="chip on" data-t="">Tout</span><span class="chip" data-t="folder">Dossiers</span><span class="chip" data-t="sheet">Feuilles</span><span class="chip" data-t="form">Formulaires</span><span class="chip" data-t="mine">Mes fichiers</span><span class="chip" data-t="shared">Partagés avec moi</span></div><div id="crumbs"></div><div id="list"></div></main></div>
<div id="modal" hidden><div class="card" id="mc"></div></div>
<script>
function $(s){return document.querySelector(s)}
function esc(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var api=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
var MI={folder:['#f9ab00','M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z'],
 folderShared:['#f9ab00','M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-5 3c1.1 0 2 .9 2 2s-.9 2-2 2-2-.9-2-2 .9-2 2-2zm4 8h-8v-1c0-1.33 2.67-2 4-2s4 .67 4 2v1z'],
 sheet:['#188038','M10 10.02h5V21h-5zM17 21h3c1.1 0 2-.9 2-2v-9h-5v11zm3-18H5c-1.1 0-2 .9-2 2v3h19V5c0-1.1-.9-2-2-2zM3 19c0 1.1.9 2 2 2h3V10H3v9z'],
 form:['#7b1fa2','M19 3h-4.18C14.4 1.84 13.3 1 12 1c-1.3 0-2.4.84-2.82 2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm2 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z'],
 file:['#5f6b7a','M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z'],
 home:['#5f6b7a','M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z']};
function ico(k,sz){var m=MI[k]||MI.file;return '<svg class="mi" width="'+(sz||24)+'" height="'+(sz||24)+'" viewBox="0 0 24 24" fill="'+m[0]+'"><path d="'+m[1]+'"/></svg>'}
setTimeout(function(){[].forEach.call(document.querySelectorAll('#newm div[data-n]'),function(d){var k=d.dataset.n==='csv'?'file':d.dataset.n;d.innerHTML=ico(k,20)+' '+d.innerHTML})},0);
var TL={sheet:'Feuille',form:'Formulaire',file:'Fichier',folder:'Dossier'},D=null,VIEW='mine',CURF=null,drag=null,SQ='',SF='';
if(typeof dlg==='undefined'){var dlg=function(html){if(!document.getElementById('cmst')){var st=document.createElement('style');st.id='cmst';st.textContent='.cm-row{display:flex;gap:6px;align-items:center}.cm-err{color:#c5221f;min-height:16px;font-size:13px}.cm-box table{width:100%;border-collapse:collapse}.cm-box td,.cm-box th{padding:6px;border-bottom:1px solid #eef0f3;text-align:left}.cm-box button.p{background:#1a73e8;color:#fff;border:0}.cm-box input{padding:7px 9px;border:1px solid #d5dbe3;border-radius:8px}';document.head.appendChild(st)}var o=document.createElement('div');o.className='cm-ov';o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:9999';o.innerHTML='<div class="cm-box" style="background:#fff;border-radius:14px;padding:22px;width:min(580px,94vw);max-height:86vh;overflow:auto;box-shadow:0 24px 70px rgba(0,0,0,.28)">'+html+'</div>';document.body.appendChild(o);o.addEventListener('mousedown',function(e){if(e.target===o)o.remove()});return o}}
function groupsDlg(){api('group_list').then(function(r){if(r.error)return;var o=dlg('<h3 style="margin:0 0 6px">Groupes de collaboration</h3><p class="mut" style="margin:0 0 10px">Un groupe (Comptabilité, HSE…) permet de partager des fichiers uniquement entre ses membres. Dans « Partager », tapez <b>groupe : Nom</b>.</p>'+(r.groups.length?'<table style="width:100%"><tbody>'+r.groups.map(function(g){return '<tr><td><b>'+esc(g.name)+'</b><br><span class="mut">Créé par '+esc(g.ownerName)+' · '+g.members.map(function(m){return esc(m.name)}).join(', ')+'</span></td><td style="white-space:nowrap;text-align:right">'+(g.canManage?'<button data-ge="'+esc(g.id)+'">Membres</button> <button data-gd="'+esc(g.id)+'">Supprimer</button>':'')+'</td></tr>'}).join('')+'</tbody></table>':'<p>Aucun groupe pour l\'instant.</p>')+'<div class="cm-row" style="margin-top:12px"><input id="gN" placeholder="Nom du nouveau groupe" style="flex:1"><button class="p" id="gNew">Créer</button></div><div class="cm-err" id="gEr"></div><div style="text-align:right;margin-top:8px"><button id="gX">Fermer</button></div>');
 o.querySelector('#gX').onclick=function(){o.remove()};
 o.querySelector('#gNew').onclick=function(){var n=o.querySelector('#gN').value.trim();if(!n)return;api('group_save',{name:n,members:[]}).then(function(x){if(x.error){o.querySelector('#gEr').textContent=x.error;return}o.remove();groupsDlg()})};
 o.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;var g=r.groups.filter(function(x){return x.id===(b.dataset.ge||b.dataset.gd)})[0];if(!g)return;
  if(b.dataset.gd){if(!confirm('Supprimer le groupe « '+g.name+' » ? Les partages avec ce groupe seront retirés.'))return;api('group_delete',{id:g.id}).then(function(){o.remove();groupsDlg()})}
  else{var sel={};g.members.forEach(function(m){sel[m.id]=1});var o2=dlg('<h3 style="margin:0 0 8px">Membres de « '+esc(g.name)+' »</h3><input id="gq" placeholder="Rechercher une personne…" style="width:100%;margin-bottom:8px"><div id="gl" style="max-height:300px;overflow:auto"></div><div style="text-align:right;margin-top:10px"><button id="gC">Annuler</button> <button class="p" id="gS">Enregistrer</button></div>');
   var draw=function(){var q=o2.querySelector('#gq').value.toLowerCase();o2.querySelector('#gl').innerHTML=r.users.filter(function(u){return !q||(u.name+' '+u.username).toLowerCase().indexOf(q)>=0}).map(function(u){return '<label class="cm-row" style="margin:2px 0"><input type="checkbox" data-u="'+esc(u.id)+'"'+(sel[u.id]?' checked':'')+(u.id===g.owner?' disabled':'')+'> '+esc(u.name)+' <span class="mut">'+esc(u.username)+'</span></label>'}).join('')};draw();
   o2.querySelector('#gq').oninput=draw;o2.querySelector('#gl').onchange=function(e){var c=e.target;if(c.dataset.u){if(c.checked)sel[c.dataset.u]=1;else delete sel[c.dataset.u]}};
   o2.querySelector('#gC').onclick=function(){o2.remove()};o2.querySelector('#gS').onclick=function(){api('group_save',{id:g.id,name:g.name,members:Object.keys(sel)}).then(function(x){o2.remove();o.remove();groupsDlg()})}}})})}
function trashDlg(){api('trash_list').then(function(r){if(r.error)return;var o=dlg('<h3 style="margin:0 0 6px">Corbeille</h3><p class="mut" style="margin:0 0 10px">Les éléments supprimés sont conservés '+r.days+' jours, puis effacés définitivement.</p>'+(r.items.length?'<table><thead><tr><th>Nom</th><th>Supprimé</th><th>Reste</th><th></th></tr></thead><tbody>'+r.items.map(function(t){return '<tr><td>'+esc(t.name)+' <span class="mut">'+(t.type==='folder'?'dossier · '+t.n+' élément(s)':t.type==='sheet'?'feuille':'formulaire')+'</span><br><span class="mut">'+esc(t.owner)+'</span></td><td class="mut">'+new Date(t.ts).toLocaleString('fr-FR')+'</td><td>'+t.left+' j</td><td style="white-space:nowrap"><button data-r="'+esc(t.id)+'">Restaurer</button> <button data-p="'+esc(t.id)+'">Supprimer</button></td></tr>'}).join('')+'</tbody></table>':'<p>La corbeille est vide.</p>')+'<div style="text-align:right;margin-top:12px"><button id="trX">Fermer</button></div>');o.querySelector('#trX').onclick=function(){o.remove()};o.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;if(b.dataset.r)api('trash_restore',{id:b.dataset.r}).then(function(x){o.remove();if(x.error)alert(x.error);else{load();trashDlg()}});else if(b.dataset.p)api('trash_purge',{id:b.dataset.p}).then(function(x){if(x.cancelled)return;o.remove();if(x.error)alert(x.error);else trashDlg()})})})}
function nrm(s){return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'')}
function pathOf(i){var p=[],x=i.parent?byId(i.parent):null,g=0;while(x&&g++<30){p.unshift(x.name);x=x.parent?byId(x.parent):null}return (i.ownerId===D.me?'Mon Drive':(i.owner||'Partagé'))+(p.length?' › '+p.join(' › '):'')}
function searchRows(){var q=nrm(SQ);return D.items.filter(function(i){if(SF==='folder'||SF==='sheet'||SF==='form'){if(i.type!==SF)return false}else if(SF==='mine'){if(i.ownerId!==D.me)return false}else if(SF==='shared'){if(i.ownerId===D.me)return false}
  return nrm(i.name).indexOf(q)>=0||String(i.id).toLowerCase().indexOf(q)>=0||nrm(i.owner).indexOf(q)>=0}).sort(function(a,b){return (a.type==='folder'?0:1)-(b.type==='folder'?0:1)||String(a.name).localeCompare(b.name)})}
function clearSearch(){SQ='';$('#sq').value='';$('#chips').hidden=true;SF='';document.querySelectorAll('.chip').forEach(function(c){c.classList.toggle('on',!c.dataset.t)})}
function byId(id){return D.items.filter(function(i){return i.id===id})[0]}
function inView(i){
  if(CURF)return i.parent===CURF;
  if(VIEW==='all')return !i.parent||!byId(i.parent);
  if(VIEW==='mine')return i.ownerId===D.me&&(!i.parent||!byId(i.parent)||byId(i.parent).ownerId===D.me)&&(!i.parent||byId(i.parent));
  return i.type!=='file'&&i.ownerId!==D.me&&(!i.parent||!byId(i.parent))}
function mineRoot(i){return i.ownerId===D.me&&!i.parent}
function rows(){if(SQ)return searchRows();return D.items.filter(function(i){if(CURF)return i.parent===CURF;if(VIEW==='mine')return mineRoot(i)||(i.ownerId===D.me&&i.parent&&!byId(i.parent));if(VIEW==='all')return !i.parent||!byId(i.parent);return i.ownerId!==D.me&&i.type!=='file'&&(!i.parent||!byId(i.parent))}).sort(function(a,b){return (a.type==='folder'?0:1)-(b.type==='folder'?0:1)||String(a.name).localeCompare(b.name)})}
function crumbs(){if(SQ){$('#crumbs').innerHTML='Résultats pour « '+esc(SQ)+' » <a href="#" id="sqx" style="font-size:13px">effacer</a>';return}var h='',p=[],f=CURF,g=0;while(f&&g++<40){var x=byId(f);if(!x)break;p.unshift(x);f=x.parent}
  h='<a href="#" data-f="" data-drop="">'+(CURF?'':ico('home',22)+' ')+(VIEW==='shared'?'Partagés avec moi':VIEW==='all'?'Tous les fichiers':'Mon Drive')+'</a>';p.forEach(function(x){h+=' › <a href="#" data-f="'+esc(x.id)+'" data-drop="'+esc(x.id)+'">'+esc(x.name)+'</a>'});$('#crumbs').innerHTML=h}
function render(){if(!D)return;crumbs();var L=rows();
  if(!L.length){$('#list').innerHTML='<p class="mut">'+(SQ?'Aucun résultat pour « '+esc(SQ)+' ».':CURF?'Ce dossier est vide.':VIEW==='shared'?'Rien n\'a été partagé avec vous.':'Aucun fichier. Utilisez « + Nouveau » pour créer un dossier, une feuille de calcul ou un formulaire.')+'</p>';return}
  $('#list').innerHTML='<table><thead><tr><th>Nom</th><th>Propriétaire</th><th>Modifié</th><th>Contenu</th><th></th></tr></thead><tbody>'+L.map(function(i){
    var url=i.type==='sheet'?'/spreadsheets/d/'+i.id+'/edit':i.type==='form'?'/forms/d/'+i.id+'/edit':null,own=i.ownerId===D.me||D.isAdmin;
    var nm=i.type==='folder'?'<a class="nm" href="#" data-f="'+esc(i.id)+'">'+esc(i.name)+'</a>':url?'<a class="nm" href="'+url+'" data-open="'+esc(i.name)+'">'+esc(i.name)+'</a>':'<b>'+esc(i.name)+'</b>';
    var fl=(i.lock?' <span title="Protégé par un code">🔒</span>':'')+(i.link?' <span title="Accessible par lien aux utilisateurs connectés">🔗</span>':'')+(i.shared?' <span class="mut" title="Partagé avec '+i.shared+' personne(s)">👥'+i.shared+'</span>':'')+(SQ?'<div class="mut" style="font-size:11px;margin-left:32px">'+esc(pathOf(i))+'</div>':'');
    return '<tr draggable="'+(i.type!=='file'?'true':'false')+'" data-id="'+esc(i.id)+'" data-t="'+i.type+'"><td style="white-space:nowrap"><span title="'+TL[i.type]+'" style="vertical-align:middle;margin-right:8px;display:inline-block;height:24px">'+ico(i.type==='folder'&&i.shared?'folderShared':i.type)+'</span>'+nm+fl+'</td><td class="mut">'+esc(i.owner||'')+(i.role&&i.role!=='owner'?' <span class="tag" style="background:#eef1f5">'+(i.role==='editor'?'éditeur':'lecteur')+'</span>':'')+'</td><td class="mut">'+(i.updated?new Date(i.updated).toLocaleString('fr-FR'):'')+'</td><td class="mut">'+esc(i.info||'')+'</td>'+
    '<td class="acts" style="white-space:nowrap">'+(i.type!=='file'?'<button data-sh="'+esc(i.id)+'">Partager</button>':'')+(i.type!=='file'&&(i.role==='editor'||i.role==='owner')?'<button data-mv="'+esc(i.id)+'">Déplacer</button>':'')+(i.type==='sheet'||i.type==='form'?'<button data-dup="'+esc(i.id)+'">Dupliquer</button>':'')+(own&&i.type!=='file'?'<button data-ren="'+esc(i.id)+'" data-n="'+esc(i.name)+'">Renommer</button><button data-del="'+esc(i.id)+'" data-n="'+esc(i.name)+'" data-t="'+i.type+'">Supprimer</button>':'')+(D.isAdmin&&i.type!=='folder'?'<button data-copy="'+esc(i.id)+'" title="Copier l\'ID pour le code">ID</button>':'')+'</td></tr>'}).join('')+'</tbody></table>'}
function load(){return api('drive_list').then(function(r){if(r.error)return;D=r;$('#vAll').hidden=!r.isAdmin;$('#nForm').style.display=r.driveOnly?'none':'';$('#hint').hidden=!r.isAdmin;if(CURF&&!byId(CURF))CURF=null;render()})}
function modalOpen(){return !$('#modal').hidden||document.querySelector('.cm-ov')}
document.addEventListener('click',function(e){
  if(!e.target.closest('#newb'))$('#newm').classList.remove('on');
  var ch=e.target.closest('.chip');if(ch){SF=ch.dataset.t;document.querySelectorAll('.chip').forEach(function(c){c.classList.toggle('on',c===ch)});render();return}
  if(e.target.id==='sqx'){e.preventDefault();clearSearch();render();return}
  var nv=e.target.closest('.nv');if(nv&&nv.id==='nvTr'){trashDlg();return}if(nv&&nv.id==='nvGr'){groupsDlg();return}if(nv){clearSearch();document.querySelectorAll('.nv').forEach(function(x){x.classList.toggle('on',x===nv)});VIEW=nv.dataset.v;CURF=null;render();return}
  var fa=e.target.closest('a[data-f]');if(fa){e.preventDefault();clearSearch();CURF=fa.dataset.f||null;render();return}
  var an=e.target.closest('a[data-open]');if(an){e.preventDefault();openDoc(an.getAttribute('href'),an.dataset.open);return}
  var nb=e.target.closest('#nb');if(nb){$('#newm').classList.toggle('on');return}
  var nn=e.target.closest('#newm [data-n]');if(nn){$('#newm').classList.remove('on');newItem(nn.dataset.n);return}
  var b=e.target.closest('button');if(!b)return;
  if(b.dataset.copy){var t=document.createElement('textarea');t.value=b.dataset.copy;document.body.appendChild(t);t.select();try{document.execCommand('copy');b.textContent='Copié'}catch(x){}t.remove();setTimeout(function(){b.textContent='ID'},1200)}
  else if(b.dataset.sh)shareDlg(b.dataset.sh);
  else if(b.dataset.mv)moveDlg(b.dataset.mv);
  else if(b.dataset.dup)api('drive_duplicate',{id:b.dataset.dup}).then(function(r){if(r.error)alert(r.error);load()});
  else if(b.dataset.ren){var n=prompt('Nouveau nom :',b.dataset.n);if(n)api('drive_rename',{id:b.dataset.ren,name:n}).then(function(r){if(r.error)alert(r.error);load()})}
  else if(b.dataset.del){if(confirm('Supprimer « '+b.dataset.n+' » '+(b.dataset.t==='folder'?'avec tout son contenu ? ':'? ')+'Cette action est définitive.'))api('drive_delete',{id:b.dataset.del}).then(function(r){if(r.error)alert(r.error);load()})}
});
function newItem(k){
  if(k==='csv'){$('#csvIn').click();return}
  var d={folder:'Dossier sans titre',sheet:'Feuille de calcul sans titre',form:'Formulaire sans titre'}[k],n=prompt('Nom :',d);if(n===null)return;
  if(k==='folder')api('folder_create',{name:n,parent:CURF}).then(function(r){if(r.error)alert(r.error);load()});
  else api('drive_create',{type:k,name:n,parent:CURF}).then(function(r){if(r.error){alert(r.error);return}openDoc(r.url,n);load()})}
$('#csvIn').onchange=function(){var f=this.files[0];if(!f)return;var fr=new FileReader();fr.onload=function(){api('drive_importcsv',{name:f.name,csv:String(fr.result),parent:CURF}).then(function(r){if(r.error){alert(r.error);return}openDoc('/spreadsheets/d/'+r.id+'/edit',f.name);load()})};fr.readAsText(f);this.value=''};
function moveDlg(id){var it=byId(id);var opts='<option value="">Mon Drive (racine)</option>'+D.items.filter(function(f){return f.type==='folder'&&f.id!==id&&(f.role==='editor'||f.role==='owner')}).map(function(f){var p=[],x=f,g=0;while(x&&g++<20){p.unshift(x.name);x=x.parent?byId(x.parent):null}return '<option value="'+esc(f.id)+'">'+esc(p.join(' / '))+'</option>'}).join('');
  var o=cmDlg('<h3>Déplacer « '+esc(it.name)+' »</h3><div class="cm-row"><select id="mvT" style="flex:1">'+opts+'</select></div><div class="cm-err" id="mvE"></div><div class="cm-row" style="justify-content:flex-end"><button id="mvX">Annuler</button><button class="p" id="mvG">Déplacer ici</button></div>');
  o.querySelector('#mvX').onclick=function(){o.remove()};o.querySelector('#mvG').onclick=function(){api('drive_move',{id:id,parent:o.querySelector('#mvT').value||null}).then(function(r){if(r.error)o.querySelector('#mvE').textContent=r.error;else{o.remove();load()}})}}
document.addEventListener('dragstart',function(e){var tr=e.target.closest&&e.target.closest('tr[data-id]');if(!tr)return;drag=tr.dataset.id;e.dataTransfer.setData('text/plain',drag);e.dataTransfer.effectAllowed='move'});
document.addEventListener('dragover',function(e){var t=e.target.closest&&e.target.closest('tr[data-t="folder"],a[data-drop]');if(drag&&t){e.preventDefault();t.classList.add('drop')}});
document.addEventListener('dragleave',function(e){var t=e.target.closest&&e.target.closest('tr.drop,a.drop');if(t)t.classList.remove('drop')});
document.addEventListener('drop',function(e){var t=e.target.closest&&e.target.closest('tr[data-t="folder"],a[data-drop]');if(!drag||!t)return;e.preventDefault();t.classList.remove('drop');var to=t.tagName==='TR'?t.dataset.id:(t.dataset.drop||null);var id=drag;drag=null;if(to===id)return;api('drive_move',{id:id,parent:to}).then(function(r){if(r.error)alert(r.error);load()})});
$('#sq').addEventListener('input',function(){SQ=this.value.trim();$('#chips').hidden=!SQ;render()});
$('#sq').addEventListener('keydown',function(e){if(e.key==='Escape'){clearSearch();render();this.blur()}});
document.addEventListener('keydown',function(e){if(e.key==='/'&&!/INPUT|TEXTAREA|SELECT/.test(e.target.tagName||'')&&!modalOpen()){e.preventDefault();$('#sq').focus()}});
load();setInterval(function(){if(!document.hidden&&!modalOpen()&&!drag)load()},5000);
</script></body></html>`.replace('__CSS__', () => PAGE_CSS).replace('</body>', () => COMMON_JS + '</body>');
}

function MAIL_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Messagerie — GAS Manager</title><style>__CSS__
body{display:flex;flex-direction:column}
#wrap{flex:1;display:flex;min-height:0}
#side{width:200px;background:var(--card);border-right:1px solid var(--line);padding:12px 8px;display:flex;flex-direction:column;gap:4px}
#side .nv{padding:8px 12px;border-radius:18px;cursor:pointer;display:flex;justify-content:space-between}#side .nv:hover{background:#eef1f5}#side .nv.on{background:var(--accbg);color:#0b57d0;font-weight:600}
#side .bd{background:var(--acc);color:#fff;border-radius:10px;padding:0 7px;font-size:12px}
#lst{width:360px;border-right:1px solid var(--line);overflow:auto;background:#fff}
.m{padding:9px 12px;border-bottom:1px solid #eef1f5;cursor:pointer}.m:hover{background:#f6f8fb}.m.on{background:var(--accbg)}.m.u .s{font-weight:700}.m .f{display:flex;justify-content:space-between;color:var(--mut);font-size:12px}.m .p{color:var(--mut);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#rd{flex:1;overflow:auto;padding:16px 22px;background:#fff}#rd h2{margin:0 0 6px}
.at{display:inline-block;border:1px solid var(--line);border-radius:6px;padding:6px 10px;margin:4px 6px 0 0;background:#f8fafc;cursor:pointer}.at:hover{background:#eef1f5}
.hd{color:var(--mut);margin-bottom:12px}
</style></head><body>
<div class="top nav"><a class="logo" href="/mail">GAS Manager · Messagerie</a><span class="sep"></span><a class="btn" href="/drive">Drive</a></div>
<div id="wrap"><div id="side"><button class="primary" id="cmp" style="border-radius:22px;padding:10px;font-weight:600;margin-bottom:10px">✉ Nouveau message</button><div class="nv on" data-b="in">Réception <span class="bd" id="cnt" hidden></span></div><div class="nv" data-b="sent">Envoyés</div><button id="emp" style="margin-top:14px">🗑 Vider la boîte</button><button id="syn" hidden style="margin-top:14px">⟳ Relever le courrier externe</button><button id="smsb" hidden style="margin-top:6px">💬 Envoyer un SMS</button><div class="mut" id="xi" style="font-size:12px;margin-top:8px"></div></div>
<div id="lst"></div><div id="rd"><p class="mut">Sélectionnez un message.</p></div></div>
<script>
function $(s){return document.querySelector(s)}
function esc(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var api=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
var BOX='in',CURM=null,USERS=[];
function fd(t){var d=new Date(t),n=new Date();return d.toDateString()===n.toDateString()?d.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}):d.toLocaleDateString('fr-FR')}
function loadList(){return api('mail_list?box='+BOX).then(function(r){if(r.error)return;var c=$('#cnt');c.hidden=!r.unread;c.textContent=r.unread;
  $('#lst').innerHTML=r.items.length?r.items.map(function(m){return '<div class="m'+(m.unread?' u':'')+(m.id===CURM?' on':'')+'" data-id="'+esc(m.id)+'"><div class="f"><span>'+esc(BOX==='sent'?'À : '+m.to:m.fromName)+'</span><span>'+fd(m.ts)+(m.nfiles?' 📎':'')+'</span></div><div class="s">'+esc(m.subject)+'</div><div class="p">'+esc(m.snippet)+'</div></div>'}).join(''):'<p class="mut" style="padding:14px">Aucun message.</p>'})}
function openM(id){CURM=id;api('mail_get?id='+encodeURIComponent(id)).then(function(m){if(m.error){$('#rd').innerHTML='<p>'+esc(m.error)+'</p>';return}
  var h='<h2>'+esc(m.subject)+'</h2><div class="hd">De <b>'+esc(m.fromName)+'</b> · à '+esc(m.to.join(', '))+(m.cc.length?' · cc '+esc(m.cc.join(', ')):'')+' · '+new Date(m.ts).toLocaleString('fr-FR')+'</div>';
  h+=m.html?'<iframe sandbox="" style="width:100%;height:50vh;border:1px solid var(--line);border-radius:6px" id="hf"></iframe>':'<div style="white-space:pre-wrap">'+esc(m.body)+'</div>';
  if(m.files.length)h+='<div style="margin-top:14px"><b>Pièces jointes</b><br>'+m.files.map(function(f){return f.gone?'<span class="at" style="opacity:.5">'+esc(f.name)+' (supprimé)</span>':f.noAccess?'<span class="at" style="opacity:.6" title="Demandez l\'accès à l\'expéditeur">🔒 '+esc(f.name)+' (accès non accordé)</span>':'<span class="at" data-open="'+(f.type==='sheet'?'/spreadsheets/d/':'/forms/d/')+esc(f.id)+'/edit" data-t="'+esc(f.name)+'">'+(f.type==='sheet'?'📗 ':'📋 ')+esc(f.name)+'</span>'}).join('')+'</div>';
  h+='<div style="margin-top:16px">'+(m.from!=='script'&&BOX==='in'&&(m.from!=='ext'||m.extFrom)?'<button id="rp">Répondre</button> ':'')+'<button id="dl">Supprimer</button></div>';$('#rd').innerHTML=h;if(m.html)$('#hf').srcdoc=m.html;
  var rp=$('#rp');if(rp)rp.onclick=function(){var u=USERS.filter(function(x){return x.id===m.from})[0];compose(m.extFrom||(u?u.email:''), (/^Re:/i.test(m.subject)?'':'Re : ')+m.subject)};
  $('#dl').onclick=function(){api('mail_del',{id:m.id,box:BOX}).then(function(){CURM=null;$('#rd').innerHTML='<p class="mut">Message supprimé.</p>';loadList()})};loadList()})}
function compose(to,subj){var o=cmDlg('<h3>Nouveau message</h3><div class="cm-row">À <input id="cT" list="cL" style="flex:1" placeholder="e-mail intranet ou adresse externe (séparés par une virgule)" value="'+esc(to||'')+'"><datalist id="cL">'+USERS.map(function(u){return '<option value="'+esc(u.email)+'">'+esc(u.name)+'</option>'}).join('')+'</datalist></div><div class="cm-row">Cc <input id="cC" style="flex:1"></div><div class="cm-row">Objet <input id="cS" style="flex:1" value="'+esc(subj||'')+'"></div><div class="cm-row">Poste <input id="cP" style="flex:1" placeholder="facultatif — ajouté sous votre nom dans les e-mails externes" value="'+esc((window.ME||{}).post||'')+'"></div><textarea id="cB" rows="8" style="width:100%;border:1px solid #d5dbe3;border-radius:6px;padding:8px;font:inherit"></textarea><div class="cm-row">Joindre un fichier du Drive <select id="cF"><option value="">—</option></select> <select id="cSh"><option value="">sans partager</option><option value="viewer">partager en lecture</option><option value="editor">partager en modification</option></select></div><div class="cm-err" id="cE"></div><div class="cm-row" style="justify-content:flex-end"><button id="cX">Annuler</button><button class="p" id="cG">Envoyer</button></div>');
  api('drive_list').then(function(d){o.querySelector('#cF').innerHTML+=(d.items||[]).filter(function(i){return i.type==='sheet'||i.type==='form'}).map(function(i){return '<option value="'+esc(i.id)+'">'+esc(i.name)+'</option>'}).join('')});
  o.querySelector('#cX').onclick=function(){o.remove()};o.querySelector('#cG').onclick=function(){var f=o.querySelector('#cF').value;api('mail_send',{to:o.querySelector('#cT').value,cc:o.querySelector('#cC').value,subject:o.querySelector('#cS').value,body:o.querySelector('#cB').value,files:f?[f]:[],share:o.querySelector('#cSh').value,post:o.querySelector('#cP').value}).then(function(r){if(r.error)o.querySelector('#cE').textContent=r.error;else{o.remove();BOX='sent';document.querySelectorAll('.nv').forEach(function(x){x.classList.toggle('on',x.dataset.b==='sent')});loadList()}})}}
document.addEventListener('click',function(e){var nv=e.target.closest('.nv');if(nv){BOX=nv.dataset.b;CURM=null;document.querySelectorAll('.nv').forEach(function(x){x.classList.toggle('on',x===nv)});$('#rd').innerHTML='<p class="mut">Sélectionnez un message.</p>';loadList();return}
  var m=e.target.closest('.m');if(m){openM(m.dataset.id);return}var a=e.target.closest('.at[data-open]');if(a){openDoc(a.dataset.open,a.dataset.t)}});
$('#cmp').onclick=function(){compose('','')};
function xinfo(){api('ext_info').then(function(r){if(r.error)return;$('#syn').hidden=!r.inbound;$('#smsb').hidden=!r.sms;$('#xi').textContent=r.inbound?(r.err?'Courrier externe : '+r.err:r.last?'Relevé à '+new Date(r.last).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}):''):''})}
$('#syn').onclick=function(){api('ext_sync',{}).then(function(){$('#xi').textContent='Relève en cours…';setTimeout(function(){xinfo();loadList()},3000)})};
$('#smsb').onclick=function(){var o=cmDlg('<h3>Envoyer un SMS</h3><div class="cm-row">Numéro <input id="sN" style="flex:1" placeholder="+242060000000"></div><div class="cm-row"><textarea id="sM" rows="4" style="flex:1" maxlength="600" placeholder="Message"></textarea></div><div class="cm-err" id="sE"></div><div class="cm-row" style="justify-content:flex-end"><button id="sX">Annuler</button><button class="p" id="sG">Envoyer</button></div>');
 o.querySelector('#sX').onclick=function(){o.remove()};o.querySelector('#sG').onclick=function(){api('sms_send',{to:o.querySelector('#sN').value,message:o.querySelector('#sM').value}).then(function(r){if(r.error)o.querySelector('#sE').textContent=r.error;else o.remove()})}};
xinfo();setInterval(xinfo,30000);
$('#emp').onclick=function(){if(!confirm('Supprimer TOUS les messages de cette boîte ?'))return;api('mail_empty',{box:BOX}).then(function(r){if(r.cancelled)return;if(r.error)alert(r.error);else{CURM=null;$('#rd').innerHTML='<p class="mut">Boîte vidée.</p>';loadList()}})};
api('mail_users').then(function(r){USERS=r.users||[]});loadList();setInterval(function(){if(!document.hidden&&!document.querySelector('.cm-ov'))loadList()},8000);
</script></body></html>`.replace('__CSS__', () => PAGE_CSS).replace('</body>', () => COMMON_JS + '</body>');
}

function SHEET_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Feuille de calcul — GAS Manager</title><style>__CSS__
body{display:flex;flex-direction:column;overflow:hidden}
#tb{display:flex;gap:4px;align-items:center;padding:5px 10px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}
#tb button{padding:3px 8px;font-size:12px}
#title{font-size:16px;border:1px solid transparent;background:transparent;padding:3px 6px;min-width:200px}#title:hover,#title:focus{border-color:var(--line);background:#fff}
#g td[data-dv]::after{content:'▾';float:right;color:#5f6b7a;font-size:10px;margin-left:4px}
#g td.sel,#g td.act{box-shadow:inset 0 0 0 1000px rgba(26,115,232,.12)}
#tb2{display:flex;gap:4px;align-items:center;padding:3px 10px;background:#fff;border-bottom:1px solid var(--line);flex-wrap:wrap}#tb2 button,#tb2 select{padding:2px 8px;font-size:12px}#tb2 .clr{cursor:pointer;border:1px solid var(--line);border-radius:6px;padding:0 6px;font-weight:700;display:inline-flex;align-items:center;gap:3px}#tb2 .clr input{width:20px;height:20px;padding:0;border:0;background:none}
#fxbar{display:flex;gap:6px;align-items:center;padding:4px 10px;background:var(--card);border-bottom:1px solid var(--line)}
#nm{width:90px;text-align:center;font-weight:600}#fx{flex:1;font-family:ui-monospace,Menlo,monospace}
#banner{display:none;background:#fef3e0;color:#7a4a00;padding:6px 12px;border-bottom:1px solid #f0d9a8}
#area{flex:1;display:flex;min-height:0}
#gridwrap{flex:1;overflow:auto;background:#fff;outline:none;position:relative}
table#g{border-collapse:separate;border-spacing:0;table-layout:fixed;user-select:none}
#g th,#g td{border-right:1px solid #e3e7ec;border-bottom:1px solid #e3e7ec;height:24px;padding:0 5px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#g td{position:relative}#g td.num{text-align:right}#g td.bool{text-align:center}#g td.err{color:var(--err)}
#g thead th{position:sticky;top:0;background:#f1f3f6;z-index:2;text-align:center;font-weight:500;color:#44505c}
#g th.corner{position:sticky;left:0;z-index:3;min-width:44px;width:44px}
#g th.rh{position:sticky;left:0;background:#f1f3f6;text-align:center;color:#44505c;font-weight:500;z-index:1;min-width:44px;width:44px}
#g td.fzr,#g td.fzc{background-color:#fff}#g td.prot{background-image:repeating-linear-gradient(45deg,#eef1f5 0,#eef1f5 3px,#fff 3px,#fff 7px)}
#g .fzrl{border-bottom:2px solid #8a94a0!important}#g .fzcl{border-right:2px solid #8a94a0!important}
#mbar{display:flex;align-items:center;padding:0 8px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}#mbar #menus{display:flex;flex-wrap:wrap}
#mbar .menu>button{border:0;background:transparent;padding:4px 9px;font-size:13px;border-radius:4px}#mbar .menu>button:hover,#mbar .menu.open>button{background:#e8eaed}
.dd div.dis{color:#9aa5b1;cursor:default}.dd div.dis:hover{background:transparent}
#g td.sel{background:#e8f0fe}#g td.act{background:#fff;outline:2px solid var(--acc);outline-offset:-2px;z-index:1}
#g th.sel{background:#d3e3fd;color:#0b57d0}
#g td input.ed{position:absolute;inset:0;width:100%;height:100%;border:2px solid var(--acc);border-radius:0;padding:0 4px;background:#fff;font:13px system-ui;z-index:5}
#sheets{display:flex;gap:2px;align-items:center;padding:4px 10px;background:var(--bg);border-top:1px solid var(--line);overflow:auto}
.tab{padding:5px 14px;border-radius:6px 6px 0 0;cursor:pointer;border:1px solid transparent;white-space:nowrap}.tab:hover{background:#e6e9ee}
.tab.on{background:#fff;border-color:var(--line);border-bottom-color:#fff;color:#0b57d0;font-weight:600}
.menu{position:relative;display:inline-block}.menu .dd{display:none;position:absolute;top:100%;left:0;background:#fff;border:1px solid var(--line);border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.15);min-width:200px;z-index:30;padding:4px 0}
.menu.open .dd{display:block}.dd div{padding:6px 14px;cursor:pointer;white-space:nowrap}.dd div:hover{background:#eef1f5}.dd hr{border:0;border-top:1px solid var(--line);margin:4px 0}
[hidden]{display:none!important}.fh::after{content:'';position:absolute;right:0;bottom:0;width:7px;height:7px;background:var(--acc);border:1px solid #fff;cursor:crosshair;z-index:6}.rz{position:absolute;right:0;top:0;bottom:0;width:6px;cursor:col-resize}.rz:hover{background:var(--acc)}
#ctx{position:fixed;display:none;background:#fff;border:1px solid var(--line);border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.2);z-index:90;padding:4px 0}#ctx div{padding:6px 18px;cursor:pointer;white-space:nowrap}#ctx div:hover{background:#eef1f5}body.ro #tb button{opacity:.45;pointer-events:none}
#side{width:340px;border-left:1px solid var(--line);background:#fff;display:none;flex-direction:column}#side iframe{flex:1;border:0}
#toast{position:fixed;bottom:56px;left:50%;transform:translateX(-50%);background:#323232;color:#fff;padding:8px 16px;border-radius:6px;display:none;z-index:80}
.dlg iframe{width:100%;height:60vh;border:1px solid var(--line);border-radius:6px}
</style></head><body>
<div class="top" style="padding:4px 12px"><a class="logo" href="/drive">GAS Manager</a><input id="title" title="Renommer"><span class="mut" id="tzs"></span><span class="sep"></span><span id="who"></span><button id="bShare">Partager</button><a class="btn" href="/drive">Mon Drive</a><a class="btn" href="/">Éditeur de code</a></div>
<div id="mbar"><span id="menus"></span></div>
<div id="banner"></div>
<div id="tb">
  <button id="bUn" title="Ctrl+Z">↶ Annuler</button><button id="bRe" title="Ctrl+Y">↷ Rétablir</button><span class="mut">|</span>
  <button id="bFd" title="Ctrl+D">Recopier vers le bas</button><button id="bFr" title="Ctrl+R">Recopier à droite</button><span class="mut">|</span>
  <button id="bIr1">+ Ligne au-dessus</button><button id="bIr2">+ Ligne en dessous</button><button id="bDr">Suppr. ligne(s)</button><span class="mut">|</span>
  <button id="bIc1">+ Colonne gauche</button><button id="bIc2">+ Colonne droite</button><button id="bDc">Suppr. colonne(s)</button><span class="mut">|</span>
  <button id="bSa">Trier A→Z</button><button id="bSz">Trier Z→A</button><span class="mut">|</span><button id="bMore">+ 100 lignes</button><a class="btn" id="bCsv" style="font-size:12px;padding:3px 8px">Exporter CSV</a>
</div>
<div id="tb2">
  <button id="tfB" title="Gras (Ctrl+B)"><b>G</b></button><button id="tfI" title="Italique (Ctrl+I)"><i>I</i></button><button id="tfU" title="Souligné (Ctrl+U)"><u>S</u></button><button id="tfS" title="Barré"><s>B</s></button><span class="mut">|</span>
  <label title="Couleur du texte" class="clr">A <input type="color" id="tfFc" value="#000000"></label><label title="Couleur de remplissage" class="clr">▧ <input type="color" id="tfBg" value="#ffffff"></label><span class="mut">|</span>
  <button id="tfL" title="Aligner à gauche">⇤</button><button id="tfC" title="Centrer">↔</button><button id="tfR" title="Aligner à droite">⇥</button><button id="tfW" title="Renvoyer à la ligne">↩ Renvoi</button><span class="mut">|</span>
  <select id="tfNf" title="Format de nombre"><option value="">Format : automatique</option><option value="#,##0.00">Nombre 1 234,56</option><option value="0">Entier</option><option value="0.00%">Pourcentage</option><option value="#,##0 &quot;FCFA&quot;">Monnaie FCFA</option><option value="#,##0.00 &quot;€&quot;">Euro</option><option value="dd/mm/yyyy">Date</option><option value="dd/mm/yyyy hh:mm:ss">Date et heure</option><option value="hh:mm:ss">Heure</option><option value="@">Texte brut</option></select>
  <button id="tfD0" title="Moins de décimales">.0←</button><button id="tfD1" title="Plus de décimales">.00→</button>
  <select id="tfFs" title="Taille"><option value="">10</option><option>8</option><option>9</option><option>11</option><option>12</option><option>14</option><option>18</option><option>24</option></select>
  <button id="tfX" title="Effacer la mise en forme">Effacer le format</button>
</div>
<div id="fxbar"><input id="nm" readonly><button id="fxb" title="Insérer une fonction" style="font-style:italic;font-weight:700;padding:2px 10px">fx</button><input id="fx" placeholder="Saisissez une valeur ou une formule (=SOMME…)"></div>
<div id="area"><div id="gridwrap" tabindex="0"></div><div id="side"><div class="top" style="padding:4px 10px"><b id="sidet"></b><span class="sep"></span><button id="sideX">×</button></div><iframe id="sidef" sandbox="allow-scripts allow-same-origin allow-forms allow-modals"></iframe></div></div>
<div id="sheets"></div><div id="toast"></div><div id="ctx"></div><div id="modal" hidden><div class="card" id="mc"></div></div>
<script>
function $(s){return document.querySelector(s)}
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var api=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
var SS=location.pathname.split('/')[3],V=null,sel={r:1,c:1,r2:1,c2:1},editing=null,clip=null,painted=null,drag=false,uiQ=[],extra=0,fill=null,rz=null,PR=[],marked=[];
function toast(m){var t=$('#toast');t.textContent=m;t.style.display='block';setTimeout(function(){t.style.display='none'},2500)}
function colName(n){var s='';while(n>0){var m=(n-1)%26;s=String.fromCharCode(65+m)+s;n=Math.floor((n-1)/26)}return s}
function box(){return{r1:Math.min(sel.r,sel.r2),r2:Math.max(sel.r,sel.r2),c1:Math.min(sel.c,sel.c2),c2:Math.max(sel.c,sel.c2)}}
function cell(r,c){var g=$('#g');return g&&g.rows[r]?g.rows[r].cells[c]:null}
function load(idx){return api('sheet_get?ss='+SS+(idx!==undefined?'&sheet='+idx:'')+'&rows='+extra).then(function(v){if(v&&(v.locked==='open'||v.locked==='acct')){unlockDlg(SS,v.locked);return}if(v&&v.error){document.body.insertAdjacentHTML('afterbegin','<p style="padding:20px">'+esc(v.error)+'</p>');return}setView(v)})}
function op(o){if(V&&V.canEdit===false){if(V.needEditCode)unlockDlg(SS,'edit');else toast('Lecture seule : droits insuffisants');return Promise.resolve()}o.ss=SS;o.sheet=V.active;o.rows=V.rows;o.cols=V.cols;return api('sheet_op',o).then(function(v){
  if(v.error){if(v.locked==='edit'){unlockDlg(SS,'edit');return}
   if(v.warn){if(confirm(v.error+'\n\nModifier quand même ?')){o.confirmWarn=true;return op(o)}return}
   if(v.needPw){var c=prompt(v.error+'\n\nCode de déverrouillage de la zone :');if(c===null)return;return api('prot_unlock',{ss:SS,sheet:V.active,pid:v.protId,code:c}).then(function(r){if(r.error){alert(r.error);return}return op(o)})}
   alert(v.error);return}
  var ui=v.ui;setView(v);if(ui&&ui.length)showUi(ui)})}
function setView(v){V=v;loadFns();document.title=v.name+' — GAS Manager';if(document.activeElement!==$('#title'))$('#title').value=v.name;$('#tzs').textContent=v.tz;renderTabs();renderMenus();renderBanner();renderGrid();markOthers();document.body.classList.toggle('ro',V.canEdit===false);$('#bCsv').href='/__ide/api/sheet_csv?ss='+SS+'&sheet='+v.active}
function renderBanner(){var b=$('#banner'),h='';if(V.canEdit===false&&!V.needEditCode)h+=' <b>Lecture seule</b> : vous pouvez consulter ce fichier mais pas le modifier.';if(V.needEditCode)h+=' <b>Fichier protégé en écriture par un code.</b> <button id="bUnl">Entrer le code de modification</button>';if(V.prot&&V.prot.length)h+=' 🔒 '+V.prot.length+' zone(s) protégée(s) sur cette feuille.';if(V.formUrl)h+=' <a href="'+V.formUrl+'" target="_blank">Formulaire lié</a>';b.style.display=h?'block':'none';b.innerHTML=h;var u=$('#bUnl');if(u)u.onclick=function(){unlockDlg(SS,'edit')}}
function renderTabs(){$('#sheets').innerHTML=V.sheets.map(function(s,i){return '<div class="tab'+(i===V.active?' on':'')+'" data-i="'+i+'">'+esc(s.name)+'</div>'}).join('')+'<button id="addS" title="Ajouter une feuille">+</button>'+(V.sheets.length>1?'<button id="delS" title="Supprimer la feuille active">Supprimer la feuille</button>':'')}
$('#sheets').addEventListener('click',function(e){var t=e.target.closest('.tab');if(t&&+t.dataset.i!==V.active){sel={r:1,c:1,r2:1,c2:1};op({op:'activate',index:+t.dataset.i})}
  if(e.target.id==='addS'){var n=prompt('Nom de la nouvelle feuille :','Feuille '+(V.sheets.length+1));if(n!==null)op({op:'addsheet',name:n})}
  if(e.target.id==='delS'&&confirm('Supprimer la feuille « '+V.sheets[V.active].name+' » ?'))op({op:'delsheet'})});
$('#sheets').addEventListener('dblclick',function(e){var t=e.target.closest('.tab');if(!t)return;var n=prompt('Renommer la feuille :',V.sheets[+t.dataset.i].name);if(n)op({op:'rename',name:n,sheet:+t.dataset.i}).then(function(){})});
function bd(mode){var b=box();op({op:'border',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1,mode:mode})}
function dvAt(r,c){var L=V.dv||[];for(var i=0;i<L.length;i++){var d=L[i];if(r>=d.r1&&r<=d.r2&&c>=d.c1&&c<=d.c2)return d}return null}
function mgAt(r,c){var L=V.mg||[];for(var i=0;i<L.length;i++){var m=L[i];if(r>=m.r1&&r<=m.r2&&c>=m.c1&&c<=m.c2)return m}return null}
function fcur(){return (V.fm&&V.fm[sel.r+','+sel.c])||{}}
function fset(st){var b=box();return op({op:'fmt',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1,st:st})}
function ftog(k){var o={};o[k]=fcur()[k]?0:1;fset(o)}
function fdec(d){var nf=fcur().nf||'';if(!nf||nf==='@'||/[ymdhs]/i.test(nf.replace(/"[^"]*"/g,'')))nf=d>0?'0.0':'0';else{var m=/^(.*?[#0])(?:\.(0+))?([^#0]*)$/.exec(nf);if(!m)return;var n=(m[2]||'').length+d;if(n<0)return;nf=m[1]+(n?'.'+new Array(n+1).join('0'):'')+m[3]}fset({nf:nf})}
$('#tfB').onclick=function(){ftog('b')};$('#tfI').onclick=function(){ftog('i')};$('#tfU').onclick=function(){ftog('u')};$('#tfS').onclick=function(){ftog('s')};$('#tfW').onclick=function(){ftog('wrap')};
$('#tfL').onclick=function(){fset({ha:fcur().ha==='left'?'':'left'})};$('#tfC').onclick=function(){fset({ha:fcur().ha==='center'?'':'center'})};$('#tfR').onclick=function(){fset({ha:fcur().ha==='right'?'':'right'})};
$('#tfFc').onclick=function(e){e.preventDefault();palette(this.parentNode,function(c){fset({fc:c})})};$('#tfBg').onclick=function(e){e.preventDefault();palette(this.parentNode,function(c){fset({bg:c})})};
$('#tfNf').onchange=function(){fset({nf:this.value})};$('#tfFs').onchange=function(){fset({fs:this.value||0})};
$('#tfD0').onclick=function(){fdec(-1)};$('#tfD1').onclick=function(){fdec(1)};
$('#tfX').onclick=function(){var b=box();op({op:'clearfmt',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})};
document.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&!editing&&document.activeElement===$('#gridwrap')){var k=e.key.toLowerCase();if(k==='b'||k==='i'||k==='u'){e.preventDefault();ftog(k)}}if(e.ctrlKey&&e.shiftKey&&e.key.toLowerCase()==='f'){e.preventDefault();ACT.showf()}});
function syncFmt(){var f=fcur();$('#tfNf').value=f.nf&&[].some.call($('#tfNf').options,function(o){return o.value===f.nf})?f.nf:'';$('#tfFc').value=f.fc||'#000000';$('#tfBg').value=f.bg||'#ffffff';$('#tfFs').value=f.fs&&[].some.call($('#tfFs').options,function(o){return o.value==f.fs})?f.fs:'';['B','I','U','S','W'].forEach(function(x){var k={B:'b',I:'i',U:'u',S:'s',W:'wrap'}[x];$('#tf'+x).style.background=f[k]?'#e8f0fe':''})}
function paint(){var b=box(),g=$('#g');if(!g)return;if(painted){for(var r=painted.r1;r<=painted.r2;r++){var rw=g.rows[r];if(!rw)continue;rw.cells[0].classList.remove('sel');for(var c=painted.c1;c<=painted.c2;c++)if(rw.cells[c])rw.cells[c].className=rw.cells[c].className.replace(/\s*\b(sel|act|fh)\b/g,'');}
  for(c=painted.c1;c<=painted.c2;c++)g.rows[0].cells[c]&&g.rows[0].cells[c].classList.remove('sel')}
  for(r=b.r1;r<=b.r2;r++){rw=g.rows[r];if(!rw)continue;rw.cells[0].classList.add('sel');for(c=b.c1;c<=b.c2;c++)if(rw.cells[c])rw.cells[c].classList.add(r===sel.r&&c===sel.c?'act':'sel')}
  var fc=cell(b.r2,b.c2);if(fc&&V.canEdit!==false)fc.classList.add('fh');syncFmt();
  for(c=b.c1;c<=b.c2;c++)g.rows[0].cells[c]&&g.rows[0].cells[c].classList.add('sel');painted=b;
  var a1=colName(sel.c)+sel.r;$('#nm').value=(b.r1===b.r2&&b.c1===b.c2)?a1:colName(b.c1)+b.r1+':'+colName(b.c2)+b.r2;
  if(!editing&&document.activeElement!==$('#fx'))$('#fx').value=(V.raw[sel.r-1]||[])[sel.c-1]||'';
  var ac=cell(sel.r,sel.c);if(ac&&ac.scrollIntoView)ac.scrollIntoView({block:'nearest',inline:'nearest'})}
function select(r,c,ext){if(r<1)r=1;if(c<1)c=1;if(c>V.cols)c=V.cols;if(r>V.rows){extra=V.rows+30;sel.r=r;sel.c=c;sel.r2=r;sel.c2=c;load();return}if(ext){sel.r2=r;sel.c2=c}else{sel={r:r,c:c,r2:r,c2:c}}paint()}
var gw=$('#gridwrap');
gw.addEventListener('mousedown',function(e){if(e.target.classList&&e.target.classList.contains('fb')){e.stopPropagation();e.preventDefault();filterPop(+e.target.dataset.c,e.target)}},true);
gw.addEventListener('mousedown',function(e){if(e.button===2)return;if(editing&&e.target===editing.input)return;if(e.target.classList&&e.target.classList.contains('rz')){if(V.canEdit===false)return;var c0=+e.target.dataset.c;rz={c:c0,x:e.clientX,w:(V.colw&&V.colw[c0])||96,el:$('#g colgroup').children[c0]};e.preventDefault();return}var t=e.target.closest('td,th');if(!t)return;if(editing)commit(false);if(t.classList.contains('fh')&&V.canEdit!==false&&e.offsetX>=t.clientWidth-10&&e.offsetY>=t.clientHeight-10){fill={b:box(),dir:null,r:0,c:0};e.preventDefault();return}
  if(t.tagName==='TD'){var r=+t.dataset.r,c=+t.dataset.c;select(r,c,e.shiftKey);drag=true}
  else if(t.classList.contains('rh')){sel={r:+t.dataset.r,c:1,r2:+t.dataset.r,c2:V.cols};paint()}
  else if(t.dataset.c){sel={r:1,c:+t.dataset.c,r2:V.rows,c2:+t.dataset.c};paint()}
  gw.focus()});
gw.addEventListener('mouseover',function(e){var t=e.target.closest&&e.target.closest('td');if(fill&&t){var b=fill.b,r=+t.dataset.r,c=+t.dataset.c;if(r>b.r2&&(r-b.r2>=c-b.c2||c<=b.c2)){fill.dir='down';fill.r=r;sel={r:b.r1,c:b.c1,r2:r,c2:b.c2}}else if(c>b.c2){fill.dir='right';fill.c=c;sel={r:b.r1,c:b.c1,r2:b.r2,c2:c}}else{fill.dir=null;sel={r:b.r1,c:b.c1,r2:b.r2,c2:b.c2}}paint();return}if(!drag)return;if(t){sel.r2=+t.dataset.r;sel.c2=+t.dataset.c;paint()}});
document.addEventListener('mousemove',function(e){if(rz){var w=Math.max(30,rz.w+e.clientX-rz.x);rz.nw=w;rz.el.style.width=w+'px';var g=$('#g'),s=44;[].forEach.call(g.querySelectorAll('col'),function(x,i){if(i)s+=parseInt(x.style.width)});g.style.width=s+'px'}});
document.addEventListener('mouseup',function(){drag=false;if(rz){var z=rz;rz=null;if(z.nw)op({op:'colw',col:z.c,w:z.nw})}if(fill){var f=fill,b=f.b;fill=null;if(f.dir==='down')op({op:'filldown',r:b.r1,c:b.c1,nr:f.r-b.r1+1,nc:b.c2-b.c1+1});else if(f.dir==='right')op({op:'fillright',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:f.c-b.c1+1});else paint()}});
gw.addEventListener('dblclick',function(e){var t=e.target.closest('td');if(t)startEdit(+t.dataset.r,+t.dataset.c)});
function startEdit(r,c,init){if(V.canEdit===false){toast('Lecture seule : droits insuffisants');return}var td=cell(r,c);if(!td)return;var dvr=dvAt(r,c);if(dvr){sel={r:r,c:c,r2:r,c2:c};paint();var sl=document.createElement('select');sl.className='ed';sl.innerHTML='<option value=""></option>'+dvr.list.map(function(x){return '<option>'+esc(x)+'</option>'}).join('');sl.value=(V.raw[r-1]||[])[c-1]||'';td.appendChild(sl);sl.focus();var done=false;function fin(save){if(done)return;done=true;var v=sl.value;sl.remove();gw.focus();if(save&&v!==((V.raw[r-1]||[])[c-1]||''))op({op:'edit',edits:[{r:r,c:c,v:v}]})}sl.onchange=function(){fin(true)};sl.onblur=function(){fin(false)};sl.onkeydown=function(e){if(e.key==='Escape'){fin(false)}};return}
sel={r:r,c:c,r2:r,c2:c};paint();var inp=document.createElement('input');inp.className='ed';inp.value=init!==undefined?init:((V.raw[r-1]||[])[c-1]||'');td.appendChild(inp);editing={r:r,c:c,input:inp,orig:inp.value};inp.focus();if(init===undefined)inp.setSelectionRange(inp.value.length,inp.value.length);
  inp.addEventListener('input',function(){$('#fx').value=inp.value});fnAC(inp);
  inp.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();commit(true,e.shiftKey?-1:1,0)}else if(e.key==='Tab'){e.preventDefault();commit(true,0,e.shiftKey?-1:1)}else if(e.key==='Escape'){e.preventDefault();cancelEdit()}});
  $('#fx').value=inp.value}
function cancelEdit(){if(!editing)return;editing.input.remove();editing=null;gw.focus();paint()}
function commit(save,dr,dc){if(!editing)return;var e=editing,v=e.input.value;editing=null;e.input.remove();gw.focus();
  if(dr||dc)select(e.r+(dr||0),e.c+(dc||0),false);
  if(v!==e.orig||v!==((V.raw[e.r-1]||[])[e.c-1]||''))op({op:'edit',edits:[{r:e.r,c:e.c,v:v}]});}
$('#fx').addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();var v=this.value;op({op:'edit',edits:[{r:sel.r,c:sel.c,v:v}]});gw.focus()}else if(e.key==='Escape'){this.value=(V.raw[sel.r-1]||[])[sel.c-1]||'';gw.focus()}});
function isField(t){return t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT')}
document.addEventListener('keydown',function(e){if(isField(e.target)||!V||document.getElementById('modal').hidden===false)return;
  var k=e.key,ctrl=e.ctrlKey||e.metaKey,b=box();
  if(ctrl&&k.toLowerCase()==='d'){e.preventDefault();op({op:'filldown',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1});return}
  if(ctrl&&k.toLowerCase()==='r'){e.preventDefault();op({op:'fillright',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1});return}
  if(ctrl&&k.toLowerCase()==='z'){e.preventDefault();op({op:'undo'});return}if(ctrl&&k.toLowerCase()==='y'){e.preventDefault();op({op:'redo'});return}
  if(ctrl||e.altKey)return;
  var mv={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]}[k];
  if(mv){e.preventDefault();var tr=(e.shiftKey?sel.r2:sel.r)+mv[0],tc=(e.shiftKey?sel.c2:sel.c)+mv[1];if(e.shiftKey)select(Math.max(1,tr),Math.max(1,Math.min(V.cols,tc)),true);else select(tr,tc,false)}
  else if(k==='Tab'){e.preventDefault();select(sel.r,sel.c+(e.shiftKey?-1:1),false)}
  else if(k==='Enter'||k==='F2'){e.preventDefault();startEdit(sel.r,sel.c)}
  else if(k==='Delete'||k==='Backspace'){e.preventDefault();op({op:'clear',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})}
  else if(k.length===1){e.preventDefault();startEdit(sel.r,sel.c,k)}});
function tsv(){var b=box(),rows=[];for(var r=b.r1;r<=b.r2;r++){var row=[];for(var c=b.c1;c<=b.c2;c++)row.push(((V.disp[r-1]||[])[c-1])||'');rows.push(row.join('\t'))}return rows.join('\n')}
function doCopy(e,cut){if(isField(e.target))return;e.preventDefault();var b=box(),t=tsv();e.clipboardData.setData('text/plain',t);clip={sheet:V.sheets[V.active].name,r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1,text:t,cut:cut}}
document.addEventListener('copy',function(e){doCopy(e,false)});document.addEventListener('cut',function(e){doCopy(e,true)});
document.addEventListener('paste',function(e){if(isField(e.target))return;e.preventDefault();var t=(e.clipboardData.getData('text/plain')||'').replace(/\r/g,'');if(t==='')return;var b=box();
  if(clip&&t===clip.text){var f={sheet:clip.sheet,r:clip.r,c:clip.c,nr:clip.nr,nc:clip.nc};var cut=clip.cut;clip.cut=false;op({op:'paste',r:b.r1,c:b.c1,from:f,cut:cut});return}
  if(t.charAt(t.length-1)==='\n')t=t.slice(0,-1);op({op:'paste',r:b.r1,c:b.c1,rows:t.split('\n').map(function(l){return l.split('\t')})})});
function bx(f){return function(){var b=box();f(b)}}
$('#bFd').onclick=bx(function(b){op({op:'filldown',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})});
$('#bFr').onclick=bx(function(b){op({op:'fillright',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})});
$('#bIr1').onclick=bx(function(b){op({op:'insrow',at:b.r1,n:b.r2-b.r1+1})});$('#bIr2').onclick=bx(function(b){op({op:'insrow',at:b.r2+1,n:b.r2-b.r1+1})});
$('#bDr').onclick=bx(function(b){op({op:'delrow',at:b.r1,n:b.r2-b.r1+1})});
$('#bIc1').onclick=bx(function(b){op({op:'inscol',at:b.c1,n:b.c2-b.c1+1})});$('#bIc2').onclick=bx(function(b){op({op:'inscol',at:b.c2+1,n:b.c2-b.c1+1})});
$('#bDc').onclick=bx(function(b){op({op:'delcol',at:b.c1,n:b.c2-b.c1+1})});
$('#bSa').onclick=function(){op({op:'sort',col:sel.c,asc:true})};$('#bSz').onclick=function(){op({op:'sort',col:sel.c,asc:false})};
if(typeof dlg==='undefined'){var dlg=function(html){if(!document.getElementById('cmst')){var st=document.createElement('style');st.id='cmst';st.textContent='.cm-row{display:flex;gap:6px;align-items:center}.cm-err{color:#c5221f;min-height:16px;font-size:13px}.cm-box table{width:100%;border-collapse:collapse}.cm-box td,.cm-box th{padding:6px;border-bottom:1px solid #eef0f3;text-align:left}.cm-box button.p{background:#1a73e8;color:#fff;border:0}.cm-box input{padding:7px 9px;border:1px solid #d5dbe3;border-radius:8px}';document.head.appendChild(st)}var o=document.createElement('div');o.className='cm-ov';o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:9999';o.innerHTML='<div class="cm-box" style="background:#fff;border-radius:14px;padding:22px;width:min(580px,94vw);max-height:86vh;overflow:auto;box-shadow:0 24px 70px rgba(0,0,0,.28)">'+html+'</div>';document.body.appendChild(o);o.addEventListener('mousedown',function(e){if(e.target===o)o.remove()});return o}}
function versDlg(){api('sheet_versions?ss='+encodeURIComponent(SS)).then(function(r){if(r.error){alert(r.error);return}var o=dlg('<h3 style="margin:0 0 6px">Historique des versions</h3><p class="mut" style="margin:0 0 10px">Chaque ligne est l\'état de la feuille juste avant une série de modifications. Restaurer garde d\'abord l\'état actuel dans l\'historique.</p>'+(r.items.length?'<table style="width:100%"><tbody>'+r.items.map(function(v){return '<tr><td>Avant les modifications de <b>'+esc(v.by)+'</b><br><span class="mut">'+new Date(v.ts).toLocaleString('fr-FR')+' · '+v.kb+' Ko</span></td><td style="text-align:right"><button data-rv="'+v.ts+'">Restaurer</button></td></tr>'}).join('')+'</tbody></table>':'<p>Aucune version enregistrée pour l\'instant.</p>')+'<div style="text-align:right;margin-top:12px"><button id="vsX">Fermer</button></div>');o.querySelector('#vsX').onclick=function(){o.remove()};o.addEventListener('click',function(e){var b=e.target.closest('button[data-rv]');if(!b)return;if(!confirm('Restaurer cette version ?'))return;api('sheet_restore',{ss:SS,ts:+b.dataset.rv}).then(function(x){if(x.error){alert(x.error);return}o.remove();location.reload()})})})}
$('#bUn').onclick=function(){op({op:'undo'})};$('#bRe').onclick=function(){op({op:'redo'})};$('#bShare').onclick=function(){shareDlg(SS)};
$('#bMore').onclick=function(){extra=V.rows+100;load()};
$('#title').addEventListener('keydown',function(e){if(e.key==='Enter')this.blur()});
$('#title').addEventListener('blur',function(){if(V&&this.value.trim()&&this.value!==V.name)op({op:'renamess',name:this.value})});
/* menus (onOpen) + UI */
var ME2=null;
function stdMenus(){var drv=ME2&&ME2.driveOnly;var M=[
 {n:'Fichier',i:[['Partager…','share'],['Renommer','rename'],['Protéger par un code (type Excel)…','lock'],['-'],[V.locale==='en'?'Formules en français (passer de English à Français)':'Formules en anglais (passer de Français à English)','loc'],['-'],['Historique des versions…','vers'],['Exporter en CSV','csv'],['Ouvrir la messagerie','mailtab']]},
 {n:'Édition',i:[['Annuler','undo'],['Rétablir','redo'],['-'],['Recopier vers le bas','fd'],['Recopier vers la droite','fr'],['Effacer le contenu','clr']]},
 {n:'Affichage',i:[['Figer : aucune ligne','fzR0'],['Figer : 1 ligne','fzR1'],['Figer : 2 lignes','fzR2'],['Figer : jusqu\'à la ligne sélectionnée','fzRs'],['-'],['Figer : aucune colonne','fzC0'],['Figer : 1 colonne','fzC1'],['Figer : 2 colonnes','fzC2'],['Figer : jusqu\'à la colonne sélectionnée','fzCs'],['-'],[showF?'✓ Afficher les formules (Ctrl+Maj+F)':'Afficher les formules (Ctrl+Maj+F)','showf'],['-'],['Masquer les lignes sélectionnées','hr1'],['Masquer les colonnes sélectionnées','hc1'],['Afficher les lignes et colonnes masquées','sa']]},
 {n:'Format',i:[['Gras','tB'],['Italique','tI'],['Souligné','tU'],['Barré','tS'],['-'],['Mise en forme conditionnelle…','cfd'],['Convertir en tableau…','tbd'],['Couleurs en alternance…','alt'],['-'],['Fusionner les cellules','mg'],['Séparer les cellules fusionnées','umg'],['-'],['Bordures : toutes','bAll'],['Bordures : extérieures','bOut'],['Bordures : bas','bBot'],['Bordures : aucune','bNone'],['-'],['Masquer les formules de la sélection','hf1'],['Ne plus masquer les formules de la sélection','hf0'],['-'],['Effacer la mise en forme','fX']]},
 {n:'Insertion',i:[['Fonction… (modèles de formules)','fn'],['Graphique…','chd'],['-'],['Ligne au-dessus','ir1'],['Ligne en dessous','ir2'],['Colonne à gauche','ic1'],['Colonne à droite','ic2'],['-'],['Nouvelle feuille','ns']]},
 {n:'Données',i:[['Trier la colonne A → Z','sa'],['Trier la colonne Z → A','sz'],['-'],['Créer un filtre','fl1'],['Supprimer le filtre','fl0'],['Plages nommées…','nmd'],['-'],['Validation des données (liste déroulante)…','dvd'],['Rechercher et remplacer…','frd'],['-'],['Protéger des feuilles et des plages…','prot']]}];
 if(!drv)M.push({n:'Extensions',i:[['Apps Script','script'],['-'],[V.isActive?'● Lié au projet « '+(V.scriptName||'')+' »':'○ Aucun projet de script lié','dis']]});return M}
function renderMenus(){var h=stdMenus().map(function(m){return '<span class="menu"><button>'+esc(m.n)+'</button><div class="dd">'+m.i.map(function(it){return it[0]==='-'?'<hr>':'<div'+(it[1]==='dis'?' class="dis"':' data-a="'+it[1]+'"')+'>'+esc(it[0])+'</div>'}).join('')+'</div></span>'}).join('');
 h+=(V.menus||[]).map(function(m,i){return '<span class="menu" data-m="'+i+'"><button>'+esc(m.name)+'</button><div class="dd">'+menuItems(m.items)+'</div></span>'}).join('');$('#menus').innerHTML=h}
var FNS=null;
var FNSL=null;
function loadFns(){var l=(V&&V.locale)||'fr';if(FNS&&FNSL===l)return Promise.resolve(FNS);return api('sheet_fns?loc='+l).then(function(r){FNS=r.fns||[];FNSL=l;return FNS})}
function fnDlg(){loadFns().then(function(L){var o=cmDlg('<h3>Insérer une fonction</h3><div style="display:flex;gap:8px;margin-bottom:6px"><input id="fq" placeholder="Rechercher (ex. somme, date, recherche…)" style="flex:1"><select id="fc"><option value="">Toutes</option></select></div><div style="display:flex;gap:10px"><div id="fl" style="width:46%;max-height:360px;overflow:auto;border:1px solid #d5dbe3;border-radius:8px"></div><div id="fd" style="flex:1;max-height:360px;overflow:auto"></div></div>');var bx=o.firstChild;bx.style.width='min(720px,96vw)';var cats=[];L.forEach(function(f){if(cats.indexOf(f.cat)<0)cats.push(f.cat)});bx.querySelector('#fc').innerHTML+=cats.map(function(c){return '<option>'+c+'</option>'}).join('');var cur=null;
  function sh(){var q=bx.querySelector('#fq').value.toLowerCase(),c=bx.querySelector('#fc').value,l=L.filter(function(f){return(!c||f.cat===c)&&(!q||f.n.toLowerCase().indexOf(q)>=0||f.en.toLowerCase().indexOf(q)>=0||f.desc.toLowerCase().indexOf(q)>=0)});bx.querySelector('#fl').innerHTML=l.map(function(f){return '<div class="fi" data-n="'+f.en+'" style="padding:5px 9px;cursor:pointer;border-bottom:1px solid #eef1f5"><b>'+esc(f.n)+'</b> <span style="color:#6b7785;font-size:12px">'+esc(f.cat)+'</span></div>'}).join('')||'<p style="padding:8px;color:#6b7785">Aucune fonction.</p>';if(l.length)pick(l[0].en)}
  function pick(en){cur=L.filter(function(f){return f.en===en})[0];if(!cur)return;bx.querySelector('#fd').innerHTML='<div style="font-family:monospace;font-size:15px;background:#f3f6fb;padding:8px;border-radius:8px"><b>'+esc(cur.n)+'</b>('+esc(cur.syn)+')</div><p>'+esc(cur.desc)+'</p><div style="color:#6b7785;font-size:12px">Exemple</div><div style="font-family:monospace;background:#f9fafb;border:1px solid #e3e7ee;padding:6px;border-radius:6px">='+esc(cur.ex)+'</div><p style="margin-top:12px"><button class="p" id="fins">Insérer</button></p>';bx.querySelector('#fins').onclick=function(){insFn(cur);o.remove()};[].forEach.call(bx.querySelectorAll('.fi'),function(d){d.style.background=d.dataset.n===en?'#e8f0fe':''})}
  bx.querySelector('#fl').onclick=function(e){var d=e.target.closest('.fi');if(d)pick(d.dataset.n)};bx.querySelector('#fl').ondblclick=function(e){var d=e.target.closest('.fi');if(d){pick(d.dataset.n);insFn(cur);o.remove()}};bx.querySelector('#fq').oninput=sh;bx.querySelector('#fc').onchange=sh;sh();bx.querySelector('#fq').focus()})}
function insFn(f){if(V.canEdit===false){toast('Lecture seule');return}var inp=editing?editing.input:null;if(!inp){startEdit(sel.r,sel.c,'');inp=editing.input}var v=inp.value;if(v.charAt(0)!=='=')v='=';var p=inp.selectionStart==null?v.length:Math.max(1,Math.min(inp.selectionStart,v.length));if(inp.value.charAt(0)!=='=')p=1;inp.value=v.slice(0,p)+f.n+'('+v.slice(p);var np=p+f.n.length+1;inp.focus();inp.setSelectionRange(np,np);$('#fx').value=inp.value}
function dvDlg(){var b=box(),cur=dvAt(b.r1,b.c1),o=cmDlg('<h3>Validation des données</h3><p style="color:#6b7785">Plage : '+colName(b.c1)+b.r1+(b.r2>b.r1||b.c2>b.c1?':'+colName(b.c2)+b.r2:'')+'. Liste de valeurs autorisées, séparées par des virgules (laisser vide pour supprimer la règle). Les cellules afficheront une liste déroulante.</p><textarea id="dvl" rows="4" style="width:100%">'+esc(cur?cur.list.join(', '):'')+'</textarea><div class="cm-row" style="margin-top:8px"><button class="p" id="dvo">Enregistrer</button></div>');o.querySelector('#dvo').onclick=function(){var L=o.querySelector('#dvl').value.split(/[,;\n]+/).map(function(x){return x.trim()}).filter(Boolean);o.remove();op({op:'dv',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1,list:L})}}
function frDlg(){var o=cmDlg('<h3>Rechercher et remplacer</h3><div class="cm-row">Rechercher <input id="frf" style="flex:1"></div><div class="cm-row">Remplacer par <input id="frr" style="flex:1"></div><div class="cm-row"><label><input type="checkbox" id="frc"> Respecter la casse</label> <label><input type="checkbox" id="frm"> Contenu entier de la cellule</label> <label><input type="checkbox" id="frfx" checked> Inclure les formules</label></div><div id="frn" style="color:#6b7785;min-height:20px"></div><div class="cm-row"><button id="frs">Compter</button><button class="p" id="fra">Tout remplacer</button></div>');
  function hits(){var f=o.querySelector('#frf').value,cs=o.querySelector('#frc').checked,en=o.querySelector('#frm').checked,fx=o.querySelector('#frfx').checked,out=[];if(!f)return out;var F=cs?f:f.toLowerCase();for(var r=1;r<=V.rows;r++)for(var c=1;c<=V.cols;c++){var raw=(V.raw[r-1]||[])[c-1]||'',isF=raw.charAt(0)==='=';if(isF&&!fx)continue;var t=isF?raw:raw,T=cs?t:t.toLowerCase();if(en?T===F:T.indexOf(F)>=0)out.push({r:r,c:c,raw:raw})}return out}
  o.querySelector('#frs').onclick=function(){o.querySelector('#frn').textContent=hits().length+' cellule(s) trouvée(s)'};
  o.querySelector('#fra').onclick=function(){var h=hits(),f=o.querySelector('#frf').value,rp=o.querySelector('#frr').value,cs=o.querySelector('#frc').checked,en=o.querySelector('#frm').checked;if(!h.length){o.querySelector('#frn').textContent='Aucune cellule trouvée';return}
   var re=new RegExp(f.replace(/[.*+?^|(){}\[\]\\$]/g,'\\$&'),cs?'g':'gi');var ed=h.map(function(x){return{r:x.r,c:x.c,v:en?rp:x.raw.replace(re,function(){return rp})}});o.remove();op({op:'edit',edits:ed}).then(function(){toast(ed.length+' cellule(s) modifiée(s)')})}}
function fnAC(inp){var pop=null;function hide(){if(pop){pop.remove();pop=null}}
  function upd(){var v=inp.value;if(v.charAt(0)!=='='||!FNS){hide();return}var p=inp.selectionStart==null?v.length:inp.selectionStart,m=/([A-Za-zÀ-ÿ_][A-Za-z0-9À-ÿ_.]*)$/.exec(v.slice(0,p));if(!m||m[1].length<1){hide();return}var q=m[1].toLowerCase(),l=FNS.filter(function(f){return f.n.toLowerCase().indexOf(q)===0}).slice(0,8);if(!l.length){hide();return}
   if(!pop){pop=document.createElement('div');pop.style.cssText='position:fixed;z-index:60;background:#fff;border:1px solid #c9d1dc;border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.15);font-size:12px;min-width:240px';document.body.appendChild(pop)}
   var r=inp.getBoundingClientRect();pop.style.left=r.left+'px';pop.style.top=(r.bottom+2)+'px';pop.innerHTML=l.map(function(f,i){return '<div data-n="'+f.n+'" style="padding:4px 9px;cursor:pointer'+(i===0?';background:#e8f0fe':'')+'"><b>'+esc(f.n)+'</b> <span style="color:#6b7785">'+esc(f.syn)+'</span></div>'}).join('');pop._m=m[1].length;pop._first=l[0].n}
  function acc(n){var v=inp.value,p=inp.selectionStart==null?v.length:inp.selectionStart,len=pop._m;inp.value=v.slice(0,p-len)+n+'('+v.slice(p);var np=p-len+n.length+1;inp.setSelectionRange(np,np);hide();$('#fx').value=inp.value}
  inp.addEventListener('input',upd);inp.addEventListener('blur',function(){setTimeout(hide,150)});
  inp.addEventListener('keydown',function(e){if(pop&&(e.key==='Tab'||(e.key==='Enter'&&e.ctrlKey))){e.preventDefault();e.stopPropagation();acc(pop._first)}else if(e.key==='Escape')hide()},true);
  document.addEventListener('mousedown',function(e){if(pop&&pop.contains(e.target)){var d=e.target.closest('[data-n]');if(d){e.preventDefault();acc(d.dataset.n)}}},true)}
$('#fxb').onclick=function(){fnDlg()};
fnAC($('#fx'));
var HRS={},HCS={};
var CC=['#4285f4','#ea4335','#fbbc04','#34a853','#ff6d01','#46bdc6','#7baaf7','#f07b72','#fcd04f','#57bb8a'];
var TBC={blue:['#4285f4','#e8f0fe'],green:['#34a853','#e6f4ea'],gray:['#5f6368','#f1f3f4'],orange:['#fa7b17','#fef0e0'],purple:['#9334e6','#f3e8fd'],red:['#ea4335','#fce8e6']};
function tbAt(r,c){var L=V.tb||[];for(var i=0;i<L.length;i++){var t=L[i];if(r>=t.r1&&r<=t.r2&&c>=t.c1&&c<=t.c2)return t}return null}
function fstyle(r,c){var k=r+','+c,f=V.fm&&V.fm[k],cf=V.cfm&&V.cfm[k],dv=dvAt(r,c),m=mgAt(r,c),tb=tbAt(r,c),ex=(dv?' data-dv="1"':'')+(m&&m.r1===r&&m.c1===c?' rowspan="'+(m.r2-m.r1+1)+'" colspan="'+(m.c2-m.c1+1)+'"':''),tf=null;
 if(tb){var col=TBC[tb.style]||TBC.blue;if(tb.header&&r===tb.r1)tf={bg:col[0],fc:'#ffffff',b:1};else if(((r-tb.r1-(tb.header?1:0))%2)===1)tf={bg:col[1]}}
 var g=Object.assign({},tf||{},f||{},cf||{});var o='';if(HCS[c])o+='display:none;';
 if(g.bd){if(g.bd.indexOf('t')>=0)o+='border-top:1px solid #202124;';if(g.bd.indexOf('b')>=0)o+='border-bottom:1px solid #202124;';if(g.bd.indexOf('l')>=0)o+='border-left:1px solid #202124;';if(g.bd.indexOf('r')>=0)o+='border-right:1px solid #202124;'}
 if(g.b)o+='font-weight:700;';if(g.i)o+='font-style:italic;';if(g.u||g.s)o+='text-decoration:'+(g.u?'underline ':'')+(g.s?'line-through':'')+';';if(g.fc)o+='color:'+g.fc+';';if(g.bg)o+='background:'+g.bg+';';if(g.ha)o+='text-align:'+g.ha+';';if(g.fs)o+='font-size:'+g.fs+'px;';if(g.wrap)o+='white-space:normal;word-break:break-word;';
 return ex+(o?' style="'+o+'"':'')}
function renderGrid(){var cw=V.colw||{},tw=44,r,c,cg='',hrS={},hcS={};(V.hr||[]).forEach(function(x){hrS[x]=1});(V.hc||[]).forEach(function(x){hcS[x]=1});HRS=hrS;HCS=hcS;
 for(c=1;c<=V.cols;c++){var w=cw[c]||96;if(!hcS[c])tw+=w;cg+='<col style="'+(hcS[c]?'display:none':'width:'+w+'px')+'">'}
 var h='<table id="g" style="width:'+tw+'px"><colgroup><col style="width:44px">'+cg+'</colgroup><thead><tr><th class="corner"></th>';
 for(c=1;c<=V.cols;c++)h+='<th data-c="'+c+'"'+(hcS[c]?' style="display:none"':'')+'>'+colName(c)+'<div class="rz" data-c="'+c+'"></div></th>';h+='</tr></thead><tbody>';
 for(r=1;r<=V.rows;r++){h+='<tr'+(hrS[r]?' style="display:none"':'')+'><th class="rh" data-r="'+r+'">'+r+'</th>';
  for(c=1;c<=V.cols;c++){var mm=mgAt(r,c);if(mm&&(mm.r1!==r||mm.c1!==c)){h+='<td data-r="'+r+'" data-c="'+c+'" style="display:none"></td>';continue}
   var t=V.type[r-1][c-1],fb=(V.flt&&r===V.flt.r1&&c>=V.flt.c1&&c<=V.flt.c2)?'<span class="fb'+(V.flt.cols&&V.flt.cols[c]?' on':'')+'" data-c="'+c+'">&#9662;</span>':'';
   h+='<td data-r="'+r+'" data-c="'+c+'"'+fstyle(r,c)+(t?' class="'+(t==='n'||t==='d'?'num':t==='e'?'err':t==='b'?'bool':'')+'"':'')+'>'+esc(showF&&/^=/.test((V.raw[r-1]||[])[c-1]||'')?V.raw[r-1][c-1]:V.disp[r-1][c-1])+fb+'</td>'}h+='</tr>'}
 var gw=$('#gridwrap'),st=gw.scrollTop,sl=gw.scrollLeft;gw.innerHTML=h+'</tbody></table>';applyFreeze();applyProt();drawCharts();gw.scrollTop=st;gw.scrollLeft=sl;painted=null;paint();
 if(V.pend){PEND=(PEND||0)+1;if(PEND<8)setTimeout(function(){if(!editing)load()},2500)}else PEND=0}
var PEND=0;
function nfm(v){var a=Math.abs(v);if(a>=1e6)return (v/1e6).toFixed(1).replace('.0','').replace('.',',')+' M';if(a>=1e4)return (v/1e3).toFixed(1).replace('.0','').replace('.',',')+' k';return String(Math.round(v*100)/100).replace('.',',')}
function nice(m){if(m<=0)return 1;var p=Math.pow(10,Math.floor(Math.log(m)/Math.LN10)),f=m/p;return (f<=1?1:f<=2?2:f<=5?5:10)*p}
function trunc(s,n){s=String(s);return s.length>n?s.slice(0,n-1)+'…':s}
function chartSvg(d,W,H){var S=d.series||[],lab=d.labels||[];if(!S.length||!lab.length)return '<div style="padding:12px;color:#6b7785">Aucune donnée (vérifiez la plage).</div>';
 var o='<svg width="'+W+'" height="'+H+'" font-family="sans-serif" font-size="11">',i,j;
 if(d.type==='pie'){var v=S[0].vals.map(function(x){return Math.max(0,x)}),tot=v.reduce(function(a,b){return a+b},0)||1,cx=W*0.34,cy=H/2,rad=Math.min(W*0.3,H/2-8),a0=-Math.PI/2;
  v.forEach(function(x,k){var a1=a0+x/tot*2*Math.PI,l=(a1-a0)>Math.PI?1:0;if(x>0){if(x/tot>0.9999)o+='<circle cx="'+cx+'" cy="'+cy+'" r="'+rad+'" fill="'+CC[k%10]+'"/>';else o+='<path d="M'+cx+','+cy+' L'+(cx+rad*Math.cos(a0)).toFixed(1)+','+(cy+rad*Math.sin(a0)).toFixed(1)+' A'+rad+','+rad+' 0 '+l+' 1 '+(cx+rad*Math.cos(a1)).toFixed(1)+','+(cy+rad*Math.sin(a1)).toFixed(1)+' Z" fill="'+CC[k%10]+'" stroke="#fff"/>'}a0=a1});
  v.slice(0,12).forEach(function(x,k){o+='<rect x="'+(W*0.66)+'" y="'+(12+k*17)+'" width="10" height="10" fill="'+CC[k%10]+'"/><text x="'+(W*0.66+15)+'" y="'+(21+k*17)+'">'+esc(trunc(lab[k],14))+' ('+Math.round(x/tot*100)+'%)</text>'});return o+'</svg>'}
 var leg=S.length>1,B=26+(leg?20:0),L=48,T=10,R=12,pw=W-L-R,ph=H-T-B,n=lab.length,stack=d.type==='stacked',horiz=d.type==='bar',mx=0,mn=0;
 for(i=0;i<n;i++){var sp=0,sn=0;S.forEach(function(s){var x=s.vals[i]||0;if(stack){if(x>=0)sp+=x;else sn+=x}else{if(x>mx)mx=x;if(x<mn)mn=x}});if(stack){if(sp>mx)mx=sp;if(sn<mn)mn=sn}}
 var YM=nice(mx||1),YN=mn<0?-nice(-mn):0,rng=YM-YN;function yv(x){return T+ph-(x-YN)/rng*ph}
 if(horiz){var Lh=70,pwh=W-Lh-R,bh=ph/n;for(j=0;j<=4;j++){var xv=YN+rng*j/4,xx=Lh+pwh*j/4;o+='<line x1="'+xx+'" y1="'+T+'" x2="'+xx+'" y2="'+(T+ph)+'" stroke="#e3e7ee"/><text x="'+xx+'" y="'+(T+ph+13)+'" text-anchor="middle" fill="#5f6b7a">'+nfm(xv)+'</text>'}
  for(i=0;i<n;i++){o+='<text x="'+(Lh-5)+'" y="'+(T+bh*i+bh/2+4)+'" text-anchor="end" fill="#5f6b7a">'+esc(trunc(lab[i],10))+'</text>';var bw=bh*0.7/S.length;S.forEach(function(s,k){var x=s.vals[i]||0,x0=Lh+pwh*(0-YN)/rng,x1=Lh+pwh*(x-YN)/rng;o+='<rect x="'+Math.min(x0,x1)+'" y="'+(T+bh*i+bh*0.15+bw*k)+'" width="'+Math.abs(x1-x0)+'" height="'+bw+'" fill="'+CC[k%10]+'"/>'})}}
 else{for(j=0;j<=4;j++){var yy=T+ph-ph*j/4;o+='<line x1="'+L+'" y1="'+yy+'" x2="'+(L+pw)+'" y2="'+yy+'" stroke="#e3e7ee"/><text x="'+(L-5)+'" y="'+(yy+4)+'" text-anchor="end" fill="#5f6b7a">'+nfm(YN+rng*j/4)+'</text>'}
  var gwid=pw/n,step=Math.ceil(n/Math.max(1,Math.floor(pw/60)));for(i=0;i<n;i+=step)o+='<text x="'+(L+gwid*i+gwid/2)+'" y="'+(T+ph+14)+'" text-anchor="middle" fill="#5f6b7a">'+esc(trunc(lab[i],10))+'</text>';
  if(d.type==='column'||stack){var bw2=stack?gwid*0.6:gwid*0.7/S.length;for(i=0;i<n;i++){var pos=0,neg=0;S.forEach(function(s,k){var x=s.vals[i]||0,bx=L+gwid*i+(stack?gwid*0.2:gwid*0.15+bw2*k),y0,y1;if(stack){if(x>=0){y0=yv(pos);pos+=x;y1=yv(pos)}else{y0=yv(neg);neg+=x;y1=yv(neg)}}else{y0=yv(0);y1=yv(x)}o+='<rect x="'+bx+'" y="'+Math.min(y0,y1)+'" width="'+bw2+'" height="'+Math.abs(y1-y0)+'" fill="'+CC[k%10]+'"/>'})}}
  else S.forEach(function(s,k){var pts=s.vals.map(function(x,i2){return (L+gwid*i2+gwid/2).toFixed(1)+','+yv(x).toFixed(1)});if(d.type==='area')o+='<polygon points="'+(L+gwid/2)+','+yv(0)+' '+pts.join(' ')+' '+(L+gwid*(n-1)+gwid/2)+','+yv(0)+'" fill="'+CC[k%10]+'" opacity=".25"/>';if(d.type!=='scatter')o+='<polyline points="'+pts.join(' ')+'" fill="none" stroke="'+CC[k%10]+'" stroke-width="2"/>';pts.forEach(function(p){var q=p.split(',');o+='<circle cx="'+q[0]+'" cy="'+q[1]+'" r="'+(d.type==='scatter'?4:2.5)+'" fill="'+CC[k%10]+'"/>'})})}
 if(leg)S.forEach(function(s,k){var lx=L+k*110;o+='<rect x="'+lx+'" y="'+(H-14)+'" width="10" height="10" fill="'+CC[k%10]+'"/><text x="'+(lx+14)+'" y="'+(H-5)+'">'+esc(trunc(s.name,12))+'</text>'});
 return o+'</svg>'}
function drawCharts(){var gw=$('#gridwrap'),old=$('#chl');if(old)old.remove();var Lr=document.createElement('div');Lr.id='chl';Lr.style.cssText='position:absolute;left:0;top:0;width:0;height:0;z-index:6';gw.appendChild(Lr);
 (V.ch||[]).forEach(function(d){var o=document.createElement('div');o.className='chart';o.dataset.id=d.id;o.style.cssText='position:absolute;left:'+d.x+'px;top:'+d.y+'px;width:'+d.w+'px;height:'+d.h+'px;background:#fff;border:1px solid #c9d1dc;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.15)';
  o.innerHTML='<div class="chh" style="height:24px;cursor:move;background:#f3f6fb;border-radius:8px 8px 0 0;display:flex;align-items:center;justify-content:space-between;padding:0 8px;font-size:12px;user-select:none"><b>'+esc(d.title||'Graphique')+'</b><span><a href="#" data-e="1" title="Modifier">&#9998;</a> &nbsp;<a href="#" data-x="1" title="Supprimer">&#10005;</a></span></div><div class="chb">'+chartSvg(d,d.w-2,d.h-26)+'</div><div class="chz" style="position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize;background:linear-gradient(135deg,transparent 50%,#9aa5b1 50%)"></div>';
  o.addEventListener('mousedown',function(e){e.stopPropagation();var a=e.target.closest('a');if(a){e.preventDefault();if(a.dataset.x){if(confirm('Supprimer ce graphique ?'))op({op:'chart_del',id:d.id})}else chartDlg(d);return}
   var mode=e.target.classList.contains('chz')?'z':e.target.closest('.chh')?'m':null;if(!mode)return;e.preventDefault();var x0=e.clientX,y0=e.clientY,ox=d.x,oy=d.y,ow=d.w,oh=d.h,nx=ox,ny=oy,nw=ow,nh=oh;
   function mv(ev){if(mode==='m'){nx=Math.max(0,ox+ev.clientX-x0);ny=Math.max(0,oy+ev.clientY-y0);o.style.left=nx+'px';o.style.top=ny+'px'}else{nw=Math.max(200,ow+ev.clientX-x0);nh=Math.max(140,oh+ev.clientY-y0);o.style.width=nw+'px';o.style.height=nh+'px'}}
   function up(){document.removeEventListener('mousemove',mv);document.removeEventListener('mouseup',up);if(mode==='m'){if(nx!==ox||ny!==oy)op({op:'chart_move',id:d.id,x:nx,y:ny})}else if(nw!==ow||nh!==oh)op({op:'chart_move',id:d.id,x:d.x,y:d.y,w:nw,h:nh})}
   document.addEventListener('mousemove',mv);document.addEventListener('mouseup',up)});
  Lr.appendChild(o)})}
function hsl(h,s,l){var a=s*Math.min(l,1-l);function f(n){var k=(n+h/30)%12,c=l-a*Math.max(-1,Math.min(k-3,Math.min(9-k,1)));return ('0'+Math.round(255*c).toString(16)).slice(-2)}return '#'+f(0)+f(8)+f(4)}
var PAL=null;function mkPal(){if(PAL)return PAL;var o=['#000000','#434343','#666666','#999999','#b7b7b7','#cccccc','#d9d9d9','#efefef','#f3f3f3','#ffffff'],H=[0,25,45,60,120,170,200,220,270,320];[0.82,0.68,0.52,0.38,0.24].forEach(function(l){H.forEach(function(h){o.push(hsl(h,0.75,l))})});return PAL=o}
function palette(anchor,cb){var old=$('#palp');if(old)old.remove();var p=document.createElement('div');p.id='palp';var r=anchor.getBoundingClientRect();p.style.cssText='position:fixed;z-index:200;left:'+Math.max(4,Math.min(r.left,innerWidth-250))+'px;top:'+(r.bottom+4)+'px;background:#fff;border:1px solid #c9d1dc;border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.18);padding:8px;width:226px';
 p.innerHTML='<div style="display:grid;grid-template-columns:repeat(10,1fr);gap:3px">'+mkPal().map(function(c){return '<span data-c="'+c+'" title="'+c+'" style="height:18px;background:'+c+';border:1px solid #d5dbe3;border-radius:3px;cursor:pointer"></span>'}).join('')+'</div><div style="margin-top:6px;display:flex;gap:6px"><button data-none="1">Aucune</button><button data-cust="1">Personnalisée…</button></div><input type="color" id="palc" style="position:absolute;opacity:0;pointer-events:none;width:1px;height:1px">';
 document.body.appendChild(p);function close(){p.remove();document.removeEventListener('mousedown',out,true)}function out(e){if(!p.contains(e.target))close()}setTimeout(function(){document.addEventListener('mousedown',out,true)},0);
 p.onclick=function(e){var c=e.target.dataset&&e.target.dataset.c;if(c){close();cb(c)}else if(e.target.dataset.none){close();cb('')}else if(e.target.dataset.cust){var i=p.querySelector('#palc');i.onchange=function(){close();cb(i.value)};i.click()}}}
function swatchBtn(btn,val){btn.style.background=val||'#fff';btn.style.color=val?'transparent':'#6b7785';btn.textContent=val?'.':'aucune';btn.dataset.v=val||''}
function rg2(p){return colName(p.c1)+p.r1+((p.r1!==p.r2||p.c1!==p.c2)?':'+colName(p.c2)+p.r2:'')}
var CFT=[['gt','Supérieur à'],['ge','Supérieur ou égal à'],['lt','Inférieur à'],['le','Inférieur ou égal à'],['eq','Est égal à'],['ne','Est différent de'],['between','Est compris entre'],['notbetween','N\'est pas compris entre'],['contains','Le texte contient'],['notcontains','Le texte ne contient pas'],['starts','Le texte commence par'],['ends','Le texte se termine par'],['empty','Est vide'],['notempty','N\'est pas vide'],['dup','Valeurs en double'],['formula','Formule personnalisée (ex. =$B1>100)'],['scale','Échelle de couleurs']];
function cfDlg(edit){var b=box(),o=cmDlg('<h3>Mise en forme conditionnelle</h3><div id="cfl" style="max-height:140px;overflow:auto;border:1px solid #e3e7ee;border-radius:8px;margin-bottom:8px"></div><div style="font-weight:600;margin:4px 0">'+(edit?'Modifier la règle':'Nouvelle règle')+'</div><div class="cm-row">Plage <input id="cfr" style="flex:1"></div><div class="cm-row">Condition <select id="cft">'+CFT.map(function(x){return '<option value="'+x[0]+'">'+x[1]+'</option>'}).join('')+'</select></div><div class="cm-row" id="cfv"><input id="cf1" placeholder="Valeur" style="flex:1"><input id="cf2" placeholder="et" style="flex:1"></div><div class="cm-row" id="cfs">Fond <button id="cbg"></button> Texte <button id="cfc"></button> <label><input type="checkbox" id="cfb"> Gras</label> <label><input type="checkbox" id="cfi"> Italique</label> <label><input type="checkbox" id="cfx"> Barré</label></div><div class="cm-row" id="cfsc" hidden>Min <button id="s0"></button> Milieu <button id="s1"></button> Max <button id="s2"></button></div><div class="cm-row"><button class="p" id="cfok">Enregistrer la règle</button></div>');
 var bx=o.firstChild;bx.style.width='min(640px,96vw)';var st={id:edit?edit.id:'',bg:edit?edit.bg:'#f4cccc',fc:edit?edit.fc:'#990000',sc:edit&&edit.sc&&edit.sc.length?edit.sc.slice():['#ffffff','','#57bb8a']};
 function q(s){return bx.querySelector(s)}q('#cfr').value=edit?rg2(edit):rg2({r1:b.r1,c1:b.c1,r2:b.r2,c2:b.c2});if(edit){q('#cft').value=edit.type;q('#cf1').value=edit.v1;q('#cf2').value=edit.v2;q('#cfb').checked=!!edit.b;q('#cfi').checked=!!edit.i;q('#cfx').checked=!!edit.s}
 function ui(){var t=q('#cft').value;q('#cfv').style.display=(t==='empty'||t==='notempty'||t==='dup'||t==='scale')?'none':'flex';q('#cf2').style.display=(t==='between'||t==='notbetween')?'':'none';q('#cfs').style.display=t==='scale'?'none':'flex';q('#cfsc').hidden=t!=='scale';swatchBtn(q('#cbg'),st.bg);swatchBtn(q('#cfc'),st.fc);[0,1,2].forEach(function(i){swatchBtn(q('#s'+i),st.sc[i])})}
 q('#cft').onchange=ui;ui();q('#cbg').onclick=function(){palette(this,function(c){st.bg=c;ui()})};q('#cfc').onclick=function(){palette(this,function(c){st.fc=c;ui()})};[0,1,2].forEach(function(i){q('#s'+i).onclick=function(){palette(this,function(c){st.sc[i]=c;ui()})}});
 var L=q('#cfl');L.innerHTML=(V.cfr||[]).map(function(r){var lb=CFT.filter(function(x){return x[0]===r.type})[0];return '<div style="display:flex;gap:8px;align-items:center;padding:5px 8px;border-bottom:1px solid #eef1f5"><span style="width:60px;height:18px;border-radius:4px;border:1px solid #d5dbe3;background:'+(r.type==='scale'?'linear-gradient(90deg,'+(r.sc[0]||'#fff')+','+(r.sc[2]||'#57bb8a')+')':(r.bg||'#fff'))+';color:'+(r.fc||'#000')+';font-size:11px;text-align:center">Aa</span><span style="flex:1">'+esc(rg2(r))+' — '+esc(lb?lb[1]:r.type)+(r.v1!==''?' '+esc(r.v1):'')+'</span><a href="#" data-ed="'+r.id+'">modifier</a><a href="#" data-del="'+r.id+'">supprimer</a></div>'}).join('')||'<div style="padding:8px;color:#6b7785">Aucune règle sur cette feuille.</div>';
 L.onclick=function(e){var a=e.target.closest('a');if(!a)return;e.preventDefault();if(a.dataset.del){o.remove();op({op:'cf_del',id:a.dataset.del})}else{var r=(V.cfr||[]).filter(function(x){return x.id===a.dataset.ed})[0];o.remove();cfDlg(r)}};
 q('#cfok').onclick=function(){var p=parseA1(q('#cfr').value);if(!p){alert('Plage invalide (ex. A1:C20)');return}var t=q('#cft').value;o.remove();op({op:'cf_set',rule:{id:st.id,type:t,r1:p.r1,c1:p.c1,r2:Math.min(p.r2,5000),c2:p.c2,v1:q('#cf1').value,v2:q('#cf2').value,bg:st.bg,fc:st.fc,b:q('#cfb').checked,i:q('#cfi').checked,s:q('#cfx').checked,sc:st.sc}})}}
function tbDlg(alt){var b=box(),t=tbAt(b.r1,b.c1),o=cmDlg('<h3>'+(alt?'Couleurs en alternance':'Convertir en tableau')+'</h3><div class="cm-row">Plage <input id="tbr" style="flex:1"></div><div class="cm-row">Style <select id="tbs"><option value="blue">Bleu</option><option value="green">Vert</option><option value="gray">Gris</option><option value="orange">Orange</option><option value="purple">Violet</option><option value="red">Rouge</option></select></div><div class="cm-row"><label><input type="checkbox" id="tbh" checked> La première ligne est un en-tête</label></div>'+(alt?'':'<div class="cm-row"><label><input type="checkbox" id="tbf" checked> Ajouter des boutons de filtre</label></div>')+'<div class="cm-row"><button class="p" id="tbok">Appliquer</button>'+(t?'<button id="tbdel">Supprimer le tableau</button>':'')+'</div>');
 var bx=o.firstChild;function q(s){return bx.querySelector(s)}q('#tbr').value=t?rg2(t):rg2(b);if(t){q('#tbs').value=t.style;q('#tbh').checked=t.header}
 q('#tbok').onclick=function(){var p=parseA1(q('#tbr').value);if(!p){alert('Plage invalide');return}o.remove();op({op:'table',r:p.r1,c:p.c1,nr:p.r2-p.r1+1,nc:p.c2-p.c1+1,style:q('#tbs').value,header:q('#tbh').checked,filter:!alt&&q('#tbf')&&q('#tbf').checked})};
 if(t)q('#tbdel').onclick=function(){o.remove();op({op:'tabledel',id:t.id})}}
function chartDlg(edit){var b=box(),o=cmDlg('<h3>'+(edit?'Modifier le graphique':'Insérer un graphique')+'</h3><div class="cm-row">Type <select id="cht"><option value="column">Colonnes</option><option value="stacked">Colonnes empilées</option><option value="bar">Barres</option><option value="line">Courbes</option><option value="area">Aires</option><option value="pie">Secteurs</option><option value="scatter">Nuage de points</option></select></div><div class="cm-row">Plage <input id="chr" style="flex:1"></div><div class="cm-row"><label><input type="checkbox" id="chh" checked> Première ligne = en-têtes (noms des séries)</label></div><div class="cm-row"><label><input type="checkbox" id="chl2" checked> Première colonne = libellés</label></div><div class="cm-row">Titre <input id="cht2" style="flex:1"></div><div class="cm-row"><button class="p" id="chok">'+(edit?'Enregistrer':'Insérer')+'</button></div>');
 var bx=o.firstChild;function q(s){return bx.querySelector(s)}q('#chr').value=edit?rg2(edit):rg2(b);if(edit){q('#cht').value=edit.type;q('#chh').checked=edit.hdr;q('#chl2').checked=edit.lbl;q('#cht2').value=edit.title}
 q('#chok').onclick=function(){var p=parseA1(q('#chr').value);if(!p){alert('Plage invalide');return}var c={type:q('#cht').value,r1:p.r1,c1:p.c1,r2:p.r2,c2:p.c2,hdr:q('#chh').checked,lbl:q('#chl2').checked,title:q('#cht2').value};if(edit){c.id=edit.id;c.x=edit.x;c.y=edit.y;c.w=edit.w;c.h=edit.h}else{var gw=$('#gridwrap');c.x=gw.scrollLeft+80;c.y=gw.scrollTop+60}o.remove();op({op:edit?'chart_edit':'chart_add',chart:c})}}
function nmDlg(){var b=box(),o=cmDlg('<h3>Plages nommées</h3><div id="nml" style="max-height:160px;overflow:auto;border:1px solid #e3e7ee;border-radius:8px;margin-bottom:8px"></div><div class="cm-row">Nom <input id="nmn" placeholder="ex. Recettes" style="flex:1"></div><div class="cm-row">Plage <input id="nmr" style="flex:1"></div><div class="cm-row"><button class="p" id="nmok">Ajouter / remplacer</button></div><p class="mut">Utilisation : <code>=SOMME(Recettes)</code>. La plage est sur la feuille courante.</p>');
 var bx=o.firstChild;function q(s){return bx.querySelector(s)}q('#nmr').value=rg2(b);var L=q('#nml');L.innerHTML=(V.names||[]).map(function(n){return '<div style="display:flex;gap:8px;padding:5px 8px;border-bottom:1px solid #eef1f5"><b style="flex:1">'+esc(n.name)+'</b><span>'+esc(n.sheet)+'!'+rg2(n)+'</span><a href="#" data-n="'+esc(n.name)+'">supprimer</a></div>'}).join('')||'<div style="padding:8px;color:#6b7785">Aucune plage nommée.</div>';
 L.onclick=function(e){var a=e.target.closest('a');if(!a)return;e.preventDefault();o.remove();op({op:'name_del',name:a.dataset.n})};
 q('#nmok').onclick=function(){var p=parseA1(q('#nmr').value),n=q('#nmn').value.trim();if(!p||!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(n)||/^[A-Za-z]{1,3}[0-9]+$/.test(n)){alert('Nom (lettres, chiffres, _ ; pas une adresse de cellule) et plage valides requis');return}o.remove();op({op:'name_set',name:n,r1:p.r1,c1:p.c1,r2:p.r2,c2:p.c2})}}
function filterPop(c,anchor){var f=V.flt;if(!f)return;var old=$('#fpop');if(old)old.remove();var ex=(f.cols&&f.cols[c])||[],vals=[],seen={};for(var r=f.r1+1;r<=Math.min(f.r2,V.rows);r++){var d=V.disp[r-1][c-1];if(!seen[d]){seen[d]=1;vals.push(d)}}vals.sort(function(a,b){var x=parseFloat(a.replace(',','.')),y=parseFloat(b.replace(',','.'));if(!isNaN(x)&&!isNaN(y))return x-y;return a.localeCompare(b)});
 var p=document.createElement('div');p.id='fpop';var rc=anchor.getBoundingClientRect();p.style.cssText='position:fixed;z-index:200;left:'+Math.max(4,Math.min(rc.left,innerWidth-260))+'px;top:'+(rc.bottom+4)+'px;background:#fff;border:1px solid #c9d1dc;border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.18);padding:8px;width:240px';
 p.innerHTML='<div style="display:flex;gap:6px;margin-bottom:6px"><button data-s="a">Trier A→Z</button><button data-s="d">Z→A</button></div><input id="fps" placeholder="Rechercher" style="width:100%;margin-bottom:4px"><div style="display:flex;gap:8px;font-size:12px;margin-bottom:4px"><a href="#" data-all="1">Tout</a><a href="#" data-none="1">Aucun</a></div><div id="fpl" style="max-height:200px;overflow:auto;border:1px solid #eef1f5;border-radius:6px;padding:4px"></div><div style="margin-top:8px;display:flex;gap:6px;justify-content:flex-end"><button id="fpc">Annuler</button><button class="p" id="fpo">OK</button></div>';document.body.appendChild(p);
 function draw(){var q=p.querySelector('#fps').value.toLowerCase();p.querySelector('#fpl').innerHTML=vals.filter(function(v){return !q||v.toLowerCase().indexOf(q)>=0}).map(function(v){return '<label style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><input type="checkbox" data-v="'+esc(v)+'"'+(ex.indexOf(v)<0?' checked':'')+'> '+(v===''?'(vide)':esc(v))+'</label>'}).join('')}
 draw();p.querySelector('#fps').oninput=function(){syncSel();draw()};function syncSel(){[].forEach.call(p.querySelectorAll('#fpl input'),function(i){var v=i.dataset.v,k=ex.indexOf(v);if(i.checked&&k>=0)ex.splice(k,1);else if(!i.checked&&k<0)ex.push(v)})}
 function close(){p.remove();document.removeEventListener('mousedown',out,true)}function out(e){if(!p.contains(e.target))close()}setTimeout(function(){document.addEventListener('mousedown',out,true)},0);
 p.onclick=function(e){var t=e.target;if(t.dataset.all){e.preventDefault();ex.length=0;draw()}else if(t.dataset.none){e.preventDefault();vals.forEach(function(v){if(ex.indexOf(v)<0)ex.push(v)});draw()}else if(t.dataset.s){close();op({op:'sort',col:c,asc:t.dataset.s==='a',header:true,r1:f.r1+1,r2:f.r2,c1:f.c1,c2:f.c2})}else if(t.id==='fpc')close();else if(t.id==='fpo'){syncSel();close();op({op:'filtercol',col:c,excl:ex})}}}
function mkFilter(){var b=box(),p=b;if(b.r1===b.r2&&b.c1===b.c2){var r2=1;for(var r=1;r<=V.rows;r++){for(var c=1;c<=V.cols;c++)if(V.disp[r-1][c-1]!==''){r2=r;break}}var lc=1,lr=1;for(r=1;r<=V.rows;r++)for(c=1;c<=V.cols;c++)if(V.disp[r-1][c-1]!==''){if(r>lr)lr=r;if(c>lc)lc=c}p={r1:1,c1:1,r2:lr,c2:lc}}if(p.r2<=p.r1){toast('Sélectionnez au moins deux lignes de données');return}op({op:'filter',on:1,r1:p.r1,c1:p.c1,r2:p.r2,c2:p.c2})}
function hideSel(axis){var b=box();if(axis==='r')op({op:'hide',axis:'r',at:b.r1,n:b.r2-b.r1+1});else op({op:'hide',axis:'c',at:b.c1,n:b.c2-b.c1+1})}

function fz(r,c){op({op:'freeze',fr:r,fc:c})}
function openScript(){api('proj_ext',{ss:SS}).then(function(r){if(r.error){alert(r.error);return}if(r.created)toast('Projet de script créé et lié à ce classeur');V.isActive=true;V.scriptName=r.name;renderMenus();gsTab('code',r.id)})}
var showF=false;
var ACT={cfd:function(){cfDlg()},tbd:function(){tbDlg(false)},alt:function(){tbDlg(true)},chd:function(){chartDlg()},nmd:function(){nmDlg()},fl1:function(){mkFilter()},fl0:function(){op({op:'filter',on:0})},hr1:function(){hideSel('r')},hc1:function(){hideSel('c')},sa:function(){op({op:'showall',axis:'r'}).then(function(){return op({op:'showall',axis:'c'})})},fn:function(){fnDlg()},showf:function(){showF=!showF;renderMenus();renderGrid()},tB:function(){ftog('b')},tI:function(){ftog('i')},tU:function(){ftog('u')},tS:function(){ftog('s')},fX:function(){$('#tfX').click()},
 mg:function(){var b=box();op({op:'merge',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})},umg:function(){var b=box();op({op:'merge',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1,un:1})},
 bAll:function(){bd('all')},bOut:function(){bd('out')},bBot:function(){bd('bottom')},bNone:function(){bd('none')},hf1:function(){fset({hf:1})},hf0:function(){fset({hf:0})},dvd:function(){dvDlg()},frd:function(){frDlg()},
 share:function(){shareDlg(SS)},lock:function(){shareDlg(SS)},rename:function(){$('#title').focus();$('#title').select()},loc:function(){op({op:'locale',v:V.locale==='en'?'fr':'en'})},csv:function(){location.href=$('#bCsv').href},mailtab:function(){gsTab('mail')},vers:function(){versDlg()},
 undo:function(){$('#bUn').click()},redo:function(){$('#bRe').click()},fd:function(){$('#bFd').click()},fr:function(){$('#bFr').click()},clr:function(){var b=box();op({op:'clear',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})},
 fzR0:function(){fz(0,V.frozenCols||0)},fzR1:function(){fz(1,V.frozenCols||0)},fzR2:function(){fz(2,V.frozenCols||0)},fzRs:function(){fz(sel.r,V.frozenCols||0)},fzC0:function(){fz(V.frozenRows||0,0)},fzC1:function(){fz(V.frozenRows||0,1)},fzC2:function(){fz(V.frozenRows||0,2)},fzCs:function(){fz(V.frozenRows||0,sel.c)},
 ir1:function(){$('#bIr1').click()},ir2:function(){$('#bIr2').click()},ic1:function(){$('#bIc1').click()},ic2:function(){$('#bIc2').click()},ns:function(){$('#addS').click()},sa:function(){$('#bSa').click()},sz:function(){$('#bSz').click()},prot:function(){protDlg()},script:openScript};
function applyFreeze(){var g=$('#g');if(!g)return;var fr=Math.min(V.frozenRows||0,V.rows),fc=Math.min(V.frozenCols||0,V.cols),i,j,c,row,t=g.rows[0].offsetHeight,lefts=[0],l=44;
 for(j=1;j<=fc;j++){lefts[j]=l;l+=g.rows[0].cells[j].offsetWidth}
 for(j=1;j<=fc;j++){c=g.rows[0].cells[j];c.style.position='sticky';c.style.left=lefts[j]+'px';c.style.zIndex=4;if(j===fc)c.classList.add('fzcl')}
 for(i=1;i<g.rows.length;i++){row=g.rows[i];var isF=i<=fr;
  if(isF){for(j=0;j<row.cells.length;j++){c=row.cells[j];c.style.position='sticky';c.style.top=t+'px';if(j>=1)c.classList.add('fzr');if(j>=1&&j<=fc){c.style.left=lefts[j]+'px';c.style.zIndex=3}else if(j===0){c.style.left='0';c.style.zIndex=3}else c.style.zIndex=2;if(i===fr)c.classList.add('fzrl')}}
  for(j=1;j<=fc;j++){c=row.cells[j];if(!isF){c.style.position='sticky';c.style.left=lefts[j]+'px';c.style.zIndex=1;c.classList.add('fzc')}if(j===fc)c.classList.add('fzcl')}
  if(isF)t+=row.offsetHeight}}
function applyProt(){var g=$('#g');if(!g||!V.prot)return;V.prot.forEach(function(p){if(p.pass)return;var r1=p.whole?1:p.r1,r2=p.whole?V.rows:Math.min(p.r2,V.rows),c1=p.whole?1:p.c1,c2=p.whole?V.cols:Math.min(p.c2,V.cols),r,c;for(r=r1;r<=r2;r++){var rw=g.rows[r];if(!rw)continue;for(c=c1;c<=c2;c++)if(rw.cells[c])rw.cells[c].classList.add('prot')}})}
function parseA1(t){t=String(t||'').toUpperCase().replace(/\$/g,'').replace(/\s/g,'');var m;function cn(s){var n=0;for(var i=0;i<s.length;i++)n=n*26+s.charCodeAt(i)-64;return n}
 if((m=/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(t)))return{r1:+m[2],c1:cn(m[1]),r2:m[4]?+m[4]:+m[2],c2:m[3]?cn(m[3]):cn(m[1])};
 if((m=/^([A-Z]+):([A-Z]+)$/.exec(t)))return{r1:1,c1:cn(m[1]),r2:5000,c2:cn(m[2])};
 if((m=/^(\d+):(\d+)$/.exec(t)))return{r1:+m[1],c1:1,r2:+m[2],c2:200};return null}
function a1of(p){return p.whole?'Feuille entière':colName(p.c1)+p.r1+((p.r1!==p.r2||p.c1!==p.c2)?':'+colName(p.c2)+p.r2:'')}
function protDlg(){Promise.all([api('mail_users'),api('share_get?id='+SS)]).then(function(rs){var users=rs[0].users||[],sg=rs[1],perm=(sg.permAdmins||[]).map(function(p){return p.id});
 var o=cmDlg('');var box0=o.firstChild;box0.style.width='min(640px,96vw)';var editing=null;
 function q(s){return box0.querySelector(s)}
 function drawList(){var h='<h3>Protéger des feuilles et des plages</h3><div style="color:#6b7785;margin-bottom:6px">Feuille « '+esc(V.sheets[V.active].name)+' »</div>';
  if(!V.prot.length)h+='<p style="color:#6b7785">Aucune protection sur cette feuille.</p>';
  h+=V.prot.map(function(p){return '<div class="cm-row" style="border-bottom:1px solid #eef1f5;padding-bottom:6px"><span style="flex:1"><b>'+esc(a1of(p))+'</b> '+esc(p.desc)+'<br><span style="color:#6b7785">'+(p.warn?'Avertissement seulement':p.editors.length?p.editors.length+' éditeur(s) autorisé(s)':'Propriétaire seul')+(p.hasPw?' · code de déverrouillage':'')+'</span></span>'+(!p.pass&&p.hasPw?'<button data-un="'+p.id+'">Déverrouiller…</button>':'')+(sg.canManage?'<button data-ed="'+p.id+'">Modifier</button><button data-dl="'+p.id+'">Supprimer</button>':'')+'</div>'}).join('');
  if(sg.canManage){var b=box();h+='<div class="cm-row"><button class="p" id="pAdd">+ Ajouter une protection</button></div>';
   h+='<div style="margin-top:10px;border-top:1px solid #e3e7ec;padding-top:8px"><b>Qui peut modifier les autorisations</b> <span style="color:#6b7785">(partage et protections)</span><div style="max-height:110px;overflow:auto;margin:4px 0">'+users.map(function(u){return '<label style="display:block"><input type="checkbox" data-pa="'+esc(u.id)+'"'+(perm.indexOf(u.id)>=0?' checked':'')+'> '+esc(u.name)+' <span style="color:#6b7785">'+esc(u.email||u.username)+'</span></label>'}).join('')+'</div><div style="color:#6b7785">Aucune case cochée = le propriétaire uniquement. Le super administrateur peut toujours tout modifier.</div><div class="cm-row"><button id="pPerm">Enregistrer ces autorisations</button></div></div>'}
  else h+='<p style="color:#6b7785">Seules les personnes autorisées à modifier les autorisations peuvent créer ou changer des protections.</p>';
  h+='<div class="cm-row" style="justify-content:flex-end"><button id="pX">Fermer</button></div>';box0.innerHTML=h;
  q('#pX').onclick=function(){o.remove()};
  var a=q('#pAdd');if(a)a.onclick=function(){var b=box();editing={id:null,whole:false,warn:false,desc:'',editors:[],r1:b.r1,c1:b.c1,r2:b.r2,c2:b.c2};drawForm()};
  var pp=q('#pPerm');if(pp)pp.onclick=function(){var ids=[].map.call(box0.querySelectorAll('input[data-pa]:checked'),function(x){return x.dataset.pa});api('perm_set',{id:SS,ids:ids}).then(function(r){if(r.error)alert(r.error);else{perm=ids;toast('Autorisations enregistrées')}})};
  [].forEach.call(box0.querySelectorAll('button[data-ed]'),function(b){b.onclick=function(){editing=JSON.parse(JSON.stringify(V.prot.filter(function(p){return p.id===b.dataset.ed})[0]));drawForm()}});
  [].forEach.call(box0.querySelectorAll('button[data-dl]'),function(b){b.onclick=function(){if(confirm('Supprimer cette protection ?'))api('prot_del',{ss:SS,sheet:V.active,pid:b.dataset.dl}).then(function(){load().then(drawList)})}});
  [].forEach.call(box0.querySelectorAll('button[data-un]'),function(b){b.onclick=function(){var c=prompt('Code de déverrouillage :');if(c===null)return;api('prot_unlock',{ss:SS,sheet:V.active,pid:b.dataset.un,code:c}).then(function(r){if(r.error)alert(r.error);else load().then(drawList)})}})}
 function drawForm(){var p=editing;var h='<h3>'+(p.id?'Modifier la protection':'Nouvelle protection')+'</h3><div class="cm-row">Description <input id="fD" value="'+esc(p.desc)+'" style="flex:1"></div><div class="cm-row">Plage <input id="fR" value="'+esc(p.whole?'':a1of(p))+'" placeholder="ex. A1:D20, B:B, 3:5" style="flex:1"><label><input type="checkbox" id="fW"'+(p.whole?' checked':'')+'> Feuille entière</label></div>';
  h+='<div class="cm-row"><label><input type="radio" name="fM" value="r"'+(!p.warn?' checked':'')+'> Restreindre qui peut modifier cette plage</label></div><div class="cm-row"><label><input type="radio" name="fM" value="w"'+(p.warn?' checked':'')+'> Afficher un avertissement lors de la modification</label></div>';
  h+='<div id="fEd"><b>Éditeurs autorisés</b> <span style="color:#6b7785">(le propriétaire et le super administrateur le sont toujours)</span><div style="max-height:130px;overflow:auto;margin:4px 0">'+users.map(function(u){return '<label style="display:block"><input type="checkbox" data-ue="'+esc(u.id)+'"'+(p.editors.indexOf(u.id)>=0?' checked':'')+'> '+esc(u.name)+' <span style="color:#6b7785">'+esc(u.email||u.username)+'</span></label>'}).join('')+'</div></div>';
  h+='<div class="cm-row">Code de déverrouillage (type Excel) <input id="fP" type="password" placeholder="'+(p.hasPw?'(inchangé)':'facultatif')+'" style="flex:1">'+(p.hasPw?'<label><input type="checkbox" id="fPx"> retirer</label>':'')+'</div><div class="cm-err" id="fE"></div><div class="cm-row" style="justify-content:flex-end"><button id="fC">Annuler</button><button class="p" id="fS">Enregistrer</button></div>';
  box0.innerHTML=h;q('#fC').onclick=drawList;
  function sync(){q('#fEd').style.display=box0.querySelector('input[name=fM]:checked').value==='r'?'':'none'}[].forEach.call(box0.querySelectorAll('input[name=fM]'),function(x){x.onchange=sync});sync();
  q('#fS').onclick=function(){var whole=q('#fW').checked,r=parseA1(q('#fR').value);if(!whole&&!r){q('#fE').textContent='Plage invalide (exemples : A1:D20, B:B, 3:5).';return}
   var pr={id:p.id,whole:whole,desc:q('#fD').value,warn:box0.querySelector('input[name=fM]:checked').value==='w',editors:[].map.call(box0.querySelectorAll('input[data-ue]:checked'),function(x){return x.dataset.ue})};
   if(!whole){pr.r1=r.r1;pr.c1=r.c1;pr.r2=r.r2;pr.c2=r.c2}
   var pw=q('#fP').value;if(pw)pr.pw=pw;else if(q('#fPx')&&q('#fPx').checked)pr.pw='';
   api('prot_set',{ss:SS,sheet:V.active,prot:pr}).then(function(x){if(x.error)q('#fE').textContent=x.error;else load().then(drawList)})}}
 drawList()})}
function menuItems(items){return items.map(function(it){return it.sep?'<hr>':it.sub?'<div style="font-weight:600;color:var(--mut)">'+esc(it.label)+'</div>'+menuItems(it.sub):'<div data-fn="'+esc(it.fn)+'">'+esc(it.label)+'</div>'}).join('')}
$('#menus').addEventListener('click',function(e){var m=e.target.closest('.menu');if(!m)return;var a=e.target.closest('[data-a]');if(a){m.classList.remove('open');var f=ACT[a.dataset.a];if(f)f();return}var d=e.target.closest('[data-fn]');if(d){m.classList.remove('open');runFn(d.dataset.fn)}else{document.querySelectorAll('.menu.open').forEach(function(x){if(x!==m)x.classList.remove('open')});m.classList.toggle('open')}});
document.addEventListener('click',function(e){if(!e.target.closest('.menu'))document.querySelectorAll('.menu.open').forEach(function(m){m.classList.remove('open')})});
function runFn(fn){var b=box();$('#toast').textContent='Exécution de '+fn+'…';$('#toast').style.display='block';
  api('sheet_run',{ss:SS,fn:fn,sel:{sheet:V.sheets[V.active].name,r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1}}).then(function(r){$('#toast').style.display='none';var ev=r.ui||[];
    if(r.out&&r.out.ok===false)ev.unshift({kind:'alert',title:'Erreur dans '+fn+'()',msg:r.out.error});
    load().then(function(){if(ev.length)showUi(ev)})})}
function showUi(ev){uiQ=uiQ.concat(ev);pump()}
function pump(){if(!document.getElementById('modal').hidden)return;var e=uiQ.shift();if(!e)return;
  if(e.kind==='toast'){var t=$('#toast');t.textContent=e.msg;t.style.display='block';setTimeout(function(){t.style.display='none'},3500);pump()}
  else if(e.kind==='alert'){$('#mc').innerHTML='<h3 style="margin:0 0 8px">'+esc(e.title||'Message')+'</h3><div style="white-space:pre-wrap">'+esc(e.msg)+'</div><div style="text-align:right;margin-top:14px"><button class="primary" id="okb">OK</button></div>';$('#modal').hidden=false;$('#okb').onclick=function(){$('#modal').hidden=true;pump()};$('#okb').focus()}
  else if(e.kind==='dialog'){$('#mc').className='card dlg';$('#mc').style.width=Math.min(+e.w||600,window.innerWidth-40)+'px';$('#mc').innerHTML='<div class="top" style="padding:0 0 8px;border:0;background:none"><b>'+esc(e.title||'')+'</b><span class="sep"></span><button id="okb">×</button></div><iframe sandbox="allow-scripts allow-same-origin allow-forms allow-modals" style="height:'+Math.min(+e.h||400,window.innerHeight-160)+'px"></iframe>';$('#modal').hidden=false;$('#mc iframe').srcdoc=e.html;$('#okb').onclick=function(){$('#modal').hidden=true;$('#mc').className='card';$('#mc').style.width='';pump()}}
  else if(e.kind==='sidebar'){$('#side').style.display='flex';$('#sidet').textContent=e.title||'';$('#sidef').srcdoc=e.html;pump()}else pump()}
$('#sideX').onclick=function(){$('#side').style.display='none';$('#sidef').srcdoc=''};
document.getElementById('modal').addEventListener('click',function(e){if(e.target===this&&$('#okb')){}});
gw.addEventListener('contextmenu',function(e){var t=e.target.closest('td');if(!t)return;e.preventDefault();var r=+t.dataset.r,c=+t.dataset.c,b=box();if(r<b.r1||r>b.r2||c<b.c1||c>b.c2)select(r,c,false);
 var items=[['Insérer une ligne au-dessus','bIr1'],['Insérer une ligne en dessous','bIr2'],['Supprimer la ou les lignes','bDr'],['Insérer une colonne à gauche','bIc1'],['Insérer une colonne à droite','bIc2'],['Supprimer la ou les colonnes','bDc'],['Effacer le contenu','clr'],['Trier la colonne A→Z','bSa'],['Trier la colonne Z→A','bSz']];
 var m=$('#ctx');m.innerHTML=items.map(function(i){return '<div data-b="'+i[1]+'">'+i[0]+'</div>'}).join('');m.style.left=Math.min(e.clientX,innerWidth-230)+'px';m.style.top=Math.min(e.clientY,innerHeight-300)+'px';m.style.display='block'});
$('#ctx').addEventListener('click',function(e){var d=e.target.closest('[data-b]');if(!d)return;this.style.display='none';if(d.dataset.b==='clr'){var b=box();op({op:'clear',r:b.r1,c:b.c1,nr:b.r2-b.r1+1,nc:b.c2-b.c1+1})}else $('#'+d.dataset.b).click()});
document.addEventListener('mousedown',function(e){if(!e.target.closest('#ctx'))$('#ctx').style.display='none'});
function markOthers(){marked.forEach(function(td){td.style.boxShadow='';td.title=''});marked=[];var g=$('#g');if(!g)return;PR.forEach(function(p){if(p.sheet!==V.active)return;var td=cell(p.r,p.c);if(td){td.style.boxShadow='inset 0 0 0 2px '+p.color;td.title=p.name;marked.push(td)}});
 $('#who').innerHTML=PR.map(function(p){return '<span class="cm-av" style="background:'+p.color+'" title="'+esc(p.name)+' consulte ce fichier">'+esc(p.name.charAt(0).toUpperCase())+'</span>'}).join('')}
function poll(){if(document.hidden||!V||editing||drag||fill||rz)return;api('sheet_poll?ss='+SS+'&sheet='+V.active+'&r='+sel.r+'&c='+sel.c).then(function(r){if(r.error)return;if(r.canEdit!==undefined&&r.canEdit!==V.canEdit){V.canEdit=r.canEdit;document.body.classList.toggle('ro',!r.canEdit);renderBanner();paint()}PR=r.others||[];if(r.v!==V.v)load();else markOthers()})}
setInterval(poll,2000);
api('me').then(function(m){ME2=m;if(V)renderMenus()});
load().then(function(){if(!V)return;gw.focus();return api('sheet_open?ss='+SS)}).then(function(r){if(!r||!V)return;V.menus=r.menus;V.isActive=r.isActive;V.scriptName=r.project?r.project.name:null;renderMenus();renderBanner();if(r.ui&&r.ui.length)showUi(r.ui)});
</script></body></html>`.replace('__CSS__', () => PAGE_CSS).replace('</body>', () => COMMON_JS + '</body>');
}

function FORM_EDIT_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Formulaire — GAS Manager</title><style>__CSS__
body{background:#f1ecf7}.top{background:#fff}
main{max-width:760px;margin:0 auto;padding:16px 12px 60px}
.q{background:#fff;border:1px solid var(--line);border-left:5px solid #673ab7;border-radius:8px;padding:14px;margin:12px 0}
.q input.t{width:100%;font-size:15px;margin-bottom:6px}.q .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px}
.q textarea{width:100%;font:13px ui-monospace,Menlo,monospace;min-height:70px}
.hd{background:#fff;border:1px solid var(--line);border-top:9px solid #673ab7;border-radius:8px;padding:16px}.hd input{width:100%;font-size:22px;border:0;border-bottom:1px solid var(--line);border-radius:0;padding:4px 0}.hd textarea{width:100%;border:0;border-bottom:1px solid var(--line);border-radius:0;margin-top:8px}
.tabs{display:flex;gap:4px}.tabs button{border:0;background:transparent;padding:8px 14px;border-bottom:3px solid transparent;border-radius:0}.tabs button.on{border-bottom-color:#673ab7;color:#673ab7;font-weight:600}
table{border-collapse:collapse;background:#fff}td,th{border:1px solid var(--line);padding:4px 8px;font-size:13px;text-align:left;vertical-align:top}th{background:#f1f3f6}
.box{background:#fff;border:1px solid var(--line);border-radius:8px;padding:14px;margin:12px 0}
</style></head><body>
<div class="top"><a class="logo" href="/drive">GAS Manager · Formulaire</a><div class="tabs"><button data-t="q" class="on">Questions</button><button data-t="r">Réponses <span id="cnt"></span></button><button data-t="s">Paramètres</button></div><span class="sep"></span><span class="mut" id="st"></span><a class="btn primary" id="prev" target="_blank">Aperçu / Répondre</a><button id="bShare">Partager</button><a class="btn" href="/drive">Mon Drive</a></div>
<main id="main"></main>
<script>
function $(s){return document.querySelector(s)}
function esc(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var api=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
var ID=location.pathname.split('/')[3],F=null,T='q',timer=null;
var TYPES={TEXT:'Réponse courte',PARAGRAPH_TEXT:'Paragraphe',MULTIPLE_CHOICE:'Choix multiples',CHECKBOX:'Cases à cocher',LIST:'Liste déroulante',DATE:'Date',TIME:'Heure',SCALE:'Échelle linéaire',SIGNATURE:'Signature',SCAN:'Scan (code-barres / QR)',SECTION_HEADER:'Titre / section'};
function st(t){$('#st').textContent=t}
function save(){clearTimeout(timer);st('Modification…');timer=setTimeout(function(){api('form_save',{id:ID,title:F.title,description:F.description,questions:F.questions,accepting:F.accepting,confirmation:F.confirmation,requireLogin:!!F.requireLogin,afterSubmit:F.afterSubmit,restartDelay:F.restartDelay,openAt:F.openAt||'',closeAt:F.closeAt||'',dailyFrom:F.dailyFrom||'',dailyTo:F.dailyTo||''}).then(function(r){st(r.error?'Erreur : '+r.error:'Enregistré '+new Date().toTimeString().slice(0,8))})},600)}
function rid(){return 'q'+Math.random().toString(16).slice(2,10)}
function load(){return api('form_get?id='+ID).then(function(f){if(f.locked){unlockDlg(ID,f.locked);return}if(f.error){$('#main').innerHTML='<p>'+esc(f.error)+'</p>';return}F=f;document.title=f.title+' — GAS Manager';$('#prev').href='/forms/d/'+ID+'/viewform';show(T)})}
document.querySelector('.tabs').addEventListener('click',function(e){var b=e.target.closest('button');if(b){T=b.dataset.t;document.querySelectorAll('.tabs button').forEach(function(x){x.classList.toggle('on',x===b)});if(T!=='q')load();else show('q')}});
function qHtml(q,i){var opt=(q.type==='MULTIPLE_CHOICE'||q.type==='CHECKBOX'||q.type==='LIST');
  return '<div class="q" data-i="'+i+'"><input class="t" data-f="title" placeholder="'+(q.type==='SECTION_HEADER'?'Titre de la section':'Question')+'" value="'+esc(q.title)+'">'+
  '<input data-f="help" style="width:100%" placeholder="Description (facultatif)" value="'+esc(q.help)+'">'+
  '<div class="row"><select data-f="type">'+Object.keys(TYPES).map(function(k){return '<option value="'+k+'"'+(k===q.type?' selected':'')+'>'+TYPES[k]+'</option>'}).join('')+'</select>'+
  (q.type!=='SECTION_HEADER'?'<label><input type="checkbox" data-f="required"'+(q.required?' checked':'')+'> Obligatoire</label>':'')+
  '<span class="sep" style="flex:1"></span><button data-a="up">↑</button><button data-a="down">↓</button><button data-a="dup">Dupliquer</button><button data-a="del">Supprimer</button></div>'+
  (opt?'<div class="mut" style="margin-top:8px">Options (une par ligne) — ID utilisables dans le code via setChoiceValues()</div><textarea data-f="options">'+esc((q.options||[]).join('\n'))+'</textarea>':'')+
  (q.type==='SCALE'?'<div class="row">De <select data-f="low"><option'+(q.low===0?' selected':'')+'>0</option><option'+(q.low!==0?' selected':'')+'>1</option></select> à <select data-f="high">'+[2,3,4,5,6,7,8,9,10].map(function(n){return '<option'+(n===(q.high||5)?' selected':'')+'>'+n+'</option>'}).join('')+'</select><input data-f="lowLabel" placeholder="Libellé min." value="'+esc(q.lowLabel)+'"><input data-f="highLabel" placeholder="Libellé max." value="'+esc(q.highLabel)+'"></div>':'')+'</div>'}
function show(t){var m=$('#main');$('#cnt').textContent=F.responses.length?'('+F.responses.length+')':'';
  if(t==='q'){m.innerHTML='<div class="hd"><input id="ft" placeholder="Titre du formulaire" value="'+esc(F.title)+'"><textarea id="fd" rows="2" placeholder="Description du formulaire">'+esc(F.description)+'</textarea></div><div id="qs">'+F.questions.map(qHtml).join('')+'</div><p><button class="primary" id="addq">+ Ajouter une question</button></p>';
    $('#ft').oninput=function(){F.title=this.value;save()};$('#fd').oninput=function(){F.description=this.value;save()};$('#addq').onclick=function(){F.questions.push({id:rid(),type:'TEXT',title:'',help:'',required:false,options:[]});save();show('q')}}
  else if(t==='r'){var qs=F.questions.filter(function(q){return q.type!=='SECTION_HEADER'});
    var h='<div class="box"><b>'+F.responses.length+' réponse(s)</b> <button id="clr">Supprimer toutes les réponses</button> <button id="rf">Actualiser</button></div>';
    h+='<div class="box" id="dest"></div>';
    h+='<div style="overflow:auto"><table><tr><th>Horodateur</th>'+qs.map(function(q){return '<th>'+esc(q.title)+'</th>'}).join('')+'</tr>'+F.responses.map(function(r){return '<tr><td>'+new Date(r.ts).toLocaleString('fr-FR')+'</td>'+qs.map(function(q){var v=r.answers[q.id];return '<td>'+(q.type==='SIGNATURE'&&v?'<img style="height:44px;background:#fff;border:1px solid #d5dbe3" src="/forms/d/'+ID+'/sig/'+r.id+'/'+q.id+'.png">':esc(Array.isArray(v)?v.join(', '):v))+'</td>'}).join('')+'</tr>'}).join('')+'</table></div>';
    m.innerHTML=h;$('#clr').onclick=function(){if(confirm('Supprimer toutes les réponses ?'))api('form_clear',{id:ID}).then(load)};$('#rf').onclick=load;
    var d=$('#dest');if(F.destId){d.innerHTML='Réponses liées au classeur : <a target="_blank" href="/spreadsheets/d/'+F.destId+'/edit">ouvrir la feuille de calcul</a> <span class="mut">(ID : '+esc(F.destId)+')</span> <button id="unl">Délier</button>';$('#unl').onclick=function(){api('form_dest',{id:ID}).then(load)}}
    else{d.innerHTML='<b>Feuille de calcul de destination</b> <span class="mut">— nécessaire pour les déclencheurs liés à une feuille et <code>e.range</code>.</span><div style="margin-top:8px"><button class="primary" id="mk">Créer une feuille de calcul</button> ou <select id="ex"><option value="">Lier un classeur existant…</option></select> <button id="lk">Lier</button></div>';
      api('drive_list').then(function(r){$('#ex').innerHTML+=r.items.filter(function(i){return i.type==='sheet'}).map(function(i){return '<option value="'+esc(i.id)+'">'+esc(i.name)+'</option>'}).join('')});
      $('#mk').onclick=function(){api('form_dest',{id:ID,newName:F.title+' (réponses)'}).then(load)};$('#lk').onclick=function(){var v=$('#ex').value;if(v)api('form_dest',{id:ID,ssId:v}).then(load)}}}
  else{var url=location.origin+'/forms/d/'+ID+'/viewform';m.innerHTML='<div class="box"><label><input type="checkbox" id="acc"'+(F.accepting?' checked':'')+'> Accepter les réponses</label><br><label><input type="checkbox" id="rl"'+(F.requireLogin?' checked':'')+'> Exiger une connexion pour répondre (l\'e-mail du répondant est enregistré)</label><p><b>Après l\'envoi</b> <select id="as"><option value="link"'+(F.afterSubmit!=='restart'?' selected':'')+'>Afficher la confirmation avec « Envoyer une autre réponse »</option><option value="restart"'+(F.afterSubmit==='restart'?' selected':'')+'>Revenir automatiquement au formulaire vierge</option></select> <span id="rdw">après <input id="rd" type="number" min="1" max="60" style="width:60px" value="'+(F.restartDelay||3)+'"> s</span></p><p><b>Heures d\'ouverture</b><br>Ouvre le <input type="datetime-local" id="oa" value="'+esc(F.openAt||'')+'"> &nbsp; Ferme le <input type="datetime-local" id="ca" value="'+esc(F.closeAt||'')+'"><br>Chaque jour, ouvert de <input type="time" id="df" value="'+esc(F.dailyFrom||'')+'"> à <input type="time" id="dt" value="'+esc(F.dailyTo||'')+'"> <span class="mut">(laisser vide = toujours ; fuseau de GAS Manager)</span></p><p>Message de confirmation</p><textarea id="conf" rows="2" style="width:100%">'+esc(F.confirmation)+'</textarea></div>'+
    '<div class="box"><b>Lien de réponse</b><p><input id="lnk" readonly style="width:100%" value="'+esc(url)+'"></p><p><a class="btn" target="_blank" href="'+esc(url)+'">Ouvrir</a> <button id="cp">Copier</button></p></div>'+
    '<div class="box"><b>ID du formulaire (pour le code)</b><p><code>FormApp.openById(\''+esc(ID)+'\')</code></p></div>';
    $('#acc').onchange=function(){F.accepting=this.checked;save()};$('#rl').onchange=function(){F.requireLogin=this.checked;save()};$('#conf').oninput=function(){F.confirmation=this.value;save()};$('#as').onchange=function(){F.afterSubmit=this.value;$('#rdw').style.display=this.value==='restart'?'':'none';save()};$('#as').onchange();$('#rd').oninput=function(){F.restartDelay=+this.value||3;save()};[['oa','openAt'],['ca','closeAt'],['df','dailyFrom'],['dt','dailyTo']].forEach(function(p){$('#'+p[0]).onchange=function(){F[p[1]]=this.value;save()}});$('#cp').onclick=function(){var i=$('#lnk');i.select();try{document.execCommand('copy')}catch(x){}}}}
function applyRO(){if(!F||F.canEdit!==false)return;[].forEach.call(document.querySelectorAll('#main input,#main textarea,#main select,#main button'),function(x){if(x.id!=='rf')x.disabled=true});if(!$('#ro'))$('#main').insertAdjacentHTML('afterbegin','<div id="ro" class="box" style="background:#fef3e0">Lecture seule : vous ne pouvez pas modifier ce formulaire.</div>')}
var _show=show;show=function(t){_show(t);applyRO()};
var mm=$('#main');
mm.addEventListener('input',function(e){var q=e.target.closest('.q');if(!q)return;var i=+q.dataset.i,f=e.target.dataset.f,Q=F.questions[i];if(!f)return;
  if(f==='required')Q.required=e.target.checked;else if(f==='options')Q.options=e.target.value.split('\n');else if(f==='low'||f==='high')Q[f]=+e.target.value;else if(f==='type')return;else Q[f]=e.target.value;save()});
mm.addEventListener('change',function(e){var q=e.target.closest('.q');if(!q||e.target.dataset.f!=='type')return;var Q=F.questions[+q.dataset.i];Q.type=e.target.value;if(Q.type==='SCALE'){Q.low=Q.low===undefined?1:Q.low;Q.high=Q.high||5}save();show('q')});
mm.addEventListener('click',function(e){var b=e.target.closest('[data-a]');if(!b)return;var i=+b.closest('.q').dataset.i,a=b.dataset.a,qs=F.questions;
  if(a==='del')qs.splice(i,1);else if(a==='up'&&i>0){var t=qs[i];qs[i]=qs[i-1];qs[i-1]=t}else if(a==='down'&&i<qs.length-1){var t2=qs[i];qs[i]=qs[i+1];qs[i+1]=t2}else if(a==='dup'){var c=JSON.parse(JSON.stringify(qs[i]));c.id=rid();qs.splice(i+1,0,c)}save();show('q')});
$('#bShare').onclick=function(){shareDlg(ID)};
setInterval(function(){if(T==='r'&&!document.hidden)api('form_get?id='+ID).then(function(f){if(f.error)return;if(f.responses.length!==F.responses.length||f.destId!==F.destId){F=f;show('r')}})},3000);
load();
</script></body></html>`.replace('__CSS__', () => PAGE_CSS).replace('</body>', () => COMMON_JS + '</body>');
}

function FORM_VIEW_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Formulaire</title><style>__CSS__
body{background:#f1ecf7}main{max-width:640px;margin:0 auto;padding:16px 12px 60px}
.c{background:#fff;border:1px solid var(--line);border-radius:8px;padding:16px;margin:12px 0}.c.h{border-top:9px solid #673ab7}
h1{margin:0 0 6px;font-size:24px}.c label.o{display:block;padding:4px 0}.c input[type=text],.c input[type=date],.c input[type=time],.c textarea,.c select{width:100%}
.req{color:var(--err)}.sc{display:flex;gap:14px;align-items:flex-end;flex-wrap:wrap}.sc div{text-align:center}.err{color:var(--err);font-size:13px;margin-top:6px}
.sec{font-size:18px;font-weight:600}
</style></head><body><main id="m"><p class="mut">Chargement…</p></main>
<script>
function $(s){return document.querySelector(s)}
function esc(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
var ID=location.pathname.split('/')[3],F=null;
fetch('/forms/d/'+ID+'/formdef.json').then(function(r){return r.json()}).then(function(f){F=f;document.title=f.title;render()});
function render(){var h='<div class="c h"><h1>'+esc(F.title)+'</h1><div style="white-space:pre-wrap">'+esc(F.description)+'</div><div class="req" style="margin-top:8px">* Indique une question obligatoire</div></div>';
  if(F.state&&!F.state.open){$('#m').innerHTML=h+'<div class="c">'+esc(F.state.msg)+'</div>';return}
  h+='<form id="f" novalidate>';
  F.questions.forEach(function(q){
    if(q.type==='SECTION_HEADER'){h+='<div class="c"><div class="sec">'+esc(q.title)+'</div><div class="mut">'+esc(q.help)+'</div></div>';return}
    h+='<div class="c" data-q="'+esc(q.id)+'"><div><b>'+esc(q.title)+'</b>'+(q.required?' <span class="req">*</span>':'')+'</div>'+(q.help?'<div class="mut" style="margin-bottom:6px">'+esc(q.help)+'</div>':'');
    var n='a_'+q.id,i;
    if(q.type==='TEXT')h+='<input type="text" name="'+n+'" placeholder="Votre réponse">';
    else if(q.type==='PARAGRAPH_TEXT')h+='<textarea name="'+n+'" rows="3" placeholder="Votre réponse"></textarea>';
    else if(q.type==='MULTIPLE_CHOICE')h+=q.options.map(function(o){return '<label class="o"><input type="radio" name="'+n+'" value="'+esc(o)+'"> '+esc(o)+'</label>'}).join('');
    else if(q.type==='CHECKBOX')h+=q.options.map(function(o){return '<label class="o"><input type="checkbox" name="'+n+'" value="'+esc(o)+'"> '+esc(o)+'</label>'}).join('');
    else if(q.type==='LIST')h+='<select name="'+n+'"><option value="">Choisir</option>'+q.options.map(function(o){return '<option value="'+esc(o)+'">'+esc(o)+'</option>'}).join('')+'</select>';
    else if(q.type==='DATE')h+='<input type="date" name="'+n+'">';
    else if(q.type==='TIME')h+='<input type="time" name="'+n+'">';
    else if(q.type==='SIGNATURE')h+='<canvas class="sig" data-n="'+n+'" width="600" height="200" style="width:100%;max-width:600px;height:auto;aspect-ratio:3/1;background:#fff;border:1px dashed #9aa5b1;border-radius:8px;touch-action:none;display:block"></canvas><button type="button" data-clr="'+n+'" style="margin-top:6px">Effacer la signature</button>';
    else if(q.type==='SCAN')h+='<div style="display:flex;gap:6px"><input type="text" name="'+n+'" placeholder="Scanner ou saisir le code" autocomplete="off" style="flex:1"><button type="button" data-scan="'+n+'">Scanner</button></div>';
    else if(q.type==='SCALE'){h+='<div class="sc"><span>'+esc(q.lowLabel)+'</span>';for(i=q.low;i<=q.high;i++)h+='<div><div>'+i+'</div><input type="radio" name="'+n+'" value="'+i+'"></div>';h+='<span>'+esc(q.highLabel)+'</span></div>'}
    h+='<div class="err" hidden></div></div>'});
  $('#m').innerHTML=h+'<button class="primary" type="submit" id="go">Envoyer</button></form>';
  $('#f').onsubmit=function(e){e.preventDefault();submit()};
  [].forEach.call(document.querySelectorAll('canvas.sig'),initSig);
  [].forEach.call(document.querySelectorAll('[data-clr]'),function(b){b.onclick=function(){var c=document.querySelector('canvas[data-n="'+b.dataset.clr+'"]');c.getContext('2d').clearRect(0,0,c.width,c.height);c.dataset.d=''}});
  [].forEach.call(document.querySelectorAll('[data-scan]'),function(b){var inp=document.getElementsByName(b.dataset.scan)[0];inp.onkeydown=function(e){if(e.key==='Enter')e.preventDefault()};b.onclick=function(){scanDlg(inp)}})}
function initSig(c){var x=c.getContext('2d'),on=false;x.lineWidth=3;x.lineCap='round';x.lineJoin='round';x.strokeStyle='#111';
  function pt(e){var r=c.getBoundingClientRect();return[(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height]}
  c.onpointerdown=function(e){e.preventDefault();on=true;try{c.setPointerCapture(e.pointerId)}catch(z){}var p=pt(e);x.beginPath();x.moveTo(p[0],p[1]);x.lineTo(p[0]+.1,p[1]+.1);x.stroke()};
  c.onpointermove=function(e){if(!on)return;e.preventDefault();var p=pt(e);x.lineTo(p[0],p[1]);x.stroke();c.dataset.d='1'};
  c.onpointerup=c.onpointercancel=function(){on=false;c.dataset.d='1'}}
var _scanStop=null;
function scanDlg(inp){var o=document.createElement('div');o.className='overlay';o.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:99';
  o.innerHTML='<div style="background:#fff;border-radius:10px;padding:14px;width:min(520px,94vw)"><b>Scanner un code</b><video playsinline muted style="width:100%;background:#000;border-radius:8px;margin-top:8px;max-height:60vh"></video><div class="mut" id="sm" style="margin:6px 0">Démarrage de la caméra…</div><button type="button" id="sx">Fermer</button></div>';document.body.appendChild(o);
  var v=o.querySelector('video'),sm=o.querySelector('#sm'),stream=null,alive=true,det=null,cv=document.createElement('canvas');
  function done(val){alive=false;if(stream)stream.getTracks().forEach(function(t){t.stop()});o.remove();if(val!==null){inp.value=val;inp.dispatchEvent(new Event('input',{bubbles:true}))}}
  o.querySelector('#sx').onclick=function(){done(null)};
  function loop(){if(!alive)return;if(v.readyState>=2){
      if(det){det.detect(v).then(function(r){if(r&&r.length)done(r[0].rawValue);else setTimeout(loop,150)}).catch(function(){setTimeout(loop,200)})}
      else if(window.jsQR){cv.width=v.videoWidth;cv.height=v.videoHeight;var cx=cv.getContext('2d');cx.drawImage(v,0,0);var im=cx.getImageData(0,0,cv.width,cv.height),c=window.jsQR(im.data,im.width,im.height);if(c&&c.data)done(c.data);else setTimeout(loop,150)}
      else setTimeout(loop,300)}else setTimeout(loop,200)}
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){sm.textContent='Caméra indisponible (il faut HTTPS ou localhost). Saisissez le code, ou utilisez une douchette USB/Bluetooth dans le champ.';return}
  navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false}).then(function(s){stream=s;v.srcObject=s;v.play();sm.textContent='Présentez le code devant la caméra.';
    if('BarcodeDetector' in window){det=new BarcodeDetector();}else{sm.textContent+=' (QR uniquement sur ce navigateur)';var sc=document.createElement('script');sc.src='https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';document.head.appendChild(sc)}
    loop()}).catch(function(e){sm.textContent='Accès caméra refusé : '+(e&&e.message||e)+'. Saisissez le code à la main ou utilisez une douchette.'})}
function submit(){var a={},ok=true,first=null;
  F.questions.forEach(function(q){if(q.type==='SECTION_HEADER')return;var n='a_'+q.id,box=document.querySelector('[data-q="'+q.id+'"]'),v;
    if(q.type==='CHECKBOX'){v=[].slice.call(document.getElementsByName(n)).filter(function(x){return x.checked}).map(function(x){return x.value});if(v.length)a[q.id]=v}
    else if(q.type==='MULTIPLE_CHOICE'||q.type==='SCALE'){var r=[].slice.call(document.getElementsByName(n)).filter(function(x){return x.checked})[0];v=r?r.value:'';if(v!=='')a[q.id]=v}
    else if(q.type==='SIGNATURE'){var cs=document.querySelector('canvas[data-n="'+n+'"]');v=cs&&cs.dataset.d?cs.toDataURL('image/png'):'';if(v)a[q.id]=v}
    else{v=document.getElementsByName(n)[0].value;if(v!=='')a[q.id]=v}
    var empty=v===undefined||v===''||(Array.isArray(v)&&!v.length),er=box.querySelector('.err');
    if(q.required&&empty){ok=false;er.textContent='Cette question est obligatoire';er.hidden=false;if(!first)first=box}else er.hidden=true});
  if(!ok){first.scrollIntoView({block:'center'});return}
  $('#go').disabled=true;
  fetch('/forms/d/'+ID+'/formResponse',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({answers:a})}).then(function(r){return r.json()}).then(function(r){
    if(r.ok){if(F.afterSubmit==='restart'){$('#m').innerHTML='<div class="c h"><h1>'+esc(F.title)+'</h1><p>'+esc(r.confirmation)+'</p><p class="mut">Retour au formulaire…</p></div>';setTimeout(function(){fetch('/forms/d/'+ID+'/formdef.json').then(function(x){return x.json()}).then(function(f){F=f;render();window.scrollTo(0,0)})},(F.restartDelay||3)*1000)}else $('#m').innerHTML='<div class="c h"><h1>'+esc(F.title)+'</h1><p>'+esc(r.confirmation)+'</p><a href="">Envoyer une autre réponse</a></div>';}
    else{$('#go').disabled=false;alert(r.error||'Erreur')}}).catch(function(){$('#go').disabled=false;alert('Erreur réseau')})}
</script></body></html>`.replace('__CSS__', () => PAGE_CSS);
}


// ───────────────────────── Comptes, sessions, partage, présence ─────────────────────────
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SUPER_ID = 'u_admin', COOKIE = 'gm_sid', SESS_TTL = 7 * 864e5;
let UDB = null, CUR = null;
const FAILS = {}, PRES = {}, UNDO = {}, RANK = { viewer: 1, editor: 2, owner: 3 };
const PALETTE = ['#d93025', '#188038', '#1a73e8', '#e37400', '#9334e6', '#007b83', '#c2185b', '#5f6368'];
const colorOf = id => PALETTE[parseInt(crypto.createHash('md5').update(String(id)).digest('hex').slice(0, 6), 16) % PALETTE.length];
function hashPw(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') }; }
function checkPw(u, pw) { try { return crypto.timingSafeEqual(crypto.scryptSync(String(pw), u.salt, 32), Buffer.from(u.hash, 'hex')); } catch (e) { return false; } }
function saveUsers() { try { fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true }); fs.writeFileSync(USERS_FILE, JSON.stringify(UDB), { mode: 0o600 }); } catch (e) { console.error('users.json :', e.message); } }
function loadUsers() {
  if (UDB) return UDB;
  try { UDB = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (e) { UDB = null; }
  if (!UDB || !Array.isArray(UDB.users)) UDB = { users: [], sessions: {}, log: [] };
  UDB.sessions = UDB.sessions || {}; UDB.log = UDB.log || [];
  const envCode = String(process.env.GAS_MANAGER_ADMIN_CODE || '');
  if (!UDB.users.some(u => u.id === SUPER_ID)) { const h = hashPw(envCode.length >= 4 ? envCode : '9088'); UDB.users.unshift({ id: SUPER_ID, username: 'admin', name: 'Super administrateur', email: 'admin@dnk.loc', role: 'admin', salt: h.salt, hash: h.hash, disabled: false, created: Date.now(), defaultCode: !(envCode.length >= 4) }); saveUsers(); }
  else if (envCode.length >= 4) { const sa = UDB.users.find(u => u.id === SUPER_ID); if (sa.defaultCode) { const h = hashPw(envCode); sa.salt = h.salt; sa.hash = h.hash; sa.defaultCode = false; saveUsers(); } }
  UDB.users.forEach(u => { if (!u.email) u.email = u.username + '@dnk.loc'; });
  UDB.users.forEach(u => { if (u.email && /@(sim|gm)\.local$/.test(u.email)) u.email = u.email.replace(/@(sim|gm)\.local$/, '@dnk.loc'); });
  const now = Date.now(); Object.keys(UDB.sessions).forEach(k => { if (UDB.sessions[k].exp < now) delete UDB.sessions[k]; });
  return UDB;
}
const normEmail = (v, un) => { const l = String(v || '').trim().toLowerCase().split('@')[0].replace(/[^a-z0-9._-]/g, '').slice(0, 64) || un; return l ? l + '@dnk.loc' : ''; };
function ulog(action, detail) { const d = loadUsers(); d.log.push({ ts: Date.now(), user: CUR ? CUR.username : '-', action, detail: detail || '', ip: String((REQ_HEADERS || {})['x-forwarded-for'] || 'local').split(',')[0].trim() }); if (d.log.length > 5000) d.log.splice(0, d.log.length - 5000); saveUsers(); }
const dRep = function (k, v) { const raw = this[k]; return raw instanceof Date ? { __date: raw.toISOString() } : v; };
const TRASH_DAYS = 30, VER_GAP = 5 * 60e3, VER_MAX = 25;
function trashSweep(S) { const T = S.trash = S.trash || {}, lim = Date.now() - TRASH_DAYS * 864e5; let ch = false; Object.keys(T).forEach(k => { if (T[k].ts < lim) { Object.keys(T[k].pack.spreadsheets).forEach(i => { if (S.vers) delete S.vers[i]; }); delete T[k]; ch = true; } }); return ch; }
function trashSave(id) {
  const S = parseS(), it = modelOf(S, id); if (!it) return; const T = S.trash = S.trash || {}, pack = { spreadsheets: {}, forms: {}, ufolders: {}, menus: {} };
  const type = S.spreadsheets[id] ? 'sheet' : S.forms[id] ? 'form' : S.ufolders[id] ? 'folder' : null; if (!type) return;
  if (type === 'sheet') { pack.spreadsheets[id] = S.spreadsheets[id]; if (S.menus[id]) pack.menus[id] = S.menus[id]; } else if (type === 'form') pack.forms[id] = S.forms[id];
  else { const take = fid => { Object.values(S.ufolders).forEach(g => { if (g.parent === fid) take(g.id); }); Object.values(S.spreadsheets).forEach(m => { if (m.parent === fid) { pack.spreadsheets[m.id] = m; if (S.menus[m.id]) pack.menus[m.id] = S.menus[m.id]; } }); Object.values(S.forms).forEach(m => { if (m.parent === fid) pack.forms[m.id] = m; }); pack.ufolders[fid] = S.ufolders[fid]; }; take(id); }
  T[id] = { id, type, name: it.name || it.title || id, ts: Date.now(), by: CUR ? CUR.id : SUPER_ID, owner: it.owner || SUPER_ID, pack }; trashSweep(S); saveS(S);
}
function verSnap(S, ss, force) {
  const V = S.vers = S.vers || {}, L = V[ss.id] = V[ss.id] || [], last = L[L.length - 1], now = Date.now();
  if (!force && last && now - last.ts < VER_GAP && last.by === (CUR && CUR.id)) return false;
  L.push({ ts: now, by: CUR ? CUR.id : '-', byName: CUR ? CUR.name : '-', z: zlib.gzipSync(JSON.stringify({ sheets: ss.sheets, activeIndex: ss.activeIndex }, dRep)).toString('base64') });
  while (L.length > VER_MAX) L.shift(); return true;
}
const BK_DIR = path.join(DATA_DIR, 'backups');
function backupBlob() { return zlib.gzipSync(JSON.stringify({ v: 1, ts: Date.now(), state: STATE_JSON, users: loadUsers() })); }
function autoBackup(tag, force) {
  if (typeof KV_ON !== 'undefined' && KV_ON) return null;
  try { fs.mkdirSync(BK_DIR, { recursive: true }); const L = fs.readdirSync(BK_DIR).filter(x => /\.gz$/.test(x)).sort();
    if (!force && L.length && Date.now() - fs.statSync(path.join(BK_DIR, L[L.length - 1])).mtimeMs < 864e5) return null;
    const dt = new Date(), p2 = n => String(n).padStart(2, '0'), nm = 'sauvegarde-' + dt.getFullYear() + p2(dt.getMonth() + 1) + p2(dt.getDate()) + '-' + p2(dt.getHours()) + p2(dt.getMinutes()) + p2(dt.getSeconds()) + (tag ? '-' + tag : '') + '.json.gz';
    fs.writeFileSync(path.join(BK_DIR, nm), backupBlob(), { mode: 0o600 });
    const all = fs.readdirSync(BK_DIR).filter(x => /\.gz$/.test(x)).sort(); while (all.length > 14) fs.unlinkSync(path.join(BK_DIR, all.shift())); return nm;
  } catch (e) { console.error('sauvegarde :', e.message); return null; }
}
function bkList() { try { return fs.readdirSync(BK_DIR).filter(x => /\.gz$/.test(x)).sort().reverse().map(n => { const st = fs.statSync(path.join(BK_DIR, n)); return { name: n, size: st.size, ts: st.mtimeMs }; }); } catch (e) { return []; } }
function doRestore(buf) {
  const j = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); if (!j || j.v !== 1 || typeof j.state !== 'string' || !j.users || !Array.isArray(j.users.users)) throw new Error('Fichier de sauvegarde invalide');
  JSON.parse(j.state, dateRev); autoBackup('avant-restauration', true);
  const ses = loadUsers().sessions; STATE_JSON = j.state; saveState(); j.users.sessions = ses; UDB = j.users; saveUsers();
}
const pubUser = u => ({ id: u.id, username: u.username, name: u.name, email: u.email, role: u.role, disabled: !!u.disabled, driveOnly: !!u.driveOnly, created: u.created, lastLogin: u.lastLogin || 0, defaultCode: !!u.defaultCode, phone: u.phone || '', hasPw: !!(u.hash && u.salt), post: u.post || '', extRead: !!u.extRead, extReply: !!u.extReply, isSuper: u.id === SUPER_ID });
function cookieOf(headers, n) { const m = new RegExp('(?:^|;\\s*)' + n + '=([^;]+)').exec(headers.cookie || ''); return m ? m[1] : null; }
const sidHash = t => crypto.createHash('sha256').update(t).digest('hex');
function getUser(headers) {
  const t = cookieOf(headers, COOKIE) || cookieOf(headers, 'si'+'m_sid'); if (!t) return null; const d = loadUsers(), s = d.sessions[sidHash(t)];
  if (!s || s.exp < Date.now()) return null; const u = d.users.find(x => x.id === s.uid); return u && !u.disabled ? u : null;
}
function killSessions(uid, keep) { const d = loadUsers(); Object.keys(d.sessions).forEach(k => { if (d.sessions[k].uid === uid && k !== keep) delete d.sessions[k]; }); }
function shr(sh) {
  if (!sh || !CUR) return null; let b = sh[CUR.id] || null;
  ((loadUsers().groups) || []).forEach(g => { if (g.owner === CUR.id || g.members.includes(CUR.id)) { const r = sh['g:' + g.id]; if (r && (!b || RANK[r] > RANK[b])) b = r; } });
  return b;
}
function roleCalc(m, useLink) {
  if (!CUR || !m) return null;
  if (CUR.role === 'admin' || (m.owner || SUPER_ID) === CUR.id) return 'owner';
  let best = shr(m.shares) || (useLink ? m.link : null) || null, p = m.parent, g = 0;
  while (p && UF[p] && g++ < 40) { const f = UF[p]; if ((f.owner || SUPER_ID) === CUR.id) return 'editor'; const r = shr(f.shares) || (useLink ? f.link : null); if (r && (!best || RANK[r] > RANK[best])) best = r; p = f.parent; }
  return best;
}
const roleOn = m => roleCalc(m, true);
const can = (m, lvl) => { const r = roleOn(m); return !!r && RANK[r] >= RANK[lvl]; };
const deny = () => json({ error: 'Accès refusé : vous n\'avez pas les droits nécessaires sur ce fichier.' }, 403);
const modelOf = (S, id) => S.spreadsheets[id] || S.forms[id] || (S.ufolders || {})[id] || null;
const menuFns = items => (items || []).reduce((a, it) => a.concat(it.fn ? [it.fn] : [], it.sub ? menuFns(it.sub) : []), []);
function pushUndo(ss) { const u = UNDO[ss.id] = UNDO[ss.id] || { u: [], r: [] }; u.u.push(JSON.stringify({ sheets: ss.sheets, activeIndex: ss.activeIndex })); if (u.u.length > 40) u.u.shift(); u.r = []; }
// ───────────────────────── Verrous, protections, messagerie ─────────────────────────
const sess = () => { const t = cookieOf(REQ_HEADERS || {}, COOKIE) || cookieOf(REQ_HEADERS || {}, 'si'+'m_sid'); return t ? loadUsers().sessions[sidHash(t)] : null; };
const isUnl = k => { const s = sess(); return !!(s && s.unl && s.unl[k]); };
const setUnl = k => { const s = sess(); if (s) { s.unl = s.unl || {}; s.unl[k] = 1; saveUsers(); } };
// ───────────────────────── OTP (SMS) : connexion, ouverture de feuille, confirmations ─────────────────────────
const OTP_TTL = 5 * 6e4, OTPRATE = {}, FBC = {}, CFAIL = {}, BLKSMS = {};
const fbPw = u => !!(u && u.hash && u.salt) && !isSuper(u) && !!u.pwAt && Date.now() - u.pwAt < 864e5;
const isSuper = u => !!u && u.id === SUPER_ID;
const superU = () => loadUsers().users.find(x => x.id === SUPER_ID);
const smsReady = c => !!(c.smsUrl || c.mailUrl);
const hasPw = u => !!(u && u.hash && u.salt);
const normPhone = v => { v = String(v || '').trim().replace(/[\s().-]/g, ''); if (!v) return ''; if (/^00/.test(v)) v = '+' + v.slice(2); if (!/^\+/.test(v)) v = '+242' + v; return /^\+[0-9]{7,15}$/.test(v) ? v : null; };
const fbState = k => { const f = FBC[k]; return f && f.t > Date.now() - 6e5 ? f : (FBC[k] = { n: 0, t: Date.now(), sms: false }); };
const fbAllowed = k => { const f = fbState(k); return f.n >= 2 || f.sms; };
function otpIssue(usr, purpose, label) {
  const c = extCfg(); if (!usr || !usr.phone || !smsReady(c)) return { sent: false, why: 'nosms' };
  const d = loadUsers(); d.otps = d.otps || {}; const now = Date.now(), k = usr.id + '|' + purpose, old = d.otps[k];
  const rl = OTPRATE[usr.id] = (OTPRATE[usr.id] || []).filter(t => t > now - 36e5);
  if (old && old.exp > now && now - old.ts < 45000) return { sent: true, again: true };
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'), h = hashPw(code);
  const err = smsDeliver(c, { id: 'o' + crypto.randomBytes(5).toString('hex'), to: usr.phone, body: label.replace('{code}', code), expires: now + OTP_TTL });
  rl.push(now); if (err) return { sent: false, why: 'fail', err };
  d.otps[k] = { salt: h.salt, hash: h.hash, exp: now + OTP_TTL, ts: now, n: 0 };
  Object.keys(d.otps).forEach(x => { if (d.otps[x].exp < now) delete d.otps[x]; }); saveUsers(); return { sent: true };
}
function otpCheck(uid, purpose, code) {
  const d = loadUsers(), k = uid + '|' + purpose, r = d.otps && d.otps[k], now = Date.now(); code = String(code || '').trim();
  if (!r || r.exp < now || !/^[0-9]{6}$/.test(code)) return false;
  if (++r.n > 5) { delete d.otps[k]; saveUsers(); return false; }
  const ok = checkPw(r, code); if (ok) delete d.otps[k]; saveUsers(); return ok;
}
const acctUnlOk = id => { const s = sess(), t = s && s.unl && s.unl['a:' + id]; return !!t && Date.now() - t < Math.max(1, +extCfg().openTtl || 30) * 6e4; };
const setAcctUnl = id => { const s = sess(); if (s) { s.unl = s.unl || {}; s.unl['a:' + id] = Date.now(); saveUsers(); } };
function confirmGate(name, b) {
  if (!CUR || !b) return null; let key = null, label = '';
  if ((name === 'admin_user_save' && b.disabled === true || name === 'admin_user_delete') && b.id === CUR.id) return json({ error: name === 'admin_user_delete' ? 'Vous ne pouvez pas supprimer votre propre compte.' : 'Vous ne pouvez pas bloquer votre propre compte.' }, 400); const S = parseS(), mn = id => { const m = modelOf(S, id); return m ? (m.name || m.title) : String(id); }, un = id => { const x = loadUsers().users.find(y => y.id === id); return x ? x.username : String(id); };
  if (name === 'drive_delete') { key = 'del:' + b.id; label = 'suppression de « ' + mn(b.id) + ' »'; }
  else if (name === 'form_clear') { key = 'clr:' + b.id; label = 'effacement des réponses de « ' + mn(b.id) + ' »'; }
  else if (name === 'admin_user_delete') { key = 'udel:' + b.id; label = 'suppression du compte ' + un(b.id); }
  else if (name === 'admin_user_save' && b.disabled === true) { key = 'ublk:' + b.id; label = 'blocage du compte ' + un(b.id); }
  else if (name === 'mail_empty') { key = 'mbox:' + (b.box === 'sent' ? 'sent' : 'in'); label = 'suppression de tous les messages de la boîte ' + (b.box === 'sent' ? 'Envoyés' : 'de réception'); }
  else if (name === 'trash_purge') { const S2 = parseS(), t = (S2.trash || {})[b.id]; key = 'purge:' + b.id; label = 'suppression définitive de « ' + (t ? t.name : b.id) + ' »'; }
  else if (name === 'admin_restore') { key = 'restore'; label = 'restauration complète des données'; }
  else if (name === 'share_set' && (b.owner || b.revoke)) { key = 'own:' + b.id; label = 'changement de propriétaire de « ' + mn(b.id) + ' »'; }
  if (!key) return null;
  const purpose = 'act:' + key;
  if (!b.otp) { const r = otpIssue(CUR, purpose, 'Code {code} : confirmation de la ' + label + ' sur GAS Manager. Valable 5 min.'); return json({ confirm: true, sms: !!r.sent, label, msg: r.sent ? 'Un SMS de confirmation vous a été envoyé.' : 'Confirmation requise.' }); }
  const cf = CFAIL[CUR.id] = (CFAIL[CUR.id] && CFAIL[CUR.id].t > Date.now() - 6e5) ? CFAIL[CUR.id] : { n: 0, t: Date.now() };
  if (cf.n >= 5) return json({ error: 'Trop d\'essais. Réessayez dans quelques minutes.' }, 429);
  if (otpCheck(CUR.id, purpose, b.otp) || checkPw(superU(), String(b.otp))) { delete CFAIL[CUR.id]; ulog('action confirmée', label); return null; }
  cf.n++; return json({ error: 'Code de confirmation incorrect.', confirm: true }, 403);
}

const hasLock = (m, k) => !!(m && m.lock && m.lock[k]);
const isAdminU = () => !!CUR && CUR.role === 'admin';
const acctLocked = m => !!CUR && !!m && Array.isArray(m.sheets) && !acctUnlOk(m.id);
const lockedOpen = m => acctLocked(m) || (hasLock(m, 'open') && !isAdminU() && !isUnl('o:' + m.id));
const lockedEdit = m => hasLock(m, 'edit') && !isAdminU() && !isUnl('e:' + m.id);
const lockErr = (m, k) => (k === 'open' && acctLocked(m)) ? json({ error: 'Un code de vérification est nécessaire pour ouvrir cette feuille.', locked: 'acct', name: m.name || m.title }, 423) : lockErr0(m, k);
const lockErr0 = (m, k) => json({ error: k === 'open' ? 'Ce fichier est protégé par un code d\'ouverture.' : 'Ce fichier est protégé en écriture : entrez le code de modification.', locked: k, name: m.name || m.title }, 423);
const canPerm = m => { if (!CUR || !m) return false; if (CUR.role === 'admin') return true; if (m.permAdmins && m.permAdmins.length) return m.permAdmins.includes(CUR.id) && can(m, 'viewer'); return (m.owner || SUPER_ID) === CUR.id; };
const canLockM = m => !!CUR && (CUR.role === 'admin' || (m.owner || SUPER_ID) === CUR.id);
const roleExp = m => roleCalc(m, false);
const protPass = (ss, p) => !!CUR && (CUR.role === 'admin' || (ss.owner || SUPER_ID) === CUR.id || (p.editors || []).includes(CUR.id) || isUnl('p:' + p.id));
const BIG = 1e6;
function opRects(b) {
  const R = (r1, c1, r2, c2) => ({ r1, c1, r2, c2 }), n = Math.max(1, +b.n || 1);
  switch (b.op) {
    case 'edit': return (b.edits || []).map(x => R(x.r, x.c, x.r, x.c));
    case 'paste': { const nr = b.from ? b.from.nr : (b.rows || []).length, nc = b.from ? b.from.nc : Math.max(1, ...(b.rows || [[]]).map(r => r.length)); return [R(b.r, b.c, b.r + nr - 1, b.c + nc - 1)]; }
    case 'clear': return [R(b.r, b.c, b.r + b.nr - 1, b.c + b.nc - 1)];
    case 'filldown': return [R(b.r + 1, b.c, b.r + b.nr - 1, b.c + b.nc - 1)];
    case 'fillright': return [R(b.r, b.c + 1, b.r + b.nr - 1, b.c + b.nc - 1)];
    case 'insrow': return [R(b.at, 1, b.at, BIG)];
    case 'inscol': return [R(1, b.at, BIG, b.at)];
    case 'delrow': return [R(b.at, 1, b.at + n - 1, BIG)];
    case 'delcol': return [R(1, b.at, BIG, b.at + n - 1)];
    case 'cf_set': { const x = b.rule || {}; return [R(+x.r1 || 1, +x.c1 || 1, +x.r2 || 1, +x.c2 || 1)]; }
    case 'table': case 'fmt': case 'clearfmt': case 'merge': case 'dv': case 'border': return [R(b.r, b.c, b.r + (+b.nr || 1) - 1, b.c + (+b.nc || 1) - 1)];
    case 'sort': case 'delsheet': case 'rename': return [R(1, 1, BIG, BIG)];
  }
  return [];
}
function dvError(sh, b) {
  if (!sh.dv || !sh.dv.length) return null;
  const chk = (r, c, v) => { const rule = sh.dv.find(m => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2); if (!rule || v === '' || v === null || v === undefined) return null; return rule.list.includes(String(v)) ? null : 'Valeur refusée : « ' + v + ' ». Valeurs autorisées : ' + rule.list.join(', ') + '.'; };
  if (b.op === 'edit') for (const x of (b.edits || [])) { const e = chk(x.r, x.c, x.v); if (e) return e; }
  if (b.op === 'paste' && b.rows) for (let i = 0; i < b.rows.length; i++) for (let j = 0; j < b.rows[i].length; j++) { const e = chk(b.r + i, b.c + j, b.rows[i][j]); if (e) return e; }
  return null;
}
function hiddenHit(ss, sh, b) {
  if (!/^(edit|paste|clear|filldown|fillright)$/.test(b.op)) return false;
  const hit = (shx, rs) => shx && shx.fmt && Object.keys(shx.fmt).some(k => { if (!shx.fmt[k].hf) return false; const p = k.split(',').map(Number); return rs.some(r => p[0] >= r.r1 && p[0] <= r.r2 && p[1] >= r.c1 && p[1] <= r.c2); });
  if (hit(sh, opRects(b))) return true;
  if (b.op === 'paste' && b.from) { const src = ss.sheets.find(x => x.name === b.from.sheet) || sh; return hit(src, [{ r1: b.from.r, c1: b.from.c, r2: b.from.r + b.from.nr - 1, c2: b.from.c + b.from.nc - 1 }]); }
  return false;
}
function protCheck(ss, sh, b, rectsOverride) {
  const ps = sh.prot; if (!ps || !ps.length) return null;
  const rs = rectsOverride || opRects(b); if (!rs.length) return null;
  for (const p of ps) {
    if (protPass(ss, p)) continue;
    if (!(p.whole || rs.some(r => !(r.r2 < p.r1 || r.r1 > p.r2 || r.c2 < p.c1 || r.c1 > p.c2)))) continue;
    const d = p.desc ? ' (« ' + p.desc + ' »)' : '';
    if (p.warn) { if (b.confirmWarn) continue; return { error: 'Cette zone est protégée' + d + '. Vous n\'êtes pas censé la modifier.', warn: true, protId: p.id }; }
    return { error: 'Cette zone est protégée' + d + '. Seules les personnes autorisées peuvent la modifier.' + (p.pw ? ' Vous pouvez la déverrouiller avec son code.' : ''), protId: p.id, needPw: !!p.pw };
  }
  return null;
}
const anyBlocked = ss => ss.sheets.some(sh => (sh.prot || []).some(p => !p.warn && !protPass(ss, p)));
function shiftProt(sh, b) {
  if (!sh.prot || !sh.prot.length) return; const at = Math.max(1, b.at), n = Math.max(1, +b.n || 1), row = /row$/.test(b.op), ins = /^ins/.test(b.op), k1 = row ? 'r1' : 'c1', k2 = row ? 'r2' : 'c2';
  sh.prot = sh.prot.filter(p => {
    if (p.whole) return true;
    if (ins) { if (p[k1] >= at) p[k1] += n; if (p[k2] >= at) p[k2] += n; return true; }
    if (p[k1] >= at && p[k2] < at + n) return false;
    const e1 = p[k1], e2 = p[k2];
    p[k1] = e1 < at ? e1 : e1 >= at + n ? e1 - n : at; p[k2] = e2 < at ? e2 : e2 >= at + n ? e2 - n : at - 1;
    return true;
  });
}
const protView = (ss, sh) => (sh.prot || []).map(p => ({ id: p.id, r1: p.r1, c1: p.c1, r2: p.r2, c2: p.c2, whole: !!p.whole, desc: p.desc || '', editors: p.editors || [], warn: !!p.warn, hasPw: !!p.pw, pass: protPass(ss, p) }));
function mboxAdd(S, m) { S.mbox = S.mbox || []; const x = Object.assign({ id: 'm' + crypto.randomBytes(6).toString('hex'), ts: Date.now(), read: {}, del: {}, files: [], toIds: [], ccIds: [] }, m); S.mbox.push(x); if (S.mbox.length > 3000) S.mbox.splice(0, S.mbox.length - 3000); return x; }
function deliverMails(S) {
  if (!S.mails || !S.mails.some(m => !m.dl)) return;
  const d = loadUsers(), find = t => { t = String(t || '').trim().toLowerCase(); const mm = /<([^>]+)>/.exec(t); if (mm) t = mm[1].trim(); return t ? d.users.find(u => !u.disabled && ((u.email || '').toLowerCase() === t || u.username === t)) : null; };
  const list = v => (Array.isArray(v) ? v.join(',') : String(v || '')).split(/[,;]+/).map(find).filter(Boolean).map(u => u.id);
  const xc = extCfg(), canExt = !!extSend(xc).url, toks = v => (Array.isArray(v) ? v.join(',') : String(v || '')).split(/[,;]+/).map(t => t.trim()).filter(Boolean);
  S.mails.forEach(m => { if (m.dl) return; m.dl = true; const to = [...new Set(list(m.to))], cc = [...new Set(list(m.cc))].filter(i => !to.includes(i));
    if (canExt && !m.xs) { const ex = [...new Set(toks(m.to).concat(toks(m.cc)).filter(t => !find(t) && /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$|<[^>]+@[^>]+>/.test(t)).map(addrOf))]; if (ex.length) extQueue(S, { kind: 'mail', to: ex, subject: m.subject || '(sans objet)', body: String(m.body || ''), html: m.html || null, from: 'script', fromName: 'DnKCO Transport' }); } if (to.length || cc.length) mboxAdd(S, { kind: 'script', from: 'script', fromName: 'Script (MailApp / GmailApp)', toIds: to, ccIds: cc, subject: m.subject || '(sans objet)', body: String(m.body || ''), html: m.html || null, ts: m.ts || Date.now() }); });
  if (S.mails.length > 500) S.mails.splice(0, S.mails.length - 500);
}
const unreadOf = (S, uid) => (S.mbox || []).filter(x => (x.toIds.includes(uid) || x.ccIds.includes(uid)) && !x.del[uid] && !x.read[uid]).length;
// ───────────────────────── Passerelles externes (scripts GAS e-mail / SMS) ─────────────────────────
const SMS_TPL_DEF = '{"key":"{{key}}","action":"sms","to":"{{to}}","message":"{{message}}","sender":"{{sender}}"}';
const EXT_DEF = { logoUrl: '', mailUrl: '', mailKey: '', sendUrl: '', sendKey: '', smsUrl: '', smsKey: '', smsSender: '', smsTpl: '', smsCt: 'application/json', smsOk: '', company: '', devToken: '', openTtl: 30, inbound: true, poll: 2 };
function smsRender(c, v) { const form = /urlencoded/i.test(c.smsCt || ''); return String(c.smsTpl || SMS_TPL_DEF).replace(/\{\{(\w+)\}\}/g, (m, k) => { const x = v[k] === undefined ? '' : String(v[k]); return form ? encodeURIComponent(x) : JSON.stringify(x).slice(1, -1); }); }
function smsDeliver(c, x) {
  let url, body, ct = 'application/json';
  if (c.smsUrl) { url = c.smsUrl; body = smsRender(c, { key: c.smsKey, to: x.to, message: x.body, sender: c.smsSender }); ct = c.smsCt || 'application/json'; }
  else if (c.mailUrl) { url = c.mailUrl; body = JSON.stringify({ key: c.mailKey, action: 'sms_enqueue', id: x.id, to: x.to, message: x.body, expires: x.expires || Date.now() + 6e5 }); }
  else return 'Passerelle SMS non configurée';
  let rr; try { rr = JSON.parse(HOST.fetch(JSON.stringify({ url, method: 'POST', headers: { 'Content-Type': ct }, payload: Buffer.from(body).toString('base64'), follow: true, timeout: 20000 }))); } catch (e) { return e.message; }
  if (rr.error) return String(rr.error);
  const text = Buffer.from(rr.body || '', 'base64').toString('utf8'); let j = null; try { j = JSON.parse(text); } catch (e) { }
  if (rr.code >= 400) return 'HTTP ' + rr.code + ' : ' + text.slice(0, 150);
  if (!c.smsUrl && !j) return 'Réponse invalide du script (déploiement « Application Web », accès « Tout le monde » ?)';
  if (j && (j.ok === false || j.success === false || j.error)) return String(j.error || j.message || 'Refusé par le script').slice(0, 200);
  if (c.smsOk && !text.includes(c.smsOk)) return 'Réponse inattendue : ' + text.slice(0, 150);
  return '';
}
const EXT_ST = { last: 0, lastOk: 0, err: '', test: null };
function extCfg() { const d = loadUsers(); return Object.assign({}, EXT_DEF, d.ext || {}); }
const extSend = c => c.sendUrl ? { url: c.sendUrl, key: c.sendKey } : { url: c.mailUrl, key: c.mailKey };
function extHttp(url, obj) {
  return extRaw(url, JSON.stringify(obj), 'application/json').then(r => { try { return JSON.parse(r.text); } catch (e) { throw new Error('Réponse invalide (HTTP ' + r.code + ') : le script doit être déployé en « Application Web », accès « Tout le monde », et renvoyer du JSON.'); } });
}
function extRaw(url, str, ct) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(String(str));
    const go = (cur, method, left) => {
      let U; try { U = new URL(cur); } catch (e) { return reject(new Error('URL invalide')); }
      if (!/^https?:$/.test(U.protocol)) return reject(new Error('URL invalide (http ou https)'));
      const lib = U.protocol === 'https:' ? require('https') : require('http'), opt = { method, headers: { 'User-Agent': 'GAS-Manager' }, timeout: 30000 };
      if (method === 'POST') { opt.headers['Content-Type'] = ct || 'application/json'; opt.headers['Content-Length'] = data.length; }
      const req = lib.request(U, opt, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) { res.resume(); return go(new URL(res.headers.location, cur).href, 'GET', left - 1); }
        const ch = []; let n = 0; res.on('data', x => { n += x.length; if (n > 5e6) req.destroy(); else ch.push(x); });
        res.on('end', () => resolve({ code: res.statusCode, text: Buffer.concat(ch).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Délai dépassé')));
      if (method === 'POST') req.write(data); req.end();
    };
    go(url, 'POST', 5);
  });
}
const addrOf = t => { t = String(t || '').trim(); const m = /<([^>]+)>/.exec(t); return (m ? m[1] : t).trim().toLowerCase(); };
const nameOf = t => { t = String(t || '').trim(); const m = /^"?([^"<]*?)"?\s*</.exec(t); return m && m[1].trim() ? m[1].trim() : addrOf(t); };
let EXT_SBUSY = false, EXT_PBUSY = false;
async function extSendTick() {
  if (EXT_SBUSY || KV_ON) return; EXT_SBUSY = true;
  try {
    const c = extCfg(), now = Date.now();
    const todo = (parseS().xout || []).filter(x => x.st === 'pending' && (!x.after || x.after <= now));
    for (const x of todo) {
      let st = 'sent', err = '', thread = '';
      const g = x.kind === 'sms' ? { url: c.smsUrl || c.mailUrl } : extSend(c);
      if (!g.url) { st = 'error'; err = 'Passerelle non configurée'; }
      else if (x.kind === 'sms') { err = smsDeliver(c, x); if (err) st = 'error'; }
      else try {
        const r = await extHttp(g.url, { key: g.key, action: 'send', to: x.to.join(','), cc: (x.cc || []).join(','), subject: x.subject, body: x.body, html: x.html || '', fromName: x.fromName || '', attachments: x.attachments || [], author: x.author || null, company: x.company || c.company || '', thread: x.thread || '' });
        if (!r || !r.ok) { st = 'error'; err = (r && r.error) || 'Refusé par le script'; } else thread = r.thread || '';
      } catch (e) { st = 'error'; err = e.message; }
      const S = parseS(), y = (S.xout || []).find(z => z.id === x.id);
      if (y) { y.tries = (y.tries || 0) + 1; y.err = err; if (thread) y.thread = thread; if (st === 'error' && g.url && y.tries < 3) { y.st = 'pending'; y.after = Date.now() + 60000 * y.tries; } else y.st = st; saveS(S); }
    }
  } catch (e) { EXT_ST.err = e.message; }
  EXT_SBUSY = false;
}
async function extPollTick(force) {
  if (EXT_PBUSY || KV_ON) return; const c = extCfg(), now = Date.now();
  if (!(c.mailUrl && c.inbound && (force || now - EXT_ST.last >= Math.max(1, +c.poll || 2) * 60000))) return;
  EXT_PBUSY = true; EXT_ST.last = now;
  try {
    const r = await extHttp(c.mailUrl, { key: c.mailKey, action: 'list', max: 30 });
    if (!r || !r.ok) throw new Error((r && r.error) || 'Refusé par le script');
    const S = parseS(), d = loadUsers(), seen = new Set(S.xseen || []), ack = []; S.xseen = S.xseen || [];
    const find = t => d.users.find(u => !u.disabled && (u.email || '').toLowerCase() === addrOf(t));
    for (const m of (r.messages || [])) {
      if (!m || !m.id) continue; ack.push(m.id); if (seen.has(m.id)) continue;
      const split = v => String(v || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(z => z.trim()).filter(Boolean);
      const au = m.author && m.author.id ? d.users.find(u => u.id === m.author.id) : null;
      let to, cc = [];
      if (au) to = [au.id];
      else { to = [...new Set(split(m.to).map(find).filter(Boolean).map(u => u.id))]; cc = [...new Set(split(m.cc).map(find).filter(Boolean).map(u => u.id))].filter(i => !to.includes(i)); if (!to.length && !cc.length) to.push(SUPER_ID); }
      mboxAdd(S, { kind: 'ext', from: 'ext', extFrom: addrOf(m.from), extThread: m.thread || '', fromName: nameOf(m.from) + ' <' + addrOf(m.from) + '>', toIds: to, ccIds: cc, subject: String(m.subject || '(sans objet)').slice(0, 200), body: String(m.body || '').slice(0, 50000), html: m.html ? String(m.html).slice(0, 200000) : null, ts: +m.date || Date.now() });
      S.xseen.push(m.id);
    }
    if (S.xseen.length > 5000) S.xseen.splice(0, S.xseen.length - 5000);
    saveS(S);
    if (ack.length) { try { await extHttp(c.mailUrl, { key: c.mailKey, action: 'ack', ids: ack }); } catch (e) { } }
    EXT_ST.lastOk = Date.now(); EXT_ST.err = '';
  } catch (e) { EXT_ST.err = e.message; }
  EXT_PBUSY = false;
}
async function extTick(force) { extSendTick(); await extPollTick(force); }
function sheetCsvText(S, ss, i) {
  const v = sheetView(S, ss, i, 0, 0); let lr = 0, lc = 0; v.disp.forEach((row, a) => row.forEach((c, j) => { if (c !== '') { lr = Math.max(lr, a + 1); lc = Math.max(lc, j + 1); } }));
  const q = c => /[",\n;]/.test(c) ? '"' + String(c).replace(/"/g, '""') + '"' : c; return v.disp.slice(0, lr).map(row => row.slice(0, lc).map(q).join(',')).join('\n');
}
function extQueue(S, x) { S.xout = S.xout || []; S.xout.forEach(o => { if (o.st !== 'pending' && o.attachments) delete o.attachments; }); const y = Object.assign({ id: 'x' + crypto.randomBytes(5).toString('hex'), ts: Date.now(), st: 'pending', tries: 0, cc: [] }, x); S.xout.push(y); if (S.xout.length > 500) S.xout.splice(0, S.xout.length - 500); setTimeout(() => extTick(false), 30); return y; }
const stTxt = y => !y ? '' : y.st === 'sent' ? ' ✓ envoyé' : y.st === 'error' ? ' ✗ échec : ' + y.err : ' … envoi en cours';
const EXT_SCRIPT = String.raw`// GAS Manager — passerelle unique E-MAIL + SMS (à déployer sur le vrai Google Apps Script)
// 1) Collez ce code dans un nouveau projet Apps Script et changez CLE ci-dessous.
// 2) Exécutez une fois la fonction ping() pour autoriser Gmail, Drive et Sheets.
// 3) Déployer > Nouveau déploiement > Application Web > Exécuter en tant que : Moi > Accès : Tout le monde.
// 4) Copiez l'URL (…/exec) et la clé dans GAS Manager > Administration > Passerelles externes.
// Le script crée tout seul sa feuille « GAS Manager - Courrier et SMS » (onglets Courrier, SMS, Config) dans votre Drive.
var CLE = 'CHANGEZ-CETTE-CLE';
var NOM_FEUILLE = 'GAS Manager - Courrier et SMS';
var BAIL_SMS_MS = 120000;

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function esc_(t) { return String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function onglet_(ss, nom, ent) { var s = ss.getSheetByName(nom); if (!s) { s = ss.insertSheet(nom); s.appendRow(ent); s.setFrozenRows(1); } return s; }
function classeur_() {
  var p = PropertiesService.getScriptProperties(), id = p.getProperty('SSID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) { var it = DriveApp.getFilesByName(NOM_FEUILLE); if (it.hasNext()) ss = SpreadsheetApp.open(it.next()); }
  if (!ss) ss = SpreadsheetApp.create(NOM_FEUILLE);
  p.setProperty('SSID', ss.getId());
  onglet_(ss, 'Courrier', ['id', 'date', 'sens', 'auteur_id', 'auteur_nom', 'de', 'a', 'cc', 'objet', 'texte', 'thread', 'msgid', 'remis']);
  onglet_(ss, 'SMS', ['id', 'cree', 'expire', 'vers', 'message', 'statut', 'pris_par', 'pris_le', 'envoye_le', 'erreur']);
  onglet_(ss, 'Config', ['cle', 'valeur']);
  var d = ss.getSheetByName('Feuille 1') || ss.getSheetByName('Sheet1'); if (d && ss.getSheets().length > 1) ss.deleteSheet(d);
  return ss;
}
function cfg_(ss, k, v) {
  var s = ss.getSheetByName('Config'), d = s.getDataRange().getValues();
  for (var i = 1; i < d.length; i++) if (d[i][0] === k) { if (v === undefined) return d[i][1]; s.getRange(i + 1, 2).setValue(v); return v; }
  if (v !== undefined) { s.appendRow([k, v]); return v; }
  return '';
}
function ping() { return { ok: true, email: Session.getEffectiveUser().getEmail(), feuille: classeur_().getUrl() }; }

// ───── E-mail ─────
function envoyer_(b, ss) {
  var a = b.author || {}, nom = a.name || 'DnKCO Transport', poste = a.post || '', soc = b.company || '';
  var sigT = '\n\n--\n' + nom + (poste ? '\n' + poste : '') + (soc ? '\nTeam ' + soc : '');
  var sigH = '<br><br>--<br><b>' + esc_(nom) + '</b>' + (poste ? '<br>' + esc_(poste) : '') + (soc ? '<br>Team ' + esc_(soc) : '');
  var texte = (b.body || '') + sigT, o = { name: nom };
  if (b.cc) o.cc = b.cc; if (b.bcc) o.bcc = b.bcc;
  o.htmlBody = (b.html ? b.html : esc_(b.body || '').replace(/\n/g, '<br>')) + sigH;
  if (b.attachments && b.attachments.length) o.attachments = b.attachments.map(function (x) { return Utilities.newBlob(Utilities.base64Decode(x.b64), x.type, x.name); });
  var thread = '', msgid = '', th;
  if (b.thread) { th = GmailApp.getThreadById(b.thread); if (th) { th.reply(texte, o); var ms = th.getMessages(); msgid = ms[ms.length - 1].getId(); thread = th.getId(); } }
  if (!thread) { var m = GmailApp.createDraft(b.to, b.subject || '(sans objet)', texte, o).send(); thread = m.getThread().getId(); msgid = m.getId(); }
  var moi = Session.getEffectiveUser().getEmail();
  ss.getSheetByName('Courrier').appendRow([Utilities.getUuid(), new Date(), 'OUT', a.id || '', nom, moi, b.to || '', b.cc || '', b.subject || '', String(b.body || '').slice(0, 49000), thread, msgid, 'TRUE']);
  return { ok: true, thread: thread, id: msgid, email: moi };
}
function recevoir_(b, ss) {
  var s = ss.getSheetByName('Courrier'), moi = Session.getEffectiveUser().getEmail().toLowerCase(), max = b.max || 20;
  var d = s.getDataRange().getValues(), auteurs = {}, vus = {}, i;
  for (i = 1; i < d.length; i++) { if (d[i][2] === 'OUT' && d[i][10] && !auteurs[d[i][10]]) auteurs[d[i][10]] = { id: d[i][3], name: d[i][4] }; if (d[i][11]) vus[d[i][11]] = 1; }
  GmailApp.search('in:inbox is:unread', 0, max).forEach(function (t) {
    t.getMessages().forEach(function (m) {
      var mid = m.getId(); if (!m.isUnread() || vus[mid] || m.getFrom().toLowerCase().indexOf(moi) >= 0) return;
      var au = auteurs[t.getId()] || {};
      s.appendRow([Utilities.getUuid(), new Date(), 'IN', au.id || '', au.name || '', m.getFrom(), m.getTo(), m.getCc(), m.getSubject(), m.getPlainBody().slice(0, 49000), t.getId(), mid, 'FALSE']);
    });
  });
  d = s.getDataRange().getValues(); var res = [];
  for (i = 1; i < d.length && res.length < max; i++) if (d[i][2] === 'IN' && String(d[i][12]).toUpperCase() !== 'TRUE') res.push({ id: d[i][11], thread: d[i][10], from: d[i][5], to: d[i][6], cc: d[i][7], subject: d[i][8], body: d[i][9], date: new Date(d[i][1]).getTime(), author: { id: d[i][3], name: d[i][4] } });
  return { ok: true, messages: res };
}
function accuser_(b, ss) {
  var s = ss.getSheetByName('Courrier'), d = s.getDataRange().getValues(), ids = {}, i;
  (b.ids || []).forEach(function (x) { ids[x] = 1; });
  for (i = 1; i < d.length; i++) if (d[i][2] === 'IN' && ids[d[i][11]]) { s.getRange(i + 1, 13).setValue('TRUE'); try { GmailApp.getMessageById(d[i][11]).markRead(); } catch (e) { } }
  return { ok: true };
}

// ───── SMS (file d'attente lue par l'application Android) ─────
function sms_enqueue_(b, ss) {
  var s = ss.getSheetByName('SMS');
  s.appendRow([b.id, new Date(), Number(b.expires) || (Date.now() + 600000), b.to, b.message, 'pending', '', '', '', '']);
  if (s.getLastRow() > 3000) s.deleteRows(2, 1000);
  return { ok: true, id: b.id };
}
function sms_pull_(ss, max, dev) {
  var s = ss.getSheetByName('SMS'), d = s.getDataRange().getValues(), now = Date.now(), res = [];
  for (var i = 1; i < d.length && res.length < max; i++) {
    var st = d[i][5]; if (st !== 'pending' && st !== 'taken') continue;
    if (Number(d[i][2]) < now) { s.getRange(i + 1, 5, 1, 2).setValues([['•••', 'expired']]); continue; }
    if (st === 'taken' && now - Number(d[i][7]) < BAIL_SMS_MS) continue;
    s.getRange(i + 1, 6, 1, 3).setValues([['taken', dev || '', now]]);
    res.push({ id: d[i][0], to: d[i][3], message: d[i][4], expires: Number(d[i][2]) });
  }
  return { ok: true, messages: res };
}
function sms_ack_(ss, id, status, err) {
  var s = ss.getSheetByName('SMS'), d = s.getDataRange().getValues();
  for (var i = 1; i < d.length; i++) if (d[i][0] === id) { s.getRange(i + 1, 5, 1, 6).setValues([['•••', status === 'sent' ? 'sent' : 'failed', d[i][6], d[i][7], Date.now(), err || '']]); return { ok: true }; }
  return { ok: false, error: 'SMS introuvable' };
}
function sms_status_(ss, id) {
  var d = ss.getSheetByName('SMS').getDataRange().getValues();
  for (var i = 1; i < d.length; i++) if (d[i][0] === id) return { ok: true, status: d[i][5], error: d[i][9] };
  return { ok: false, error: 'SMS introuvable' };
}

// ───── Points d'entrée ─────
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var b = JSON.parse(e.postData.contents);
    if (b.key !== CLE) return out_({ ok: false, error: 'Clé invalide' });
    lock.waitLock(25000);
    var ss = classeur_();
    switch (b.action) {
      case 'ping': return out_(ping());
      case 'config': cfg_(ss, 'jeton', String(b.deviceToken || '')); return out_({ ok: true });
      case 'send': return out_(envoyer_(b, ss));
      case 'list': return out_(recevoir_(b, ss));
      case 'ack': return out_(accuser_(b, ss));
      case 'sms_enqueue': return out_(sms_enqueue_(b, ss));
      case 'sms_status': return out_(sms_status_(ss, b.id));
      default: return out_({ ok: false, error: 'Action inconnue' });
    }
  } catch (err) { return out_({ ok: false, error: String(err) }); }
  finally { try { lock.releaseLock(); } catch (x) { } }
}
function doGet(e) {
  var lock = LockService.getScriptLock(), p = e.parameter || {};
  try {
    lock.waitLock(25000);
    var ss = classeur_(), jeton = String(cfg_(ss, 'jeton') || '');
    if (!jeton || p.token !== jeton) return out_({ ok: false, error: 'Jeton invalide' });
    if (p.action === 'ping') return out_({ ok: true });
    if (p.action === 'sms_pull') return out_(sms_pull_(ss, Math.min(+p.max || 10, 50), p.device));
    if (p.action === 'sms_ack') return out_(sms_ack_(ss, p.id, p.status, p.error));
    return out_({ ok: false, error: 'Action inconnue' });
  } catch (err) { return out_({ ok: false, error: String(err) }); }
  finally { try { lock.releaseLock(); } catch (x) { } }
}
`;
const EXT_SPEC = String.raw`GAS Manager — API SMS pour l'application Android
==================================================
URL de base : __URL__   (déploiement « Application Web » du script GAS)
Jeton       : celui défini par le super administrateur (Administration > Passerelles externes).

1) Récupérer les SMS à envoyer (GET)
   __URL__?action=sms_pull&token=JETON&max=10&device=NOM_APPAREIL
   Réponse :
   {"ok":true,"messages":[{"id":"o1a2b3c4d5","to":"+242060000000","message":"Code 482915 : connexion à GAS Manager. Valable 5 min.","expires":1767225600000}]}
   - Un SMS pris n'est pas redonné à un autre appareil pendant 2 minutes.
   - Ne pas envoyer un SMS dont « expires » (millisecondes) est dépassé.

2) Confirmer l'envoi (GET)
   __URL__?action=sms_ack&token=JETON&id=ID&status=sent
   __URL__?action=sms_ack&token=JETON&id=ID&status=failed&error=TEXTE
   Réponse : {"ok":true}

3) Erreurs : {"ok":false,"error":"Jeton invalide"}

Conseils : interroger toutes les 5 à 10 secondes ; suivre les redirections HTTP 302 de Google ;
envoyer le texte « message » tel quel, sans le modifier ni l'enregistrer (il contient un code à usage unique).
`;
function extApi(method, name, u, body) {
  const bj = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return {}; } };
  const c = extCfg(), sup = isSuper(CUR), adm = !!CUR && CUR.role === 'admin', q = k => u.searchParams.get(k);
  if (name === 'ext_info') return json({ mail: !!extSend(c).url, sms: smsReady(c), inbound: !!(c.mailUrl && c.inbound), last: EXT_ST.lastOk, err: sup ? EXT_ST.err : '', company: c.company || '', post: CUR.post || '' });
  if (name === 'ext_sync' && method === 'POST') { if (!c.mailUrl) return json({ error: 'Passerelle de réception non configurée.' }, 400); setTimeout(() => extTick(true), 10); return json({ ok: true }); }
  if (name === 'sms_send' && method === 'POST') {
    if (!smsReady(c)) return json({ error: 'Passerelle SMS non configurée (Administration > Passerelles externes).' }, 400);
    const b = bj(), to = String(b.to || '').replace(/[\s().-]/g, ''), msg = String(b.message || '').trim();
    if (!/^\+?[0-9]{6,16}$/.test(to)) return json({ error: 'Numéro invalide (ex. +242060000000).' }, 400); if (!msg) return json({ error: 'Message vide.' }, 400);
    const S = parseS(); extQueue(S, { kind: 'sms', to, body: msg.slice(0, 600), from: CUR.id }); saveS(S); ulog('SMS envoyé', to); return json({ ok: true });
  }
  // ── Courrier externe : consultation (enquête) ──
  if (/^xmail_/.test(name)) {
    if (!adm) return deny();
    const S = parseS(), d = loadUsers(), tgt = id => d.users.find(x => x.id === id);
    const canR = t => !!t && (sup || (!!CUR.extRead && !!t.disabled)), canW = t => canR(t) && (sup || !!CUR.extReply);
    if (!sup && !CUR.extRead) return json({ error: 'Droit de lecture du courrier externe non accordé par le super administrateur.' }, 403);
    const mine = (x, uid) => (x.from === uid && (x.extTo || []).length) || (x.kind === 'ext' && ((x.toIds || []).includes(uid) || (x.ccIds || []).includes(uid)));
    const row = x => { const xo = x.xid ? (S.xout || []).find(y => y.id === x.xid) : null; return { id: x.id, dir: x.kind === 'ext' ? 'in' : 'out', who: x.kind === 'ext' ? (x.extFrom || x.fromName) : (x.extTo || []).join(', '), subject: x.subject, ts: x.ts, status: xo ? xo.st : '', err: xo ? xo.err : '' }; };
    if (name === 'xmail_users') return json({ users: d.users.map(x => ({ id: x.id, username: x.username, name: x.name, disabled: !!x.disabled, role: x.role, count: (S.mbox || []).filter(m => mine(m, x.id)).length, canRead: canR(x), canReply: canW(x) })) });
    if (name === 'xmail_list') {
      const t = tgt(q('user')); if (!t) return json({ error: 'Utilisateur introuvable' }, 404);
      if (!canR(t)) return json({ error: 'Lecture possible uniquement après blocage du compte.' }, 403);
      ulog('courrier externe consulté', t.username); return json({ user: { id: t.id, name: t.name, disabled: !!t.disabled }, canReply: canW(t), items: (S.mbox || []).filter(m => mine(m, t.id)).sort((a, b) => b.ts - a.ts).slice(0, 300).map(row) });
    }
    const x = (S.mbox || []).find(m => m.id === (q('id') || bj().id)); if (!x) return json({ error: 'Message introuvable' }, 404);
    const owner = tgt(x.kind === 'ext' ? (x.toIds || [])[0] : x.from) || {};
    if (name === 'xmail_get') { if (!canR(owner)) return json({ error: 'Lecture possible uniquement après blocage du compte.' }, 403); ulog('courrier externe lu', owner.username + ' : ' + x.subject); return json(Object.assign(row(x), { body: x.body, canReply: canW(owner), owner: owner.name })); }
    if (name === 'xmail_reply' && method === 'POST') {
      if (!canW(owner)) return json({ error: 'Droit de réponse non accordé.' }, 403);
      const b = bj(), txt = String(b.body || '').trim(); if (!txt) return json({ error: 'Message vide.' }, 400);
      const xo0 = x.xid ? (S.xout || []).find(y => y.id === x.xid) : null, addr = x.kind === 'ext' ? x.extFrom : (x.extTo || [])[0], thread = x.kind === 'ext' ? x.extThread : (xo0 && xo0.thread) || '';
      if (!addr) return json({ error: 'Adresse externe introuvable.' }, 400); if (!extSend(c).url) return json({ error: 'Messagerie externe non configurée.' }, 400);
      const subj = /^re:/i.test(x.subject) ? x.subject : 'Re: ' + x.subject, xo = extQueue(S, { kind: 'mail', to: [addr], subject: subj, body: txt, from: CUR.id, fromName: CUR.name, author: { id: CUR.id, name: CUR.name, post: CUR.post || '' }, company: c.company || '', thread });
      const y = mboxAdd(S, { kind: 'user', from: CUR.id, fromName: CUR.name, toIds: [], subject: subj, body: txt, extTo: [addr], xid: xo.id, forUser: owner.id }); saveS(S);
      ulog('réponse au courrier externe de ' + (owner.username || '?'), subj); return json({ ok: true, id: y.id });
    }
    return json({ error: 'API inconnue' }, 404);
  }
  if (!sup) return deny();
  if (name === 'ext_get') {
    const S = parseS(), nmu = id => (loadUsers().users.find(x => x.id === id) || { name: id === 'script' ? 'Script' : '?' }).name;
    return json({ cfg: Object.assign({}, c, { mailKey: '', sendKey: '', smsKey: '', devToken: '', smsTpl: c.smsTpl || SMS_TPL_DEF }), keys: { mail: !!c.mailKey, send: !!c.sendKey, sms: !!c.smsKey, dev: !!c.devToken }, st: EXT_ST, kv: KV_ON, queue: (S.xout || []).slice(-15).reverse().map(x => ({ id: x.id, kind: x.kind, to: [].concat(x.to).join(', '), subject: x.kind === 'sms' ? '(SMS)' : x.subject, st: x.st, err: x.err, ts: x.ts, by: nmu(x.from) })) });
  }
  if (name === 'ext_set' && method === 'POST') {
    const b = bj(), d = loadUsers(), cur = d.ext || {}, n = Object.assign({}, EXT_DEF, cur); let warn = '';
    for (const k of ['mailUrl', 'sendUrl', 'smsUrl']) if (k in b) { const v = String(b[k] || '').trim(); if (v && !/^https?:\/\//i.test(v)) return json({ error: 'URL invalide (' + k + ') : elle doit commencer par https://' }, 400); n[k] = v; }
    for (const k of ['mailKey', 'sendKey', 'smsKey']) if (b[k]) n[k] = String(b[k]); else if (b[k + 'Clear']) n[k] = '';
    if ('smsSender' in b) n.smsSender = String(b.smsSender || '').slice(0, 20);
    if ('company' in b) n.company = String(b.company || '').trim().slice(0, 80);
    if ('logoUrl' in b) { const lu = String(b.logoUrl || '').trim(); if (lu && !/^https?:\/\/[^\s"'<>]+$/.test(lu)) return json({ error: 'URL du logo invalide (http:// ou https://).' }, 400); n.logoUrl = lu; }
    if ('openTtl' in b) n.openTtl = Math.max(1, Math.min(720, +b.openTtl || 30));
    if ('smsTpl' in b) { const t = String(b.smsTpl || '').trim().slice(0, 4000); n.smsTpl = t === SMS_TPL_DEF ? '' : t; } if ('smsCt' in b) n.smsCt = String(b.smsCt || 'application/json').trim().slice(0, 100); if ('smsOk' in b) n.smsOk = String(b.smsOk || '').slice(0, 200);
    if ('inbound' in b) n.inbound = !!b.inbound; if ('poll' in b) n.poll = Math.max(1, Math.min(60, +b.poll || 2));
    if (b.devToken) {
      const tk = String(b.devToken); if (tk.length < 8) return json({ error: 'Le jeton doit contenir au moins 8 caractères.' }, 400); n.devToken = tk;
      if (n.mailUrl) { try { const rr = JSON.parse(HOST.fetch(JSON.stringify({ url: n.mailUrl, method: 'POST', headers: { 'Content-Type': 'application/json' }, payload: Buffer.from(JSON.stringify({ key: n.mailKey, action: 'config', deviceToken: tk })).toString('base64'), follow: true, timeout: 20000 }))); const j = rr.error ? null : JSON.parse(Buffer.from(rr.body || '', 'base64').toString('utf8')); if (!j || !j.ok) warn = 'Jeton enregistré, mais le script ne l\'a pas pris en compte : ' + ((j && j.error) || rr.error || 'réponse invalide'); } catch (e) { warn = 'Jeton enregistré, mais le script est injoignable : ' + e.message; } }
      else warn = 'Jeton enregistré ; il sera transmis au script dès que son URL sera renseignée (enregistrez-le à nouveau).';
    }
    d.ext = n; saveUsers(); ulog('passerelles externes modifiées'); return json({ ok: true, warn });
  }
  if (name === 'ext_test' && method === 'POST') {
    const b = bj(), which = b.which === 'sms' ? 'sms' : 'mail', g = which === 'sms' ? { url: c.smsUrl || c.mailUrl, key: c.smsUrl ? c.smsKey : c.mailKey } : (b.recv ? { url: c.mailUrl, key: c.mailKey } : extSend(c));
    if (!g.url) return json({ error: 'URL non renseignée.' }, 400);
    if (which === 'sms' && c.smsTpl && c.smsUrl) return json({ error: 'Format SMS personnalisé : utilisez « Envoyer un SMS de test… » (le test de connexion ne vaut que pour le format par défaut).' }, 400);
    EXT_ST.test = { ts: Date.now(), which, pending: true };
    extHttp(g.url, { key: g.key, action: 'ping' }).then(r => { EXT_ST.test = { ts: Date.now(), which, ok: !!(r && r.ok), msg: r && r.ok ? (r.email ? 'Connecté : ' + r.email : 'Connexion réussie') : ((r && r.error) || 'Refusé') }; }).catch(e => { EXT_ST.test = { ts: Date.now(), which, ok: false, msg: e.message }; });
    return json({ ok: true });
  }
  if (name === 'ext_testsend' && method === 'POST') {
    const b = bj(), S = parseS();
    if (b.which === 'sms') { const to = String(b.to || '').replace(/[\s().-]/g, ''); if (!smsReady(c)) return json({ error: 'URL SMS non renseignée.' }, 400); if (!/^\+?[0-9]{6,16}$/.test(to)) return json({ error: 'Numéro invalide.' }, 400); extQueue(S, { kind: 'sms', to, body: 'Test GAS Manager : la passerelle SMS fonctionne.', from: CUR.id }); }
    else { const to = addrOf(b.to); if (!extSend(c).url) return json({ error: 'URL e-mail non renseignée.' }, 400); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ error: 'Adresse invalide.' }, 400); extQueue(S, { kind: 'mail', to: [to], subject: 'Test GAS Manager', body: 'Ce message confirme que la passerelle e-mail de GAS Manager fonctionne.', from: CUR.id, fromName: 'GAS Manager', author: { id: CUR.id, name: CUR.name, post: CUR.post || '' }, company: c.company || '' }); }
    saveS(S); return json({ ok: true });
  }
  if (name === 'ext_template') return json({ mail: EXT_SCRIPT, sms: EXT_SCRIPT });
  if (name === 'ext_spec') return json({ text: EXT_SPEC.split('__URL__').join(c.mailUrl || 'https://script.google.com/macros/s/…/exec') });
  return json({ error: 'API inconnue' }, 404);
}
function mailApi(method, name, u, body) {
  const bj = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return {}; } };
  const S = parseS(), d = loadUsers(), q = k => u.searchParams.get(k), nm = id => id === 'script' ? 'Script' : ((d.users.find(x => x.id === id) || { name: '(supprimé)' }).name);
  const mine = x => x.toIds.includes(CUR.id) || x.ccIds.includes(CUR.id);
  if (name === 'mail_count') return json({ unread: unreadOf(S, CUR.id) });
  if (name === 'mail_users') return json({ users: d.users.filter(x => !x.disabled).map(x => ({ id: x.id, username: x.username, name: x.name, email: x.email })) });
  if (name === 'mail_list') {
    const box = q('box') === 'sent' ? 'sent' : 'in';
    const items = (S.mbox || []).filter(x => box === 'in' ? mine(x) && !x.del[CUR.id] : x.from === CUR.id && !x.delS).slice(-300).reverse().map(x => ({ id: x.id, from: x.from, fromName: x.fromName || nm(x.from), subject: x.subject, snippet: String(x.body || '').replace(/\s+/g, ' ').slice(0, 110), ts: x.ts, unread: box === 'in' && !x.read[CUR.id], nfiles: (x.files || []).length, kind: x.kind || 'user', to: x.toIds.map(nm).concat(x.extTo || []).join(', ') + (x.xid ? stTxt((S.xout || []).find(y => y.id === x.xid)) : '') }));
    return json({ items, unread: unreadOf(S, CUR.id) });
  }
  if (name === 'mail_get') {
    const x = (S.mbox || []).find(y => y.id === q('id')); if (!x || !(mine(x) || x.from === CUR.id)) return json({ error: 'Message introuvable' }, 404);
    if (mine(x) && !x.read[CUR.id]) { x.read[CUR.id] = 1; saveS(S); }
    return json({ id: x.id, from: x.from, fromName: x.fromName || nm(x.from), to: x.toIds.map(nm), cc: x.ccIds.map(nm), subject: x.subject, body: x.body, html: x.html || null, ts: x.ts, kind: x.kind || 'user', extFrom: x.extFrom || '', extTo: x.extTo || [], files: (x.files || []).map(f => { const m = modelOf(S, f.id); return { id: f.id, name: m ? (m.name || m.title) : f.name, type: f.type, gone: !m, noAccess: !!m && !can(m, 'viewer') }; }) });
  }
  if (name === 'mail_send' && method === 'POST') {
    const b = bj(), res = t => { const u2 = String(t || '').split(/[,;\s]+/).filter(Boolean), ok = [], bad = []; u2.forEach(tok => { const k = tok.toLowerCase(), x = d.users.find(y => !y.disabled && (y.username === k || (y.email || '').toLowerCase() === k)); if (x) ok.push(x.id); else bad.push(tok); }); return { ok: [...new Set(ok)], bad }; };
    const to = res(b.to), cc = res(b.cc), xc = extCfg(), canExt = !!extSend(xc).url, isAd = t => /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(t);
    const xTo = canExt ? to.bad.filter(isAd).map(addrOf) : [], xCc = canExt ? cc.bad.filter(isAd).map(addrOf) : []; to.bad = to.bad.filter(t => !(canExt && isAd(t))); cc.bad = cc.bad.filter(t => !(canExt && isAd(t)));
    if (!to.ok.length && !xTo.length) return json({ error: to.bad.length ? 'Destinataire inconnu : ' + to.bad.join(', ') + (canExt ? '' : ' (messagerie externe non configurée : Administration > Passerelles externes)') : 'Indiquez au moins un destinataire' }, 400);
    if (to.bad.length || cc.bad.length) return json({ error: 'Destinataire inconnu : ' + to.bad.concat(cc.bad).join(', ') }, 400);
    const files = [], atts = [], skipped = []; (b.files || []).slice(0, 10).forEach(id => { const m = modelOf(S, id); if (m && can(m, 'viewer')) { files.push({ id, name: m.name || m.title, type: S.spreadsheets[id] ? 'sheet' : 'form' }); { const ss = S.spreadsheets[id]; if (ss) ss.sheets.slice(0, 5).forEach((sh, i) => { const t = sheetCsvText(S, ss, i); if (t.length < 4e6) atts.push({ name: (ss.name + (ss.sheets.length > 1 ? ' - ' + sh.name : '')).replace(/[^\w .()-]+/g, '_') + '.csv', type: 'text/csv', b64: Buffer.from('\ufeff' + t, 'utf8').toString('base64') }); }); else skipped.push(m.name || m.title); }
      if ((b.share === 'viewer' || b.share === 'editor') && canPerm(m)) { m.shares = m.shares || {}; to.ok.concat(cc.ok).forEach(uid => { if (uid === (m.owner || SUPER_ID)) return; const cur = m.shares[uid]; if (!cur || RANK[cur] < RANK[b.share]) m.shares[uid] = b.share; }); } } });
    const x = mboxAdd(S, { kind: 'user', from: CUR.id, fromName: CUR.name, toIds: to.ok, ccIds: cc.ok.filter(i => !to.ok.includes(i)), subject: String(b.subject || '(sans objet)').slice(0, 200), body: String(b.body || '').slice(0, 50000), files });
    if (xTo.length || xCc.length) { const post = String(b.post || '').trim().slice(0, 80); if (post && post !== CUR.post) { CUR.post = post; saveUsers(); } const xo = extQueue(S, { kind: 'mail', to: xTo.length ? xTo : xCc, cc: xTo.length ? xCc : [], subject: x.subject, body: x.body + (skipped.length ? '\n\n[Formulaire(s) non transmis par e-mail : ' + skipped.join(', ') + ']' : ''), attachments: atts, from: CUR.id, fromName: CUR.name, author: { id: CUR.id, name: CUR.name, post: post }, company: xc.company || '' }); x.xid = xo.id; x.extTo = xTo.concat(xCc); }
    saveS(S); ulog('message envoyé', x.subject); return json({ ok: true, id: x.id });
  }
  if (name === 'mail_empty' && method === 'POST') {
    const b = bj(); let n = 0; (S.mbox || []).forEach(x => { if (b.box === 'sent') { if (x.from === CUR.id && !x.delS) { x.delS = 1; n++; } } else if (mine(x) && !x.del[CUR.id]) { x.del[CUR.id] = 1; n++; } });
    saveS(S); ulog('boîte vidée', (b.box === 'sent' ? 'Envoyés' : 'Réception') + ' : ' + n + ' message(s)'); return json({ ok: true, n });
  }
  if (name === 'mail_del' && method === 'POST') {
    const b = bj(), x = (S.mbox || []).find(y => y.id === b.id); if (!x) return json({ error: 'Message introuvable' }, 404);
    if (b.box === 'sent' && x.from === CUR.id) x.delS = 1; else if (mine(x)) x.del[CUR.id] = 1; else return deny();
    saveS(S); return json({ ok: true });
  }
  return json({ error: 'API inconnue' }, 404);
}
const UFAIL = {};
const hashCode = c => { const h = hashPw(c); return { salt: h.salt, hash: h.hash }; };
function protApi(method, name, u, body) {
  const bj = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return {}; } };
  const b = bj(), S = parseS(), id = b.ss || b.id || u.searchParams.get('id'), m = modelOf(S, id);
  if (!m) return json({ error: 'Fichier introuvable' }, 404);
  const sh = S.spreadsheets[id] ? (m.sheets[+b.sheet] || m.sheets[0]) : null;
  if (name === 'file_otp' && method === 'POST') {
    if (!can(m, 'viewer')) return deny();
    if (isSuper(CUR) || !CUR.phone || !smsReady(extCfg())) return json({ mode: 'code' });
    const lk = CUR.id + '|open', r = otpIssue(CUR, 'open:' + id, 'Code {code} : ouverture du fichier « ' + (m.name || m.title) + ' » sur GAS Manager. Valable 5 min.');
    if (!r.sent) fbState(lk).sms = true; return json({ mode: 'otp', sent: !!r.sent, fb: fbPw(CUR) && fbAllowed(lk), wait: r.why === 'rate' });
  }
  if (name === 'file_unlock') {
    if (!can(m, 'viewer')) return deny(); let opened = false, edit = false;
    if (acctLocked(m)) {
      const f = UFAIL[CUR.id] = UFAIL[CUR.id] || { n: 0, until: 0 }, lk = CUR.id + '|open', raw = String(b.code || ''), otpMode = !isSuper(CUR) && !!CUR.phone && smsReady(extCfg());
      if (f.until > Date.now()) return json({ error: 'Trop d\'essais : réessayez dans une minute.' }, 429);
      const okk = otpMode ? (otpCheck(CUR.id, 'open:' + id, raw) || (fbAllowed(lk) && fbPw(CUR) && checkPw(CUR, raw))) : checkPw(CUR, raw);
      if (!okk) { if (otpMode) fbState(lk).n++; if (++f.n >= 5) { f.n = 0; f.until = Date.now() + 60000; } ulog('code refusé à l\'ouverture', m.name || m.title); return json({ error: otpMode ? 'Code incorrect' : 'Mot de passe incorrect', fb: otpMode && hasPw(CUR) && fbAllowed(lk) }, 403); }
      f.n = 0; delete FBC[lk]; setAcctUnl(id); ulog('feuille ouverte', m.name || m.title); return json({ ok: true, acct: true });
    }
    if (hasLock(m, 'open') && checkPw(m.lock.open, b.code)) { setUnl('o:' + id); opened = true; }
    if (hasLock(m, 'edit') && checkPw(m.lock.edit, b.code)) { setUnl('e:' + id); setUnl('o:' + id); opened = true; edit = true; }
    if (!opened && !edit) { ulog('code de fichier refusé', m.name || m.title); return json({ error: 'Code incorrect' }, 403); }
    ulog('fichier déverrouillé', m.name || m.title); return json({ ok: true, opened, edit });
  }
  if (name === 'file_lock_set') {
    if (!canLockM(m)) return deny(); m.lock = m.lock || {};
    ['open', 'edit'].forEach(k => { if (b[k] === undefined) return; if (!b[k]) delete m.lock[k]; else { if (String(b[k]).length < 3) return; m.lock[k] = hashCode(String(b[k])); } });
    if (!m.lock.open && !m.lock.edit) delete m.lock; saveS(S); ulog('code de fichier modifié', m.name || m.title); return json({ ok: true, lock: { open: hasLock(m, 'open'), edit: hasLock(m, 'edit') } });
  }
  if (name === 'perm_set') {
    if (!canPerm(m)) return deny(); const d = loadUsers(); m.permAdmins = (b.ids || []).filter(i => d.users.some(x => x.id === i)).slice(0, 50); if (!m.permAdmins.length) delete m.permAdmins;
    saveS(S); ulog('qui modifie les autorisations', (m.name || m.title)); return json({ ok: true });
  }
  if (!sh) return json({ error: 'Feuille introuvable' }, 404);
  if (name === 'prot_unlock') {
    if (!can(m, 'viewer')) return deny(); const p = (sh.prot || []).find(x => x.id === b.pid);
    if (!p || !p.pw) return json({ error: 'Cette protection n\'a pas de code' }, 400);
    if (!checkPw(p.pw, b.code)) { ulog('code de protection refusé', m.name); return json({ error: 'Code incorrect' }, 403); }
    setUnl('p:' + p.id); return json({ ok: true });
  }
  if (!canPerm(m)) return json({ error: 'Seules les personnes autorisées à modifier les autorisations peuvent gérer les protections.' }, 403);
  if (name === 'prot_del') { sh.prot = (sh.prot || []).filter(x => x.id !== b.pid); m.v = (m.v || 0) + 1; saveS(S); return json({ ok: true }); }
  if (name === 'prot_set') {
    const x = b.prot || {}, d = loadUsers(); sh.prot = sh.prot || []; if (sh.prot.length >= 200 && !x.id) return json({ error: 'Trop de protections sur cette feuille' }, 400);
    let p = x.id ? sh.prot.find(y => y.id === x.id) : null; if (!p) { p = { id: 'p' + crypto.randomBytes(5).toString('hex') }; sh.prot.push(p); }
    const ni = (v, lo, hi, df) => { v = Math.floor(+v); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : df; };
    p.whole = !!x.whole; p.r1 = ni(x.r1, 1, 5000, 1); p.c1 = ni(x.c1, 1, 200, 1); p.r2 = Math.max(p.r1, ni(x.r2, 1, 5000, p.r1)); p.c2 = Math.max(p.c1, ni(x.c2, 1, 200, p.c1));
    p.desc = String(x.desc || '').slice(0, 120); p.warn = !!x.warn; p.editors = (x.editors || []).filter(i => d.users.some(z => z.id === i)).slice(0, 100);
    if (x.pw !== undefined) { if (!x.pw) delete p.pw; else if (String(x.pw).length >= 3) p.pw = hashCode(String(x.pw)); }
    m.v = (m.v || 0) + 1; saveS(S); ulog('protection', (m.name || '') + ' ' + (p.desc || (p.whole ? 'feuille entière' : 'plage'))); return json({ ok: true, id: p.id });
  }
  return json({ error: 'API inconnue' }, 404);
}

function purgeFolder(S, id) {
  Object.keys(S.ufolders).forEach(k => { if (S.ufolders[k] && S.ufolders[k].parent === id) purgeFolder(S, k); });
  Object.keys(S.spreadsheets).forEach(k => { if (S.spreadsheets[k].parent === id) { delete S.spreadsheets[k]; delete S.menus[k]; if (S.activeId === k) S.activeId = Object.keys(S.spreadsheets)[0] || null; Object.keys(S.forms).forEach(f => { if (S.forms[f].destId === k) S.forms[f].destId = null; }); } });
  Object.keys(S.forms).forEach(k => { if (S.forms[k].parent === id) delete S.forms[k]; });
  delete S.ufolders[id];
}
function authApi(method, name, u, body, headers) {
  const bj = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return {}; } };
  const d = loadUsers();
  if (name === 'auth_start' && method === 'POST') {
    const un = String(bj().username || '').trim().toLowerCase(), usr = d.users.find(x => x.username === un || (x.email || '').toLowerCase() === un);
    if (usr && usr.disabled) {
      const nw = Date.now(), cf = extCfg();
      if (usr.phone && smsReady(cf) && !(BLKSMS[usr.id] > nw - 6e5)) { BLKSMS[usr.id] = nw; smsDeliver(cf, { id: 'b' + crypto.randomBytes(5).toString('hex'), to: usr.phone, body: 'GAS Manager : votre compte est bloqué. Contactez un administrateur.', expires: nw + OTP_TTL }); ulog('SMS compte bloqué', usr.username); }
      return json({ error: 'Ce compte est bloqué. Contactez un administrateur.', blocked: true });
    }
    if (!usr) return json({ mode: 'otp', sent: true, fb: false });
    if (isSuper(usr) || !usr.phone || !smsReady(extCfg())) return json({ mode: 'code' });
    const lk = usr.id + '|login', r = otpIssue(usr, 'login', 'Code {code} : connexion à GAS Manager. Valable 5 min. Ne le communiquez à personne.');
    if (!r.sent) fbState(lk).sms = true; else if (!r.again) ulog('OTP de connexion envoyé', usr.username);
    return json({ mode: 'otp', sent: !!r.sent, fb: fbPw(usr) && fbAllowed(lk), wait: r.why === 'rate' });
  }
  if (name === 'auth_login' && method === 'POST') {
    const b = bj(), un = String(b.username || '').trim().toLowerCase(), ip = String(headers['x-forwarded-for'] || 'local').split(',')[0].trim(), key = un + '|' + ip, now = Date.now();
    const f = FAILS[key] = (FAILS[key] && FAILS[key].t > now - 6e5) ? FAILS[key] : { n: 0, t: now }, g = FAILS['*|' + ip] = (FAILS['*|' + ip] && FAILS['*|' + ip].t > now - 6e5) ? FAILS['*|' + ip] : { n: 0, t: now };
    if (f.n >= 5 || g.n >= 25) return json({ error: 'Trop de tentatives. Réessayez dans 10 minutes.' }, 429);
    const usr = d.users.find(x => x.username === un || (x.email || '').toLowerCase() === un);
    if (usr && usr.disabled) { ulog('connexion refusée (compte bloqué)', un + ' ' + ip); return json({ error: 'Ce compte est bloqué. Contactez un administrateur.', blocked: true }, 403); }
    const raw = String(b.code !== undefined ? b.code : (b.password || '')), lk = usr ? usr.id + '|login' : '';
    let okk = false;
    if (usr && !usr.disabled) {
      if (isSuper(usr) || !usr.phone || !smsReady(extCfg())) okk = checkPw(usr, raw);
      else if (otpCheck(usr.id, 'login', raw)) okk = true;
      else if (fbAllowed(lk) && fbPw(usr) && checkPw(usr, raw)) okk = true;
      else fbState(lk).n++;
    }
    if (!okk) { f.n++; g.n++; CUR = null; ulog('connexion refusée', un + ' ' + ip); return json({ error: 'Identifiant ou code incorrect.', fb: !!(usr && !usr.disabled && usr.phone && fbPw(usr) && fbAllowed(lk)) }, 401); }
    delete FAILS[key]; if (lk) delete FBC[lk]; const tok = crypto.randomBytes(32).toString('hex');
    d.sessions[sidHash(tok)] = { uid: usr.id, exp: now + SESS_TTL, ts: now }; usr.lastLogin = now; CUR = usr; ulog('connexion', ip); saveUsers();
    const secure = REQ_REMOTE && /^https/.test(REQ_ORIGIN || '') ? '; Secure' : '';
    return resp(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': COOKIE + '=' + tok + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESS_TTL / 1000 + secure }, JSON.stringify({ ok: true, user: pubUser(usr) }));
  }
  if (name === 'auth_logout' && method === 'POST') {
    const t = cookieOf(headers, COOKIE); if (t) { delete d.sessions[sidHash(t)]; saveUsers(); }
    return resp(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': COOKIE + '=; Path=/; HttpOnly; Max-Age=0' }, '{"ok":true}');
  }
  if (name === 'auth_hint') return json({});
  if (!CUR) return json({ error: 'Connexion requise' }, 401);
  if (method === 'POST' && /^(share_set|admin_user_delete|admin_user_save|admin_restore|mail_empty)$/.test(name)) { const gr = confirmGate(name, bj()); if (gr) return gr; }
  if (name === 'me') return json(Object.assign(pubUser(CUR), { unread: unreadOf(parseS(), CUR.id), color: colorOf(CUR.id), canCode: CUR.role === 'admin' && (!REQ_REMOTE || !!OPT.cloud) }));
  if (name === 'auth_password' && method === 'POST') {
    const b = bj(); if (hasPw(CUR) && !checkPw(CUR, b.old)) return json({ error: 'Code actuel incorrect' }, 400);
    if (typeof b.post === 'string') CUR.post = b.post.trim().slice(0, 80);
    if (typeof b.name === 'string' && b.name.trim()) CUR.name = b.name.trim().slice(0, 80);
    if (typeof b.email === 'string' && b.email.trim()) CUR.email = b.email.trim().slice(0, 120);
    if (b.new) { if (String(b.new).length < 4) return json({ error: 'Le code doit contenir au moins 4 caractères' }, 400); const h = hashPw(b.new); CUR.salt = h.salt; CUR.hash = h.hash; CUR.pwAt = Date.now(); CUR.defaultCode = false; killSessions(CUR.id, sidHash(cookieOf(headers, COOKIE) || '')); ulog('changement de code'); }
    saveUsers(); return json({ ok: true });
  }
  if (name === 'proj_ext') {
    if (!isAdminU()) return json({ error: 'Réservé au super administrateur : le projet de script d\'un classeur ne peut être ouvert que par lui.' }, 403);
    const b = bj(), S = parseS(), ss = S.spreadsheets[b.ss]; if (!ss) return json({ error: 'Classeur introuvable' }, 404);
    let pr = projFor(ss.id), created = false; if (!pr) { pr = newProject(ss.name, ss.id); created = true; ulog('projet lié créé', ss.name); } return json({ ok: true, id: pr.id, name: pr.name, created });
  }
  if (/^mail_/.test(name)) return mailApi(method, name, u, body);
  if (/^(ext_|sms_|xmail_)/.test(name)) return extApi(method, name, u, body);
  if (/^(prot_|perm_|file_)/.test(name)) return protApi(method, name, u, body);
  if (/^group_/.test(name)) {
    d.groups = d.groups || []; const sup = isSuper(CUR), mem = g => g.owner === CUR.id || g.members.includes(CUR.id), nmu = id => d.users.find(x => x.id === id) || { name: '(supprimé)', username: '?' };
    if (name === 'group_list') return json({ me: CUR.id, groups: d.groups.filter(g => sup || mem(g)).map(g => ({ id: g.id, name: g.name, owner: g.owner, ownerName: nmu(g.owner).name, created: g.created, canManage: sup || g.owner === CUR.id, members: g.members.map(i => ({ id: i, name: nmu(i).name, username: nmu(i).username })) })), users: d.users.filter(x => !x.disabled).map(x => ({ id: x.id, name: x.name, username: x.username })) });
    if (name === 'group_save' && method === 'POST') {
      const b = bj(), gn = String(b.name || '').trim().slice(0, 60); if (!gn) return json({ error: 'Nom du groupe requis' }, 400);
      let g = b.id ? d.groups.find(x => x.id === b.id) : null; if (b.id && !g) return json({ error: 'Groupe introuvable' }, 404);
      if (g && !(sup || g.owner === CUR.id)) return deny();
      if (d.groups.some(x => x !== g && x.name.toLowerCase() === gn.toLowerCase())) return json({ error: 'Un groupe porte déjà ce nom.' }, 400);
      if (!g) { g = { id: 'g' + crypto.randomBytes(5).toString('hex'), owner: CUR.id, created: Date.now(), members: [] }; d.groups.push(g); }
      g.name = gn; g.members = [...new Set([g.owner].concat((b.members || []).filter(i => d.users.some(x => x.id === i && !x.disabled))))];
      ulog(b.id ? 'groupe modifié' : 'groupe créé', gn); saveUsers(); return json({ ok: true, id: g.id });
    }
    if (name === 'group_delete' && method === 'POST') {
      const b = bj(), g = d.groups.find(x => x.id === b.id); if (!g) return json({ error: 'Groupe introuvable' }, 404); if (!(sup || g.owner === CUR.id)) return deny();
      d.groups = d.groups.filter(x => x !== g); const S = parseS(); Object.values(S.spreadsheets).concat(Object.values(S.forms), Object.values(S.ufolders)).forEach(m => { if (m.shares) delete m.shares['g:' + g.id]; }); saveS(S); ulog('groupe supprimé', g.name); saveUsers(); return json({ ok: true });
    }
    return json({ error: 'API inconnue' }, 404);
  }
  if (name === 'brand') { const c = extCfg(); return json({ logo: c.logoUrl || '', company: c.company || '' }); }
  if (name === 'share_get') {
    const S = parseS(), m = modelOf(S, u.searchParams.get('id')); if (!m) return json({ error: 'Introuvable' }, 404); if (!can(m, 'viewer')) return deny();
    const nm = id => { if (/^g:/.test(id)) { const g = (d.groups || []).find(y => 'g:' + y.id === id); return { id, username: 'groupe', name: 'Groupe · ' + (g ? g.name : '(supprimé)') }; } const x = d.users.find(y => y.id === id); return x ? { id: x.id, username: x.username, name: x.name } : { id, username: '?', name: '(supprimé)' }; };
    const mine = canPerm(m);
    return json({ name: m.name || m.title, owner: nm(m.owner || SUPER_ID), role: roleOn(m), canManage: mine, canLock: canLockM(m), link: m.link || null, lock: { open: hasLock(m, 'open'), edit: hasLock(m, 'edit') }, permAdmins: (m.permAdmins || []).map(nm), groups: mine ? (d.groups || []).filter(g => isSuper(CUR) || g.owner === CUR.id || g.members.includes(CUR.id)).map(g => ({ id: g.id, name: g.name })) : [], isFolder: !!S.ufolders[m.id], allUsers: mine ? d.users.filter(x => !x.disabled).map(x => ({ id: x.id, username: x.username, name: x.name, email: x.email })) : [], isAdmin: CUR.role === 'admin', xfer: m.xfer ? { from: nm(m.xfer.from).name, to: nm(m.xfer.to).name, ts: m.xfer.ts } : null, shares: Object.keys(m.shares || {}).map(k => Object.assign(nm(k), { role: m.shares[k] })),
      users: mine ? d.users.filter(x => !x.disabled && x.id !== (m.owner || SUPER_ID)).map(x => ({ id: x.id, username: x.username, name: x.name })) : [] });
  }
  if (name === 'share_set' && method === 'POST') {
    const b = bj(), S = parseS(), m = modelOf(S, b.id); if (!m) return json({ error: 'Introuvable' }, 404); if (!canPerm(m)) return deny();
    if ('link' in b) { if (b.link === 'viewer' || b.link === 'editor') m.link = b.link; else delete m.link; ulog('accès par lien', (m.name || m.title) + ' : ' + (m.link || 'restreint')); }
    else if (b.revoke) {
      if (CUR.role !== 'admin') return deny(); if (!m.xfer) return json({ error: 'Aucun transfert à révoquer pour ce fichier.' }, 400);
      const back = d.users.some(x => x.id === m.xfer.from && !x.disabled) ? m.xfer.from : SUPER_ID, was = m.owner || SUPER_ID, fnm = m.name || m.title;
      m.owner = back; if (m.shares) delete m.shares[back]; delete m.xfer;
      [was, back].filter((v, i, a) => a.indexOf(v) === i && v !== CUR.id).forEach(uid => mboxAdd(S, { kind: 'share', from: CUR.id, fromName: CUR.name, toIds: [uid], subject: 'Transfert de propriété révoqué : « ' + fnm + ' »', body: 'Un administrateur a révoqué le transfert de propriété du fichier « ' + fnm + ' ». Propriétaire actuel : ' + ((d.users.find(x => x.id === back) || {}).name || '?') + '.', files: [{ id: m.id, name: fnm, type: S.spreadsheets[m.id] ? 'sheet' : 'form' }] }));
      ulog('transfert de propriété révoqué', fnm);
    }
    else if (b.owner) { if (CUR.role !== 'admin') return deny(); if (!d.users.some(x => x.id === b.owner)) return json({ error: 'Utilisateur inconnu' }, 404); const prev = m.owner || SUPER_ID; if (prev === b.owner) return json({ error: 'Cet utilisateur est déjà propriétaire.' }, 400); m.xfer = { from: prev, to: b.owner, by: CUR.id, ts: Date.now() }; m.owner = b.owner; if (m.shares) delete m.shares[b.owner]; ulog('propriétaire changé', (m.name || m.title)); }
    else {
      const gm = /^(groupe|group)\s*[:·]\s*(.+)$/i.exec(String(b.email || '')); if (gm && !b.userId) { const g0 = (d.groups || []).find(x => x.name.toLowerCase() === gm[2].trim().toLowerCase()); if (!g0) return json({ error: 'Groupe inconnu : ' + gm[2] }, 404); b.userId = 'g:' + g0.id; }
      if (String(b.userId || '').startsWith('g:')) {
        const g = (d.groups || []).find(x => 'g:' + x.id === b.userId); if (!g) return json({ error: 'Groupe inconnu' }, 404); if (!(isSuper(CUR) || g.owner === CUR.id || g.members.includes(CUR.id))) return json({ error: 'Vous ne faites pas partie de ce groupe.' }, 403);
        m.shares = m.shares || {}; if (b.role === 'viewer' || b.role === 'editor') m.shares[b.userId] = b.role; else delete m.shares[b.userId]; ulog('partage groupe', (m.name || m.title) + ' → ' + g.name + ' : ' + (b.role || 'retiré'));
        const ids = g.members.filter(i => i !== CUR.id); if (b.notify && m.shares[b.userId] && ids.length) mboxAdd(S, { kind: 'share', from: CUR.id, fromName: CUR.name, toIds: ids, subject: CUR.name + ' a partagé « ' + (m.name || m.title) + ' » avec le groupe ' + g.name, body: CUR.name + ' donne au groupe « ' + g.name + ' » l\'accès « ' + (m.shares[b.userId] === 'editor' ? 'Éditeur' : 'Lecteur') + ' » au fichier « ' + (m.name || m.title) + ' ».', files: [{ id: m.id, name: m.name || m.title, type: S.spreadsheets[m.id] ? 'sheet' : 'form' }] });
        saveS(S); return json({ ok: true });
      }
      if (b.email && !b.userId) { const em = String(b.email).trim().toLowerCase(), x = d.users.find(y => !y.disabled && ((y.email || '').toLowerCase() === em || y.username === em)); if (!x) return json({ error: 'Aucun compte avec cet e-mail intranet : ' + b.email }, 404); b.userId = x.id; }
      if (!d.users.some(x => x.id === b.userId)) return json({ error: 'Utilisateur inconnu' }, 404); m.shares = m.shares || {}; if (b.role === 'viewer' || b.role === 'editor') m.shares[b.userId] = b.role; else delete m.shares[b.userId]; ulog('partage', (m.name || m.title) + ' → ' + b.userId + ' : ' + (b.role || 'retiré'));
      if (b.notify && m.shares[b.userId]) mboxAdd(S, { kind: 'share', from: CUR.id, fromName: CUR.name, toIds: [b.userId], subject: CUR.name + ' a partagé « ' + (m.name || m.title) + ' » avec vous', body: CUR.name + ' vous donne l\'accès « ' + (m.shares[b.userId] === 'editor' ? 'Éditeur' : 'Lecteur') + ' » au fichier « ' + (m.name || m.title) + ' ». Cliquez sur la pièce jointe pour l\'ouvrir.', files: [{ id: m.id, name: m.name || m.title, type: S.spreadsheets[m.id] ? 'sheet' : 'form' }] }); }
    saveS(S); return json({ ok: true });
  }
  if (name === 'sheet_poll') {
    const S = parseS(), ss = S.spreadsheets[u.searchParams.get('ss')]; if (!ss) return json({ error: 'Classeur introuvable' }, 404); if (!can(ss, 'viewer')) return deny(); if (lockedOpen(ss)) return lockErr(ss, 'open');
    const p = PRES[ss.id] = PRES[ss.id] || {}, now = Date.now();
    p[CUR.id] = { name: CUR.name, color: colorOf(CUR.id), sheet: +u.searchParams.get('sheet') || 0, r: +u.searchParams.get('r') || 1, c: +u.searchParams.get('c') || 1, ts: now };
    const others = Object.keys(p).filter(k => k !== CUR.id && p[k].ts > now - 8000).map(k => Object.assign({ id: k }, p[k]));
    return json({ v: ss.v || 0, canEdit: can(ss, 'editor') && !lockedEdit(ss), name: ss.name, others, me: { name: CUR.name, color: colorOf(CUR.id) } });
  }
  if (!CUR || CUR.role !== 'admin') return null;
  if (name === 'admin_users') {
    const S = parseS(), cnt = {}; Object.values(S.spreadsheets).concat(Object.values(S.forms)).forEach(m => { const o = m.owner || SUPER_ID; cnt[o] = (cnt[o] || 0) + 1; });
    const ses = {}; Object.values(d.sessions).forEach(s => { ses[s.uid] = (ses[s.uid] || 0) + 1; });
    return json({ users: d.users.map(x => Object.assign(pubUser(x), { files: cnt[x.id] || 0, sessions: ses[x.id] || 0 })) });
  }
  if (name === 'admin_user_save' && method === 'POST') {
    const b = bj(); let x; const em0 = b.email ? normEmail(b.email, '') : '';
    if (('role' in b || 'extRead' in b || 'extReply' in b) && !isSuper(CUR)) return json({ error: 'Réservé au super administrateur.' }, 403);
    if (em0 && d.users.some(y => y.id !== b.id && (y.email || '').toLowerCase() === em0)) return json({ error: 'Cet e-mail intranet est déjà utilisé par un autre compte' }, 400);
    if (b.id) { x = d.users.find(y => y.id === b.id); if (!x) return json({ error: 'Utilisateur introuvable' }, 404); if (x.role === 'admin' && x.id !== CUR.id && !isSuper(CUR)) return json({ error: 'Réservé au super administrateur.' }, 403); }
    else {
      const un = String(b.username || '').trim().toLowerCase(); if (!/^[a-z0-9._-]{3,32}$/.test(un)) return json({ error: 'Identifiant : 3 à 32 caractères (lettres minuscules, chiffres, . _ -)' }, 400);
      if (d.users.some(y => y.username === un)) return json({ error: 'Cet identifiant existe déjà' }, 400);
      if (!b.password && !String(b.phone || '').trim()) return json({ error: 'Indiquez un numéro de téléphone (connexion par OTP) ou un code.' }, 400);
      if (b.password && String(b.password).length < 4) return json({ error: 'Le code doit contenir au moins 4 caractères' }, 400);
      x = { id: 'u_' + crypto.randomBytes(6).toString('hex'), username: un, role: 'user', created: Date.now(), disabled: false }; d.users.push(x); ulog('utilisateur créé', un);
    }
    if (typeof b.driveOnly === 'boolean' && x.id !== SUPER_ID) { x.driveOnly = b.driveOnly; ulog(b.driveOnly ? 'compte Drive uniquement' : 'compte complet', x.username); }
    if (typeof b.name === 'string' && b.name.trim()) x.name = b.name.trim().slice(0, 80); else if (!x.name) x.name = x.username;
    if (typeof b.email === 'string' && b.email.trim()) x.email = normEmail(b.email, x.username);
    if (!x.email) x.email = x.username + '@dnk.loc';
    if ('phone' in b) { const p = normPhone(b.phone); if (p === null) return json({ error: 'Numéro de téléphone invalide (ex. +242060000000).' }, 400); if (p && d.users.some(y => y.id !== x.id && y.phone === p)) return json({ error: 'Ce numéro est déjà utilisé par un autre compte.' }, 400); x.phone = p; ulog('téléphone modifié', x.username); }
    if (isSuper(CUR) && x.id !== SUPER_ID) {
      if (b.role === 'admin' || b.role === 'user') { x.role = b.role; if (b.role === 'user') { x.extRead = false; x.extReply = false; } ulog('rôle modifié', x.username + ' : ' + b.role); }
      if (typeof b.extRead === 'boolean') { x.extRead = b.extRead && x.role === 'admin'; if (!x.extRead) x.extReply = false; ulog('droit de lecture du courrier externe', x.username + ' : ' + (x.extRead ? 'accordé' : 'retiré')); }
      if (typeof b.extReply === 'boolean') { x.extReply = b.extReply && x.role === 'admin' && !!x.extRead; ulog('droit de réponse au courrier externe', x.username + ' : ' + (x.extReply ? 'accordé' : 'retiré')); }
    }
    if (b.password) { if (String(b.password).length < 4) return json({ error: 'Le code doit contenir au moins 4 caractères' }, 400); const h = hashPw(b.password); x.salt = h.salt; x.hash = h.hash; x.pwAt = Date.now(); if (x.id === SUPER_ID) x.defaultCode = false; killSessions(x.id); ulog('code réinitialisé', x.username); }
    if (typeof b.disabled === 'boolean' && x.id !== SUPER_ID) { x.disabled = b.disabled; if (b.disabled) killSessions(x.id); ulog(b.disabled ? 'compte désactivé' : 'compte réactivé', x.username); }
    saveUsers(); return json({ ok: true, id: x.id });
  }
  if (name === 'admin_user_delete' && method === 'POST') {
    const id = bj().id; if (id === SUPER_ID) return json({ error: 'Le super administrateur ne peut pas être supprimé' }, 400);
    const x = d.users.find(y => y.id === id); if (!x) return json({ error: 'Introuvable' }, 404); if (x.role === 'admin' && !isSuper(CUR)) return json({ error: 'Réservé au super administrateur.' }, 403);
    const S = parseS(); Object.values(S.spreadsheets).concat(Object.values(S.forms), Object.values(S.ufolders)).forEach(m => { if (m.owner === id) m.owner = SUPER_ID; if (m.shares) delete m.shares[id]; }); saveS(S);
    killSessions(id); d.users = d.users.filter(y => y.id !== id); ulog('utilisateur supprimé', x.username); saveUsers(); return json({ ok: true });
  }
  if (name === 'admin_user_files') {
    const id = u.searchParams.get('user'), S = parseS(), out = [];
    const add = (m, type) => { const sh = m.shares && m.shares[id]; if ((m.owner || SUPER_ID) === id || sh) out.push({ id: m.id, name: m.name || m.title || '', type, role: (m.owner || SUPER_ID) === id ? 'propriétaire' : (typeof sh === 'string' ? sh : (sh && sh.role) || 'partagé'), updated: m.updated || m.created || 0, xfer: !!m.xfer }); };
    Object.values(S.spreadsheets).forEach(m => add(m, 'sheet')); Object.values(S.forms).forEach(m => add(m, 'form')); Object.values(S.ufolders).forEach(m => add(m, 'folder'));
    return json({ items: out.sort((a, b) => (b.updated || 0) - (a.updated || 0)) });
  }
  if (name === 'admin_kick' && method === 'POST') { killSessions(bj().id); ulog('sessions fermées', bj().id); saveUsers(); return json({ ok: true }); }
  if (name === 'admin_xfers') {
    const S = parseS(), nmu = id => (d.users.find(x => x.id === id) || { name: '(supprimé)' }).name;
    return json({ items: Object.values(S.spreadsheets).concat(Object.values(S.forms)).filter(m => m.xfer).map(m => ({ id: m.id, name: m.name || m.title, type: S.spreadsheets[m.id] ? 'sheet' : 'form', from: nmu(m.xfer.from), to: nmu(m.xfer.to), by: nmu(m.xfer.by), ts: m.xfer.ts })) });
  }
  if (name === 'admin_log') return json({ log: d.log.slice(-1000).reverse() });
  if (name === 'admin_status') {
    const S = parseS(); trashSweep(S);
    return json({ users: d.users.length, sheets: Object.keys(S.spreadsheets).length, forms: Object.keys(S.forms).length, folders: Object.keys(S.ufolders).length, trash: Object.keys(S.trash || {}).length, stateKB: Math.ceil(STATE_JSON.length / 1024), usersKB: Math.ceil(JSON.stringify(d).length / 1024), kv: typeof KV_ON !== 'undefined' && KV_ON, backups: bkList(), uptime: Math.round(process.uptime()), node: process.version,
      gw: { configured: !!extCfg().mailUrl, lastOk: EXT_ST.lastOk, err: EXT_ST.err }, logCount: d.log.length });
  }
  if (name === 'admin_backup' || name === 'admin_restore' || name === 'admin_backup_now') {
    if (!isSuper(CUR)) return json({ error: 'Réservé au super administrateur.' }, 403);
    if (name === 'admin_backup') { ulog('sauvegarde téléchargée', ''); return json({ ok: true, name: 'sauvegarde-gas-manager-' + new Date().toISOString().slice(0, 10) + '.json.gz', b64: backupBlob().toString('base64') }); }
    if (name === 'admin_backup_now') { const n = autoBackup('manuelle', true); return n ? json({ ok: true, name: n }) : json({ error: 'Sauvegarde sur disque indisponible (mode cloud).' }, 400); }
    const b = bj(); let buf; try { buf = b.name ? fs.readFileSync(path.join(BK_DIR, path.basename(String(b.name)))) : Buffer.from(String(b.b64 || ''), 'base64'); doRestore(buf); } catch (e) { return json({ error: 'Restauration impossible : ' + e.message }, 400); }
    CUR = loadUsers().users.find(x => x.id === CUR.id) || CUR; ulog('restauration des données', b.name || 'fichier'); return json({ ok: true });
  }
  if (name === 'admin_backup_get') { if (!isSuper(CUR)) return json({ error: 'Réservé au super administrateur.' }, 403); try { return json({ ok: true, b64: fs.readFileSync(path.join(BK_DIR, path.basename(String(u.searchParams.get('name'))))).toString('base64') }); } catch (e) { return json({ error: 'Introuvable' }, 404); } }
  return null;
}
const AUTH_API = /^(auth_|me$|drive_|sheet_|form_|share_|admin_|mail_|xmail_|trash_|group_|brand|ext_|sms_|prot_|perm_|file_|proj_|folder_)/;

function apiExtra(method, name, u, body, headers) {
  headers = headers || REQ_HEADERS || {};
  if (!AUTH_API.test(name)) return null;
  const a = authApi(method, name, u, body, headers); if (a) return a;
  if (!CUR) return json({ error: 'Connexion requise' }, 401);
  if (/^admin_/.test(name)) return CUR.role === 'admin' ? json({ error: 'API inconnue' }, 404) : json({ error: 'Réservé au super administrateur' }, 403);
  const bj = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch (e) { return {}; } };
  const S0 = parseS(), q = k => u.searchParams.get(k), post = method === 'POST';
  const ids0 = new Set(Object.keys(S0.spreadsheets).concat(Object.keys(S0.forms)));
  const stamp = r => { const S = parseS(); let ch = false; Object.keys(S.spreadsheets).concat(Object.keys(S.forms)).forEach(k => { if (!ids0.has(k)) { const nm = S.spreadsheets[k] || S.forms[k]; nm.owner = CUR.id; if (b && b.parent && S.ufolders[b.parent]) nm.parent = b.parent; ch = true; } }); if (ch) saveS(S); return r; };
  let b = null;
  if (post) b = bj();
  if (post) { const gr = confirmGate(name, b); if (gr) return gr; }
  if (name === 'trash_list') {
    const S = parseS(), d = loadUsers(); if (trashSweep(S)) saveS(S); const nm = id => (d.users.find(x => x.id === id) || { name: '(supprimé)' }).name;
    return json({ days: TRASH_DAYS, items: Object.values(S.trash || {}).filter(t => CUR.role === 'admin' || t.owner === CUR.id).sort((a, b) => b.ts - a.ts).map(t => ({ id: t.id, type: t.type, name: t.name, ts: t.ts, by: nm(t.by), owner: nm(t.owner), n: Object.keys(t.pack.spreadsheets).length + Object.keys(t.pack.forms).length + Object.keys(t.pack.ufolders).length - (t.type === 'folder' ? 1 : 1), left: Math.max(0, Math.ceil((t.ts + TRASH_DAYS * 864e5 - Date.now()) / 864e5)) })) });
  }
  if ((name === 'trash_restore' || name === 'trash_purge') && post) {
    const S = parseS(), t = (S.trash || {})[b.id]; if (!t) return json({ error: 'Élément introuvable dans la corbeille' }, 404);
    if (!(CUR.role === 'admin' || t.owner === CUR.id)) return deny();
    if (name === 'trash_purge') { Object.keys(t.pack.spreadsheets).forEach(i => { if (S.vers) delete S.vers[i]; }); delete S.trash[b.id]; saveS(S); ulog('suppression définitive', t.name); return json({ ok: true }); }
    const k = Object.assign({}, t.pack.spreadsheets, t.pack.forms, t.pack.ufolders); if (Object.keys(k).some(i => S.spreadsheets[i] || S.forms[i] || S.ufolders[i])) return json({ error: 'Un élément portant le même identifiant existe déjà.' }, 400);
    Object.assign(S.spreadsheets, t.pack.spreadsheets); Object.assign(S.forms, t.pack.forms); Object.assign(S.ufolders, t.pack.ufolders); Object.assign(S.menus, t.pack.menus);
    const top = S.spreadsheets[b.id] || S.forms[b.id] || S.ufolders[b.id]; if (top && top.parent && !S.ufolders[top.parent]) delete top.parent; if (!S.activeId) S.activeId = Object.keys(S.spreadsheets)[0] || null;
    delete S.trash[b.id]; saveS(S); ulog('restauration depuis la corbeille', t.name); return json({ ok: true });
  }
  if (name === 'sheet_versions' || name === 'sheet_restore') {
    const id = q('ss') || (b && b.ss), m = id ? S0.spreadsheets[id] : null; if (!m) return json({ error: 'Classeur introuvable' }, 404);
    if (lockedOpen(m)) return lockErr(m, 'open');
    if (name === 'sheet_versions') { if (!can(m, 'editor')) return deny(); return json({ items: ((S0.vers || {})[id] || []).map(v => ({ ts: v.ts, by: v.byName, kb: Math.ceil(v.z.length * 0.75 / 1024) })).reverse() }); }
    if (!can(m, 'owner')) return json({ error: 'Seul le propriétaire du fichier (ou un administrateur) peut restaurer une version.' }, 403);
    const S = parseS(), ss = S.spreadsheets[id], v = ((S.vers || {})[id] || []).find(x => x.ts === +b.ts); if (!v) return json({ error: 'Version introuvable' }, 404);
    const snap = JSON.parse(zlib.gunzipSync(Buffer.from(v.z, 'base64')).toString('utf8'), dateRev), keepP = {}; ss.sheets.forEach(x => { keepP[x.id] = x.prot; });
    verSnap(S, ss, true); ss.sheets = snap.sheets; ss.activeIndex = Math.min(snap.activeIndex || 0, ss.sheets.length - 1); ss.sheets.forEach(x => { if (keepP[x.id]) x.prot = keepP[x.id]; else delete x.prot; }); ss.v = (ss.v || 0) + 1; ss.updated = Date.now(); delete UNDO[id]; saveS(S);
    ulog('version restaurée', ss.name + ' (' + new Date(v.ts).toLocaleString('fr-FR') + ')'); return json({ ok: true });
  }
  if (name === 'drive_list') {
    const r = apiExtra0(method, name, u, body), j = JSON.parse(r.body.toString('utf8')), d = loadUsers(), nm = id => (d.users.find(x => x.id === id) || { name: '?' }).name;
    j.items = j.items.filter(i => i.type === 'file' ? CUR.role === 'admin' : !!roleExp(modelOf(S0, i.id))).map(i => { const m = modelOf(S0, i.id); return m ? Object.assign(i, { owner: nm(m.owner || SUPER_ID), role: roleExp(m), shared: Object.keys(m.shares || {}).length, ownerId: m.owner || SUPER_ID, link: m.link || null, lock: m.lock ? { open: !!m.lock.open, edit: !!m.lock.edit } : null }) : i; });
    Object.keys(S0.ufolders).forEach(k => { const f = S0.ufolders[k]; if (!roleExp(f)) return; const n = Object.values(S0.spreadsheets).concat(Object.values(S0.forms), Object.values(S0.ufolders)).filter(x => x.parent === k).length; j.items.push({ type: 'folder', id: f.id, name: f.name, parent: f.parent || null, updated: f.updated || f.created || 0, info: n + ' élément(s)', owner: nm(f.owner || SUPER_ID), role: roleExp(f), shared: Object.keys(f.shares || {}).length, ownerId: f.owner || SUPER_ID, link: f.link || null }); });
    j.items.forEach(i => { if (i.type === 'sheet' || i.type === 'form') { const m = modelOf(S0, i.id); if (m) i.parent = m.parent || null; } });
    j.isAdmin = CUR.role === 'admin'; j.me = CUR.id; j.driveOnly = !!CUR.driveOnly; return json(j);
  }
  if (name === 'drive_create' || name === 'drive_importcsv') {
    if (name === 'drive_create' && b.type === 'form' && CUR.driveOnly) return json({ error: 'Votre compte est limité au Drive : la création de formulaires n\'est pas autorisée.' }, 403);
    if (b.parent && !(S0.ufolders[b.parent] && can(S0.ufolders[b.parent], 'editor'))) return deny();
    return stamp(apiExtra0(method, name, u, body));
  }
  if (name === 'folder_create' && post) {
    const par = b.parent || null; if (par && !(S0.ufolders[par] && can(S0.ufolders[par], 'editor'))) return deny();
    const S = parseS(), id = newId(), n = String(b.name || '').trim().slice(0, 120) || 'Dossier sans titre';
    S.ufolders[id] = { id, name: n, parent: par, owner: CUR.id, shares: {}, created: Date.now(), updated: Date.now() }; saveS(S); ulog('dossier créé', n); return json({ ok: true, id });
  }
  if (name === 'drive_move' && post) {
    const it = modelOf(S0, b.id), tgt = b.parent || null; if (!it) return json({ error: 'Introuvable' }, 404); if (!can(it, 'editor')) return deny();
    if (tgt) { const tf = S0.ufolders[tgt]; if (!tf || !can(tf, 'editor')) return deny(); } else if (!can(it, 'owner')) return json({ error: 'Seul le propriétaire peut déplacer cet élément à la racine de Mon Drive.' }, 403);
    if (S0.ufolders[b.id]) { let p = tgt, g = 0; while (p && g++ < 60) { if (p === b.id) return json({ error: 'Impossible de déplacer un dossier dans lui-même.' }, 400); p = (S0.ufolders[p] || {}).parent; } }
    const S = parseS(), x = modelOf(S, b.id); if (tgt) x.parent = tgt; else delete x.parent; saveS(S); ulog('déplacement', x.name || x.title); return json({ ok: true });
  }
  if ((name === 'drive_delete' || name === 'drive_rename') && b && S0.ufolders[b.id]) {
    if (!can(S0.ufolders[b.id], 'owner')) return deny(); if (name === 'drive_delete') trashSave(b.id); const S = parseS();
    if (name === 'drive_delete') purgeFolder(S, b.id); else { const n = String(b.name || '').trim(); if (!n) return json({ error: 'Nom vide' }, 400); S.ufolders[b.id].name = n.slice(0, 120); }
    saveS(S); ulog(name === 'drive_delete' ? 'dossier supprimé' : 'dossier renommé', b.id); return json({ ok: true });
  }
  if (name === 'drive_duplicate') { const m = modelOf(S0, b.id); if (m && !can(m, 'viewer')) return deny(); const r = stamp(apiExtra0(method, name, u, body)); ulog('copie', m ? (m.name || m.title) : b.id); return r; }
  if (name === 'drive_delete' || name === 'drive_rename') {
    const m = modelOf(S0, b.id); if (m ? !can(m, 'owner') : CUR.role !== 'admin') return deny();
    if (name === 'drive_delete' && m) trashSave(b.id);
    const r = apiExtra0(method, name, u, body); ulog(name === 'drive_delete' ? 'suppression' : 'renommage', m ? (m.name || m.title) : b.id); return r;
  }
  if (name === 'drive_setactive') return CUR.role === 'admin' ? apiExtra0(method, name, u, body) : json({ error: 'Seul le super administrateur peut définir le classeur actif du script.' }, 403);
  const id = q('ss') || q('id') || (b && (b.ss || b.id)), m = id ? modelOf(S0, id) : null;
  if (id && !m) return json({ error: 'Fichier introuvable' }, 404);
  if (m && /^(sheet_|form_)/.test(name) && lockedOpen(m)) return lockErr(m, 'open');
  if (m && /^(sheet_op|sheet_run|form_save|form_clear|form_dest)$/.test(name) && lockedEdit(m)) return lockErr(m, 'edit');
  if (name === 'sheet_get' || name === 'sheet_csv' || name === 'sheet_open' || name === 'form_get') { if (!can(m, 'viewer')) return deny(); if (name === 'sheet_open') ulog('feuille ouverte', m.name || m.id); else if (name === 'sheet_csv') ulog('export CSV', m.name || m.id); }
  else if (name === 'sheet_run') {
    if (!can(m, 'editor') || CUR.driveOnly) return deny(); const S = S0;
    if (!(S.menus[m.id] || []).reduce((x, mn) => x.concat(menuFns(mn.items)), []).includes(String(b.fn))) return json({ out: { ok: false, error: 'Cette fonction n\'est pas dans un menu du classeur.' }, ui: [], logs: [] });
  } else if (name === 'sheet_op') {
    if (!can(m, 'editor')) return deny();
    const idx0 = typeof b.sheet === 'number' ? b.sheet : m.activeIndex;
    { const ssm = S0.spreadsheets[m.id], shm = ssm.sheets[idx0] || ssm.sheets[0];
      if (b.op === 'undo' || b.op === 'redo') { if (anyBlocked(ssm)) return json({ error: 'Annulation impossible : ce classeur contient des zones protégées.' }, 403); }
      else if (!can(ssm, 'owner') && ((b.op === 'fmt' && b.st && 'hf' in b.st) || hiddenHit(ssm, shm, b))) return json({ error: 'Formule masquée : seul le propriétaire du fichier peut la voir, la modifier ou la copier.' }, 403);
      { const de = dvError(shm, b); if (de) return json({ error: de }, 400); }
      if (b.op !== 'undo' && b.op !== 'redo') { const pb = protCheck(ssm, shm, b); if (pb) return json(pb, 403);
        if (b.op === 'paste' && b.cut && b.from) { const src = ssm.sheets.find(x => x.name === b.from.sheet) || shm, pb2 = protCheck(ssm, src, b, [{ r1: b.from.r, c1: b.from.c, r2: b.from.r + b.from.nr - 1, c2: b.from.c + b.from.nc - 1 }]); if (pb2) return json(pb2, 403); } } }
    if (b.op === 'undo' || b.op === 'redo') {
      const st = UNDO[m.id] = UNDO[m.id] || { u: [], r: [] }, from = b.op === 'undo' ? st.u : st.r, to = b.op === 'undo' ? st.r : st.u;
      if (from.length) { const S = parseS(), ss = S.spreadsheets[m.id]; to.push(JSON.stringify({ sheets: ss.sheets, activeIndex: ss.activeIndex })); const snap = JSON.parse(from.pop()), keepP = {}; ss.sheets.forEach(x => { keepP[x.id] = x.prot; }); ss.sheets = snap.sheets; ss.sheets.forEach(x => { if (keepP[x.id]) x.prot = keepP[x.id]; else delete x.prot; }); ss.activeIndex = Math.min(snap.activeIndex, ss.sheets.length - 1); ss.v = (ss.v || 0) + 1; ss.updated = Date.now(); saveS(S); }
      const S = parseS(), ss = S.spreadsheets[m.id]; return json(Object.assign(sheetView(S, ss, ss.activeIndex, b.rows, b.cols), { ui: [] }, vx(S, ss)));
    }
    if (b.op === 'colw') {
      const S = parseS(), ss = S.spreadsheets[m.id], sh = ss.sheets[idx0] || ss.sheets[0]; sh.colw = sh.colw || {}; const w = Math.max(30, Math.min(600, +b.w || 96)); if (w === 96) delete sh.colw[b.col]; else sh.colw[b.col] = w; ss.v = (ss.v || 0) + 1; saveS(S);
      return json(Object.assign(sheetView(S, ss, idx0, b.rows, b.cols), { ui: [] }, vx(S, ss)));
    }
    if (!/^(activate|colw)$/.test(b.op)) { const Sv = parseS(); if (verSnap(Sv, Sv.spreadsheets[m.id])) saveS(Sv); }
    if (b.op !== "activate") pushUndo(S0.spreadsheets[m.id]);
    const r = apiExtra0(method, name, u, body), S = parseS(), ss = S.spreadsheets[m.id];
    if (ss) { const sh = ss.sheets[idx0]; if (sh && /^(insrow|delrow|inscol|delcol)$/.test(b.op)) shiftProt(sh, b);
      ss.v = (ss.v || 0) + 1; saveS(S); const j = JSON.parse(r.body.toString('utf8')); if (!j.error) { const S2 = parseS(); return json(Object.assign(j, vx(S2, S2.spreadsheets[m.id], j.active))); } }
    ulog('feuille modifiée', ss ? ss.name : id);
    return r;
  } else if (/^form_(save|clear|dest)$/.test(name)) {
    if (!can(m, 'editor')) return deny();
    if (name === 'form_dest' && b.ssId && !can(S0.spreadsheets[b.ssId], 'editor')) return deny();
  }
  const r = apiExtra0(method, name, u, body);
  if ((name === 'sheet_get' || name === 'sheet_open') && r.status === 200) { const j = JSON.parse(r.body.toString('utf8')), S = parseS(); return json(Object.assign(j, name === 'sheet_get' ? vx(S, S.spreadsheets[id], j.active) : {})); }
  if (name === 'form_get' && r.status === 200) { const j = JSON.parse(r.body.toString('utf8')); j.canEdit = can(m, 'editor') && !lockedEdit(m); j.needEditCode = can(m, 'editor') && lockedEdit(m); return json(j); }
  if (name === 'form_save' && post && b.requireLogin !== undefined) { const S = parseS(); if (S.forms[b.id]) { S.forms[b.id].requireLogin = !!b.requireLogin; saveS(S); } }
  return r;
}
function vx(S, ss, idx) { const sh = ss.sheets[idx === undefined ? ss.activeIndex : idx] || ss.sheets[0]; return { canEdit: can(ss, 'editor') && !lockedEdit(ss), needEditCode: can(ss, 'editor') && lockedEdit(ss), canPerm: canPerm(ss), canLock: canLockM(ss), v: ss.v || 0, colw: sh.colw || {}, isAdmin: CUR && CUR.role === 'admin', role: roleOn(ss) }; }

const COMMON_JS = String.raw`<script>
setTimeout(function(){fetch('/__ide/api/brand').then(function(r){return r.json()}).then(function(b){if(b&&b.logo){[].forEach.call(document.querySelectorAll('.logo'),function(l){if(l.querySelector('img'))return;var i=document.createElement('img');i.src=b.logo;i.alt='';i.style.cssText='height:22px;vertical-align:middle;margin-right:8px;border-radius:4px';l.insertBefore(i,l.firstChild)})}}).catch(function(){})},50);
(function(){
function E(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var A=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
if(self!==top)document.documentElement.classList.add('emb');
var st=document.createElement('style');st.textContent='html.emb .logo,html.emb .top.nav,html.emb .top a.btn[href="/drive"],html.emb .top a.btn[href="/"],html.emb .top a.btn[href="/admin"]{display:none!important}.cm-ov{position:fixed;inset:0;background:rgba(31,41,51,.4);display:flex;align-items:center;justify-content:center;z-index:200}.cm-box{background:#fff;border:1px solid #d5dbe3;border-radius:10px;padding:18px;width:min(520px,94vw);max-height:90vh;overflow:auto;box-shadow:0 8px 30px rgba(0,0,0,.2);color:#1f2933;font:14px system-ui}.cm-box h3{margin:0 0 10px}.cm-row{display:flex;gap:8px;align-items:center;margin:6px 0;flex-wrap:wrap}.cm-box input,.cm-box select{padding:5px 8px;border:1px solid #d5dbe3;border-radius:6px;font:inherit}.cm-chip{display:inline-flex;gap:6px;align-items:center;margin-left:8px}.cm-av{width:26px;height:26px;border-radius:50%;color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:12px}.cm-err{color:#c5221f;font-size:13px}.cm-box button{background:#fff;border:1px solid #d5dbe3;border-radius:6px;padding:5px 11px;cursor:pointer;font:inherit}.cm-box button.p{background:#1a73e8;border-color:#1a73e8;color:#fff}';document.head.appendChild(st);
function dlg(html){var o=document.createElement('div');o.className='cm-ov';o.innerHTML='<div class="cm-box">'+html+'</div>';document.body.appendChild(o);o.addEventListener('mousedown',function(e){if(e.target===o)o.remove()});return o}
window.cmDlg=dlg;
window.openDoc=function(url,title){if(self!==top)top.postMessage({gsOpen:url,title:title},location.origin);else window.open(url,'_blank')};
window.gsTab=function(id,project){if(self!==top)top.postMessage({gsTab:id,project:project},location.origin);else location.href=id==='mail'?'/mail':'/__ui/code'+(project?'?p='+encodeURIComponent(project):'')};
window.acctDlg=function(id){var o=dlg('<h3>Vérification requise</h3><p id="adI" style="color:#44505c">Envoi du code…</p><div class="cm-row"><input id="adC" autocomplete="one-time-code" inputmode="numeric" style="flex:1;font-size:22px;letter-spacing:7px;text-align:center;padding:10px"></div><div class="cm-err" id="adE"></div><div class="cm-row" style="justify-content:space-between"><span><button id="adR" hidden>Renvoyer le code</button> <a href="#" id="adP" hidden>Utiliser mon mot de passe</a></span><span><button id="adN">Fermer</button> <button class="p" id="adG">Ouvrir</button></span></div>');
 var q=function(s){return o.querySelector(s)},pw=false;
 function info(t){q('#adI').textContent=t}
 function usePw(){pw=true;var c=q('#adC');c.type='password';c.style.letterSpacing='normal';c.style.fontSize='15px';c.placeholder='Mot de passe';c.value='';q('#adP').hidden=true;c.focus();info('Entrez le mot de passe de votre compte.')}
 function ask(){A('file_otp',{id:id}).then(function(r){if(r.error){info(r.error);return}
  if(r.mode==='code'){pw=true;var c=q('#adC');c.type='password';c.style.letterSpacing='normal';c.style.fontSize='15px';info('Entrez votre code pour ouvrir cette feuille.');return}
  q('#adR').hidden=false;
  if(r.sent)info('Un code à 6 chiffres vient de vous être envoyé par SMS. Il sert uniquement à ouvrir cette feuille (valable 5 minutes).');
  else info(r.wait?'Trop de demandes de code : patientez quelques minutes.':'Le SMS n\'a pas pu être envoyé.');
  if(r.fb)q('#adP').hidden=false})}
 function go(){var v=q('#adC').value;if(!v.trim())return;A('file_unlock',{id:id,code:v}).then(function(r){if(r.error){q('#adE').textContent=r.error;q('#adC').value='';if(r.fb&&!pw)q('#adP').hidden=false}else location.reload()})}
 q('#adG').onclick=go;q('#adN').onclick=function(){o.remove()};q('#adR').onclick=function(){q('#adE').textContent='';ask()};q('#adP').onclick=function(e){e.preventDefault();usePw()};
 q('#adC').addEventListener('keydown',function(e){if(e.key==='Enter')go()});q('#adC').addEventListener('input',function(){if(!pw&&/^[0-9]{6}$/.test(this.value))go()});
 ask();setTimeout(function(){q('#adC').focus()},60)};
window.unlockDlg=function(id,kind){if(kind==='acct')return window.acctDlg(id);var o=dlg('<h3>'+(kind==='acct'?'Mot de passe requis':kind==='open'?'Fichier protégé par un code':'Modification protégée par un code')+'</h3><p>'+(kind==='acct'?'Entrez le mot de passe de votre compte pour ouvrir cette feuille.':kind==='open'?'Entrez le code pour ouvrir ce fichier.':'Entrez le code de modification pour pouvoir modifier ce fichier. Sans code, il reste en lecture seule.')+'</p><div class="cm-row"><input id="ulC" type="password" style="flex:1" autofocus></div><div class="cm-err" id="ulE"></div><div class="cm-row" style="justify-content:flex-end"><button id="ulN">'+(kind==='open'||kind==='acct'?'Fermer':'Lecture seule')+'</button><button class="p" id="ulG">Déverrouiller</button></div>');
 function go(){A('file_unlock',{id:id,code:o.querySelector('#ulC').value}).then(function(r){if(r.error)o.querySelector('#ulE').textContent=r.error;else location.reload()})}
 o.querySelector('#ulG').onclick=go;o.querySelector('#ulC').addEventListener('keydown',function(e){if(e.key==='Enter')go()});o.querySelector('#ulN').onclick=function(){o.remove()};setTimeout(function(){o.querySelector('#ulC').focus()},50)};
window.shareDlg=function(id){A('share_get?id='+id).then(function(r){if(r.error){alert(r.error);return}
 var o=dlg('');var box=o.firstChild;box.style.width='min(600px,96vw)';
 function draw(r){var perm=r.permAdmins||[];
  var h='<h3>Partager « '+E(r.name)+' »</h3><div class="cm-row">Propriétaire : <b>'+E(r.owner.name)+'</b> <span style="color:#6b7785">('+E(r.owner.username)+')</span></div>';
  if(r.canManage&&r.isAdmin)h+='<div class="cm-row">Transférer à : <select id="shOwn"><option value="">—</option>'+r.allUsers.map(function(u){return '<option value="'+E(u.id)+'">'+E(u.name)+'</option>'}).join('')+'</select> <button id="shOwnB">Transférer</button></div>';
  if(r.isAdmin&&r.xfer)h+='<div class="cm-row" style="background:#fef3e0;border-radius:6px;padding:6px 8px">Transféré de <b>'+E(r.xfer.from)+'</b> à <b>'+E(r.xfer.to)+'</b> le '+new Date(r.xfer.ts).toLocaleDateString('fr-FR')+' <span style="flex:1"></span><button id="shRev">Révoquer le transfert</button></div>';
  h+='<div style="margin:10px 0;border-top:1px solid #e3e7ec;padding-top:8px"><b>Personnes ayant accès</b>'+(r.shares.length?'':'<div style="color:#6b7785;margin:6px 0">Personne d\'autre pour l\'instant.</div>')+r.shares.map(function(s){return '<div class="cm-row"><span style="flex:1">'+E(s.name)+' <span style="color:#6b7785">'+E(s.username)+'</span></span>'+(r.canManage?'<select data-u="'+E(s.id)+'"><option value="viewer"'+(s.role==='viewer'?' selected':'')+'>Lecteur</option><option value="editor"'+(s.role==='editor'?' selected':'')+'>Éditeur</option></select><button data-rm="'+E(s.id)+'">Retirer</button>':'<b>'+(s.role==='editor'?'Éditeur':'Lecteur')+'</b>')+'</div>'}).join('')+'</div>';
  if(r.canManage){
   h+='<div class="cm-row"><input id="shE" list="shL" placeholder="E-mail intranet exact, ou : groupe : Nom" style="flex:1;min-width:220px" autocomplete="off"><datalist id="shL">'+r.allUsers.filter(function(u){return !r.shares.some(function(s){return s.id===u.id})&&u.id!==r.owner.id}).map(function(u){return '<option value="'+E(u.email||u.username)+'">'+E(u.name)+'</option>'}).join('')+(r.groups||[]).map(function(g){return '<option value="groupe : '+E(g.name)+'">Groupe</option>'}).join('')+'</datalist><select id="shR"><option value="editor">Éditeur</option><option value="viewer">Lecteur</option></select></div>';
   h+='<div class="cm-row"><label><input type="checkbox" id="shN" checked> Prévenir par message interne</label><span style="flex:1"></span><button class="p" id="shAdd">Partager</button></div><div class="cm-err" id="shEr"></div>';
   h+='<div style="margin:10px 0;border-top:1px solid #e3e7ec;padding-top:8px"><b>Accès général</b><div class="cm-row"><select id="shLk"><option value="">Restreint : seules les personnes ajoutées</option><option value="viewer"'+(r.link==='viewer'?' selected':'')+'>Tout utilisateur connecté ayant le lien : lecteur</option><option value="editor"'+(r.link==='editor'?' selected':'')+'>Tout utilisateur connecté ayant le lien : éditeur</option></select></div></div>';
   if(!r.isFolder)h+='<div style="margin:10px 0;border-top:1px solid #e3e7ec;padding-top:8px"><b>Qui peut modifier les autorisations</b> <span style="color:#6b7785">(partage et protections)</span><div style="color:#6b7785;margin:4px 0">'+(perm.length?'Seuls ces comptes (et le super administrateur) :':'Par défaut : le propriétaire uniquement.')+'</div>'+perm.map(function(p){return '<span class="cm-av" style="background:#5f6368;width:auto;border-radius:12px;padding:0 9px;margin:2px">'+E(p.name)+' <a href="#" data-pr="'+E(p.id)+'" style="color:#fff">×</a></span>'}).join('')+'<div class="cm-row"><select id="shP"><option value="">Autoriser un compte…</option>'+r.allUsers.filter(function(u){return !perm.some(function(p){return p.id===u.id})}).map(function(u){return '<option value="'+E(u.id)+'">'+E(u.name)+' ('+E(u.email||u.username)+')</option>'}).join('')+'</select></div></div>'}
  if(r.canLock&&!r.isFolder)h+='<div style="margin:10px 0;border-top:1px solid #e3e7ec;padding-top:8px"><b>Codes du fichier (type Excel)</b><div style="color:#6b7785;margin:4px 0">Ouverture : '+(r.lock.open?'<b>défini</b>':'aucun')+' · Modification : '+(r.lock.edit?'<b>défini</b>':'aucun')+'</div><div class="cm-row"><input id="lkO" type="password" placeholder="Code d\'ouverture" style="flex:1"><input id="lkE" type="password" placeholder="Code de modification" style="flex:1"></div><div class="cm-row"><button id="lkS">Appliquer</button><button id="lkX">Retirer les codes</button></div></div>';
  h+='<div class="cm-row" style="justify-content:flex-end"><button id="shX">Fermer</button></div>';box.innerHTML=h;
  function re(){A('share_get?id='+id).then(draw)}
  function q(s){return box.querySelector(s)}
  q('#shX').onclick=function(){o.remove()};
  var a=q('#shAdd');if(a)a.onclick=function(){var e=q('#shE').value.trim();if(!e){q('#shEr').textContent='Saisissez l\'e-mail intranet de la personne.';return}A('share_set',{id:id,email:e,role:q('#shR').value,notify:q('#shN').checked}).then(function(r){if(r.error)q('#shEr').textContent=r.error;else re()})};
  var ob=q('#shOwnB');if(ob)ob.onclick=function(){var u=q('#shOwn').value;if(u&&confirm('Transférer la propriété ?'))A('share_set',{id:id,owner:u}).then(re)};
  var rv=q('#shRev');if(rv)rv.onclick=function(){if(confirm('Révoquer le transfert et rendre la propriété à '+r.xfer.from+' ?'))A('share_set',{id:id,revoke:1}).then(function(x){if(x.error)alert(x.error);re()})};
  var lk=q('#shLk');if(lk)lk.onchange=function(){A('share_set',{id:id,link:lk.value||null}).then(re)};
  var sp=q('#shP');if(sp)sp.onchange=function(){if(sp.value)A('perm_set',{id:id,ids:perm.map(function(p){return p.id}).concat([sp.value])}).then(re)};
  [].forEach.call(box.querySelectorAll('a[data-pr]'),function(x){x.onclick=function(e){e.preventDefault();A('perm_set',{id:id,ids:perm.map(function(p){return p.id}).filter(function(i){return i!==x.dataset.pr})}).then(re)}});
  var ls=q('#lkS');if(ls)ls.onclick=function(){var b={id:id},ov=q('#lkO').value,ev=q('#lkE').value;if(ov)b.open=ov;if(ev)b.edit=ev;if(!ov&&!ev)return;A('file_lock_set',b).then(function(r){if(r.error)alert(r.error);re()})};
  var lx=q('#lkX');if(lx)lx.onclick=function(){if(confirm('Retirer les codes de ce fichier ?'))A('file_lock_set',{id:id,open:'',edit:''}).then(re)};
  [].forEach.call(box.querySelectorAll('select[data-u]'),function(s){s.onchange=function(){A('share_set',{id:id,userId:s.dataset.u,role:s.value}).then(re)}});
  [].forEach.call(box.querySelectorAll('button[data-rm]'),function(b){b.onclick=function(){A('share_set',{id:id,userId:b.dataset.rm,role:null}).then(re)}})}
 draw(r)})};
window.accountDlg=function(){var m=window.ME;var o=dlg('<h3>Mon compte</h3><div class="cm-row">Nom <input id="acN" value="'+E(m.name)+'"></div><div class="cm-row">E-mail <input id="acE" value="'+E(m.email)+'"></div><div class="cm-row">Poste <input id="acT" value="'+E(m.post||'')+'" placeholder="facultatif — signature des e-mails externes"></div>'+(m.hasPw?'<div class="cm-row">Mot de passe actuel <input id="acO" type="password"></div>':'')+'<div class="cm-row">'+(m.hasPw?'Nouveau mot de passe':'Mot de passe de secours')+' <input id="acP" type="password" placeholder="(facultatif)"></div><div class="cm-err" id="acR"></div><div class="cm-row" style="justify-content:flex-end"><button id="acX">Annuler</button><button class="p" id="acS">Enregistrer</button></div>');
 o.querySelector('#acX').onclick=function(){o.remove()};o.querySelector('#acS').onclick=function(){A('auth_password',{old:(o.querySelector('#acO')||{}).value||'',new:o.querySelector('#acP').value,post:o.querySelector('#acT').value,name:o.querySelector('#acN').value,email:o.querySelector('#acE').value}).then(function(r){if(r.error)o.querySelector('#acR').textContent=r.error;else{o.remove();location.reload()}})}};
A('me').then(function(m){if(m.error){(self!==top?top:window).location.href='/login?next='+encodeURIComponent(self!==top?'/':location.pathname+location.search);return}window.ME=m;
 var t=document.querySelector('.top');if(!t||self!==top)return;var c=document.createElement('span');c.className='cm-chip';
 c.innerHTML='<span class="cm-av" style="background:'+m.color+'">'+E(m.name.charAt(0).toUpperCase())+'</span><a href="#" id="cmN" style="color:inherit;text-decoration:none">'+E(m.name)+'</a>'+(m.role==='admin'?' <a class="btn" href="/admin" style="font-size:12px;padding:2px 8px">Administration</a>':'')+' <a href="#" id="cmO" style="font-size:12px">Déconnexion</a>';t.appendChild(c);
 c.querySelector('#cmN').onclick=function(e){e.preventDefault();window.accountDlg()};
 c.querySelector('#cmO').onclick=function(e){e.preventDefault();A('auth_logout',{}).then(function(){location.href='/login'})}});
})();
</script>`;

function loginHtml() { let h = LOGIN_PAGE(); const lg = extCfg().logoUrl; if (lg) h = h.replace('<span class="mark"><svg', '<span class="mark" style="background:#fff;padding:4px"><img alt="" src="' + lg.replace(/"/g, '&quot;') + '" style="width:100%;height:100%;object-fit:contain"></span><span style="display:none"><svg'); return h; }
function LOGIN_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connexion — GAS Manager</title><style>__CSS__
body{display:flex;align-items:center;justify-content:center;min-height:100%;padding:20px;background:radial-gradient(1100px 560px at 8% -8%,#d7e6ff 0,transparent 62%),radial-gradient(900px 520px at 104% 108%,#dff5ea 0,transparent 58%),#f4f6fb}
.shell{width:min(940px,100%);display:grid;grid-template-columns:1.05fr 1fr;background:#fff;border-radius:26px;box-shadow:0 34px 90px rgba(26,60,140,.16),0 2px 8px rgba(0,0,0,.05);overflow:hidden;min-height:540px;animation:rise .5s ease both}
@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
.hero{position:relative;overflow:hidden;color:#fff;padding:42px 38px;display:flex;flex-direction:column;justify-content:space-between;background:linear-gradient(150deg,#1558d6 0,#1a73e8 45%,#5b9bff 100%)}
.hero:before,.hero:after{content:"";position:absolute;border-radius:50%;background:rgba(255,255,255,.09)}.hero:before{width:340px;height:340px;right:-120px;top:-110px}.hero:after{width:260px;height:260px;left:-90px;bottom:-100px;background:rgba(255,255,255,.07)}
.hero>*{position:relative;z-index:1}.brand{display:flex;align-items:center;gap:12px;font-size:20px;font-weight:700;letter-spacing:.2px}
.mark{width:44px;height:44px;border-radius:13px;background:rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px)}
.hero h2{font-size:27px;line-height:1.2;margin:26px 0 10px;font-weight:700}.hero p{margin:0;opacity:.9;max-width:340px}
.feat{display:grid;gap:12px;margin-top:26px}.feat div{display:flex;align-items:center;gap:12px;font-size:13.5px}.feat i{width:32px;height:32px;border-radius:10px;background:rgba(255,255,255,.16);display:flex;align-items:center;justify-content:center;flex:none}
.foot{font-size:12px;opacity:.75}
.pane{padding:46px 44px;display:flex;flex-direction:column;justify-content:center}
.pane h1{font-size:26px;margin:0 0 6px;color:#1f2933}.sub{color:var(--mut);margin:0 0 26px}
.fld{position:relative;margin-bottom:16px}.fld input{width:100%;padding:22px 14px 8px;font-size:16px;border:1.5px solid #d5dbe3;border-radius:14px;background:#fbfcfe;outline:0;transition:border-color .15s,box-shadow .15s}
.fld label{position:absolute;left:15px;top:15px;color:#6b7785;pointer-events:none;transition:all .15s;font-size:15px}
.fld input:focus{border-color:#1a73e8;box-shadow:0 0 0 4px rgba(26,115,232,.14);background:#fff}.fld input:focus+label,.fld input:not(:placeholder-shown)+label{top:7px;font-size:11.5px;color:#1a73e8;font-weight:600}
.otp input{font-size:28px;letter-spacing:12px;text-align:center;padding:22px 10px 10px;font-variant-numeric:tabular-nums}
.go{width:100%;padding:14px;border:0;border-radius:14px;background:linear-gradient(135deg,#1a73e8,#1558d6);color:#fff;font-size:16px;font-weight:600;cursor:pointer;box-shadow:0 8px 20px rgba(26,115,232,.3);transition:transform .1s,box-shadow .15s}
.go:hover{box-shadow:0 10px 26px rgba(26,115,232,.4)}.go:active{transform:scale(.99)}.go:disabled{opacity:.6;cursor:default}
.who{display:flex;align-items:center;gap:12px;background:#f1f5fd;border-radius:14px;padding:10px 12px;margin-bottom:18px}.av{width:38px;height:38px;border-radius:50%;background:#1a73e8;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px}
.who a{margin-left:auto;font-size:12.5px;color:#1a73e8;text-decoration:none;cursor:pointer}
.info{background:#eef5ff;color:#174ea6;border-radius:12px;padding:10px 12px;margin-bottom:16px;font-size:13.5px}.info.warn{background:#fef3e0;color:#7a4a00}
.lnk{background:none;border:0;color:#1a73e8;cursor:pointer;padding:6px 0;font-size:13.5px;text-decoration:none}.lnk:disabled{color:#98a2b3;cursor:default}.row2{display:flex;justify-content:space-between;margin-top:12px}
.e{color:var(--err);margin-top:12px;min-height:20px;font-size:13.5px}
@media(max-width:780px){.shell{grid-template-columns:1fr;min-height:0}.hero{display:none}.pane{padding:34px 26px}}
</style></head><body><div class="shell">
<div class="hero"><div><div class="brand"><span class="mark"><svg width="26" height="26" viewBox="0 0 24 24" fill="#fff"><path d="M3 5a2 2 0 012-2h14a2 2 0 012 2v3H3V5zm0 5h5v11H5a2 2 0 01-2-2V10zm7 0h11v9a2 2 0 01-2 2H10V10z"/></svg></span>GAS Manager</div>
<h2>Votre espace de travail,<br>sécurisé et simple.</h2><p>Drive, feuilles de calcul, formulaires, messagerie et scripts Apps Script, au même endroit.</p>
<div class="feat"><div><i><svg width="18" height="18" viewBox="0 0 24 24" fill="#fff"><path d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/></svg></i>Drive, dossiers et partage</div><div><i><svg width="18" height="18" viewBox="0 0 24 24" fill="#fff"><path d="M3 3h18v4H3V3zm0 6h8v12H3V9zm10 0h8v12h-8V9z"/></svg></i>Feuilles de calcul comme Sheets</div><div><i><svg width="18" height="18" viewBox="0 0 24 24" fill="#fff"><path d="M12 1l9 4v6c0 5-3.8 9.7-9 11-5.2-1.3-9-6-9-11V5l9-4zm-1 14l6-6-1.4-1.4L11 12.2 8.4 9.6 7 11l4 4z"/></svg></i>Connexion par code à usage unique</div></div></div>
<div class="foot">GAS Manager</div></div>
<div class="pane">
<form id="f1"><h1>Bienvenue</h1><p class="sub">Entrez votre identifiant pour continuer.</p>
<div class="fld"><input id="u" placeholder=" " autocomplete="username" autocapitalize="none" spellcheck="false" autofocus><label for="u">Identifiant</label></div>
<button class="go" id="b1" type="submit">Continuer</button><div class="e" id="e1"></div></form>
<form id="f2" hidden><div class="who"><span class="av" id="av"></span><b id="who"></b><a id="back">Changer</a></div>
<h1 id="t2">Code de connexion</h1><div class="info" id="inf" hidden></div>
<div class="fld otp" id="fc"><input id="c" placeholder=" " autocomplete="one-time-code" inputmode="numeric" maxlength="6"><label for="c" id="lc">Code reçu par SMS</label></div>
<button class="go" id="b2" type="submit">Se connecter</button><div class="e" id="e2"></div>
<div class="row2"><button type="button" class="lnk" id="rs" hidden>Renvoyer le code</button><button type="button" class="lnk" id="pw" hidden>Utiliser mon mot de passe</button></div></form>
</div></div>
<script>
(function(){
var $=function(s){return document.querySelector(s)},UN='',MODE='',PW=false,tm=null;
var NEXT=(function(){var n=new URLSearchParams(location.search).get('next')||'/';if(n.charAt(0)!=='/'||n.charAt(1)==='/')n='/';return n})();
function post(p,b){return fetch('/__ide/api/'+p,{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)}).then(function(r){return r.json()})}
function busy(b,x){$(x).disabled=b}
function info(t,w){var i=$('#inf');i.hidden=!t;i.textContent=t||'';i.className='info'+(w?' warn':'')}
function setPw(){PW=true;var c=$('#c');c.type='password';c.removeAttribute('maxlength');c.inputMode='text';c.value='';$('#fc').className='fld';$('#lc').textContent='Mot de passe';$('#t2').textContent='Mot de passe de secours';$('#pw').hidden=true;info('Entrez le mot de passe de votre compte.');c.focus()}
function countdown(){var n=45,b=$('#rs');b.hidden=false;b.disabled=true;clearInterval(tm);b.textContent='Renvoyer le code ('+n+' s)';tm=setInterval(function(){n--;if(n<=0){clearInterval(tm);b.disabled=false;b.textContent='Renvoyer le code'}else b.textContent='Renvoyer le code ('+n+' s)'},1000)}
function show2(r){$('#f1').hidden=true;$('#f2').hidden=false;$('#who').textContent=UN;$('#av').textContent=UN.charAt(0).toUpperCase();$('#e2').textContent='';MODE=r.mode;PW=false;$('#pw').hidden=true;$('#rs').hidden=true;
 var c=$('#c');c.value='';
 if(MODE==='code'){c.type='password';c.removeAttribute('maxlength');c.inputMode='text';$('#fc').className='fld';$('#lc').textContent='Code';$('#t2').textContent='Saisissez votre code';info('')}
 else{c.type='text';c.maxLength=6;c.inputMode='numeric';$('#fc').className='fld otp';$('#lc').textContent='Code reçu par SMS';$('#t2').textContent='Code de connexion';
  if(r.sent)info('Un code à 6 chiffres vient de vous être envoyé par SMS. Il est valable 5 minutes.');else info(r.wait?'Trop de demandes de code. Patientez quelques minutes.':'Le SMS n\'a pas pu être envoyé.'+(r.fb?'':' Contactez un administrateur.'),true);
  countdown();if(r.fb)$('#pw').hidden=false}
 setTimeout(function(){c.focus()},40)}
function start(again){busy(true,'#b1');post('auth_start',{username:UN}).then(function(r){busy(false,'#b1');if(r.error){$('#e1').textContent=r.error;return}if(again){show2(r);return}show2(r)}).catch(function(){busy(false,'#b1');$('#e1').textContent='Serveur injoignable.'})}
$('#f1').onsubmit=function(e){e.preventDefault();UN=$('#u').value.trim().toLowerCase();if(!UN){$('#e1').textContent='Saisissez votre identifiant.';return}$('#e1').textContent='';start(false)};
function login(){var v=$('#c').value;if(!v)return;busy(true,'#b2');post('auth_login',{username:UN,code:v}).then(function(r){busy(false,'#b2');if(r.ok){location.href=NEXT;return}$('#e2').textContent=r.error||'Erreur';$('#c').value='';$('#c').focus();if(r.fb&&!PW)$('#pw').hidden=false}).catch(function(){busy(false,'#b2');$('#e2').textContent='Serveur injoignable.'})}
$('#f2').onsubmit=function(e){e.preventDefault();login()};
$('#c').addEventListener('input',function(){if(MODE==='otp'&&!PW&&/^[0-9]{6}$/.test(this.value))login()});
$('#back').onclick=function(){clearInterval(tm);$('#f2').hidden=true;$('#f1').hidden=false;$('#u').focus()};
$('#rs').onclick=function(){$('#e2').textContent='';post('auth_start',{username:UN}).then(function(r){show2(r)})};
$('#pw').onclick=setPw;
})();
</script></body></html>`.replace('__CSS__', () => PAGE_CSS);
}

function ADMIN_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Administration — GAS Manager</title><style>__CSS__
main{max-width:1100px;margin:0 auto;padding:18px 14px}.an{display:flex;gap:4px;border-bottom:1px solid var(--line);padding:0 14px;background:#fff;overflow-x:auto}.an a{padding:11px 16px;cursor:pointer;color:var(--mut);border-bottom:3px solid transparent;white-space:nowrap;font-weight:500}.an a.on{color:var(--acc);border-color:var(--acc)}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px;margin-top:6px}.cd{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px;cursor:pointer;transition:.15s}.cd:hover{box-shadow:0 8px 24px rgba(26,115,232,.14);border-color:var(--acc);transform:translateY(-2px)}.cd b{display:block;font-size:16px;margin-bottom:4px}.cd .n{font-size:30px;font-weight:700;color:var(--acc)}.cd .mut{display:block;margin-top:2px}tr.ur{cursor:pointer}tr.ur:hover{background:#f6f9fe}.ut{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:12px 0}.ut a{padding:9px 14px;cursor:pointer;color:var(--mut);border-bottom:3px solid transparent}.ut a.on{color:var(--acc);border-color:var(--acc)}.eml{display:inline-flex;align-items:center;border:1px solid var(--line);border-radius:6px;background:#fff;margin-right:6px}.eml input{border:0;margin:0;width:110px;outline:0}.eml span{padding:0 8px;color:var(--mut);background:#f1f3f6;align-self:stretch;display:flex;align-items:center;border-left:1px solid var(--line)}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:8px;overflow:hidden;margin:8px 0 20px}
th,td{padding:7px 10px;border-bottom:1px solid #eef1f5;text-align:left}th{background:#f1f3f6;font-size:12px;color:var(--mut)}.warn{background:#fef3e0;color:#7a4a00;border-radius:8px;padding:10px 12px;margin:10px 0}
.box{background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px;margin:10px 0}.box input{margin-right:6px}h2{margin:18px 0 0}
</style></head><body><div class="top nav"><a class="logo" href="/drive">GAS Manager · Administration</a><span class="sep"></span><a class="btn" href="/drive">Mon Drive</a></div>
<div class="an" id="an"></div>
<main><div id="w"></div><section id="s-home"></section>
<section id="s-users" hidden><h2>Utilisateurs</h2><div class="box"><b>Nouvel utilisateur</b><div style="margin-top:8px"><input id="nu" placeholder="identifiant" size="14"><input id="nn" placeholder="nom complet" size="18"><span class="eml"><input id="ne" placeholder="adresse intranet"><span>@dnk.loc</span></span><input id="nph" placeholder="téléphone (+242…)" size="16"><input id="np" placeholder="mot de passe de secours (facultatif)" size="22"><select id="nrl"><option value="user">Utilisateur</option><option value="admin">Administrateur</option></select><select id="nt"><option value="0">Compte complet (éditeur de code, formulaires, Extensions)</option><option value="1">Utilisateur normal (Drive + messagerie, sans partie technique)</option></select><button class="primary" id="nb">Créer</button></div><div class="mut" id="nr" style="margin-top:6px"></div></div><div class="box"><input id="uq" placeholder="Rechercher un utilisateur : nom, identifiant, e-mail, téléphone…" style="width:100%;max-width:520px"></div><div id="us"></div></section>
<section id="s-xm" hidden><h2>Courrier externe (enquête)</h2><div id="xm"></div></section>
<section id="s-xf" hidden><h2>Transferts de propriété</h2><div id="xf"></div></section>
<section id="s-ex" hidden><h2>Passerelles externes : e-mail et SMS (script GAS)</h2><div id="ex"></div></section>
<section id="s-lg" hidden><h2>Journal d'activité</h2><div class="box"><input id="lq" placeholder="Filtrer : utilisateur, action, fichier, IP…" size="36"> Du <input type="date" id="lf"> au <input type="date" id="lt"> <button data-lp="0">Aujourd'hui</button> <button data-lp="7">7 jours</button> <button data-lp="30">30 jours</button> <button data-lp="-1">Tout</button> <button id="lcsv">Exporter en CSV</button></div><div id="lg"></div></section><section id="s-gr" hidden><h2>Groupes de collaboration</h2><div id="gr"></div></section><section id="s-sy" hidden><h2>Système et sauvegardes</h2><div id="sy"></div></section>
<section id="s-u" hidden></section></main>
<script>
function $(s){return document.querySelector(s)}function esc(s){return String(s===undefined||s===null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function gmAsk(r){return new Promise(function(res){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(31,41,51,.45);display:flex;align-items:center;justify-content:center;z-index:99999';o.innerHTML='<div style="background:#fff;border-radius:16px;padding:24px;width:min(430px,92vw);box-shadow:0 24px 70px rgba(0,0,0,.28);font:14px system-ui,sans-serif;color:#1f2933"><h3 style="margin:0 0 8px;font-size:18px">Confirmation requise</h3><p id="gcM" style="margin:0 0 14px;color:#44505c"></p><input id="gcC" autocomplete="one-time-code" inputmode="numeric" style="width:100%;padding:12px;font-size:22px;letter-spacing:7px;text-align:center;border:1.5px solid #d5dbe3;border-radius:12px;box-sizing:border-box"><div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px"><button id="gcX" style="padding:8px 16px;border-radius:8px;border:1px solid #d5dbe3;background:#fff;cursor:pointer">Annuler</button><button id="gcG" style="padding:8px 18px;border-radius:8px;border:0;background:#1a73e8;color:#fff;cursor:pointer">Confirmer</button></div></div>';document.body.appendChild(o);o.querySelector('#gcM').textContent=(r.label?r.label.charAt(0).toUpperCase()+r.label.slice(1)+'. ':'')+(r.error||r.msg||'');var i=o.querySelector('#gcC');setTimeout(function(){i.focus()},30);function done(v){o.remove();res(v)}o.querySelector('#gcX').onclick=function(){done(null)};o.querySelector('#gcG').onclick=function(){if(i.value.trim())done(i.value.trim())};i.onkeydown=function(e){if(e.key==='Enter')o.querySelector('#gcG').click();if(e.key==='Escape')done(null)}})}
function gmWrap(f){var w=function(p,b){return f(p,b).then(function(r){if(r&&r.confirm&&b&&(r.error||!b.otp))return gmAsk(r).then(function(c){return c===null?{cancelled:true}:w(p,Object.assign({},b,{otp:c}))});return r})};return w}
var api=gmWrap(function(p,b){var o=b===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-GM':'1'},body:JSON.stringify(b)};return fetch('/__ide/api/'+p,o).then(function(r){return r.json()})});
function dt(t){return t?new Date(t).toLocaleString('fr-FR'):'—'}
var ME=null,USERS=[],LOG=[],CNT={},UT='p';
function userActs(u){var sup=ME&&ME.isSuper,me=ME&&ME.id===u.id,act='<button data-ph="'+esc(u.id)+'" data-v="'+esc(u.phone)+'">Téléphone</button> <button data-rs="'+esc(u.id)+'">'+(u.hasPw?'Mot de passe':'Définir un mot de passe')+'</button> ';
  if(!u.isSuper){if(sup&&!me)act+='<button data-rl="'+esc(u.id)+'" data-v="'+(u.role==='admin'?'user':'admin')+'">'+(u.role==='admin'?'Retirer admin':'Nommer admin')+'</button> ';if(u.role!=='admin')act+='<button data-dv="'+esc(u.id)+'" data-v="'+(u.driveOnly?0:1)+'">'+(u.driveOnly?'Passer en compte complet':'Limiter au Drive')+'</button> ';if(!me)act+='<button data-tg="'+esc(u.id)+'" data-d="'+(u.disabled?0:1)+'">'+(u.disabled?'Réactiver':'Bloquer')+'</button> <button data-dl="'+esc(u.id)+'" data-n="'+esc(u.username)+'">Supprimer</button> '}
  if(u.sessions)act+='<button data-kk="'+esc(u.id)+'">Déconnecter</button>';return act}
var SECS=[['home','Accueil'],['users','Utilisateurs'],['xm','Courrier externe'],['xf','Transferts'],['ex','Passerelles'],['lg','Journal'],['gr','Groupes'],['sy','Système']];
function home(){$('#s-home').innerHTML='<h2>Administration</h2><div class="cards">'+[['users','Utilisateurs','Comptes, rôles, droits, enquêtes',USERS.length],['xm','Courrier externe','Messages externes des utilisateurs',CNT.xm],['xf','Transferts','Propriétés transférées à révoquer',CNT.xf],['ex','Passerelles','E-mail, SMS et société',''],['lg','Journal','Audit des actions, filtrable et exportable',CNT.lg],['gr','Groupes','Groupes de collaboration créés par les utilisateurs',CNT.gr],['sy','Système','État, corbeille, sauvegardes et restauration','']].map(function(c){return '<div class="cd" data-go="'+c[0]+'"><b>'+c[1]+'</b>'+(c[3]!==undefined&&c[3]!==''?'<span class="n">'+c[3]+'</span>':'')+'<span class="mut">'+c[2]+'</span></div>'}).join('')+'</div>'}
function route(){var h=location.hash.replace(/^#/,'')||'home',p=h.split('/'),sec=p[0]==='u'?'u':h;if(!SECS.some(function(x){return x[0]===sec})&&sec!=='u'){sec='home'}
 $('#an').innerHTML=SECS.map(function(x){return '<a data-go="'+x[0]+'" class="'+((x[0]===sec||(sec==='u'&&x[0]==='users'))?'on':'')+'">'+x[1]+'</a>'}).join('');
 document.querySelectorAll('main > section').forEach(function(e){e.hidden=e.id!=='s-'+sec});
 if(sec==='u'){UT=p[2]||'p';renderU(p[1])}}
window.addEventListener('hashchange',route);
function renderU(id){var u=USERS.filter(function(x){return x.id===id})[0],el=$('#s-u');if(!u){el.innerHTML='<p class="mut">Utilisateur introuvable ou chargement…</p>';return}
 var rl=u.isSuper?'Super administrateur':u.role==='admin'?'Administrateur':u.driveOnly?'Utilisateur normal':'Compte complet',sup=ME&&ME.isSuper;
 var rights=u.role==='admin'&&!u.isSuper?'<div style="margin:8px 0"><b>Courrier externe :</b> <label><input type="checkbox" data-xr="'+esc(u.id)+'"'+(u.extRead?' checked':'')+(sup?'':' disabled')+'> lire</label> <label><input type="checkbox" data-xw="'+esc(u.id)+'"'+(u.extReply?' checked':'')+(sup&&u.extRead?'':' disabled')+'> répondre</label></div>':'';
 el.innerHTML='<p><a href="#users">← Utilisateurs</a></p><h2 style="margin:4px 0">'+esc(u.name)+(u.disabled?' <span class="tag" style="background:#fce8e6;color:#c5221f">bloqué</span>':'')+'</h2><div class="mut">'+esc(u.username)+' · '+esc(u.email)+' · '+rl+'</div><div class="ut">'+[['p','Profil'],['f','Fichiers'],['x','Courrier externe'],['a','Activité']].map(function(t){return '<a href="#u/'+esc(id)+'/'+t[0]+'" class="'+(UT===t[0]?'on':'')+'">'+t[1]+'</a>'}).join('')+'</div><div id="ub"></div>';
 var b=$('#ub');
 if(UT==='p'){b.innerHTML='<div class="box"><div>Téléphone : <b>'+(u.phone?esc(u.phone):'—')+'</b> · Dernière connexion : '+dt(u.lastLogin)+' · Sessions ouvertes : '+(u.sessions||0)+'</div>'+rights+'<div style="margin-top:10px">'+userActs(u)+'</div></div>'}
 else if(UT==='f'){b.innerHTML='<p class="mut">Chargement…</p>';api('admin_user_files?user='+encodeURIComponent(id)).then(function(r){var L=r.items||[];b.innerHTML=L.length?'<table><tr><th>Nom</th><th>Type</th><th>Accès</th><th>Modifié</th><th></th></tr>'+L.map(function(f){var url=f.type==='sheet'?'/spreadsheets/d/'+f.id+'/edit':f.type==='form'?'/forms/d/'+f.id+'/edit':'';return '<tr><td>'+esc(f.name)+'</td><td>'+(f.type==='sheet'?'Feuille':f.type==='form'?'Formulaire':'Dossier')+'</td><td>'+esc(f.role)+(f.xfer?' · transféré':'')+'</td><td class="mut">'+dt(f.updated)+'</td><td>'+(url?'<a class="btn" target="_blank" href="'+url+'">Ouvrir</a>':'')+'</td></tr>'}).join('')+'</table>':'<p class="mut">Aucun fichier.</p>'})}
 else if(UT==='x'){b.innerHTML='<div id="xd"></div>';xmList(id)}
 else{var L=LOG.filter(function(l){return l.user===u.username||String(l.detail).indexOf(u.username)>=0});b.innerHTML=L.length?'<table><tr><th>Date</th><th>Utilisateur</th><th>Action</th><th>Détail</th></tr>'+L.map(function(l){return '<tr><td class="mut">'+dt(l.ts)+'</td><td>'+esc(l.user)+'</td><td>'+esc(l.action)+'</td><td class="mut">'+esc(l.detail)+'</td></tr>'}).join('')+'</table>':'<p class="mut">Aucune activité récente.</p>'}}
function load(){(ME?Promise.resolve(ME):api('me').then(function(m){ME=m;return m})).then(function(){return api('admin_users')}).then(function(r){if(r.error){$('#us').innerHTML='<p>'+esc(r.error)+'</p>';return}
 var sa=r.users[0];$('#w').innerHTML=sa.defaultCode?'<div class="warn"><b>Le code du super administrateur est encore celui par défaut.</b> Changez-le : cliquez sur votre nom en haut à droite → Mon compte. Indispensable avant d\'ouvrir l\'accès sur Internet.</div>':'';
 USERS=r.users;$('#us').innerHTML='<table><tr><th>Utilisateur</th><th>Téléphone</th><th>Rôle</th><th>Courrier externe</th><th>Dernière connexion</th></tr>'+r.users.filter(function(u){var q=($('#uq')?$('#uq').value:'').toLowerCase();return !q||(u.name+' '+u.username+' '+u.email+' '+(u.phone||'')).toLowerCase().indexOf(q)>=0}).map(function(u){var rl=u.isSuper?'Super admin':u.role==='admin'?'Administrateur':u.driveOnly?'Utilisateur normal':'Compte complet';
  return '<tr class="ur" data-u="'+esc(u.id)+'"><td><b>'+esc(u.name)+'</b><br><span class="mut">'+esc(u.username)+' · '+esc(u.email)+'</span></td><td>'+(u.phone?esc(u.phone):'<span class="mut">—</span>')+'</td><td>'+rl+(u.disabled?' <span class="tag" style="background:#fce8e6;color:#c5221f">bloqué</span>':'')+'</td><td>'+(u.isSuper?'tous droits':u.role==='admin'?((u.extRead?'lire':'')+(u.extReply?' + répondre':'')||'<span class="mut">aucun</span>'):'<span class="mut">—</span>')+'</td><td class="mut">'+dt(u.lastLogin)+'</td></tr>'}).join('')+'</table>';home();route()});
 api('admin_log').then(function(r){LOG=r.log||[];CNT.lg=LOG.length;home();drawLog()})}
function logRows(){var q=($('#lq')?$('#lq').value:'').toLowerCase(),f=$('#lf')&&$('#lf').value?new Date($('#lf').value+'T00:00:00').getTime():0,t=$('#lt')&&$('#lt').value?new Date($('#lt').value+'T23:59:59').getTime():1e15;return LOG.filter(function(l){return l.ts>=f&&l.ts<=t&&(!q||(l.user+' '+l.action+' '+l.detail+' '+(l.ip||'')).toLowerCase().indexOf(q)>=0)})}
function drawLog(){var L=logRows().slice(0,300);$('#lg').innerHTML='<table><tr><th>Date</th><th>Utilisateur</th><th>Action</th><th>Détail</th><th>IP</th></tr>'+L.map(function(l){return '<tr><td class="mut">'+dt(l.ts)+'</td><td>'+esc(l.user)+'</td><td>'+esc(l.action)+'</td><td class="mut">'+esc(l.detail)+'</td><td class="mut">'+esc(l.ip||'')+'</td></tr>'}).join('')+'</table>'+(logRows().length>300?'<p class="mut">300 premières lignes affichées sur '+logRows().length+' : affinez le filtre ou exportez en CSV.</p>':'')}
function saveBlob(name,b64){var bin=atob(b64),a=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)a[i]=bin.charCodeAt(i);var u=URL.createObjectURL(new Blob([a]));var l=document.createElement('a');l.href=u;l.download=name;document.body.appendChild(l);l.click();l.remove();setTimeout(function(){URL.revokeObjectURL(u)},3000)}
function fmtB(k){return k>1024?(k/1024).toFixed(1)+' Mo':k+' Ko'}
function loadGr(){api('group_list').then(function(r){if(r.error)return;CNT.gr=r.groups.length;home();$('#gr').innerHTML=r.groups.length?'<table><tr><th>Groupe</th><th>Créé par</th><th>Membres</th><th>Créé le</th><th></th></tr>'+r.groups.map(function(g){return '<tr><td><b>'+esc(g.name)+'</b></td><td>'+esc(g.ownerName)+'</td><td class="mut">'+g.members.length+' : '+g.members.map(function(m){return esc(m.name)}).join(', ')+'</td><td class="mut">'+dt(g.created)+'</td><td><button data-gdel="'+esc(g.id)+'">Supprimer</button></td></tr>'}).join('')+'</table>':'<p class="mut">Aucun groupe pour l\'instant : les utilisateurs les créent depuis leur Drive.</p>'})}
function loadSy(){api('admin_status').then(function(r){if(r.error){$('#sy').innerHTML='<p>'+esc(r.error)+'</p>';return}var sup=ME&&ME.isSuper,up=r.uptime>3600?Math.floor(r.uptime/3600)+' h':Math.floor(r.uptime/60)+' min';
 $('#sy').innerHTML='<div class="cards"><div class="box"><b>'+r.users+'</b><div class="mut">comptes</div></div><div class="box"><b>'+r.sheets+'</b><div class="mut">feuilles</div></div><div class="box"><b>'+r.forms+'</b><div class="mut">formulaires</div></div><div class="box"><b>'+r.folders+'</b><div class="mut">dossiers</div></div><div class="box"><b>'+r.trash+'</b><div class="mut">dans la corbeille</div></div><div class="box"><b>'+fmtB(r.stateKB+r.usersKB)+'</b><div class="mut">données ('+(r.kv?'stockage cloud':'disque')+')</div></div></div>'
 +'<div class="box"><b>Passerelle e-mail / SMS</b> : '+(r.gw.configured?(r.gw.lastOk?'<span style="color:#188038">● dernière relève réussie '+dt(r.gw.lastOk)+'</span>':'configurée, jamais relevée'):'non configurée')+(r.gw.err?' — <span style="color:#c5221f">'+esc(r.gw.err)+'</span>':'')+'<br><span class="mut">Serveur actif depuis '+up+' · Node '+esc(r.node)+'</span></div>'
 +'<h3>Sauvegardes</h3>'+(sup?'<div class="box"><button class="primary" id="bkDl">Télécharger une sauvegarde complète</button> '+(r.kv?'':'<button id="bkNow">Sauvegarder maintenant sur le serveur</button> ')+'<button id="bkUp">Restaurer depuis un fichier…</button><input type="file" id="bkFile" accept=".gz" hidden><div class="mut" style="margin-top:6px">'+(r.kv?'Mode cloud : téléchargez régulièrement une sauvegarde.':'Une sauvegarde automatique est faite chaque jour (14 conservées).')+' La sauvegarde contient tous les fichiers, comptes et réglages.</div></div>'+((r.backups&&r.backups.length)?'<table><tr><th>Sauvegarde</th><th>Date</th><th>Taille</th><th></th></tr>'+r.backups.map(function(k){return '<tr><td>'+esc(k.name)+'</td><td class="mut">'+dt(k.ts)+'</td><td class="mut">'+fmtB(Math.ceil(k.size/1024))+'</td><td><button data-bd="'+esc(k.name)+'">Télécharger</button> <button data-br="'+esc(k.name)+'">Restaurer</button></td></tr>'}).join('')+'</table>':''):'<p class="mut">Réservé au super administrateur.</p>')})}
function loadXf(){api('admin_xfers').then(function(r){CNT.xf=(r.items||[]).length;home();$('#xf').innerHTML=(r.items&&r.items.length)?'<table><tr><th>Fichier</th><th>De</th><th>À</th><th>Par</th><th>Date</th><th></th></tr>'+r.items.map(function(x){return '<tr><td>'+esc(x.name)+'</td><td>'+esc(x.from)+'</td><td>'+esc(x.to)+'</td><td>'+esc(x.by)+'</td><td class="mut">'+dt(x.ts)+'</td><td><button data-rv="'+esc(x.id)+'">Révoquer</button></td></tr>'}).join('')+'</table>':'<p class="mut">Aucun transfert en cours.</p>'})}
var EXC=null;
function exField(id,lab,val,ph,type){return '<div style="margin:4px 0"><label style="display:inline-block;width:230px">'+lab+'</label><input id="'+id+'" type="'+(type||'text')+'" size="52" value="'+esc(val||'')+'" placeholder="'+esc(ph||'')+'"></div>'}
function loadEx(){api('ext_get').then(function(r){if(r.error){$('#ex').innerHTML='';return}EXC=r;var c=r.cfg,k=r.keys,st=r.st;
 var h='<div class="box"><p class="mut">Un seul script Google Apps Script (à déployer sur le vrai Google) gère l\'envoi et la réception des e-mails <b>et</b> le serveur SMS. Collez son URL (…/exec) et sa clé. Les clés ne sont jamais réaffichées.</p>'+(r.kv?'<div class="warn">Mode cloud avec stockage externe : l\'envoi différé et la relève automatique ne sont pas actifs.</div>':'');
 h+='<b>Script e-mail + SMS</b>'+exField('xMu','URL du script',c.mailUrl,'https://script.google.com/macros/s/…/exec')+exField('xMk','Clé du script'+(k.mail?' (définie)':''),'','laisser vide pour conserver','password');
 h+='<div style="margin:4px 0"><label style="display:inline-block;width:230px">Relever les e-mails reçus</label><input type="checkbox" id="xIn"'+(c.inbound?' checked':'')+'> toutes les <input id="xPo" type="number" min="1" max="60" style="width:60px" value="'+c.poll+'"> min</div>';
 h+='<b>Signature des e-mails externes</b>'+exField('xLogo','URL du logo',c.logoUrl,'https://…/logo.png (affiché sur la connexion et en haut de chaque page)')+exField('xCo','Nom de la société',c.company,'ex. DnKCO Transport (affiché : « Team … »)')+'<div class="mut" style="margin-left:234px">Chaque e-mail se termine par : Prénom NOM / poste (facultatif) / Team [société].</div>';
 h+='<b>Serveur SMS (application Android)</b>'+exField('xDt','Jeton de l\'application'+(k.dev?' (défini)':''),'','8 caractères minimum, laisser vide pour conserver','password')+'<div style="margin-left:234px"><button type="button" data-gen>Générer un jeton</button> <button type="button" data-spec>Copier la spécification JSON pour l\'appli Android</button></div>';
 h+='<b>Sécurité</b>'+exField('xOt','Validité d\'un OTP de feuille (minutes)',c.openTtl,'30');
 h+='<details style="margin-top:10px"><summary><b>Avancé</b> : scripts d\'envoi séparés</summary><div style="margin-top:6px"><b>Envoi d\'e-mails (script séparé, facultatif)</b>'+exField('xSu','URL du script d\'envoi',c.sendUrl,'vide = utiliser le script ci-dessus')+exField('xSk','Clé'+(k.send?' (définie)':''),'','','password');
 h+='<b>SMS via un autre script (facultatif, remplace le serveur SMS)</b>'+exField('xTu','URL du script SMS',c.smsUrl,'vide = serveur SMS du script ci-dessus')+exField('xTk','Clé'+(k.sms?' (définie)':''),'','','password')+exField('xTs','Expéditeur SMS',c.smsSender,'ex. DnKCO')+'<div style="margin:4px 0"><label style="display:inline-block;width:230px;vertical-align:top">Corps envoyé à ce script</label><textarea id="xTt" rows="4" cols="52" style="font-family:monospace">'+esc(c.smsTpl)+'</textarea><div class="mut" style="margin-left:234px">Variables : {{to}} {{message}} {{sender}} {{key}}.</div></div>'+exField('xTc','Type de contenu',c.smsCt,'application/json')+exField('xTo','Succès si la réponse contient',c.smsOk,'facultatif')+'</div></details>';
 h+='<div style="margin-top:10px"><button class="primary" id="xSave">Enregistrer</button> <button data-xt="mail">Tester le script</button> <button data-xs="mail">Envoyer un e-mail de test…</button> <button data-xs="sms">Envoyer un SMS de test…</button> <button data-xsync>Relever maintenant</button></div><div id="xMsg" class="mut" style="margin-top:6px"></div>';
 h+='<div style="margin-top:8px" class="mut">Réception : '+(st.lastOk?'dernière relève réussie '+dt(st.lastOk):'jamais relevée')+(st.err?' — <span style="color:#c5221f">'+esc(st.err)+'</span>':'')+'</div>';
 h+='<div style="margin-top:8px"><button data-tpl="mail">Copier le script GAS (e-mail + SMS)</button></div>';
 h+='<h3 style="margin:14px 0 4px">Derniers envois</h3>'+((r.queue&&r.queue.length)?'<table><tr><th>Date</th><th>Type</th><th>Destinataire</th><th>Objet</th><th>État</th></tr>'+r.queue.map(function(x){return '<tr><td class="mut">'+dt(x.ts)+'</td><td>'+(x.kind==='sms'?'SMS':'E-mail')+'</td><td>'+esc(x.to)+'</td><td>'+esc(String(x.subject||'').slice(0,50))+'</td><td>'+(x.st==='sent'?'✓ transmis':x.st==='error'?'<span style="color:#c5221f">✗ '+esc(x.err)+'</span>':'… en cours')+'</td></tr>'}).join('')+'</table>':'<p class="mut">Aucun envoi.</p>')+'</div>';
 $('#ex').innerHTML=h})}
function exSave(){var b={mailUrl:$('#xMu').value.trim(),sendUrl:$('#xSu').value.trim(),smsUrl:$('#xTu').value.trim(),smsSender:$('#xTs').value,smsTpl:$('#xTt').value,smsCt:$('#xTc').value,smsOk:$('#xTo').value,company:$('#xCo').value,logoUrl:$('#xLogo').value.trim(),openTtl:+$('#xOt').value||30,inbound:$('#xIn').checked,poll:+$('#xPo').value||2};
 if($('#xMk').value)b.mailKey=$('#xMk').value;if($('#xSk').value)b.sendKey=$('#xSk').value;if($('#xTk').value)b.smsKey=$('#xTk').value;if($('#xDt').value)b.devToken=$('#xDt').value;return api('ext_set',b)}
function exWait(n){setTimeout(function(){api('ext_get').then(function(r){var t=r.st&&r.st.test;if(t&&t.pending&&n>0){exWait(n-1);return}$('#xMsg').innerHTML=t?(t.ok?'✓ ':'✗ ')+esc(t.msg||''):'';loadEx()})},1500)}
document.addEventListener('change',function(e){var c=e.target;if(c.dataset&&c.dataset.xr)api('admin_user_save',{id:c.dataset.xr,extRead:c.checked}).then(function(r){if(r.error)alert(r.error);load()});else if(c.dataset&&c.dataset.xw)api('admin_user_save',{id:c.dataset.xw,extReply:c.checked}).then(function(r){if(r.error)alert(r.error);load()})});
function loadXm(){api('xmail_users').then(function(r){var el=$('#xm');if(r.error){el.innerHTML='<p class="mut">'+esc(r.error)+'</p>';return}
 var L=r.users.filter(function(u){return u.count>0});CNT.xm=L.reduce(function(a,u){return a+u.count},0);home();el.innerHTML=(L.length?'<table><tr><th>Utilisateur</th><th>État</th><th>Messages externes</th><th></th></tr>'+L.map(function(u){return '<tr><td><b>'+esc(u.name)+'</b> <span class="mut">'+esc(u.username)+'</span></td><td>'+(u.disabled?'<span class="tag" style="background:#fce8e6;color:#c5221f">bloqué</span>':'actif')+'</td><td>'+u.count+'</td><td>'+(u.canRead?'<a class="btn" href="#u/'+esc(u.id)+'/x">Consulter</a>':'<span class="mut">Bloquez le compte pour consulter</span>')+'</td></tr>'}).join('')+'</table>':'<p class="mut">Aucun e-mail externe échangé.</p>')+'<div id="xd"></div>'})}
function xmList(id){api('xmail_list?user='+encodeURIComponent(id)).then(function(r){if(r.error){$('#xd').innerHTML='<p class="mut">'+esc(r.error)+'</p>';return}
 $('#xd').innerHTML='<div class="box"><b>Courrier externe</b>'+(r.user.disabled?'':' <span class="mut">(compte actif)</span>')+'<table><tr><th>Sens</th><th>Correspondant</th><th>Objet</th><th>Date</th><th>État</th></tr>'+r.items.map(function(i){return '<tr style="cursor:pointer" data-xg="'+esc(i.id)+'"><td>'+(i.dir==='in'?'← reçu':'→ envoyé')+'</td><td>'+esc(i.who)+'</td><td>'+esc(i.subject)+'</td><td class="mut">'+dt(i.ts)+'</td><td>'+(i.status==='error'?'<span style="color:#c5221f">échec</span>':i.status==='pending'?'en cours':i.status==='sent'?'envoyé':'')+'</td></tr>'}).join('')+'</table><div id="xg"></div></div>'})}
function xmGet(id){api('xmail_get?id='+encodeURIComponent(id)).then(function(r){if(r.error){alert(r.error);return}
 $('#xg').innerHTML='<div class="box"><b>'+esc(r.subject)+'</b><div class="mut">'+(r.dir==='in'?'De : ':'À : ')+esc(r.who)+' · '+dt(r.ts)+'</div><pre style="white-space:pre-wrap;font:inherit;margin:8px 0">'+esc(r.body)+'</pre>'+(r.canReply?'<textarea id="xrt" rows="4" style="width:100%" placeholder="Votre réponse (envoyée avec votre signature d\'administrateur)"></textarea><button class="primary" data-xrp="'+esc(r.id)+'">Répondre</button>':'<span class="mut">Vous n\'avez pas le droit de répondre.</span>')+'</div>'})}
document.addEventListener('input',function(e){if(e.target.id==='lq'||e.target.id==='lf'||e.target.id==='lt')drawLog();if(e.target.id==='uq')load()});
document.addEventListener('change',function(e){if(e.target.id==='bkFile'&&e.target.files[0]){var fl=e.target.files[0],rd=new FileReader();rd.onload=function(){var b64=String(rd.result).split(',')[1];api('admin_restore',{b64:b64}).then(function(r){if(r.cancelled)return;if(r.error)alert(r.error);else{alert('Données restaurées.');location.reload()}})};rd.readAsDataURL(fl)}});
document.addEventListener('click',function(e){var g=e.target.closest('[data-go]');if(!g){var bt=e.target.closest('button');if(bt){if(bt.dataset.lp!==undefined){var n=+bt.dataset.lp,iso=function(d){var z=new Date(d.getTime()-d.getTimezoneOffset()*6e4);return z.toISOString().slice(0,10)};$('#lf').value=n<0?'':iso(new Date(Date.now()-n*864e5));$('#lt').value='';drawLog();return}
 if(bt.dataset.gdel){api('group_delete',{id:bt.dataset.gdel}).then(function(){loadGr()});return}if(bt.id==='lcsv'){var q=function(v){v=String(v==null?'':v);return /[;"\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v};var csv='\ufeffDate;Utilisateur;Action;Détail;IP\n'+logRows().map(function(l){return [new Date(l.ts).toISOString(),l.user,l.action,l.detail,l.ip||''].map(q).join(';')}).join('\n');var u=URL.createObjectURL(new Blob([csv],{type:'text/csv'})),a=document.createElement('a');a.href=u;a.download='journal-activite.csv';document.body.appendChild(a);a.click();a.remove();return}
 if(bt.id==='bkDl'){api('admin_backup').then(function(r){if(r.error)alert(r.error);else saveBlob(r.name,r.b64)});return}
 if(bt.id==='bkNow'){api('admin_backup_now',{}).then(function(r){if(r.error)alert(r.error);else loadSy()});return}
 if(bt.id==='bkUp'){$('#bkFile').click();return}
 if(bt.dataset.bd){api('admin_backup_get?name='+encodeURIComponent(bt.dataset.bd)).then(function(r){if(r.error)alert(r.error);else saveBlob(bt.dataset.bd,r.b64)});return}
 if(bt.dataset.br){api('admin_restore',{name:bt.dataset.br}).then(function(r){if(r.cancelled)return;if(r.error)alert(r.error);else{alert('Données restaurées.');location.reload()}});return}}}
var g=e.target.closest('[data-go]');if(g){location.hash=g.dataset.go==='home'?'':'#'+g.dataset.go;if(g.dataset.go==='home')route();return}var ur=e.target.closest('tr[data-u]');if(ur){location.hash='#u/'+ur.dataset.u+'/p';return}var tr=e.target.closest('tr[data-xg]');if(tr&&!e.target.closest('button')){xmGet(tr.dataset.xg);return}var b=e.target.closest('button');if(!b)return;
 if(b.id==='xSave'){exSave().then(function(r){if(r.error)alert(r.error);else{if(r.warn)alert(r.warn);loadEx()}});return}
 if(b.dataset.gen!==undefined){var a=new Uint8Array(18);crypto.getRandomValues(a);var t=[].map.call(a,function(x){return ('0'+x.toString(16)).slice(-2)}).join('');$('#xDt').type='text';$('#xDt').value=t;$('#xMsg').textContent='Jeton généré : notez-le pour l\'application Android, puis cliquez sur Enregistrer.';return}
 if(b.dataset.spec!==undefined){api('ext_spec').then(function(r){if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(r.text).then(function(){alert('Spécification copiée.')});else prompt('Copiez :',r.text)});return}
 if(b.dataset.xt){exSave().then(function(){return api('ext_test',{which:b.dataset.xt})}).then(function(r){if(r.error)alert(r.error);else{$('#xMsg').textContent='Test en cours…';exWait(10)}});return}
 if(b.dataset.xs){var to=prompt(b.dataset.xs==='sms'?'Numéro de téléphone (ex. +242060000000) :':'Adresse e-mail de test :');if(to)exSave().then(function(){return api('ext_testsend',{which:b.dataset.xs,to:to})}).then(function(r){if(r.error)alert(r.error);else{$('#xMsg').textContent='Envoi en file d\'attente…';setTimeout(loadEx,2500)}});return}
 if(b.dataset.xsync!==undefined){api('ext_sync',{}).then(function(r){if(r.error)alert(r.error);else setTimeout(loadEx,2500)});return}
 if(b.dataset.tpl){api('ext_template').then(function(r){var t=r[b.dataset.tpl];if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(t).then(function(){alert('Script copié : collez-le dans un nouveau projet Apps Script, changez CLE, exécutez ping() une fois pour autoriser les accès, puis déployez-le en Application Web (accès : Tout le monde).')});else prompt('Copiez ce script :',t)});return}
 if(b.dataset.rv){if(confirm('Révoquer ce transfert de propriété ?'))api('share_set',{id:b.dataset.rv,revoke:1}).then(function(r){if(r.error)alert(r.error);loadXf();load()});return}
 if(b.dataset.ph!==undefined){var ph=prompt('Numéro de téléphone du compte (ex. +242060000000). Laisser vide pour le retirer :',b.dataset.v||'');if(ph!==null)api('admin_user_save',{id:b.dataset.ph,phone:ph}).then(function(r){if(r.error)alert(r.error);load()});return}
 if(b.dataset.rl){api('admin_user_save',{id:b.dataset.rl,role:b.dataset.v}).then(function(r){if(r.error)alert(r.error);load();loadXm()});return}
 if(b.dataset.xl){xmList(b.dataset.xl);return}
 if(b.dataset.xg){xmGet(b.dataset.xg);return}
 if(b.dataset.xrp){var t=$('#xrt').value;api('xmail_reply',{id:b.dataset.xrp,body:t}).then(function(r){if(r.error)alert(r.error);else{alert('Réponse envoyée.');xmGet(b.dataset.xrp)}});return}
 if(b.dataset.rs){var p=prompt('Mot de passe (4 caractères minimum) :');if(p)api('admin_user_save',{id:b.dataset.rs,password:p}).then(function(r){if(r.error)alert(r.error);load()})}
 else if(b.dataset.dv)api('admin_user_save',{id:b.dataset.dv,driveOnly:b.dataset.v==='1'}).then(load);
 else if(b.dataset.tg)api('admin_user_save',{id:b.dataset.tg,disabled:b.dataset.d==='1'}).then(load);
 else if(b.dataset.dl){if(confirm('Supprimer « '+b.dataset.n+' » ? Ses fichiers seront transférés au super administrateur.'))api('admin_user_delete',{id:b.dataset.dl}).then(load)}
 else if(b.dataset.kk)api('admin_kick',{id:b.dataset.kk}).then(load)});
$('#nb').onclick=function(){var b={username:$('#nu').value,name:$('#nn').value,email:$('#ne').value.trim(),phone:$('#nph').value,driveOnly:$('#nt').value==='1'};if($('#np').value)b.password=$('#np').value;if($('#nrl').value==='admin')b.role='admin';api('admin_user_save',b).then(function(r){$('#nr').textContent=r.error||'Utilisateur créé. Il se connecte avec son identifiant et le code reçu par SMS.';if(!r.error){['#nu','#nn','#ne','#np','#nph'].forEach(function(s){$(s).value=''})}load()})};
load();loadXf();loadEx();loadXm();loadSy();loadGr();
</script></body></html>`.replace('__CSS__', () => PAGE_CSS);
}


function SHELL_PAGE() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GAS Manager</title><style>__CSS__
body{display:flex;flex-direction:column}
#bar{padding:6px 10px 0;gap:4px;align-items:flex-end}.logo{font-weight:700;color:var(--acc);padding:0 10px 8px 4px;font-size:16px}
#tabs{display:flex;flex:1;gap:2px;align-items:flex-end;overflow-x:auto}
.tb{padding:8px 12px;cursor:pointer;border:1px solid transparent;border-bottom:0;border-radius:8px 8px 0 0;white-space:nowrap;display:flex;gap:8px;align-items:center;max-width:230px}
.tb .t{overflow:hidden;text-overflow:ellipsis}.tb.on{background:var(--bg);border-color:var(--line);color:var(--acc);font-weight:600;margin-bottom:-1px}.tb:hover:not(.on){background:#eef1f5}
.tb .x{color:var(--mut);border-radius:50%;width:18px;height:18px;text-align:center;line-height:18px;flex:none}.tb .x:hover{background:#d5dbe3}
#frames{flex:1;position:relative;border-top:1px solid var(--line)}#frames iframe{position:absolute;inset:0;width:100%;height:100%;border:0;display:none;background:var(--bg)}#frames iframe.on{display:block}
#bar .cm-chip a.btn{display:none}#bar .cm-chip{padding-bottom:6px}
</style></head><body>
<div class="top" id="bar"><span class="logo">GAS Manager</span><div id="tabs"></div></div>
<div id="frames"></div>
<script>
function $(s){return document.querySelector(s)}function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
var tabs=[],cur=null,KEY='gm_tabs';
function lsGet(){try{return JSON.parse(localStorage.getItem(KEY)||'null')}catch(e){return null}}
function lsSet(){try{localStorage.setItem(KEY,JSON.stringify({docs:tabs.filter(function(t){return t.closable}).map(function(t){return{url:t.url,title:t.title}}),cur:cur}))}catch(e){}}
var unread=0;
function draw(){$('#tabs').innerHTML=tabs.map(function(t){return '<div class="tb'+(t.id===cur?' on':'')+'" data-id="'+t.id+'"><span class="t">'+esc(t.title)+(t.id==='mail'&&unread?' <span style="background:#1a73e8;color:#fff;border-radius:10px;padding:0 7px;font-size:12px">'+unread+'</span>':'')+'</span>'+(t.closable?'<span class="x" data-x="'+t.id+'" title="Fermer">×</span>':'')+'</div>'}).join('');
  tabs.forEach(function(t){t.fr.classList.toggle('on',t.id===cur)});lsSet()}
function add(url,title,closable,id){var fr=document.createElement('iframe');fr.src=url;$('#frames').appendChild(fr);var t={id:id||('d'+Date.now()+Math.random().toString(16).slice(2,6)),url:url,title:title,closable:closable,fr:fr};tabs.push(t);return t}
function show(id){cur=id;draw()}
function openTab(url,title){var t=tabs.filter(function(x){return x.url===url})[0];if(!t)t=add(url,title||'Document',true);show(t.id)}
function closeTab(id){var i=tabs.findIndex(function(t){return t.id===id});if(i<0)return;tabs[i].fr.remove();tabs.splice(i,1);if(cur===id)cur=(tabs[Math.max(0,i-1)]||tabs[0]).id;draw()}
$('#tabs').addEventListener('click',function(e){var x=e.target.closest('[data-x]');if(x){closeTab(x.dataset.x);return}var t=e.target.closest('.tb');if(t)show(t.dataset.id)});
$('#tabs').addEventListener('auxclick',function(e){var t=e.target.closest('.tb');if(t&&e.button===1)closeTab(t.dataset.id)});
window.addEventListener('message',function(e){if(e.origin!==location.origin)return;var d=e.data;if(d&&d.gsOpen)openTab(d.gsOpen,d.title);if(d&&d.gsTab){var tt=tabs.filter(function(x){return x.id===d.gsTab})[0];if(tt){if(d.project&&d.gsTab==='code')tt.fr.src='/__ui/code?p='+encodeURIComponent(d.project);show(tt.id)}}});
setInterval(function(){if(document.hidden)return;fetch('/__ide/api/mail_count').then(function(r){return r.json()}).then(function(r){if(r&&r.unread!==undefined&&r.unread!==unread){unread=r.unread;draw()}}).catch(function(){})},12000);
setInterval(function(){var ch=false;tabs.forEach(function(t){if(!t.closable)return;try{var ti=(t.fr.contentDocument.title||'').replace(/\s+—\s+GAS Manager$/,'');if(ti&&ti!==t.title&&!/^(Connexion|Formulaire)$/.test(ti)||ti&&ti!==t.title){t.title=ti;ch=true}}catch(x){}});if(ch)draw()},2500);
fetch('/__ide/api/me',{headers:{}}).then(function(r){return r.json()}).then(function(m){
  if(m.error){location.href='/login?next=%2F';return}
  var drive=add('/drive','Drive',false,'drive'),code=null,adm=null;add('/mail','Messagerie',false,'mail');unread=m.unread||0;
  if(m.canCode)code=add('/__ui/code','Éditeur de code',false,'code');
  if(m.role==='admin')adm=add('/admin','Administration',false,'admin');
  var saved=lsGet(),want='drive';
  if(saved){(saved.docs||[]).forEach(function(d){add(d.url,d.title,true)});if(saved.cur&&tabs.some(function(t){return t.id===saved.cur}))want=saved.cur}
  show(want)});
</script></body></html>`.replace('__CSS__', () => PAGE_CSS).replace('</body>', () => COMMON_JS + '</body>');
}

// ───────────────────────── Vérificateur de cohérence ─────────────────────────
function blank(s) { return s.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"\\])\/\/.*$/gm, (m, a) => a); }
function serverFunctions(P) {
  const names = new Set();
  for (const f of P.gs) {
    const c = blank(f.code); let m;
    const r1 = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g; while ((m = r1.exec(c))) names.add(m[1]);
    const r2 = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g; while ((m = r2.exec(c))) names.add(m[1]);
  }
  return [...names].sort();
}
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;
function findRunCalls(html) {
  const res = [], re = /google\.script\.run\b/g; let m;
  while ((m = re.exec(html))) {
    let i = m.index + m[0].length;
    for (;;) {
      const mm = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*(\()?/.exec(html.slice(i, i + 200));
      if (!mm) break;
      const name = mm[1]; i += mm[0].length;
      if (/^(withSuccessHandler|withFailureHandler|withUserObject)$/.test(name)) {
        if (mm[2]) { let d = 1; while (i < html.length && d > 0) { const ch = html[i++]; if (ch === '(') d++; else if (ch === ')') d--; } }
        continue;
      }
      res.push({ name, index: m.index }); break;
    }
  }
  return res;
}
function checkProject(P) {
  const issues = [], add = (level, file, line, msg) => issues.push({ level, file: file || '', line: line || 0, msg });
  if (P.manifestError) add('error', 'appsscript.json', 0, 'JSON invalide : ' + P.manifestError);
  if (P.seedError) add('error', 'seed.json', 0, 'JSON invalide : ' + P.seedError);
  if (!P.gs.length) add('error', '', 0, 'Aucun fichier .gs / .js trouvé dans ' + ROOT);
  for (const f of P.gs) { try { new vm.Script(f.code, { filename: f.name }); } catch (e) { const ln = /:(\d+)/.exec((e.stack || '').split('\n')[0]); add('error', f.name, ln ? +ln[1] : 0, 'Erreur de syntaxe : ' + e.message); } }
  const fns = new Set(serverFunctions(P));
  if (!fns.has('doGet')) add('warn', '', 0, 'Pas de doGet() : l\'URL /exec renverra « Script function not found: doGet ».');
  const allGs = P.gs.map(f => blank(f.code)).join('\n');
  let nCalls = 0;
  for (const name of Object.keys(P.html)) {
    const h = P.html[name];
    const open = (h.match(/<\?/g) || []).length, close = (h.match(/\?>/g) || []).length;
    if (open !== close) add('error', name + '.html', 0, 'Balises de scriptlet déséquilibrées (<? : ' + open + ', ?> : ' + close + ').');
    for (const c of findRunCalls(h)) {
      nCalls++;
      if (c.name.endsWith('_')) add('error', name + '.html', lineOf(h, c.index), 'google.script.run.' + c.name + '() : fonction privée (suffixe _), inaccessible depuis le client en prod.');
      else if (!fns.has(c.name)) add('error', name + '.html', lineOf(h, c.index), 'google.script.run.' + c.name + '() : fonction absente côté serveur (.gs).');
    }
    const inc = /\binclude\(\s*['"]([^'"]+)['"]\s*\)/g; let m;
    while ((m = inc.exec(h))) if (!(m[1] in P.html)) add('error', name + '.html', lineOf(h, m.index), 'include(\'' + m[1] + '\') : fichier HTML introuvable' + (/\.html$/i.test(m[1]) ? ' (GAS attend le nom sans « .html »)' : '') + '.');
    const res = /<(?:script|img|source|iframe)\b[^>]*\bsrc=["']([^"']+)["']|<link\b[^>]*\bhref=["']([^"']+)["']/gi;
    while ((m = res.exec(h))) {
      const u = m[1] || m[2];
      if (/^(https?:)?\/\//i.test(u) || /^(data:|#|mailto:|tel:|javascript:)/i.test(u) || u.includes('<?')) continue;
      add('warn', name + '.html', lineOf(h, m.index), 'Ressource locale « ' + u + ' » : en prod, GAS ne sert pas de fichiers statiques. Intégrez-la via <?!= include(...) ?> ou une URL absolue.');
    }
  }
  for (const f of P.gs) {
    const c = blank(f.code); let m;
    const inc = /(createHtmlOutputFromFile|createTemplateFromFile)\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = inc.exec(c))) if (!(m[2] in P.html)) add('error', f.name, lineOf(c, m.index), m[1] + '(\'' + m[2] + '\') : fichier HTML introuvable' + (/\.html$/i.test(m[2]) ? ' (retirez « .html »)' : '') + '.');
    const un = /\b(CalendarApp|DocumentApp|SlidesApp|FormApp|XmlService|CardService|LanguageApp|ContactsApp|Maps|BigQuery|AdminDirectory|JdbcService|Drive|Sheets|Gmail|Calendar|People|Tasks|Docs|Slides|Forms)\./g;
    const seen = new Set();
    while ((m = un.exec(c))) if (!seen.has(m[1])) { seen.add(m[1]); add('info', f.name, lineOf(c, m.index), m[1] + ' n\'est pas pris en charge : une erreur locale à cet endroit ne prouve pas un bug en prod (et inversement).'); }
    const gm = /\bGmailApp\.(?!sendEmail|getAliases)\w+/g; while ((m = gm.exec(c))) { add('info', f.name, lineOf(c, m.index), m[0] + ' n\'est pas pris en charge.'); break; }
  }
  const wa = P.manifest && P.manifest.webapp;
  if (/getActiveUser\(\)\.getEmail\(\)/.test(allGs) && wa && wa.executeAs === 'USER_DEPLOYING')
    add('warn', 'appsscript.json', 0, 'executeAs = USER_DEPLOYING : Session.getActiveUser().getEmail() peut renvoyer une chaîne vide pour les visiteurs en prod (GAS Manager renvoie toujours ' + OPT.email + ').');
  if (P.manifest && !wa) add('info', 'appsscript.json', 0, 'Pas de bloc "webapp" : pensez à définir executeAs / access avant le déploiement.');
  if (P.manifest && P.manifest.runtimeVersion && P.manifest.runtimeVersion !== 'V8') add('warn', 'appsscript.json', 0, 'runtimeVersion ≠ V8 : GAS Manager exécute du V8.');
  add('info', '', 0, P.gs.length + ' fichier(s) serveur, ' + Object.keys(P.html).length + ' fichier(s) HTML, ' + fns.size + ' fonction(s), ' + nCalls + ' appel(s) google.script.run vérifié(s).');
  return issues;
}

// ───────────────────────── Éditeur web (thème clair) ─────────────────────────
function PANEL() {
  return String.raw`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GAS Manager — éditeur</title>
<style>
:root{--bg:#f4f6f8;--card:#fff;--line:#d5dbe3;--txt:#1f2933;--mut:#6b7785;--acc:#1a73e8;--accbg:#e8f0fe;--ok:#188038;--warn:#b06000;--err:#c5221f}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--bg);color:var(--txt);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;align-items:center;gap:8px;padding:8px 12px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}
.logo{font-weight:700;color:var(--acc);font-size:15px}.sep{flex:1}
button,.btn,select,input,textarea{font:inherit;color:var(--txt)}
button,.btn{background:#fff;border:1px solid var(--line);border-radius:6px;padding:5px 11px;cursor:pointer;text-decoration:none;display:inline-block}
button:hover,.btn:hover{background:#eef1f5}button.primary{background:var(--acc);border-color:var(--acc);color:#fff}button.primary:hover{background:#1558b8}
button:disabled{opacity:.5;cursor:default}
select,input,textarea{background:#fff;border:1px solid var(--line);border-radius:6px;padding:5px 8px}
a{color:var(--acc)}#status{color:var(--mut);font-size:12px;min-width:130px}#status.err{color:var(--err)}
#main{flex:1;min-height:0;display:flex}
aside{width:220px;background:var(--card);border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0}
.sh{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;font-weight:600;border-bottom:1px solid var(--line)}
.sh button{padding:2px 7px;font-size:12px;margin-left:3px}
#files{list-style:none;margin:0;padding:4px;overflow:auto;flex:1}
#files li{padding:6px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#files li:hover{background:#eef1f5}#files li.on{background:var(--accbg);color:#0b57d0;font-weight:600}
.ic{display:inline-block;width:34px;font-size:10px;color:var(--mut);font-weight:700}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--warn);margin-left:4px}
.sf{padding:8px;border-top:1px solid var(--line);font-size:12px;color:var(--mut)}
#editor{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--card)}
#edhead{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--line)}
#curname{font-weight:600}
#edwrap{flex:1;min-height:0;display:flex;position:relative}
#gut{margin:0;width:52px;padding:10px 6px 24px 0;text-align:right;color:#9aa5b1;background:#f7f8fa;border-right:1px solid var(--line);overflow:hidden;font:13px/19px ui-monospace,Menlo,Consolas,monospace;user-select:none}
#ta{flex:1;border:0;border-radius:0;padding:10px 10px 24px 10px;resize:none;outline:none;font:13px/19px ui-monospace,Menlo,Consolas,monospace;white-space:pre;overflow:auto;tab-size:2;background:#fff}
#bottom{height:36vh;min-height:190px;border-top:1px solid var(--line);background:var(--card);display:flex;flex-direction:column}
#tabs{display:flex;gap:2px;padding:4px 8px 0;background:var(--bg);border-bottom:1px solid var(--line);flex-wrap:wrap}
#tabs button{border:1px solid transparent;border-bottom:0;border-radius:6px 6px 0 0;background:transparent}
#tabs button.on{background:var(--card);border-color:var(--line);color:var(--acc);font-weight:600;margin-bottom:-1px}
#pane{flex:1;overflow:auto;padding:8px 12px}
.log{padding:2px 0;border-bottom:1px solid #eef1f5;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace}
.exec{color:#0b57d0}.warn{color:var(--warn)}.error{color:var(--err)}.info{color:#44505c}
.tag{display:inline-block;padding:0 6px;border-radius:4px;margin-right:6px;font-size:11px;font-weight:600}
.t-error{background:#fce8e6;color:var(--err)}.t-warn{background:#fef3e0;color:var(--warn)}.t-info{background:#e8f0fe;color:#0b57d0}
.issue{cursor:pointer}.issue:hover{background:#f4f8ff}
table{border-collapse:collapse;margin:6px 0 16px}td,th{border:1px solid var(--line);padding:3px 8px;font:12px ui-monospace,Menlo,monospace;vertical-align:top;text-align:left}th{background:#f1f3f6}
pre.res{background:#f7f8fa;border:1px solid var(--line);border-radius:6px;padding:8px;margin:6px 0;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,monospace}
h3{margin:10px 0 6px;font-size:14px}.mut{color:var(--mut)}
#modal{position:fixed;inset:0;background:rgba(31,41,51,.35);display:flex;align-items:center;justify-content:center;z-index:10}
#modal[hidden],#pmodal[hidden]{display:none}#pmodal{position:fixed;inset:0;background:rgba(31,41,51,.35);display:flex;align-items:center;justify-content:center;z-index:10}#plist table{width:100%;margin:0}#plist td{font:13px system-ui}
.card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:18px;width:min(520px,94vw);box-shadow:0 8px 30px rgba(0,0,0,.15)}
.card label{display:block;margin:10px 0 4px;font-weight:600}.card input,.card select{width:100%}
.row{display:flex;gap:8px;align-items:center;margin-top:12px}
#drop{display:none;position:fixed;inset:0;background:rgba(26,115,232,.12);border:3px dashed var(--acc);z-index:20;align-items:center;justify-content:center;font-size:20px;color:var(--acc)}
</style></head><body>
<header>
  <span class="logo">GAS Manager</span><script>if(self!==top)document.documentElement.classList.add("emb")</script><style>html.emb .logo,html.emb a[href="/drive"]{display:none}</style><select id="projSel" title="Projet de script" style="max-width:240px"></select><button id="bProj" title="Gérer les projets">Projets…</button><span class="mut" id="proj"></span><span class="sep"></span>
  <button id="bSave">Enregistrer</button>
  <select id="fnSel" title="Fonction à exécuter"></select>
  <input id="args" size="14" placeholder="args JSON : [ ]" title="Arguments : tableau JSON">
  <button id="bRun" class="primary">&#9654; Exécuter</button>
  <button id="bCheck">Vérifier</button>
  <a class="btn" href="/drive" target="_blank" title="Feuilles de calcul, formulaires, fichiers">Mon Drive</a>
  <button id="bDeploy" class="primary">Déployer…</button>
  <a class="btn" id="aDev" href="/dev" target="_blank" title="Code courant (comme « Tester le déploiement »)">Ouvrir /dev</a>
  <a class="btn" id="aExec" href="/exec" target="_blank" title="Dernier déploiement">Ouvrir /exec</a>
  <span id="status"></span>
</header>
<div id="main">
  <aside>
    <div class="sh"><span>Fichiers</span><span><button id="bNewGs">+ Script</button><button id="bNewHtml">+ HTML</button></span></div>
    <div style="padding:6px 8px 2px"><input id="fsq" placeholder="Rechercher dans les fichiers (Ctrl+Maj+F)" style="width:100%" autocomplete="off"><label style="font-size:11px;color:#6b7785"><input type="checkbox" id="fsc"> respecter la casse</label></div>
    <div id="sres" hidden style="overflow:auto;font:12px/1.4 ui-monospace,Menlo,monospace;padding:0 4px 6px"></div><style>#sres[hidden],#fbar[hidden]{display:none}.sr{padding:3px 6px;cursor:pointer;border-radius:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sr:hover{background:#e8f0fe}.sr b{color:#0b57d0}.sr em{color:#b06000;font-style:normal;font-weight:700}#fbar{display:flex;gap:6px;align-items:center;padding:5px 8px;background:#f1f3f6;border-bottom:1px solid #d5dbe3;flex-wrap:wrap}#fbar input[type=text]{padding:3px 6px;width:150px}</style>
    <ul id="files"></ul>
    <div class="sf"><button id="bImport" style="width:100%">Importer des fichiers…</button><input type="file" id="fileIn" multiple hidden>
      <div style="margin-top:6px">Ou glissez-déposez vos fichiers (.gs, .html, .txt) sur la page.</div></div>
  </aside>
  <section id="editor">
    <div id="edhead"><span id="curname"></span><span class="sep"></span><button id="bRen">Renommer</button><button id="bDel">Supprimer</button></div>
    <div id="fbar" hidden><input type="text" id="fbF" placeholder="Rechercher" autocomplete="off"><input type="text" id="fbR" placeholder="Remplacer par" autocomplete="off"><label style="font-size:12px"><input type="checkbox" id="fbC"> Aa</label><button id="fbP" title="Précédent">↑</button><button id="fbN" title="Suivant">↓</button><button id="fbS">Remplacer</button><button id="fbA">Tout remplacer</button><span id="fbK" class="mut"></span><span style="flex:1"></span><button id="fbX">✕</button></div>
    <div id="edwrap"><pre id="gut">1</pre><textarea id="ta" spellcheck="false" wrap="off" placeholder="Collez ici votre code (Ctrl+V). Enregistrement automatique."></textarea></div>
  </section>
</div>
<div id="bottom"><div id="tabs"></div><div id="pane"></div></div>
<div id="modal" hidden><div class="card">
  <h3 style="margin:0 0 4px">Déployer en application Web</h3>
  <div id="dcheck" class="mut">Vérification…</div>
  <label>Cible</label><select id="dtarget"></select>
  <label>Description</label><input id="ddesc" placeholder="ex. Version 1 — recettes kiosques">
  <div id="dres"></div>
  <div class="row"><span class="sep"></span><button id="dclose">Fermer</button><button id="dgo" class="primary">Déployer</button></div>
</div></div>
<div id="pmodal" hidden><div class="card" style="width:min(760px,96vw)"><h3 style="margin:0 0 8px">Projets de script</h3><input id="pq" placeholder="Rechercher un projet…" style="width:100%;margin-bottom:8px" oninput="projDlg()"><div class="mut" style="margin-bottom:8px">Chaque projet a ses propres fichiers, déploiements, propriétés et déclencheurs. Un projet lié à un classeur est « conteneur » de ce classeur (menus onOpen, onEdit, getActiveSpreadsheet).</div><div id="plist"></div>
<div class="row"><input id="pnn" placeholder="Nom du nouveau projet"><select id="pnb"><option value="">Autonome (non lié)</option></select><button class="primary" id="pnc">Créer</button></div><div class="row"><span class="sep"></span><button id="pclose">Fermer</button></div></div></div>
<div id="drop">Déposez vos fichiers pour les importer</div>
<script>
var $ = function (s) { return document.querySelector(s); };
var PID = (function () { var q = new URLSearchParams(location.search).get('p'); if (q) return q; try { return localStorage.getItem('gm_proj') || 'main'; } catch (e) { return 'main'; } })();
function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function api(p, body) {
  var o = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GM': '1' }, body: JSON.stringify(body) };
  return fetch('/__ide/api/' + p + (p.indexOf('?') >= 0 ? '&' : '?') + 'p=' + encodeURIComponent(PID), o).then(function (r) { return r.json(); });
}
var files = [], cur = null, buf = {}, dirty = {}, timers = {}, TAB = 'Journal', since = 0, logsHtml = '', fnT = null, LH = 19;
function status(t, cls) { var s = $('#status'); s.textContent = t; s.className = cls || ''; }

/* ---------- fichiers ---------- */
function renderFiles() {
  var ord = function (n) { return /\.(gs|js)$/.test(n) ? 0 : /\.html$/.test(n) ? 1 : 2; };
  files.sort(function (a, b) { return ord(a.name) - ord(b.name) || a.name.localeCompare(b.name); });
  $('#files').innerHTML = files.map(function (f) {
    var ic = /\.html$/.test(f.name) ? 'HTML' : /\.json$/.test(f.name) ? 'JSON' : 'GS';
    return '<li data-n="' + esc(f.name) + '" class="' + (f.name === cur ? 'on' : '') + '"><span class="ic">' + ic + '</span>' + esc(f.name) + (dirty[f.name] ? '<i class="dot"></i>' : '') + '</li>';
  }).join('');
}
$('#files').onclick = function (e) { var li = e.target.closest('li'); if (li) openFile(li.getAttribute('data-n')); };
function loadFiles(open) {
  return api('files').then(function (list) {
    files = list;
    if (!files.some(function (f) { return f.name === cur; })) cur = null;
    var target = open || cur || (files.some(function (f) { return f.name === 'Code.gs'; }) ? 'Code.gs' : (files[0] && files[0].name));
    renderFiles();
    if (target) { cur = null; return openFile(target); }
    $('#ta').value = ''; $('#curname').textContent = ''; gutter();
  });
}
function openFile(name, line) {
  if (cur) buf[cur] = $('#ta').value;
  cur = name;
  var show = function () { $('#ta').value = buf[name]; $('#curname').textContent = name; renderFiles(); gutter(); if (line) goLine(line); else $('#ta').focus(); };
  if (buf[name] !== undefined) { show(); return; }
  return api('file?name=' + encodeURIComponent(name)).then(function (r) { if (r.error) { alert(r.error); return; } buf[name] = r.content; show(); });
}
function goLine(line) {
  var ta = $('#ta'), lines = ta.value.split('\n'), off = 0, i;
  for (i = 0; i < line - 1 && i < lines.length; i++) off += lines[i].length + 1;
  ta.focus(); ta.setSelectionRange(off, off + (lines[line - 1] || '').length); ta.scrollTop = Math.max(0, (line - 5) * LH);
}
function gutter() { var n = $('#ta').value.split('\n').length, s = '', i; for (i = 1; i <= n; i++) s += i + '\n'; $('#gut').textContent = s; $('#gut').scrollTop = $('#ta').scrollTop; }
function saveFile(n) {
  clearTimeout(timers[n]);
  if (!dirty[n]) return Promise.resolve();
  var content = buf[n]; dirty[n] = false;
  return api('file', { name: n, content: content }).then(function (r) {
    if (r.error) { dirty[n] = true; status('Erreur : ' + r.error, 'err'); }
    else { status('Enregistré ' + new Date().toTimeString().slice(0, 8)); refreshFns(); }
    renderFiles();
  });
}
function flush() { if (cur) buf[cur] = $('#ta').value; return Promise.all(Object.keys(dirty).filter(function (n) { return dirty[n]; }).map(saveFile)); }
$('#ta').addEventListener('input', function () {
  var n = cur; if (!n) return;
  buf[n] = this.value; dirty[n] = true; gutter(); renderFiles(); status('Modification…');
  clearTimeout(timers[n]); timers[n] = setTimeout(function () { saveFile(n); }, 700);
});
$('#ta').addEventListener('scroll', function () { $('#gut').scrollTop = this.scrollTop; });
function ins(t) { var ta = $('#ta'); ta.focus(); if (!document.execCommand('insertText', false, t)) { ta.setRangeText(t, ta.selectionStart, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')); } }
$('#ta').addEventListener('keydown', function (e) {
  if (e.key === 'Tab') { e.preventDefault(); ins('  '); }
  else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    var v = this.value, s = this.selectionStart, ls = s ? v.lastIndexOf('\n', s - 1) + 1 : 0, line = v.slice(ls, s), ind = /^[ \t]*/.exec(line)[0];
    if (/[{(\[]\s*$/.test(line)) ind += '  ';
    e.preventDefault(); ins('\n' + ind);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (cur) { buf[cur] = this.value; dirty[cur] = true; saveFile(cur); } }
});
window.onbeforeunload = function () { for (var k in dirty) if (dirty[k]) return 'Modifications non enregistrées'; };
function newFile(kind) {
  var n = prompt(kind === 'html' ? 'Nom du fichier HTML (sans extension) :' : 'Nom du script (sans extension) :'); if (!n) return;
  n = n.trim().replace(/\.(gs|js|html)$/i, '') + (kind === 'html' ? '.html' : '.gs');
  api('newfile', { name: n }).then(function (r) { if (r.error) return alert(r.error); delete buf[n]; loadFiles(n); });
}

/* ---------- recherche dans les fichiers / dans le fichier ouvert ---------- */
function rxEsc(t) { return String(t).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'); }
function allContents() { return Promise.all(files.map(function (f) { if (buf[f.name] !== undefined) return Promise.resolve([f.name, buf[f.name]]); return api('file?name=' + encodeURIComponent(f.name)).then(function (r) { if (!r.error) buf[f.name] = r.content; return [f.name, r.content || '']; }); })); }
var fsT = null;
function fsearch() {
  var q = $('#fsq').value, R = $('#sres');
  if (!q) { R.hidden = true; $('#files').style.display = ''; return; }
  if (cur) buf[cur] = $('#ta').value;
  allContents().then(function (all) {
    var cs = $('#fsc').checked, Q = cs ? q : q.toLowerCase(), defRe = new RegExp('(\\bfunction\\s+' + rxEsc(q) + '\\b|\\b(var|let|const)\\s+' + rxEsc(q) + '\\b)', cs ? '' : 'i'), defs = '', hits = '', nd = 0, n = 0, names = '';
    all.forEach(function (fc) {
      if ((cs ? fc[0] : fc[0].toLowerCase()).indexOf(Q) >= 0) names += '<div class="sr" data-n="' + esc(fc[0]) + '" data-l="0">📄 <b>' + esc(fc[0]) + '</b></div>';
      fc[1].split('\n').forEach(function (ln, i) {
        if ((cs ? ln : ln.toLowerCase()).indexOf(Q) < 0 || n > 300) return; n++;
        var t = ln.trim().slice(0, 90), k = (cs ? t : t.toLowerCase()).indexOf(Q), sn = k >= 0 ? esc(t.slice(0, k)) + '<em>' + esc(t.slice(k, k + q.length)) + '</em>' + esc(t.slice(k + q.length)) : esc(t);
        var row = '<div class="sr" data-n="' + esc(fc[0]) + '" data-l="' + (i + 1) + '"><b>' + esc(fc[0]) + '</b>:' + (i + 1) + ' ' + sn + '</div>';
        if (defRe.test(ln)) { defs += row.replace('<b>', 'ƒ <b>'); nd++; } else hits += row;
      });
    });
    R.innerHTML = (defs ? '<div class="mut" style="padding:4px 6px">Définitions</div>' + defs : '') + (names ? '<div class="mut" style="padding:4px 6px">Fichiers</div>' + names : '') + (hits ? '<div class="mut" style="padding:4px 6px">Occurrences</div>' + hits : '') || '<div class="mut" style="padding:6px">Aucun résultat.</div>';
    R.hidden = false; $('#files').style.display = 'none';
  });
}
$('#fsq').addEventListener('input', function () { clearTimeout(fsT); fsT = setTimeout(fsearch, 250); });
$('#fsc').addEventListener('change', fsearch);
$('#fsq').addEventListener('keydown', function (e) { if (e.key === 'Escape') { this.value = ''; fsearch(); $('#ta').focus(); } else if (e.key === 'Enter') { clearTimeout(fsT); fsearch(); } });
$('#sres').addEventListener('click', function (e) { var d = e.target.closest('.sr'); if (!d) return; var n = d.getAttribute('data-n'), l = +d.getAttribute('data-l'); if (n === cur && l) goLine(l); else openFile(n, l || undefined); });
function fbCount() { var q = $('#fbF').value, v = $('#ta').value; if (!q) { $('#fbK').textContent = ''; return 0; } var cs = $('#fbC').checked, c = (cs ? v : v.toLowerCase()).split(cs ? q : q.toLowerCase()).length - 1; $('#fbK').textContent = c + ' résultat' + (c > 1 ? 's' : ''); return c; }
function fbOpen(rep) { $('#fbar').hidden = false; var ta = $('#ta'), sel = ta.value.slice(ta.selectionStart, ta.selectionEnd); if (sel && sel.indexOf('\n') < 0) $('#fbF').value = sel; (rep ? $('#fbR') : $('#fbF')).focus(); fbCount(); }
function fbGo(dir) {
  var ta = $('#ta'), q = $('#fbF').value; if (!q) return; var cs = $('#fbC').checked, H = cs ? ta.value : ta.value.toLowerCase(), Q = cs ? q : q.toLowerCase(), i;
  if (dir > 0) { i = H.indexOf(Q, ta.selectionEnd); if (i < 0) i = H.indexOf(Q, 0); } else { i = ta.selectionStart > 0 ? H.lastIndexOf(Q, ta.selectionStart - 1) : -1; if (i < 0) i = H.lastIndexOf(Q); }
  if (i < 0) { $('#fbK').textContent = 'Aucun résultat'; return; }
  ta.setSelectionRange(i, i + q.length); var line = ta.value.slice(0, i).split('\n').length; ta.scrollTop = Math.max(0, (line - 5) * LH); fbCount();
}
function fbSet(v) { var ta = $('#ta'); ta.value = v; ta.dispatchEvent(new Event('input')); }
function fbRep() { var ta = $('#ta'), q = $('#fbF').value, cs = $('#fbC').checked, sel = ta.value.slice(ta.selectionStart, ta.selectionEnd); if (!q) return; if ((cs ? sel : sel.toLowerCase()) === (cs ? q : q.toLowerCase())) { var s0 = ta.selectionStart; fbSet(ta.value.slice(0, s0) + $('#fbR').value + ta.value.slice(ta.selectionEnd)); ta.setSelectionRange(s0 + $('#fbR').value.length, s0 + $('#fbR').value.length); } fbGo(1); }
function fbAll() { var q = $('#fbF').value; if (!q) return; var c = fbCount(); fbSet($('#ta').value.replace(new RegExp(rxEsc(q), $('#fbC').checked ? 'g' : 'gi'), function () { return $('#fbR').value; })); $('#fbK').textContent = c + ' remplacement' + (c > 1 ? 's' : ''); }
$('#fbN').onclick = function () { fbGo(1); }; $('#fbP').onclick = function () { fbGo(-1); }; $('#fbS').onclick = fbRep; $('#fbA').onclick = fbAll; $('#fbX').onclick = function () { $('#fbar').hidden = true; $('#ta').focus(); };
$('#fbF').addEventListener('input', fbCount); $('#fbC').addEventListener('change', fbCount);
$('#fbF').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); fbGo(e.shiftKey ? -1 : 1); } });
$('#fbR').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); fbRep(); } });
document.addEventListener('keydown', function (e) {
  var k = (e.key || '').toLowerCase(), m = e.ctrlKey || e.metaKey;
  if (m && e.shiftKey && k === 'f') { e.preventDefault(); $('#fsq').focus(); $('#fsq').select(); }
  else if (m && !e.shiftKey && k === 'f') { e.preventDefault(); fbOpen(false); }
  else if (m && !e.shiftKey && k === 'h') { e.preventDefault(); fbOpen(true); }
  else if (k === 'escape' && !$('#fbar').hidden) { $('#fbar').hidden = true; $('#ta').focus(); }
});
$('#bNewGs').onclick = function () { newFile('gs'); };
$('#bNewHtml').onclick = function () { newFile('html'); };
$('#bRen').onclick = function () {
  if (!cur) return; var n = prompt('Nouveau nom (avec extension) :', cur); if (!n || n === cur) return;
  flush().then(function () { return api('rename', { from: cur, to: n.trim() }); }).then(function (r) {
    if (r.error) return alert(r.error); buf[n.trim()] = buf[cur]; delete buf[cur]; delete dirty[cur]; var t = n.trim(); cur = null; loadFiles(t);
  });
};
$('#bDel').onclick = function () {
  if (!cur || !confirm('Supprimer ' + cur + ' ? (une copie reste dans le dossier .corbeille du projet)')) return;
  var n = cur; clearTimeout(timers[n]); dirty[n] = false;
  api('delete', { name: n }).then(function (r) { if (r.error) return alert(r.error); delete buf[n]; cur = null; loadFiles(); });
};
function norm(n) { n = n.replace(/^.*[\\\/]/, ''); return /\.(gs|js|html|json)\.txt$/i.test(n) ? n.slice(0, -4) : n; }
function importFiles(list) {
  var arr = [].slice.call(list); if (!arr.length) return;
  var exist = arr.map(function (f) { return norm(f.name); }).filter(function (n) { return files.some(function (x) { return x.name === n; }); });
  if (exist.length && !confirm('Remplacer le contenu de : ' + exist.join(', ') + ' ?')) return;
  Promise.all(arr.map(function (f) { return new Promise(function (res) { var fr = new FileReader(); fr.onload = function () { res({ name: f.name, content: String(fr.result) }); }; fr.readAsText(f); }); }))
    .then(function (items) { return api('import', { files: items }); })
    .then(function (r) {
      (r.written || []).forEach(function (n) { delete buf[n]; dirty[n] = false; });
      if (r.skipped && r.skipped.length) alert('Ignorés (extension non reconnue) : ' + r.skipped.join(', '));
      status((r.written || []).length + ' fichier(s) importé(s)'); cur = null; loadFiles((r.written || [])[0]);
    });
}
$('#bImport').onclick = function () { $('#fileIn').click(); };
$('#fileIn').onchange = function () { importFiles(this.files); this.value = ''; };
var dragN = 0;
window.addEventListener('dragenter', function (e) { e.preventDefault(); dragN++; $('#drop').style.display = 'flex'; });
window.addEventListener('dragleave', function () { if (--dragN <= 0) { dragN = 0; $('#drop').style.display = 'none'; } });
window.addEventListener('dragover', function (e) { e.preventDefault(); });
window.addEventListener('drop', function (e) { e.preventDefault(); dragN = 0; $('#drop').style.display = 'none'; if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files); });

/* ---------- exécution ---------- */
function refreshFns() {
  clearTimeout(fnT);
  fnT = setTimeout(function () {
    api('functions').then(function (f) {
      var sel = $('#fnSel'), old = sel.value;
      sel.innerHTML = f.map(function (x) { return '<option>' + esc(x) + '</option>'; }).join('') || '<option value="">(aucune fonction)</option>';
      if (f.indexOf(old) >= 0) sel.value = old; else if (f.indexOf('doGet') < 0 && f.length) sel.value = f[0];
    });
  }, 250);
}
$('#bSave').onclick = function () { if (cur) { buf[cur] = $('#ta').value; dirty[cur] = true; } flush(); };
$('#bRun').onclick = function () {
  var fn = $('#fnSel').value; if (!fn) return alert('Aucune fonction exécutable.');
  if (fn === 'doGet') { var w = window.open('about:blank', '_blank'); flush().then(function () { if (w) w.location = '/dev'; }); return; }
  var args; try { args = JSON.parse($('#args').value || '[]'); if (!Array.isArray(args)) throw 0; } catch (e) { return alert('Arguments : tableau JSON attendu, ex. ["a", 1]'); }
  flush().then(function () { status('Exécution de ' + fn + '…'); return api('call', { fn: fn, args: args }); }).then(function (r) { showResult(fn, r); });
};
var lastRes = '<span class="mut">Aucune exécution pour l\'instant. Choisissez une fonction en haut puis cliquez sur Exécuter.</span>';
function showResult(fn, r) {
  var o = r.out || {}, h = '<h3>' + esc(fn) + '() — ' + r.ms + ' ms ' + (o.ok === false ? '<span class="tag t-error">ERREUR</span>' : '<span class="tag t-info">OK</span>') + '</h3>';
  if (o.ok === false) h += '<pre class="res error">' + esc(o.error) + (o.stack ? '\n' + esc(o.stack) : '') + '</pre>';
  else h += '<div class="mut">Valeur retournée</div><pre class="res">' + esc(JSON.stringify(o.result, null, 2)) + '</pre>';
  if (r.logs && r.logs.length) h += '<div class="mut">Journal d\'exécution</div>' + r.logs.map(function (l) { return '<div class="log ' + l.level + '">' + esc(l.msg) + '</div>'; }).join('');
  lastRes = h; status(fn + ' terminé'); show('Résultat');
}
$('#bCheck').onclick = function () { flush().then(function () { show('Cohérence'); }); };

/* ---------- déploiement ---------- */
$('#bDeploy').onclick = function () {
  flush().then(function () {
    $('#modal').hidden = false; $('#dres').innerHTML = ''; $('#dgo').disabled = false; $('#ddesc').value = '';
    Promise.all([api('check'), api('deployments')]).then(function (a) {
      var iss = a[0], deps = a[1], e = iss.filter(function (i) { return i.level === 'error'; }).length, w = iss.filter(function (i) { return i.level === 'warn'; }).length;
      $('#dcheck').innerHTML = (e ? '<span class="tag t-error">' + e + ' erreur(s)</span>' : '<span class="tag t-info">0 erreur</span>') + (w ? '<span class="tag t-warn">' + w + ' avertissement(s)</span>' : '') +
        (e ? ' <span class="mut">Corrigez-les d\'abord (onglet Cohérence) ; le déploiement reste possible.</span>' : ' <span class="mut">Prêt à déployer.</span>');
      $('#dtarget').innerHTML = '<option value="">Nouveau déploiement</option>' + deps.map(function (d) { return '<option value="' + esc(d.id) + '">Mettre à jour : v' + d.version + ' — ' + esc(d.description || d.id.slice(0, 10)) + '</option>'; }).join('');
    });
  });
};
$('#dclose').onclick = function () { $('#modal').hidden = true; };
$('#dgo').onclick = function () {
  $('#dgo').disabled = true;
  api('deploy', { id: $('#dtarget').value, description: $('#ddesc').value }).then(function (r) {
    $('#dgo').disabled = false; if (r.error) return alert(r.error);
    var url = location.origin + r.url;
    $('#dres').innerHTML = '<p><b>Déployé : version ' + r.version + '</b></p><input id="durl" readonly value="' + esc(url) + '"><div class="row"><a class="btn primary" target="_blank" href="' + esc(r.url) + '">Ouvrir</a><button id="dcopy">Copier le lien</button></div>';
    $('#dcopy').onclick = function () { var i = $('#durl'); i.select(); try { document.execCommand('copy'); status('Lien copié'); } catch (e) { } };
    if (TAB === 'Déploiements') show(TAB);
  });
};

/* ---------- panneau du bas ---------- */
var TABS = ['Journal', 'Résultat', 'Cohérence', 'Déploiements', 'Feuilles', 'Propriétés', 'Mails', 'État'];
function tabs() { $('#tabs').innerHTML = TABS.map(function (t) { return '<button data-t="' + t + '" class="' + (t === TAB ? 'on' : '') + '">' + t + '</button>'; }).join(''); }
$('#tabs').onclick = function (e) { var b = e.target.closest('button'); if (b) show(b.getAttribute('data-t')); };
function fmtCell(v) { if (v && typeof v === 'object' && v.__date) return new Date(v.__date).toLocaleString('fr-FR'); return esc(v === null || v === undefined ? '' : v); }
function show(t) {
  TAB = t; tabs(); var m = $('#pane');
  if (t === 'Journal') {
    m.innerHTML = '<div style="margin-bottom:6px"><button id="bclr">Vider le journal</button> <button id="brst">Réinitialiser les données de test</button></div><div id="logs"></div>';
    $('#logs').innerHTML = logsHtml;
    $('#bclr').onclick = function () { api('clearlogs', {}).then(function () { logsHtml = ''; since = 0; show('Journal'); }); };
    $('#brst').onclick = function () { if (confirm('Réinitialiser les feuilles et propriétés depuis seed.json ?')) api('reset', {}).then(function () { status('Données réinitialisées'); }); };
    poll();
  } else if (t === 'Résultat') m.innerHTML = lastRes;
  else if (t === 'Cohérence') {
    m.innerHTML = 'Analyse…';
    api('check').then(function (r) {
      m.innerHTML = r.map(function (i) { return '<div class="log issue" data-f="' + esc(i.file) + '" data-l="' + i.line + '"><span class="tag t-' + i.level + '">' + i.level + '</span>' + (i.file ? '<b>' + esc(i.file) + (i.line ? ':' + i.line : '') + '</b> — ' : '') + esc(i.msg) + '</div>'; }).join('');
      m.onclick = function (e) { var d = e.target.closest('.issue'); if (!d) return; var f = d.getAttribute('data-f'); if (f && files.some(function (x) { return x.name === f; })) openFile(f, +d.getAttribute('data-l') || 0); };
    });
  } else if (t === 'Déploiements') {
    api('deployments').then(function (deps) {
      if (!deps.length) { m.innerHTML = '<span class="mut">Aucun déploiement. Cliquez sur « Déployer… ».</span>'; return; }
      m.innerHTML = '<table><tr><th>Version</th><th>Description</th><th>Mis à jour</th><th>Lien</th><th></th></tr>' + deps.map(function (d) {
        return '<tr><td>v' + d.version + '</td><td>' + esc(d.description) + '</td><td>' + new Date(d.updated).toLocaleString('fr-FR') + '</td><td><a target="_blank" href="' + esc(d.url) + '">' + esc(location.origin + d.url) + '</a></td><td><button data-del="' + esc(d.id) + '">Supprimer</button></td></tr>';
      }).join('') + '</table>';
      m.onclick = function (e) { var b = e.target.closest('[data-del]'); if (b && confirm('Supprimer ce déploiement ? Son lien cessera de fonctionner.')) api('undeploy', { id: b.getAttribute('data-del') }).then(function () { show('Déploiements'); }); };
    });
  } else if (t === 'Feuilles') {
    api('state').then(function (s) {
      var h = '';
      Object.keys(s.spreadsheets).forEach(function (id) {
        var ss = s.spreadsheets[id]; h += '<h3>' + esc(ss.name) + ' <small class="mut">' + esc(id) + (s.activeId === id ? ' · actif' : '') + '</small></h3>';
        ss.sheets.forEach(function (sh) {
          h += '<div><b>' + esc(sh.name) + '</b> <span class="mut">(' + sh.data.length + ' lignes)</span></div><div style="overflow:auto"><table>' +
            sh.data.slice(0, 200).map(function (r, i) { return '<tr><th>' + (i + 1) + '</th>' + r.map(function (c) { return '<td>' + fmtCell(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</table></div>';
        });
      });
      m.innerHTML = h || '<span class="mut">Aucun classeur. Ajoutez-en dans seed.json (voir le fichier du projet) ou ils seront créés vides à la première utilisation.</span>';
    });
  } else if (t === 'Propriétés') {
    api('state').then(function (s) {
      var h = '';
      ['script', 'user', 'document'].forEach(function (k) { h += '<h3>Propriétés ' + k + '</h3><table>' + Object.keys(s.props[k] || {}).map(function (p) { return '<tr><td>' + esc(p) + '</td><td>' + esc(s.props[k][p]) + '</td></tr>'; }).join('') + '</table>'; });
      h += '<h3>Déclencheurs enregistrés</h3><pre class="res">' + esc(JSON.stringify(s.triggers, null, 1)) + '</pre>'; m.innerHTML = h;
    });
  } else if (t === 'Mails') {
    api('state').then(function (s) { m.innerHTML = '<h3>E-mails interceptés (jamais envoyés)</h3>' + ((s.mails || []).map(function (x) { return '<div class="log"><b>' + esc(x.to) + '</b> — ' + esc(x.subject) + '\n' + esc(x.body || x.html || '') + '</div>'; }).join('') || '<span class="mut">Aucun.</span>'); });
  } else if (t === 'État') {
    api('state').then(function (s) { m.innerHTML = '<div class="mut">État persistant (feuilles, propriétés, cache) — modifiable.</div><textarea id="raw" style="width:100%;height:200px;font:12px ui-monospace,monospace">' + esc(JSON.stringify(s, null, 1)) + '</textarea><p><button id="bsr">Enregistrer l\'état</button></p>'; $('#bsr').onclick = function () { var v; try { v = JSON.parse($('#raw').value); } catch (e) { return alert('JSON invalide'); } api('state', v).then(function () { status('État enregistré'); }); }; });
  }
}
function poll() {
  api('logs?since=' + since).then(function (r) {
    since = r.next;
    if (r.logs.length) {
      logsHtml = r.logs.map(function (l) { return '<div class="log ' + l.level + '">' + new Date(l.ts).toTimeString().slice(0, 8) + '  ' + esc(l.msg) + '</div>'; }).reverse().join('') + logsHtml;
      if (TAB === 'Journal' && $('#logs')) $('#logs').innerHTML = logsHtml;
    }
  }).catch(function () { });
}
setInterval(function () { if (TAB === 'Journal') poll(); }, 1500);
var PL = [];
function loadProjs() { return api('projects').then(function (r) { PID = r.current; PL = r.list; var s = $('#projSel'); s.innerHTML = r.list.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === r.current ? ' selected' : '') + '>' + esc(p.name) + (p.boundName ? ' — classeur « ' + esc(p.boundName) + ' »' : '') + '</option>'; }).join(''); var c = r.list.filter(function (x) { return x.id === r.current; })[0]; $('#proj').textContent = c && c.boundName ? '· lié au classeur « ' + c.boundName + ' »' : '· projet autonome'; $('#aDev').href = '/dev?p=' + encodeURIComponent(PID); }); }
function goProj(id) { try { localStorage.setItem('gm_proj', id); } catch (e) { } location.search = '?p=' + encodeURIComponent(id); }
$('#projSel').onchange = function () { goProj(this.value); };
function projDlg() {
  $('#pmodal').hidden = false;
  api('drive_list').then(function (d) {
    var sheets = d.items.filter(function (i) { return i.type === 'sheet'; });
    var opts = function (sel) { return '<option value="">— aucun —</option>' + sheets.map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === sel ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join(''); };
    $('#pnb').innerHTML = '<option value="">Autonome (non lié)</option>' + sheets.map(function (x) { return '<option value="' + esc(x.id) + '">Lié à : ' + esc(x.name) + '</option>'; }).join('');
    $('#plist').innerHTML = '<table><tr><th>Projet</th><th>Classeur lié</th><th>Fichiers</th><th></th></tr>' + PL.filter(function (p) { var q = ($('#pq').value || '').toLowerCase(); return !q || p.name.toLowerCase().indexOf(q) >= 0; }).map(function (p) { return '<tr><td><b>' + esc(p.name) + '</b>' + (p.id === PID ? ' <span class="tag t-info">ouvert</span>' : '') + '</td><td><select data-bind="' + esc(p.id) + '">' + opts(p.boundTo) + '</select></td><td>' + p.files + '</td><td style="white-space:nowrap">' + (p.id !== PID ? '<button data-open="' + esc(p.id) + '">Ouvrir</button> ' : '') + '<button data-ren="' + esc(p.id) + '" data-n="' + esc(p.name) + '">Renommer</button>' + (p.id !== 'main' ? ' <button data-del="' + esc(p.id) + '" data-n="' + esc(p.name) + '">Supprimer</button>' : '') + '</td></tr>'; }).join('') + '</table>';
  });
}
$('#bProj').onclick = projDlg; $('#pclose').onclick = function () { $('#pmodal').hidden = true; };
$('#plist').addEventListener('change', function (e) { var s = e.target.closest('select[data-bind]'); if (s) api('project_bind', { id: s.dataset.bind, boundTo: s.value }).then(function (r) { if (r.error) alert(r.error); loadProjs().then(projDlg); }); });
$('#plist').addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return;
  if (b.dataset.open) goProj(b.dataset.open);
  else if (b.dataset.ren) { var n = prompt('Nouveau nom du projet :', b.dataset.n); if (n) api('project_rename', { id: b.dataset.ren, name: n }).then(function () { loadProjs().then(projDlg); }); }
  else if (b.dataset.del) { if (confirm('Supprimer le projet « ' + b.dataset.n + ' » avec tous ses fichiers et déploiements ?')) api('project_delete', { id: b.dataset.del }).then(function (r) { if (r.error) alert(r.error); if (b.dataset.del === PID) goProj('main'); else loadProjs().then(projDlg); }); } });
$('#pnc').onclick = function () { api('project_new', { name: $('#pnn').value, boundTo: $('#pnb').value || null }).then(function (r) { if (r.error) { alert(r.error); return; } goProj(r.id); }); };
loadProjs();
tabs(); show('Journal'); loadFiles().then(refreshFns);
</script></body></html>`;
}

// ───────────────────────── Commandes ─────────────────────────
function cmdInit() {
  fs.mkdirSync(ROOT, { recursive: true });
  const w = (n, c) => { const p = path.join(ROOT, n); if (fs.existsSync(p)) { console.log('existe déjà : ' + n); return; } fs.writeFileSync(p, c); console.log('créé : ' + n); };
  w('Code.gs', `const SHEET_ID = 'DEMO_SHEET_ID';

function doGet(e) {
  const t = HtmlService.createTemplateFromFile('index');
  t.titre = 'Démo DnKCO';
  t.params = e.parameter;
  return t.evaluate().setTitle('Démo GAS Manager').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function doPost(e) {
  const data = JSON.parse(e.postData.contents);
  return ContentService.createTextOutput(JSON.stringify({ ok: true, recu: data })).setMimeType(ContentService.MimeType.JSON);
}

function include(nom) {
  return HtmlService.createHtmlOutputFromFile(nom).getContent();
}

function getRows() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName('Recettes');
  const v = sh.getDataRange().getValues();
  const tz = Session.getScriptTimeZone();
  return v.slice(1).map(r => ({
    date: r[0] instanceof Date ? Utilities.formatDate(r[0], tz, 'dd/MM/yyyy') : String(r[0]),
    kiosque: r[1], montant: r[2]
  }));
}

function addRow(form) {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName('Recettes');
  sh.appendRow([new Date(), form.kiosque, Number(form.montant)]);
  Logger.log('Ligne ajoutée : ' + form.kiosque);
  return getRows();
}
`);
  w('index.html', `<!DOCTYPE html>
<html>
<head>
  <base target="_top">
  <?!= include('style') ?>
</head>
<body>
  <h1><?= titre ?></h1>
  <form id="f" onsubmit="envoyer(event)">
    <input name="kiosque" placeholder="Kiosque" required>
    <input name="montant" type="number" placeholder="Montant" required>
    <button>Ajouter</button>
  </form>
  <table id="t"></table>
  <script>
    function afficher(rows) {
      document.getElementById('t').innerHTML = rows.map(r => '<tr><td>' + r.date + '</td><td>' + r.kiosque + '</td><td>' + r.montant + '</td></tr>').join('');
    }
    function envoyer(ev) {
      ev.preventDefault();
      google.script.run.withSuccessHandler(afficher).withFailureHandler(e => alert(e.message)).addRow(ev.target);
    }
    google.script.run.withSuccessHandler(afficher).getRows();
  </script>
</body>
</html>
`);
  w('style.html', `<style>body{font:16px system-ui;margin:20px}td{padding:4px 10px;border-bottom:1px solid #ddd}input{padding:6px}</style>\n`);
  w('appsscript.json', JSON.stringify({ timeZone: 'Africa/Brazzaville', runtimeVersion: 'V8', webapp: { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' } }, null, 2) + '\n');
  w('seed.json', JSON.stringify({ spreadsheets: { DEMO_SHEET_ID: { name: 'Recettes démo', sheets: { Recettes: [['Date', 'Kiosque', 'Montant'], ['01/11/2026', 'Kiosque Centre', 15000], ['02/11/2026', 'Kiosque Gare', 22500]] } } } }, null, 2) + '\n');
  console.log('\nLancez :  gas-manager ' + (OPT._[0] || '.') + '   (ou node gas_manager.js ...)   puis ouvrez ' + BASE_URL + '/');
}
function cmdCheck() {
  const issues = checkProject(scanProject());
  for (const i of issues) console.log((i.level === 'error' ? col('31', 'ERREUR ') : i.level === 'warn' ? col('33', 'ATTENTION ') : col('36', 'INFO ')) + (i.file ? i.file + (i.line ? ':' + i.line : '') + ' — ' : '') + i.msg);
  const nerr = issues.filter(i => i.level === 'error').length;
  console.log('\n' + (nerr ? nerr + ' erreur(s) à corriger avant déploiement.' : 'Aucune erreur bloquante.'));
  process.exit(nerr ? 1 : 0);
}
function cmdRun() {
  if (!RUN_FN) { console.error('Usage : run <fonction> [args-json]'); process.exit(2); }
  const P = scanProject(); loadState(P);
  let args; try { args = JSON.parse(RUN_ARGS); } catch (e) { console.error('args JSON invalide'); process.exit(2); }
  const { out, ms } = execute('run ' + RUN_FN, 'run', { fn: RUN_FN, args });
  for (const l of LOGBUF) if (l.kind === 'script') console.log((l.level === 'error' ? col('31', 'ERR ') : l.level === 'warn' ? col('33', 'WARN ') : '') + l.msg);
  console.log(JSON.stringify(out, null, 2)); console.log('(' + ms + ' ms)');
  process.exit(out.ok === false ? 1 : 0);
}
function seedProject() {
  const seed = process.env.GAS_MANAGER_SEED || path.join(path.dirname(SELF), 'seed');
  if (!OPT.cloud || !fs.existsSync(seed)) return;
  fs.mkdirSync(ROOT, { recursive: true }); const P = scanProject();
  if (P.gs.length || Object.keys(P.html).length) return;
  const cp = (a, b) => { fs.mkdirSync(b, { recursive: true }); for (const e of fs.readdirSync(a, { withFileTypes: true })) { const x = path.join(a, e.name), y = path.join(b, e.name); if (e.isDirectory()) cp(x, y); else fs.copyFileSync(x, y); } };
  cp(seed, ROOT); console.log('Projet initial copié depuis ' + seed);
}
function cmdKit() {
  const out = path.resolve(OPT.out || OPT._[0] || 'gas-manager-cloud');
  fs.mkdirSync(path.join(out, 'seed'), { recursive: true });
  fs.copyFileSync(SELF, path.join(out, 'gas_manager.js'));
  let n = 0; if (fs.existsSync(ROOT)) { const files = []; walk(ROOT, files); for (const f of files) { if (fs.realpathSync(f) === SELF) continue; const rel = path.relative(ROOT, f); const d = path.join(out, 'seed', rel); fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(f, d); n++; } }
  fs.writeFileSync(path.join(out, 'seed', '.keep'), '');
  fs.writeFileSync(path.join(out, 'Dockerfile'), CLOUD_DOCKERFILE);
  fs.writeFileSync(path.join(out, '.dockerignore'), 'DEPLOY.md\n.git\nnode_modules\n');
  fs.writeFileSync(path.join(out, 'DEPLOY.md'), CLOUD_DEPLOY_MD);
  fs.writeFileSync(path.join(out, 'fly.toml'), CLOUD_FLY_TOML);
  fs.mkdirSync(path.join(out, 'api'), { recursive: true });
  fs.writeFileSync(path.join(out, 'api', 'index.js'), CLOUD_VERCEL_API);
  fs.writeFileSync(path.join(out, 'vercel.json'), CLOUD_VERCEL_JSON);
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'gas-manager-cloud', private: true, engines: { node: '>=18' }, scripts: { start: 'node gas_manager.js serve' } }, null, 2) + '\n');
  console.log('Kit cloud écrit dans : ' + out + '  (' + n + ' fichier(s) de votre projet inclus comme projet initial)');
  console.log('Lisez ' + path.join(out, 'DEPLOY.md') + ' (Cloud Run, Fly.io, Render, VPS, Vercel).');
}
const CLOUD_VERCEL_API = [
  "process.env.GAS_MANAGER_CLOUD = process.env.GAS_MANAGER_CLOUD || '1';", "process.env.GAS_MANAGER_DIR = process.env.GAS_MANAGER_DIR || '/tmp/projet';",
  "process.env.GAS_MANAGER_DATA = process.env.GAS_MANAGER_DATA || '/tmp/gm_data';", "process.env.GAS_MANAGER_SEED = process.env.GAS_MANAGER_SEED || require('path').join(__dirname, '..', 'seed');",
  "module.exports = require('../gas_manager.js').handler;", ''].join('\n');
const CLOUD_VERCEL_JSON = JSON.stringify({ version: 2, functions: { 'api/index.js': { maxDuration: 60, includeFiles: 'seed/**' } }, rewrites: [{ source: '/(.*)', destination: '/api/index' }] }, null, 2) + '\n';
const CLOUD_DOCKERFILE = [
  'FROM node:22-slim', 'WORKDIR /app', 'COPY gas_manager.js ./', 'COPY seed ./seed',
  'RUN mkdir -p /data && chown -R node:node /data /app',
  'ENV GAS_MANAGER_CLOUD=1 GAS_MANAGER_DIR=/data/projet GAS_MANAGER_DATA=/data/gm_data GAS_MANAGER_SEED=/app/seed NODE_ENV=production',
  'USER node', 'EXPOSE 8080', 'CMD ["node", "gas_manager.js", "serve"]', ''].join('\n');
const CLOUD_FLY_TOML = [
  'app = "gas-manager-CHANGEZ-MOI"', 'primary_region = "cdg"', '', '[build]', '', '[env]', '  PORT = "8080"', '  GAS_MANAGER_TZ = "Africa/Brazzaville"', '',
  '[mounts]', '  source = "data"', '  destination = "/data"', '',
  '[http_service]', '  internal_port = 8080', '  force_https = true', '  auto_stop_machines = "off"', '  auto_start_machines = true', '  min_machines_running = 1', '',
  '  [http_service.checks]', '    [http_service.checks.health]', '      path = "/healthz"', '      interval = "30s"', '      timeout = "5s"', '      grace_period = "10s"', ''].join('\n');
const CLOUD_DEPLOY_MD = String.raw`# Déployer GAS Manager sur Internet

GAS Manager garde son état (fichiers du Drive, utilisateurs, déploiements) dans des fichiers du dossier /data.
Règles (options A à C, avec disque) :
  1. UNE SEULE instance (état en mémoire + fichiers) : max-instances = 1.
  2. Un disque / volume PERSISTANT monté sur /data, sinon tout est perdu à chaque redémarrage.
  (Sans disque, par ex. Vercel : voir l'option D, stockage externe.)
  3. Facultatif : GAS_MANAGER_ADMIN_CODE fixe le code initial du super admin (sinon un code initial interne, à changer dès la première connexion). Il se change ensuite dans l'interface.
  4. HTTPS est fourni par la plateforme (les cookies de session passent en « Secure » automatiquement).

## Sans installateur : le fichier gas_manager.js suffit
Aucun installateur n'est nécessaire sur la plateforme. Un dossier contenant UNIQUEMENT ces deux fichiers suffit :
  - gas_manager.js
  - package.json :  {"name":"gas-manager","private":true,"scripts":{"start":"node gas_manager.js serve --cloud"}}
Variables : PORT (fournie par la plateforme), GAS_MANAGER_DIR et GAS_MANAGER_DATA (dossiers sur le disque persistant), GAS_MANAGER_ADMIN_CODE.
La commande « node gas_manager.js kit <dossier> » prépare en plus Dockerfile, fly.toml et le dossier Vercel, mais elle est facultative.

En ligne (mode cloud), l'éditeur de code (/) est accessible APRÈS connexion, uniquement au super admin.
Les autres utilisateurs n'ont accès qu'au Drive, aux feuilles et aux formulaires qu'on leur partage.

## Option A — Google Cloud Run (avec un bucket Cloud Storage comme volume)
    gcloud config set project VOTRE_PROJET
    gcloud storage buckets create gs://VOTRE_BUCKET --location=europe-west1
    gcloud run deploy gas-manager --source . --region europe-west1 --allow-unauthenticated       --execution-environment gen2 --min-instances 1 --max-instances 1 --memory 512Mi       --set-env-vars GAS_MANAGER_ADMIN_CODE=VOTRE_CODE,GAS_MANAGER_TZ=Africa/Brazzaville       --add-volume name=data,type=cloud-storage,bucket=VOTRE_BUCKET       --add-volume-mount volume=data,mount-path=/data
  - Donnez au compte de service du service le rôle « Storage Object User » sur le bucket
    (sinon l'écriture dans /data échoue).
  - Pour ne pas laisser le code dans la ligne de commande, utilisez Secret Manager : --set-secrets GAS_MANAGER_ADMIN_CODE=NOM_SECRET:latest   (facultatif)
  - Les options gcloud évoluent : en cas d'erreur, consultez « gcloud run deploy --help ».
  - Sans volume, ça démarre mais les données disparaissent à chaque redémarrage.

## Option B — Fly.io (volume simple, le plus facile)
    fly launch --no-deploy --copy-config      # accepte fly.toml fourni, changez le nom de l'app dedans
    fly volumes create data --size 1 --region cdg
    fly secrets set GAS_MANAGER_ADMIN_CODE=VOTRE_CODE
    fly scale count 1
    fly deploy

## Option C — Render / Railway / Koyeb / VPS avec Docker
  - Render : service Web « Docker », ajoutez un « Disk » monté sur /data, variable GAS_MANAGER_ADMIN_CODE, 1 instance.
  - VPS :    docker build -t gas-manager . && docker run -d --restart=always -p 8080:8080 -v gas_manager_data:/data -e GAS_MANAGER_ADMIN_CODE=VOTRE_CODE gas-manager
             puis placez un proxy HTTPS devant (Caddy, nginx) ou utilisez Tailscale Funnel.

## Option D — Vercel (stockage externe obligatoire)
Vercel n'a pas de disque durable : GAS Manager y sauvegarde tout (Drive, comptes, code, déploiements) sous forme d'un
instantané compressé dans une base Redis REST (Upstash, via Vercel Marketplace > Storage).
    1. Dans le projet Vercel : Storage > Create > Upstash Redis. Cela ajoute KV_REST_API_URL et KV_REST_API_TOKEN
       (ou UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN : les deux conviennent).
    2. Facultatif : variable GAS_MANAGER_ADMIN_CODE (sinon un code initial interne : changez-le dès la première connexion).
    3. Dans ce dossier :  npx vercel --prod     (ou importez le dossier depuis GitHub)
  - Plusieurs instances Vercel peuvent tourner en parallèle : en cas d'écritures simultanées, la dernière gagne.
    La présence en direct et « Annuler » sont par instance. Convient à la formation, pas à une charge lourde.
  - Chaque requête vérifie la base (au plus 1 fois / 1,2 s par instance) : surveillez le quota de commandes Upstash.
  - Limites Vercel : durée maxi par requête (vercel.json : 60 s, à baisser à 10 si votre offre le refuse), corps 4,5 Mo.
  - Le même mécanisme (KV_REST_API_URL + KV_REST_API_TOKEN) fonctionne sur n'importe quelle plateforme sans disque.

## Vérifier
  https://VOTRE-URL/healthz  doit répondre « ok », puis https://VOTRE-URL/ → connexion (admin + votre code).
`;
let INITED = false;
function initServer() { if (INITED) return; INITED = true; seedProject(); ensureStarter(); loadDeps(); const P = scanProject(); loadState(P); }
// ── Stockage externe (Vercel, fonctions sans disque durable) : instantané compressé dans un KV REST (Upstash / Vercel KV) ──
const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KV_ON = !!(KV_URL && KV_TOKEN), KV_KEY = process.env.GAS_MANAGER_KV_PREFIX || 'gm';
let KV_VER = null, KV_HASH = null, KV_LAST = 0, LOCK = Promise.resolve();
async function kvPipe(cmds) {
  const r = await fetch(KV_URL.replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('KV HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const j = await r.json(); j.forEach(x => { if (x && x.error) throw new Error('KV : ' + x.error); }); return j.map(x => x.result);
}
function walkAll(dir, out) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walkAll(f, out); else if (!e.name.endsWith('.tmp')) out.push(f); } }
function snapFiles() {
  const files = {}, add = (tag, base, list) => list.sort().forEach(f => { files[tag + '/' + path.relative(base, f).split(path.sep).join('/')] = fs.readFileSync(f).toString('base64'); });
  const pl = []; if (fs.existsSync(ROOT)) walk(ROOT, pl); add('p', ROOT, pl);
  const dl = []; if (fs.existsSync(DATA_DIR)) walkAll(DATA_DIR, dl); add('d', DATA_DIR, dl);
  return files;
}
function unsnap(files) {
  const pl = [], dl = []; if (fs.existsSync(ROOT)) walk(ROOT, pl); if (fs.existsSync(DATA_DIR)) walkAll(DATA_DIR, dl);
  pl.concat(dl).forEach(f => { try { fs.unlinkSync(f); } catch (e) { /* */ } });
  Object.keys(files).forEach(k => { const i = k.indexOf('/'), base = k.slice(0, i) === 'p' ? ROOT : DATA_DIR, full = path.join(base, k.slice(i + 1)); if (!full.startsWith(base + path.sep)) return; fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, Buffer.from(files[k], 'base64')); });
}
async function kvIn() {
  const now = Date.now(); if (KV_VER !== null && now - KV_LAST < 1200) return; KV_LAST = now;
  const meta = (await kvPipe([['GET', KV_KEY + ':meta']]))[0];
  if (!meta) { if (KV_VER === null) KV_VER = 0; return; }
  const m = JSON.parse(meta); if (m.ver === KV_VER) return;
  let blob = ''; for (let i = 0; i < m.n; i++) blob += (await kvPipe([['GET', KV_KEY + ':c' + i]]))[0] || '';
  unsnap(JSON.parse(zlib.gunzipSync(Buffer.from(blob, 'base64')).toString('utf8')));
  KV_VER = m.ver; KV_HASH = m.hash; UDB = null; INITED = false;
}
async function kvOut() {
  const json = JSON.stringify(snapFiles()), hash = crypto.createHash('sha1').update(json).digest('hex'); if (hash === KV_HASH) return;
  const blob = zlib.gzipSync(json).toString('base64'), CH = 300000, n = Math.max(1, Math.ceil(blob.length / CH)), ver = Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  for (let i = 0; i < n; i++) await kvPipe([['SET', KV_KEY + ':c' + i, blob.slice(i * CH, (i + 1) * CH)]]);
  await kvPipe([['SET', KV_KEY + ':meta', JSON.stringify({ ver, n, hash })]]); KV_VER = ver; KV_HASH = hash; KV_LAST = Date.now();
}
function readBody(req, cb) {
  if (req.readableEnded && req.body !== undefined) { const b = req.body; return cb(Buffer.isBuffer(b) ? b : Buffer.from(typeof b === 'string' ? b : JSON.stringify(b))); }
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => cb(Buffer.concat(chunks)));
}
function onRequest(req, res) {
  const strictHost = ['127.0.0.1', 'localhost', '::1'].includes(OPT.host);
  const loop = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
  const remote = !loop || !!req.headers['x-forwarded-for'] || !!req.headers['tailscale-funnel-request'];
  if (strictHost && remote && !OPT.funnel) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Hôte refusé (utilisez http://localhost:' + OPT.port + ' ; pour un accès Internet : gas-manager --funnel)'); return; }
  readBody(req, body => {
    const work = () => {
      REQ_REMOTE = OPT.funnel && remote;
      REQ_HOST = REQ_REMOTE ? String(req.headers['x-forwarded-host'] || req.headers.host || '') : null;
      REQ_ORIGIN = REQ_REMOTE ? String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() + '://' + REQ_HOST : null;
      let r;
      try {
        const u = new URL(req.url, 'http://localhost:' + OPT.port), hd = {};
        Object.keys(req.headers).forEach(k => { hd[k] = req.headers[k]; });
        r = dispatch(req.method, u, hd, body);
      } catch (e) { pushLog('exec', 'error', 'Erreur serveur : ' + (e.stack || e)); r = resp(500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Erreur interne : ' + e.message); }
      return r;
    };
    const send = r => { const h = Object.assign({}, r.headers); if (!h['Content-Length']) h['Content-Length'] = r.body.length; res.writeHead(r.status, h); res.end(req.method === 'HEAD' ? undefined : r.body); };
    if (!KV_ON) { initServer(); return send(work()); }
    if (req.url === '/healthz') return send(resp(200, { 'Content-Type': 'text/plain' }, 'ok'));
    LOCK = LOCK.then(async () => {
      let r; try { await kvIn(); initServer(); r = work(); await kvOut(); } catch (e) { r = resp(500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Erreur de stockage externe : ' + e.message); }
      send(r);
    });
  });
}
function cmdServe() {
  if (OPT.cloud && !KV_ON && process.env.VERCEL) console.warn('ATTENTION : KV_REST_API_URL / KV_REST_API_TOKEN absents — sur Vercel, les données ne seront pas conservées.');
  initServer();
  const server = http.createServer(onRequest);
  setInterval(() => extTick(false), 20000);
  setTimeout(() => autoBackup(), 5000); setInterval(() => autoBackup(), 6 * 3600e3);
  server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? 'Port ' + OPT.port + ' déjà utilisé (--port pour en changer).' : e.message); process.exit(1); });
  server.listen(OPT.port, OPT.host, () => {
    console.log(col('32', 'GAS Manager') + ' — projet : ' + ROOT);
    console.log('  Éditeur   : ' + BASE_URL + '/        (collez vos scripts ici)');
    console.log('  Test      : ' + BASE_URL + '/dev     (code courant)');
    console.log('  Déployé   : ' + BASE_URL + '/exec    (après « Déployer… »)');
    if (OPT.host === '0.0.0.0') {
      console.log(col('33', '  ATTENTION : --lan rend l\'éditeur accessible à tout le réseau local.'));
      for (const L of Object.values(os.networkInterfaces())) for (const a of L) if (a.family === 'IPv4' && !a.internal) console.log('  Réseau    : http://' + a.address + ':' + OPT.port + '/');
    }
    if (OPT.cloud) console.log(col('33', '  Mode cloud : écoute sur ' + OPT.host + ':' + OPT.port + '. Éditeur accessible au super admin connecté ; Drive après connexion ; apps /exec et formulaires publics. Instance unique + volume persistant requis.'));
    else if (OPT.funnel) console.log(col('33', '  Mode Internet (--funnel) : hors localhost, seules les apps DÉPLOYÉES (/exec, /macros/s/<id>/exec) sont accessibles ; l\'éditeur et /dev restent locaux.') + '\n  Puis :  tailscale funnel --bg ' + OPT.port);
    console.log('  État      : ' + STATE_FILE + '\n  Ctrl+C pour arrêter.\n');
  });
}
if (require.main === module) {
if (CMD === 'init') cmdInit();
else if (CMD === 'check') cmdCheck();
else if (CMD === 'run') cmdRun();
else if (CMD === 'kit') cmdKit();
else cmdServe();
}
else { module.exports = onRequest; module.exports.handler = onRequest; module.exports.default = onRequest; }
