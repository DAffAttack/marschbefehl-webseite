// Prüflauf „Guthaben verbuchen“ (14.12.2026). Lokal mit der Attrappe:
// Überweisung gewählt → Frist verstrichen → abgelaufen → Geld liegt als Guthaben (Attrappe:
// .netlify/attrappe-guthaben.json) → Knopf verbucht es: bezahlt, Rechnung, Bestätigung,
// Platz belegt, Abgleich ohne Abweichung. Dazu: ohne Guthaben passiert nichts, voller
// Termin blockiert, zweiter Klick wird abgelehnt, Storno mit Erstattung geht danach.
//
// Aufruf (netlify dev läuft, ohne STRIPE_SECRET_KEY):
//   node werkzeug/guthaben-verbuchen-pruefen.js http://localhost:8896
// Braucht einen Termin mit mindestens 10 Tagen Vorlauf und 3 freien Plätzen.

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const BASIS = (process.argv[2] || 'http://localhost:8888').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
if (!PW) { console.error('FUEHRUNGEN_ADMIN_PASSWORD fehlt (Umgebung oder .env).'); process.exit(2); }
const NETLIFY = path.join(__dirname, '..', '.netlify');
const MAILAUSGANG = path.join(NETLIFY, 'mail-ausgang');
const GUTHABEN = path.join(NETLIFY, 'attrappe-guthaben.json');

let fehler = 0;
function pruef(name, ok, info) { console.log((ok ? 'OK   ' : 'FEHL ') + name + (info ? '  → ' + info : '')); if (!ok) fehler++; }
async function post(fn, body) {
  const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; }
  return { status: r.status, j };
}
async function get(fn) { const r = await fetch(B + fn); return { status: r.status }; }
async function admin(action, extra) { return (await post('admin-api', { action, password: PW, ...(extra || {}) })); }
async function liste() { const l = (await admin('list')).j; if (!l.ok) throw new Error('Verwaltung: ' + (l.error || '?')); return l; }
async function buchung(nr) { return (await liste()).buchungen.find((b) => b.nummer === nr); }
async function protokollZu(nr) { const p = (await admin('protokoll')).j; return (p.eintraege || []).filter((e) => e.nummer === nr); }
function mailDateien(nr, stueck) {
  if (!fs.existsSync(MAILAUSGANG)) return [];
  return fs.readdirSync(MAILAUSGANG).filter((f) => f.endsWith('.txt')).filter((f) => { const t = fs.readFileSync(path.join(MAILAUSGANG, f), 'utf8'); return t.includes(nr) && t.includes(stueck); });
}
function guthabenSetzen(nr, cent) {
  const d = fs.existsSync(GUTHABEN) ? JSON.parse(fs.readFileSync(GUTHABEN, 'utf8')) : {};
  d[nr] = cent; fs.mkdirSync(NETLIFY, { recursive: true }); fs.writeFileSync(GUTHABEN, JSON.stringify(d, null, 2));
}
function guthabenLesen(nr) { return fs.existsSync(GUTHABEN) ? Number(JSON.parse(fs.readFileSync(GUTHABEN, 'utf8'))[nr] || 0) : 0; }
const lauf = Date.now().toString(36);
function gast(n, personen, terminId) {
  return { terminId, name: 'Spätzahler ' + lauf + '-' + n, email: 'spaet-' + lauf + '-' + n + '@example.com', strasse: 'Probeweg 1', plz: '15306', ort: 'Seelow', telefon: '0170 200' + n, personen, fahrzeug: 'eigen', agb: true, firma: '' };
}
async function attrappe(nr, s, ergebnis) { return (await post('attrappe-bezahlen', { nr, s, ergebnis })).j; }
async function verfalleneBuchung(n, personen, T) {
  const r = await post('buchung-anlegen', gast(n, personen, T));
  if (!r.j.ok) throw new Error('Buchung: ' + r.j.error);
  const nr = r.j.nummer; const s = new URL(r.j.url).searchParams.get('s');
  await attrappe(nr, s, 'ueberweisung-gewaehlt');
  await attrappe(nr, s, 'ueberweisung-frist-vorbei');
  await get('aufraeumen');
  return nr;
}

(async () => {
  console.log('Prüflauf Guthaben verbuchen gegen', BASIS);
  const l0 = await liste();
  const termin = l0.termine.find((t) => !t.istVergangenheit && t.status !== 'abgesagt' && t.freiePlaetze >= 3 && new Date(t.datumIso) - Date.now() > 10 * 864e5);
  if (!termin) { console.error('Kein Termin mit >= 10 Tagen Vorlauf und 3 freien Plätzen.'); process.exit(2); }
  const T = termin.id;
  const belegtVorher = termin.belegtePersonen;
  const freiVorher = termin.freigeschaltet;
  console.log('     Termin', termin.datumIso, termin.uhrzeit, '| belegt', belegtVorher, '/', freiVorher);

  // 1) Verfallene Überweisungs-Buchung G (2 Personen)
  const G = await verfalleneBuchung(1, 2, T);
  let bG = await buchung(G);
  pruef('Buchung G verfallen (abgelaufen)', bG && bG.status === 'abgelaufen', bG && bG.status);
  pruef('Liste: Knopf möglich, noch nicht gemeldet', bG.guthabenMoeglich === true && bG.guthabenGemeldet === false, JSON.stringify({ m: bG.guthabenMoeglich, g: bG.guthabenGemeldet }));
  // Stripe meldet das Geld (cash_balance.funds_available, signiert wie die Attrappe) → Knopf erscheint
  const kunde = 'cus_attrappe_' + bG.id.replace(/-/g, '').slice(0, 16);
  const Stripe = require('stripe');
  const body = JSON.stringify({ id: 'evt_guthaben_' + lauf, object: 'event', type: 'cash_balance.funds_available', livemode: false, data: { object: { object: 'cash_balance', customer: kunde, available: { eur: bG.betragCent }, livemode: false } } });
  const sig = new Stripe('sk_test_attrappe').webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_attrappe_nur_lokal' });
  const wh = await fetch(B + 'stripe-webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body });
  pruef('Webhook meldet Guthaben zur Buchung', wh.status === 200 && (await wh.json()).hinweis === 'guthaben');
  bG = await buchung(G);
  pruef('Liste: jetzt als gemeldet markiert', bG.guthabenGemeldet === true);
  pruef('Betreiber-Mail nennt den Knopf', fs.readdirSync(MAILAUSGANG).some((f) => { const t = fs.readFileSync(path.join(MAILAUSGANG, f), 'utf8'); return t.includes(G) && t.includes('Guthaben verbuchen'); }));

  // 2) Ohne Guthaben: abgelehnt, nichts ändert sich
  guthabenSetzen(G, 0);
  let r = await admin('guthaben-verbuchen', { buchungId: bG.id });
  pruef('Ohne Guthaben abgelehnt', r.status === 400 && /nicht genug Guthaben/.test(r.j.error || ''), r.status + ' ' + r.j.error);
  bG = await buchung(G);
  pruef('Status bleibt abgelaufen', bG.status === 'abgelaufen', bG.status);
  pruef('Protokoll: Fehlversuch vermerkt', (await protokollZu(G)).some((e) => e.art === 'guthaben-verbuchen-fehlgeschlagen'));

  // 3) Termin voll: abgelehnt, Guthaben unberührt
  guthabenSetzen(G, bG.betragCent);
  const t0 = (await liste()).termine.find((t) => t.id === T);
  let f = await admin('freischalten', { terminId: T, freigeschaltet: t0.belegtePersonen + 1 });
  pruef('Prüfung voll: nur 1 Platz freigeschaltet', f.j.ok, f.j.error);
  r = await admin('guthaben-verbuchen', { buchungId: bG.id });
  pruef('Voller Termin → 409 mit Hinweis', r.status === 409 && /nur noch 1 Plätze frei/.test(r.j.error || ''), r.status + ' ' + r.j.error);
  pruef('Guthaben unberührt', guthabenLesen(G) === bG.betragCent, String(guthabenLesen(G)));
  f = await admin('freischalten', { terminId: T, freigeschaltet: freiVorher });
  pruef('Freischaltung zurückgesetzt', f.j.ok, f.j.error);

  // 4) Guthaben da, Platz frei → verbuchen
  r = await admin('guthaben-verbuchen', { buchungId: bG.id });
  pruef('Verbuchen ok, Rechnung + Mail', r.status === 200 && r.j.ok && /^R-/.test(r.j.rechnungsnummer || '') && r.j.mail === 'gesendet', JSON.stringify(r.j));
  bG = await buchung(G);
  pruef('Status bezahlt, Zahlart Banküberweisung', bG.status === 'bezahlt' && bG.zahlart === 'Banküberweisung' && !!bG.bezahltAm, bG.status + ' ' + bG.zahlart);
  pruef('Verbucht-Zeitpunkt gesetzt, Knopf weg', !!bG.guthabenVerbuchtAm && bG.guthabenMoeglich === false);
  pruef('Guthaben aufgebraucht', guthabenLesen(G) === 0, String(guthabenLesen(G)));
  pruef('Bestätigungsmail im Ausgang', mailDateien(G, 'bestätigt und bezahlt').length >= 1);
  pruef('Protokoll: guthaben-verbucht', (await protokollZu(G)).some((e) => e.art === 'guthaben-verbucht'));
  const t1 = (await liste()).termine.find((t) => t.id === T);
  pruef('Platz belegt (+2)', t1.belegtePersonen === belegtVorher + 2, t1.belegtePersonen + ' (vorher ' + belegtVorher + ')');

  // 5) Zweiter Klick: abgelehnt
  r = await admin('guthaben-verbuchen', { buchungId: bG.id });
  pruef('Zweiter Klick abgelehnt', r.status === 400, r.status + ' ' + r.j.error);

  // 6) Abgleich ohne Abweichung zu G
  const a = (await admin('abgleich-jetzt')).j;
  const abwG = a.ok ? (a.abgleich.abweichungen || []).filter((x) => x.nummer === G) : null;
  pruef('Abgleich: keine Abweichung zu G', a.ok && abwG.length === 0, a.ok ? JSON.stringify(abwG) : a.error);

  // 7) Storno mit Erstattung geht danach normal
  const sc = (await admin('cancel-buchung', { buchungId: bG.id, erstatten: true, grund: 'Prüflauf Ende' })).j;
  pruef('Storno mit Erstattung → erstattet', sc.ok && sc.status === 'erstattet', JSON.stringify(sc).slice(0, 160));
  const t2 = (await liste()).termine.find((t) => t.id === T);
  pruef('Platzstand wie vor dem Lauf', t2.belegtePersonen === belegtVorher, t2.belegtePersonen + ' (vorher ' + belegtVorher + ')');

  console.log('');
  console.log(fehler === 0 ? 'ALLE PRÜFPUNKTE BESTANDEN' : fehler + ' PRÜFPUNKT(E) FEHLGESCHLAGEN');
  process.exit(fehler === 0 ? 0 : 1);
})().catch((e) => { console.error('ABBRUCH:', e.message); process.exit(1); });
