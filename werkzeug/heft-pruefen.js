// Prüflauf für das Heft zum Dazubuchen. Spielt den echten Ablauf gegen einen laufenden Server
// durch: Heftpreis in der Verwaltung, Angebot am Termin, Betrag mit und ohne Heft, Grenzen,
// Führung ohne Heft, Bezahlung über die Attrappe, Verwaltung, Rechnung, Teilnehmerliste.
//
// Aufruf (lokal, netlify dev läuft auf 8888):
//   node werkzeug/heft-pruefen.js
//
// Braucht die Prüf-Führung aus testdaten-anlegen.js (wird sonst gemeldet). Der Heftpreis der
// Prüf-Führung wird am Ende auf den alten Wert zurückgesetzt, die Prüfbuchungen werden storniert.
// Am Ende steht die Zahl der Fehler, Exit-Code 1 bei Fehlern.

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const BASIS = (process.argv[2] || 'http://localhost:8888').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
const LOKAL = /localhost|127\.0\.0\.1/.test(BASIS);
if (!PW) { console.error('FUEHRUNGEN_ADMIN_PASSWORD fehlt (Umgebung oder .env).'); process.exit(2); }
if (!LOKAL) { console.error('Dieser Prüflauf braucht die Zahlungs-Attrappe und läuft nur lokal.'); process.exit(2); }

const TITEL = 'Prüf-Führung (TEST)';
const HEFTPREIS = 12;
let fehler = 0;
function pruef(name, ok, info) { console.log((ok ? 'OK   ' : 'FEHL ') + name + (info !== undefined && info !== '' ? '  → ' + info : '')); if (!ok) fehler++; }
async function post(fn, body, headers) {
  const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; }
  return { status: r.status, j, kopf: r.headers };
}
async function get(fn) { const r = await fetch(B + fn); return { status: r.status, j: await r.json() }; }
const admin = (action, body) => post('admin-api', { action, password: PW, ...(body || {}) });
async function liste() { const r = await admin('list'); if (!r.j.ok) throw new Error('Verwaltung: ' + (r.j.error || r.status)); return r.j; }
const lauf = Date.now().toString(36);
function gast(n, personen, terminId, mehr) {
  return { terminId, name: 'Heft-Prüfgast ' + lauf + '-' + n, email: 'heft-' + lauf + '-' + n + '@example.com', strasse: 'Probeweg 1', plz: '15306', ort: 'Seelow', telefon: '0170 77' + n, personen, fahrzeug: 'eigen', agb: true, firma: '', ...(mehr || {}) };
}
function fuehrungFelder(f, mehr) {
  return { fuehrungId: f.id, titel: f.titel, kurzbeschreibung: f.kurzbeschreibung, langbeschreibung: f.langbeschreibung, ort: f.ort, preisProPerson: f.preisProPerson, ...(mehr || {}) };
}

(async () => {
  console.log('Heft-Prüflauf gegen', BASIS);
  let l = await liste();
  const f = l.fuehrungen.find((x) => x.titel === TITEL);
  if (!f) { console.error('Prüf-Führung fehlt. Erst: node werkzeug/testdaten-anlegen.js'); process.exit(2); }
  const termin = l.termine.find((t) => t.fuehrungId === f.id && !t.istVergangenheit && t.freiePlaetze >= 6 && t.status !== 'abgesagt');
  if (!termin) { console.error('Kein Termin der Prüf-Führung mit 6 freien Plätzen.'); process.exit(2); }
  const T = termin.id;
  const alterHeftPreis = f.heftPreis || 0;
  const preisCent = Math.round(f.preisProPerson * 100);
  const angelegt = [];
  console.log('     Führung', f.id, '| Termin', termin.datumIso, '| Preis', f.preisProPerson, '€ | Heftpreis bisher', alterHeftPreis);

  try {
    // 1) Heftpreis setzen und lesen
    let r = await admin('edit-fuehrung', fuehrungFelder(f, { heftPreis: HEFTPREIS }));
    pruef('Heftpreis speichern', r.j.ok === true, r.j.error);
    l = await liste();
    pruef('Verwaltung zeigt Heftpreis', l.fuehrungen.find((x) => x.id === f.id).heftPreis === HEFTPREIS, l.fuehrungen.find((x) => x.id === f.id).heftPreis);
    r = await admin('edit-fuehrung', fuehrungFelder(f));
    l = await liste();
    pruef('Ändern ohne Heft-Feld lässt den Heftpreis stehen', r.j.ok === true && l.fuehrungen.find((x) => x.id === f.id).heftPreis === HEFTPREIS);
    r = await admin('edit-fuehrung', fuehrungFelder(f, { heftPreis: -3 }));
    pruef('Negativer Heftpreis → 400', r.status === 400, r.j.error);

    // 2) Angebot am Termin
    let oe = await get('termine-oeffentlich?fuehrungId=' + f.id);
    let to = (oe.j.termine || []).find((t) => t.id === T);
    pruef('Termin bietet das Heft an', !!(to && to.heft && to.heft.preis === HEFTPREIS && to.heft.titel), to && JSON.stringify(to.heft));

    // 3) Grenzen
    for (const [name, wert] of [['11 Hefte', 11], ['-1 Hefte', -1], ['1,5 Hefte', 1.5], ['Text statt Zahl', 'viele']]) {
      r = await post('buchung-anlegen', gast(1, 1, T, { hefte: wert }));
      pruef(name + ' → 400', r.status === 400, r.j.error);
    }

    // 4) Buchung mit Heften: Betrag, Bezahlung, Verwaltung
    r = await post('buchung-anlegen', gast(2, 2, T, { hefte: 3 }));
    pruef('Buchung 2 Personen + 3 Hefte angelegt', r.status === 200 && !!r.j.url, r.j.error);
    const mit = r.j; if (r.status === 200) angelegt.push(mit.nummer);
    l = await liste();
    let b = l.buchungen.find((x) => x.nummer === mit.nummer);
    const soll = 2 * preisCent + 3 * HEFTPREIS * 100;
    pruef('Betrag = 2 × Führung + 3 × Heft', !!b && b.betragCent === soll, b && (b.betragCent / 100 + ' €, erwartet ' + soll / 100 + ' €'));
    pruef('Verwaltung zeigt 3 Hefte an der Buchung', !!b && b.hefte === 3, b && b.hefte);
    let tAdmin = l.termine.find((t) => t.id === T);
    const hefteVorZahlung = tAdmin.hefteBestellt;
    const s = new URL(mit.url).searchParams.get('s');
    r = await post('attrappe-bezahlen', { nr: mit.nummer, s, ergebnis: 'bezahlt' });
    let st = await get('buchung-status?nr=' + mit.nummer + '&s=' + s);
    pruef('Zahlung mit Heft-Betrag → bezahlt', st.j.status === 'bezahlt', st.j.status);
    pruef('Statusabfrage nennt den vollen Betrag', st.j.betragCent === soll, st.j.betragCent);
    l = await liste();
    tAdmin = l.termine.find((t) => t.id === T);
    pruef('Termin zählt 3 Hefte mehr zum Drucken', tAdmin.hefteBestellt === hefteVorZahlung + 3, hefteVorZahlung + ' → ' + tAdmin.hefteBestellt);
    b = l.buchungen.find((x) => x.nummer === mit.nummer);
    pruef('Rechnungsnummer vergeben', !!(b && b.rechnungsnummer), b && b.rechnungsnummer);

    // 5) Buchung ohne Heft-Feld (alte Seite im Cache) und mit 0 Heften
    r = await post('buchung-anlegen', gast(3, 1, T));
    if (r.status === 200) angelegt.push(r.j.nummer);
    l = await liste();
    b = l.buchungen.find((x) => x.nummer === r.j.nummer);
    pruef('Ohne Heft-Feld: Betrag nur Führung, 0 Hefte', !!b && b.betragCent === preisCent && b.hefte === 0, b && b.betragCent);
    r = await post('buchung-anlegen', gast(4, 1, T, { hefte: 0 }));
    if (r.status === 200) angelegt.push(r.j.nummer);
    l = await liste();
    b = l.buchungen.find((x) => x.nummer === r.j.nummer);
    pruef('0 Hefte: Betrag nur Führung', !!b && b.betragCent === preisCent && b.hefte === 0, b && b.betragCent);

    // 6) Teilnehmerliste und Rechnung lassen sich erzeugen
    const login = await post('admin-api', { action: 'login', password: PW });
    const cookie = (login.kopf.get('set-cookie') || '').split(';')[0];
    if (cookie) {
      const tl = await fetch(B + 'teilnehmerliste?terminId=' + T, { headers: { cookie } });
      const buf = Buffer.from(await tl.arrayBuffer());
      pruef('Teilnehmerliste mit Heft-Spalte wird erzeugt', tl.status === 200 && buf.slice(0, 4).toString() === '%PDF', tl.status + ', ' + buf.length + ' Bytes');
      fs.mkdirSync(path.join(__dirname, '..', '.netlify'), { recursive: true });
      fs.writeFileSync(path.join(__dirname, '..', '.netlify', 'heft-teilnehmerliste-probe.pdf'), buf);
    } else {
      pruef('Anmeldung für die Teilnehmerliste', false, 'kein Cookie');
    }

    // 7) Kein Heft an der Führung → kein Angebot, Buchung mit Heft wird abgelehnt
    r = await admin('edit-fuehrung', fuehrungFelder(f, { heftPreis: 0 }));
    oe = await get('termine-oeffentlich?fuehrungId=' + f.id);
    to = (oe.j.termine || []).find((t) => t.id === T);
    pruef('Ohne Heftpreis: Termin bietet kein Heft an', !!to && to.heft === null, to && JSON.stringify(to.heft));
    r = await post('buchung-anlegen', gast(5, 1, T, { hefte: 1 }));
    pruef('Ohne Heftpreis: Buchung mit Heft → 409', r.status === 409, r.j.error);
    if (r.status === 200) angelegt.push(r.j.nummer);
  } finally {
    // Aufräumen: Heftpreis zurück, Prüfbuchungen stornieren
    await admin('edit-fuehrung', fuehrungFelder(f, { heftPreis: alterHeftPreis }));
    const l2 = await liste();
    for (const nr of angelegt) {
      const b = l2.buchungen.find((x) => x.nummer === nr);
      if (b && !['storniert', 'erstattet', 'abgelaufen'].includes(b.status)) await admin('cancel-buchung', { buchungId: b.id, erstatten: true, grund: 'Heft-Prüflauf' });
    }
    const l3 = await liste();
    pruef('Heftpreis wieder wie vorher', (l3.fuehrungen.find((x) => x.id === f.id).heftPreis || 0) === alterHeftPreis, alterHeftPreis);
  }

  console.log(fehler ? '\n' + fehler + ' FEHLER' : '\nAlles in Ordnung.');
  process.exit(fehler ? 1 : 0);
})().catch((e) => { console.error('Abbruch:', e); process.exit(2); });
