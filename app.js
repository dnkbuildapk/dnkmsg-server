<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DnK Payment</title>
<meta name="theme-color" content="#1d3a8a">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="DnK Payment">
<link rel="apple-touch-icon" id="appleIcon">
<script>
// MANIFEST integre : les adresses doivent etre absolues, il est donc construit ici
(() => {
  const icon = size => {
    const c = document.createElement('canvas'); c.width = c.height = size;
    const x = c.getContext('2d'), u = size / 48;
    x.fillStyle = '#1d3a8a'; x.fillRect(0, 0, size, size);
    x.fillStyle = '#ffffff'; x.fillRect(11 * u, 15 * u, 26 * u, 19 * u);
    x.fillStyle = '#1d3a8a'; x.fillRect(28 * u, 21 * u, 9 * u, 7 * u);
    x.fillStyle = '#ffffff'; x.fillRect(31 * u, 23 * u, 3 * u, 3 * u);
    return c.toDataURL('image/png');
  };
  const page = location.href.split(/[?#]/)[0], big = icon(512), small = icon(192);
  const manifest = {
    id: page, name: 'DnK Payment', short_name: 'DnK Payment', lang: 'fr',
    start_url: page, scope: new URL('./', page).href, display: 'standalone',
    background_color: '#f5f8ff', theme_color: '#1d3a8a',
    icons: [
      { src: small, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: big, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: big, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  };
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = 'data:application/manifest+json,' + encodeURIComponent(JSON.stringify(manifest));
  document.head.appendChild(link);
  document.getElementById('appleIcon').href = small;
})();
</script>
<style>
:root{--n:#1d3a8a;--n2:#2c4fb0;--c:#e8eefc;--f:#f5f8ff;--b:#d5def5;--w:#fff}
*{box-sizing:border-box;margin:0;padding:0;font-family:Roboto,system-ui,sans-serif}
body{background:var(--f);color:var(--n);min-height:100vh}
[hidden]{display:none!important}
svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:100px;background:var(--n);color:var(--w);padding:12px 22px;font-size:14px;font-weight:600;cursor:pointer}
button:hover{background:var(--n2)}button:disabled{opacity:.6}
button.tonal{background:var(--c);color:var(--n)}
button.small{padding:7px 14px;font-size:13px}
label{display:block;font-size:13px;font-weight:600}
input,select{display:block;width:100%;margin-top:6px;padding:13px 14px;border:1.5px solid var(--b);border-radius:14px;background:var(--w);color:var(--n);font-size:15px;outline:0}
input:focus,select:focus{border-color:var(--n2);box-shadow:0 0 0 3px var(--c)}
input[type=checkbox]{display:inline;width:18px;height:18px;margin:0 8px 0 0;vertical-align:middle;accent-color:var(--n)}
.card{background:var(--w);border-radius:24px;padding:22px;box-shadow:0 2px 12px #1d3a8a14;margin-bottom:18px}
#login{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;background:linear-gradient(150deg,var(--n),var(--n2))}
#who{text-align:center;font-size:14px;overflow-wrap:anywhere}
#otp{display:flex;gap:10px;justify-content:center;position:relative}
#otp span{width:58px;height:64px;display:grid;place-items:center;font-size:30px;border:1.5px solid var(--b);border-radius:14px}
#otp:focus-within span.cur{border-color:var(--n2);box-shadow:0 0 0 3px var(--c)}
#otp input{position:absolute;inset:0;height:100%;margin:0;opacity:0;font-size:16px}
#otpState{text-align:center;font-size:13px;min-height:18px}
#stepId input{text-align:center;margin:0}
.step{display:grid;gap:14px;max-width:420px}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.checks{display:grid;gap:12px}
.find{display:flex;align-items:center;gap:10px;background:var(--w);border:1.5px solid var(--b);border-radius:100px;padding:0 18px;margin-bottom:18px}
.find input{border:0;box-shadow:none!important;margin:0;background:transparent}
.count{font-size:12px;margin-top:10px}
#login form{width:100%;max-width:400px;display:grid;gap:16px;border-radius:32px;padding:32px;margin:0}
.logo{width:64px;height:64px;border-radius:20px;background:var(--n);color:var(--w);display:grid;place-items:center;margin:auto}
.logo svg{width:32px;height:32px}
h1{text-align:center;font-size:24px}h2{font-size:20px;margin-bottom:16px}
#app{display:flex;min-height:100vh}
nav{width:240px;background:var(--n);padding:16px 12px;display:flex;flex-direction:column;gap:4px}
nav b{color:var(--w);font-size:18px;padding:8px 14px 18px}
nav button{justify-content:flex-start;background:transparent;white-space:nowrap}
nav button.active{background:var(--w);color:var(--n)}
main{flex:1;padding:24px;min-width:0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;align-items:end}
.stat{margin:0}.stat strong{display:block;font-size:30px;margin-top:6px}
#stats{margin-bottom:18px}
.wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:11px 10px;border-bottom:1px solid var(--c);vertical-align:top}
th{background:var(--c);white-space:nowrap}
td.msg{min-width:280px}
.chip{display:inline-block;border-radius:8px;padding:4px 10px;font-size:11px;font-weight:700;background:var(--c)}
.chip.ok{background:var(--n);color:var(--w)}
.chip.warn{background:var(--w);border:1.5px solid var(--n)}
#toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:var(--w);border:2px solid var(--n);border-radius:16px;padding:13px 20px;box-shadow:0 8px 24px #1d3a8a33;max-width:92vw;z-index:9}
#bar,#scrim{display:none}
.overlay{position:fixed;inset:0;z-index:8;background:#1d3a8a66;display:grid;place-items:center;padding:16px}
.overlay .card{width:100%;max-width:380px;display:grid;gap:14px;text-align:center;margin:0}
#install{position:fixed;left:12px;right:12px;bottom:12px;z-index:10;max-width:440px;margin:auto;display:flex;gap:10px;align-items:center;flex-wrap:wrap;border:2px solid var(--n)}
#install p{flex:1;min-width:180px;font-size:14px}
.otp{display:flex;gap:10px;justify-content:center;position:relative}
.otp span{width:58px;height:64px;display:grid;place-items:center;font-size:30px;border:1.5px solid var(--b);border-radius:14px}
.otp:focus-within span.cur{border-color:var(--n2);box-shadow:0 0 0 3px var(--c)}
.otp input{position:absolute;inset:0;height:100%;margin:0;opacity:0;font-size:16px}
@media(max-width:720px){
#app{display:block}
#bar{display:flex;align-items:center;gap:12px;position:sticky;top:0;z-index:5;height:64px;padding:0 12px;background:var(--n);color:var(--w)}
#bar button{width:44px;height:44px;padding:0;background:transparent}
#bar span{font-size:19px;font-weight:600}
nav{position:fixed;top:0;bottom:0;left:0;width:min(300px,84vw);z-index:7;overflow-y:auto;border-radius:0 24px 24px 0;transform:translateX(-100%);visibility:hidden;transition:transform .25s,visibility .25s}
nav button{flex:none}
#app.open nav{transform:none;visibility:visible;box-shadow:8px 0 30px #1d3a8a55}
#app.open #scrim{display:block;position:fixed;inset:0;z-index:6;background:#1d3a8a66}
main{padding:14px}
}
</style>
</head>
<body>

<section id="login">
  <form class="card" id="stepId">
    <div class="logo" data-i="wallet"></div>
    <h1>DnK Payment</h1>
    <input name="identifiant" autocomplete="username" placeholder="Numéro de téléphone ou email" aria-label="Numéro de téléphone ou email" required>
    <button data-i="lock">Se connecter</button>
  </form>
  <form class="card" id="stepCode" hidden>
    <div class="logo" data-i="lock"></div>
    <h1>Code de vérification</h1>
    <p id="who"></p>
    <div id="otp"><span></span><span></span><span></span><span></span>
      <input id="code" type="tel" inputmode="numeric" maxlength="4" autocomplete="one-time-code" aria-label="Code à 4 chiffres">
    </div>
    <p id="otpState" role="status"></p>
    <button type="button" class="tonal" id="back">Retour</button>
  </form>
</section>

<div id="app" hidden>
  <header id="bar"><button type="button" id="burger" data-i="menu" aria-label="Ouvrir le menu" aria-controls="nav" aria-expanded="false"></button><span id="title"></span></header>
  <div id="scrim"></div>
  <nav id="nav"><b>DnK Payment</b></nav>
  <main id="main"></main>
</div>
<div class="overlay" id="confirmBox" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" hidden>
  <div class="card">
    <h2 id="confirmTitle" style="margin:0">Confirmation</h2>
    <p id="confirmText"></p>
    <p id="confirmWho"></p>
    <div class="otp"><span></span><span></span><span></span><span></span>
      <input id="confirmCode" type="tel" inputmode="numeric" maxlength="4" autocomplete="one-time-code" aria-label="Code de confirmation">
    </div>
    <p id="confirmState" role="status"></p>
    <button type="button" class="tonal" id="confirmCancel">Annuler</button>
  </div>
</div>
<div class="card" id="install" hidden><p id="installText">Installez DnK Payment comme une application.</p><button type="button" id="installYes">Installer</button><button type="button" class="tonal" id="installNo">Plus tard</button></div>
<div id="toast" hidden></div>

<script>
const ICONS = {
  wallet:'M3 7a2 2 0 0 1 2-2h13v4 M3 7v10a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1-2-2 M16 14h1',
  lock:'M6 11h12v9H6z M8 11V8a4 4 0 0 1 8 0v3',
  home:'M3 11l9-8 9 8 M5 10v10h14V10',
  search:'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M20 20l-4-4',
  route:'M6 19a2 2 0 1 0 0-.1 M18 5a2 2 0 1 0 0-.1 M8 19h8a3 3 0 0 0 0-6H8a3 3 0 0 1 0-6h8',
  send:'M21 3L3 11l7 3 3 7z M10 14l11-11',
  play:'M7 4l13 8-13 8z',
  alert:'M12 3l10 18H2z M12 10v5 M12 18v.1',
  list:'M8 6h13 M8 12h13 M8 18h13 M3 6h.1 M3 12h.1 M3 18h.1',
  users:'M9 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M2 21a7 7 0 0 1 14 0 M16 4a4 4 0 0 1 0 8 M18 14a6 6 0 0 1 4 7',
  save:'M4 4h13l3 3v13H4z M8 4v5h7V4 M8 20v-6h8v6',
  refresh:'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
  edit:'M4 20h4L20 8l-4-4L4 16z',
  menu:'M4 6h16 M4 12h16 M4 18h16',
  trash:'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13',
  exit:'M9 4H4v16h5 M15 8l4 4-4 4 M19 12H9'
};
const icon = n => `<svg viewBox="0 0 24 24"><path d="${ICONS[n]}"/></svg>`;
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// URL DU SERVEUR : collez ici l'URL /exec du deploiement GAS
const GAS_URL = 'https://script.google.com/macros/s/AKfycbxFKH9W-3ZPMQe6JHscuBzlgbWyHS-JeA68dmBJIvYXRqHvTdiT3I289foiStEh-zSEuA/exec';
let token = '', current = '', DATA = null, dirty = false, seq = 0;

function toast(t) {
  const el = $('#toast'); el.textContent = t; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => el.hidden = true, 4500);
}

async function api(action, data = {}) {
  // text/plain evite la requete OPTIONS que GAS ne gere pas
  let r;
  try {
    const res = await fetch(GAS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...data, action, token }) });
    r = await res.json();
  } catch (e) { toast('Serveur injoignable. Vérifiez GAS_URL dans le code et le déploiement.'); throw e; }
  if (!r.ok) {
    if (r.error === 'SESSION') logout();
    toast(r.message || r.error); throw new Error(r.error);
  }
  return r;
}

const norm = v => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const TABLES = [];

function grid(cols, rows) {
  if (!rows.length) return '<p>Aucune donnée.</p>';
  return `<div class="wrap"><table><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr>` +
    rows.slice(0, 200).map(r => `<tr>${cols.map(c => `<td class="${c[1] === 'message' ? 'msg' : ''}">${typeof c[1] === 'function' ? c[1](r) : esc(r[c[1]])}</td>`).join('')}</tr>`).join('') + '</table></div>' +
    `<p class="count">${Math.min(rows.length, 200)} affiché(s) sur ${rows.length}</p>`;
}
function table(cols, rows) {
  const id = TABLES.push({ cols, rows }) - 1;
  return `<div data-table="${id}">${grid(cols, rows)}</div>`;
}
const searchBar = () => `<div class="find">${icon('search')}<input type="search" data-find placeholder="Rechercher dans cet onglet" aria-label="Rechercher"></div>`;

// La recherche porte sur toutes les donnees recues, pas seulement sur les lignes affichees
document.addEventListener('input', e => {
  if (!e.target.matches('[data-find]')) return;
  const words = norm(e.target.value).split(' ').filter(Boolean);
  document.querySelectorAll('#main [data-table]').forEach(el => {
    const t = TABLES[el.dataset.table];
    el.innerHTML = grid(t.cols, t.rows.filter(r => { const text = norm(Object.values(r).join(' ')); return words.every(w => text.includes(w)); }));
  });
});
const chip = s => `<span class="chip ${['ROUTE','REUSSIE','OUI','ENVOYEE','ACTIF'].includes(s) ? 'ok' : ['ANOMALIE','EN_ATTENTE','EN_COURS','BLOQUÉ'].includes(s) ? 'warn' : ''}">${esc(s)}</span>`;
const field = (label, name, attrs = '') => `<label>${label}<input name="${name}" ${attrs}></label>`;
const btn = (i, t, extra = '') => `<button ${extra}>${icon(i)}${t}</button>`;
const card = (title, body) => `<div class="card"><h2>${title}</h2>${body}</div>`;

const PAY = [['Reçu le','recuLe'],['Numéro','numero'],['Expéditeur','nom'],['Montant', r => esc(r.montant + ' ' + r.devise)],['Référence','reference'],['ID transaction','transactionId'],['Statut', r => chip(r.statut)],['Confirmation', r => chip(r.confirmation)]];

function onForm(id, fn) {
  $(id).onsubmit = async e => {
    e.preventDefault();
    const b = e.submitter; if (b) b.disabled = true;
    try { await fn(Object.fromEntries(new FormData(e.target)), e.target); }
    catch (err) {} finally { if (b) b.disabled = false; }
  };
}

// Demande un code puis execute l'operation ; le code part tout seul au quatrieme chiffre
let cancelConfirm = null;
async function secure(action, data, text) {
  if (cancelConfirm) throw new Error('occupe');
  const sent = await api('otp_action', { cible: action, donnees: data });
  const box = $('#confirmBox'), input = $('#confirmCode'), cells = [...box.querySelectorAll('.otp span')], state = $('#confirmState');
  const paint = () => cells.forEach((c, i) => { c.textContent = i < input.value.length ? '\u2022' : ''; c.classList.toggle('cur', i === Math.min(input.value.length, 3)); });
  $('#confirmText').textContent = text;
  $('#confirmWho').textContent = sent.sms ? `Code envoyé par SMS au numéro finissant par ${sent.fin}` : 'Saisissez votre code';
  input.value = ''; input.readOnly = false; state.textContent = ''; paint(); box.hidden = false; input.focus();
  return new Promise((resolve, reject) => {
    let busy = false;
    const close = () => { box.hidden = true; input.oninput = null; cancelConfirm = null; };
    cancelConfirm = () => { if (!busy) { close(); reject(new Error('annule')); } };
    input.oninput = async () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 4); paint();
      if (busy || input.value.length < 4) return;
      busy = true; input.readOnly = true; state.textContent = 'Vérification...';
      try { const r = await api(action, { ...data, otp: input.value }); close(); resolve(r); }
      catch (e) {
        if (e.message !== 'OTP') { close(); return reject(e); }
        input.value = ''; paint(); state.textContent = 'Code incorrect ou expiré';
      }
      busy = false; input.readOnly = false;
    };
  });
}

// Recharge toutes les donnees en une requete ; les onglets lisent ensuite la memoire
async function refresh() {
  const n = ++seq, r = await api('bootstrap');
  if (n === seq && token) DATA = r.data;
}
async function reload(tab) { await refresh(); if (token) show(tab); }

function matches(p, f) {
  const has = (v, q) => !q || norm(v).includes(norm(q.trim()));
  const day = p.recuLe.slice(0, 10);
  return has(p.numero, f.numero) && has(p.nom, f.nom) && has(p.transactionId, f.transactionId) &&
    (!f.montant || Number(p.montant) === Number(f.montant)) && (!f.reference || p.reference === f.reference.trim()) &&
    (!f.du || day >= f.du) && (!f.au || day <= f.au);
}

const check = (name, label, on) => `<label><input type="checkbox" name="${name}" ${on ? 'checked' : ''}>${label}</label>`;

// Formulaire administrateur : une etape a la fois
function adminWizard(box, admin) {
  const a = admin || {};
  const steps = [['Nom','nom','text'], ['Prénom','prenom','text'], ['Email','email','email'], ['Numéro de téléphone','telephone','tel']];
  const all = steps.length + 1;
  box.innerHTML = `<h2>${admin ? 'Modifier un administrateur' : 'Créer un administrateur'}</h2><form id="wiz" novalidate>` +
    steps.map((s, i) => `<div class="step" data-step="${i}"><p>Étape ${i + 1} sur ${all}</p>${field(s[0], s[1], `type="${s[2]}" value="${esc(a[s[1]] || '')}" required`)}</div>`).join('') +
    `<div class="step" data-step="${steps.length}"><p>Étape ${all} sur ${all} : droits</p><div class="checks">
      ${check('gestionUsers', 'Gestion des utilisateurs (créer, modifier, supprimer, bloquer, débloquer)', a.gestionUsers === 'OUI')}
      ${check('gestionRoutage', 'Gestion du routage', a.gestionRoutage === 'OUI')}
      ${check('peutSimuler', 'Réajuster un paiement', a.peutSimuler === 'OUI')}</div></div>
    <div class="actions" style="margin-top:16px"><button type="button" class="tonal" id="prev">Précédent</button><button id="next"></button><button type="button" class="tonal" id="cancel">Annuler</button></div></form>`;
  const f = box.querySelector('form');
  let i = 0;
  const go = (n, focus) => {
    i = n;
    f.querySelectorAll('[data-step]').forEach(s => s.hidden = Number(s.dataset.step) !== i);
    f.querySelector('#prev').hidden = i === 0;
    f.querySelector('#next').textContent = i < steps.length ? 'Suivant' : (admin ? 'Enregistrer' : 'Créer');
    const input = f.querySelector(`[data-step="${i}"] input`);
    if (focus) input.focus();
  };
  f.querySelector('#prev').onclick = () => go(i - 1, true);
  f.querySelector('#cancel').onclick = () => show('admins');
  f.onsubmit = async e => {
    e.preventDefault();
    if (i < steps.length) {
      const input = f.elements[steps[i][1]];
      input.value = input.value.trim();
      if (input.reportValidity()) go(i + 1, true);
      return;
    }
    const d = Object.fromEntries(new FormData(f)), b = f.querySelector('#next');
    ['gestionUsers','gestionRoutage','peutSimuler'].forEach(k => d[k] = d[k] === 'on');
    b.disabled = true;
    try {
      if (a.id) await secure('admin_save', { ...d, id: a.id }, 'Modifier le compte de ' + a.prenom + ' ' + a.nom);
      else await api('admin_save', d);
      toast('Compte enregistré'); await reload('admins');
    } catch (err) { b.disabled = false; }
  };
  go(0, !!admin);
}

const TABS = {
  dashboard: ['Tableau de bord', 'home', async put => {
    const s = DATA.stats;
    put(`<div class="grid" id="stats">${[['Paiements du jour', s.paiementsJour], ['Montant du jour (XAF)', s.montantJour], ['Transmissions en attente', s.enAttente], ['Anomalies', s.anomalies]]
      .map(x => `<div class="card stat">${x[0]}<strong>${esc(x[1])}</strong></div>`).join('')}</div>` + card('Derniers paiements', table(PAY, DATA.paiements)));
  }],

  paiements: ['Recherche', 'search', async put => {
    put(card('Critères (tous facultatifs)', `<form id="f" class="grid">${field('Numéro','numero')}${field('Expéditeur','nom')}${field('Montant','montant','type="number" step="any"')}${field('Référence','reference')}${field('ID transaction','transactionId')}${field('Du','du','type="date"')}${field('Au','au','type="date"')}${btn('search','Rechercher')}</form>`) + '<div class="card" id="res"></div>');
    const render = (items, total) => {
      $('#res').innerHTML = `<h2>${total} paiement(s)</h2>` + table([...PAY, ['SMS original','message']], items);
      document.querySelector('#main [data-find]').value = '';
    };
    onForm('#f', async f => {
      if (DATA.totalPaiements <= DATA.paiements.length) {
        const items = DATA.paiements.filter(p => matches(p, f));
        return render(items, items.length);
      }
      const r = await api('payments', { filtres: f }); // historique plus long que la memoire
      if ($('#res')) render(r.items, r.total);
    });
    render(DATA.paiements, DATA.totalPaiements);
  }],

  routages: ['Routage', 'route', async put => {
    const items = DATA.routes, can = DATA.moi.gestionRoutage;
    const cols = [['Application','nom'],['Code','code'],['URL','url'],['Actif', r => chip(r.actif)]];
    if (can) cols.push(['', r => btn('edit','Modifier',`class="tonal small" data-edit="${esc(r.id)}"`)]);
    put((can ? card('Application', `<form id="f" class="grid"><input type="hidden" name="id">${field('Nom de l\'application','nom','required')}${field('Code de routage','code','required inputmode="numeric" pattern="[0-9]+"')}${field('URL de l\'application','url','required type="url"')}<label>Actif<select name="actif"><option>OUI</option><option>NON</option></select></label>${btn('save','Enregistrer')}${btn('refresh','Nouveau','type="button" id="reset" class="tonal"')}</form>`) : '') +
      card('Applications configurées', table(cols, items)));
    if (!can) return;
    const f = $('#f');
    onForm('#f', async d => { await secure('route_save', d, 'Enregistrer le routage ' + d.code + ' - ' + d.nom); toast('Routage enregistré'); await reload('routages'); });
    $('#reset').onclick = () => show('routages');
    $('#main').firstElementChild.addEventListener('click', e => {
      const b = e.target.closest('[data-edit]');
      if (!b) return;
      const r = items.find(x => x.id === b.dataset.edit);
      ['id','nom','code','url','actif'].forEach(k => f.elements[k].value = r[k]);
      f.elements.code.readOnly = true;
      dirty = true;
      f.scrollIntoView({ behavior: 'smooth' });
    });
  }],

  transmissions: ['Transmissions', 'send', async put => {
    put(card('Transmissions', table([['Date','date'],['Source','source'],['Application','application'],['Code','reference'],['Numéro','numero'],['Montant','montant'],['Statut', r => chip(r.statut)],['Essais','tentatives'],['Réponse','reponse'],['', r => r.statut === 'EN_ATTENTE' ? btn('refresh','Relancer',`class="small" data-retry="${esc(r.id)}"`) : '']], DATA.transmissions)));
    $('#main').firstElementChild.addEventListener('click', async e => {
      const b = e.target.closest('[data-retry]');
      if (!b) return;
      b.disabled = true;
      try { const r = await secure('transmission_retry', { id: b.dataset.retry }, 'Relancer la transmission. Vérifiez que l\'application n\'a pas déjà reçu ce paiement.'); toast('Résultat : ' + r.statut); await reload('transmissions'); }
      catch (err) { b.disabled = false; }
    });
  }],

  simulations: ['Réajuster un paiement', 'play', async put => {
    const form = `<form id="f" class="grid"><label>Application (code)<select name="reference" required>${DATA.routes.filter(r => r.actif === 'OUI').map(r => `<option value="${esc(r.code)}">${esc(r.code + ' - ' + r.nom)}</option>`).join('')}</select></label>${field('Numéro du payeur','numero','required inputmode="tel"')}${field('Montant à transmettre','montant','required type="number" min="1" step="any"')}${field('Motif','motif','required')}${field('ID de la transaction d\'origine','origine','required')}<label><input type="checkbox" name="verifie" required>Réclamant vérifié et justificatifs contrôlés</label>${btn('play','Transmettre')}</form><p class="count">Seuls le code, le numéro et le montant sont envoyés à l'application. Le motif et l'ID d'origine restent dans DnK Payment.</p>`;
    put((DATA.moi.peutSimuler ? card('Nouveau réajustement', form) : '') +
      card('Historique des réajustements', table([['Date','date'],['Administrateur','admin'],['Code','reference'],['Numéro','numero'],['Montant','montant'],['Motif','motif'],['Origine','origine'],['Transmission','transmissionId']], DATA.simulations)));
    if (!DATA.moi.peutSimuler) return;
    onForm('#f', async d => {
      const r = await secure('simulate', { ...d, verifie: d.verifie === 'on' }, `Transmettre ${d.montant} XAF pour ${d.numero} (code ${d.reference})`);
      toast('Réajustement : ' + r.statut); await reload('simulations');
    });
  }],

  anomalies: ['Anomalies', 'alert', async put => {
    put(card('Messages à examiner', table([['Reçu le','recuLe'],['Anomalie','anomalie'],['Numéro','numero'],['Montant','montant'],['Référence','reference'],['SMS original','message']], DATA.anomalies)));
  }],

  journaux: ['Journaux', 'list', async put => {
    put(card('Journal', table([['Date','date'],['Type','type'],['Acteur','acteur'],['Détail','detail']], DATA.logs)));
  }],

  admins: ['Administrateurs', 'users', async put => {
    const items = DATA.admins, me = DATA.moi, can = me.gestionUsers;
    const cols = [['Nom','nom'],['Prénom','prenom'],['Email','email'],['Téléphone','telephone'],['Utilisateurs', r => chip(r.gestionUsers)],['Routage', r => chip(r.gestionRoutage)],['Réajustement', r => chip(r.peutSimuler)],['État', r => chip(r.actif === 'OUI' ? 'ACTIF' : 'BLOQUÉ')]];
    if (can) cols.push(['Actions', r => { const id = `data-id="${esc(r.id)}"`; return '<div class="actions">' + btn('edit','Modifier',`class="tonal small" data-act="edit" ${id}`) +
      (r.id === me.id ? '' : btn('lock', r.actif === 'OUI' ? 'Bloquer' : 'Débloquer', `class="small" data-act="block" ${id}`) + btn('trash','Supprimer',`class="tonal small" data-act="delete" ${id}`)) + '</div>'; }]);
    put((can ? '<div class="card" id="wizard"></div>' : '') + card('Comptes', table(cols, items)));
    if (!can) return;
    adminWizard($('#wizard'));
    $('#main').firstElementChild.addEventListener('click', async e => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const r = items.find(x => x.id === b.dataset.id), name = r.prenom + ' ' + r.nom;
      if (b.dataset.act === 'edit') { dirty = true; adminWizard($('#wizard'), r); return $('#wizard').scrollIntoView({ behavior: 'smooth' }); }
      const del = b.dataset.act === 'delete', actif = r.actif === 'OUI' ? 'NON' : 'OUI';
      b.disabled = true;
      try { await secure(del ? 'admin_delete' : 'admin_block', { id: r.id, actif }, `${del ? 'Supprimer' : actif === 'NON' ? 'Bloquer' : 'Débloquer'} ${name}`); toast('Effectué'); await reload('admins'); }
      catch (err) { b.disabled = false; }
    });
  }]
};

// Chaque onglet ecrit dans son propre conteneur : une reponse tardive ne peut pas melanger les onglets
function drawer(open) {
  $('#app').classList.toggle('open', open);
  $('#burger').setAttribute('aria-expanded', open);
}

async function show(name) {
  if (!DATA) return;
  current = name; dirty = false; TABLES.length = 0;
  $('#title').textContent = TABS[name][0];
  drawer(false);
  document.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  const box = document.createElement('div');
  $('#main').replaceChildren(box);
  const put = html => { box.innerHTML = searchBar() + html; if (!box.isConnected) throw new Error('onglet quitte'); };
  await TABS[name][2](put);
}

function logout() {
  if (cancelConfirm) cancelConfirm();
  $('#confirmBox').hidden = true; cancelConfirm = null;
  token = ''; DATA = null; TABLES.length = 0; drawer(false); $('#app').hidden = true; $('#login').hidden = false; $('#main').replaceChildren();
}

document.querySelectorAll('[data-i]').forEach(el => el.insertAdjacentHTML('afterbegin', icon(el.dataset.i)));
$('#nav').insertAdjacentHTML('beforeend', Object.entries(TABS).map(([k, t]) => btn(t[1], t[0], `data-tab="${k}"`)).join('') + btn('exit', 'Déconnexion', 'id="out"'));
document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => show(b.dataset.tab));
$('#out').onclick = logout;
$('#burger').onclick = () => drawer(true);
$('#scrim').onclick = () => drawer(false);
document.addEventListener('keydown', e => { if (e.key === 'Escape') drawer(false); });
const code = $('#code'), cells = [...document.querySelectorAll('#otp span')];
let identifiant = '', sending = false;

function paint() {
  cells.forEach((c, i) => { c.textContent = i < code.value.length ? '\u2022' : ''; c.classList.toggle('cur', i === Math.min(code.value.length, 3)); });
}
const step = isCode => {
  $('#stepId').hidden = isCode; $('#stepCode').hidden = !isCode;
  code.value = ''; $('#otpState').textContent = ''; paint();
  if (isCode) code.focus();
};

$('#stepId').onsubmit = async e => {
  e.preventDefault();
  identifiant = e.target.elements.identifiant.value.trim();
  const b = e.target.querySelector('button');
  if (!identifiant || b.disabled) return;
  b.disabled = true;
  try {
    const r = await api('otp_request', { identifiant });
    $('#who').textContent = r.sms ? `Code envoyé par SMS au numéro finissant par ${r.fin}` : identifiant;
    step(true);
  } catch (err) {} finally { b.disabled = false; }
};
$('#back').onclick = () => step(false);
$('#stepCode').onsubmit = e => e.preventDefault();

// La connexion part toute seule au quatrieme chiffre
code.oninput = async () => {
  code.value = code.value.replace(/\D/g, '').slice(0, 4);
  paint();
  if (sending || code.value.length < 4) return;
  sending = true; code.readOnly = true; $('#otpState').textContent = 'Connexion...';
  try {
    const r = await api('login', { identifiant, code: code.value });
    token = r.token; DATA = r.data; step(false);
    $('#login').hidden = true; $('#app').hidden = false;
    show('dashboard');
  } catch (err) { code.value = ''; paint(); $('#otpState').textContent = ''; }
  finally { sending = false; code.readOnly = false; }
};

$('#main').addEventListener('input', e => { if (!e.target.matches('[data-find]')) dirty = true; });
// Mise a jour en arriere-plan, sans effacer une saisie en cours
setInterval(async () => {
  if (!token || document.hidden) return;
  try { await refresh(); } catch (e) { return; }
  const find = document.querySelector('#main [data-find]');
  if (token && !dirty && find && !find.value && document.activeElement !== find) {
    const y = scrollY; show(current); scrollTo(0, y);
  }
}, 60000);

$('#confirmCancel').onclick = () => cancelConfirm && cancelConfirm();

// Installation de l'application (le navigateur exige un appui sur un bouton)
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
let installEvent = null;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('#install').hidden = false; });
addEventListener('appinstalled', () => $('#install').hidden = true);
$('#installYes').onclick = async () => {
  if (!installEvent) return;
  $('#install').hidden = true;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
};
$('#installNo').onclick = () => $('#install').hidden = true;
if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent)) {
  $('#installText').textContent = 'Pour installer : bouton Partager puis « Sur l\'écran d\'accueil ».';
  $('#installYes').hidden = true;
  $('#install').hidden = false;
}

// Reveille le serveur des l'ouverture de la page
fetch(GAS_URL).catch(() => {});
</script>
</body>
</html>
