// Prüflauf „spätes Überweisungsgeld“ (14.12.2026). Seit diesem Tag bleibt die Stripe-Zahlung
// nach Ablauf der Überweisungsfrist offen. Geprüft lokal mit der Attrappe:
//   1. Frist vorbei → abgelaufen, Zahlung offen, Platz frei
//   2. Geld kommt, Termin inzwischen voll → automatisch erstattet, Gast bekommt Storno-Mail
//   3. Geld kommt nach dem Termin → automatisch erstattet (Grund „nach dem Termin“)
//   4. 14 Tage nach dem Termin schließt aufraeumen die noch offene Zahlung
//   5. Bankarbeitstage: Wochenende und Feiertage zählen nicht (ohne Server)
// Aufruf (netlify dev ohne STRIPE_SECRET_KEY):  node werkzeug/spaetes-geld-pruefen.js http://localhost:8888

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const BASIS = (process.argv[2] || 'http://localhost:8888').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
if (!PW) { console.error('FUEHRUNGEN_ADMIN_PASSWORD fehlt.'); process.exit(2); }
const MAILAUSGANG = path.join(__dirname, '..', '.netlify', 'mail-ausgang');

let fehler = 0;
function pruef(name, ok, info) { console.log((ok ? 'OK   ' : 'FEHL ') + name + (info ? '  → ' + info : '')); if (!ok) fehler++; }
async function post(fn, body) { const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; } return { status: r.status, j }; }
async function admin(action, extra) { return (await post('admin-api', { action, password: PW, ...(extra || {}) })).j; }
async function liste() { const l = await admin('list'); if (!l.ok) throw new Error('Verwaltung: ' + l.error); return l; }
async function buchung(nr) { return (await liste()).buchungen.find((b) => b.nummer === nr); }
async function protokollZu(nr) { return ((await admin('protokoll')).eintraege || []).filter((e) => e.nummer === nr); }
function mail(nr, stueck) { return fs.existsSync(MAILAUSGANG) && fs.readdirSync(MAILAUSGANG).filter((f) => f.endsWith('.txt')).some((f) => { const t = fs.readFileSync(path.join(MAILAUSGANG, f), 'utf8'); return t.includes(nr) && t.includes(stueck); }); }
const lauf = Date.now().toString(36);
async function attrappe(nr, s, ergebnis) { return (await post('attrappe-bezahlen', { nr, s, ergebnis })).j; }
async function buchen(n, personen, T) {
  const r = await post('buchung-anlegen', { terminId: T, name: 'Spät ' + lauf + '-' + n, email: 'spaet-' + lauf + '-' + n + '@example.com', strasse: 'Probeweg 1', plz: '15306', ort: 'Seelow', telefon: '0170 300' + n, personen, fahrzeug: 'eigen', agb: true, firma: '' });
  if (!r.j.ok) throw new Error('Buchung: ' + r.j.error);
  return { nr: r.j.nummer, s: new URL(r.j.url).searchParams.get('s') };
}
async function verfallen(n, personen, T) {
  const x = await buchen(n, personen, T);
  await attrappe(x.nr, x.s, 'ueberweisung-gewaehlt');
  await attrappe(x.nr, x.s, 'ueberweisung-frist-vorbei');
  await fetch(B + 'aufraeumen');
  return x;
}

(async () => {
  // 5) Bankarbeitstage, ohne Server
  const st = require('../netlify/functions/_lib/store');
  const plus5 = (iso) => new Date(st.plusBankarbeitstage(new Date(iso).getTime(), 5)).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' });
  pruef('Di 08.12.2026 + 5 Bankarbeitstage = 15.12.2026', plus5('2026-12-08T16:49:00+01:00') === '15.12.2026', plus5('2026-12-08T16:49:00+01:00'));
  pruef('Fr 18.12.2026 + 5 (Weihnachten) = 28.12.2026', plus5('2026-12-18T10:00:00+01:00') === '28.12.2026', plus5('2026-12-18T10:00:00+01:00'));
  pruef('Di 29.12.2026 + 5 (Neujahr) = 06.01.2027', plus5('2026-12-29T10:00:00+01:00') === '6.1.2027', plus5('2026-12-29T10:00:00+01:00'));
  pruef('Mi 24.03.2027 + 5 (Ostern) = 02.04.2027', plus5('2027-03-24T10:00:00+01:00') === '2.4.2027', plus5('2027-03-24T10:00:00+01:00'));
  pruef('Do 29.04.2027 + 5 (1. Mai ist Samstag) = 06.05.2027', plus5('2027-04-29T10:00:00+02:00') === '6.5.2027', plus5('2027-04-29T10:00:00+02:00'));

  console.log('Prüflauf spätes Geld gegen', BASIS);
  const l0 = await liste();
  const fuehrungId = l0.fuehrungen[0].id;
  const datum = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const t = await admin('create-termin', { fuehrungId, datumIso: datum, uhrzeit: '11:00', maxPersonen: 3 });
  pruef('Prüftermin (3 Plätze, +30 Tage) angelegt', t.ok, t.error);
  const T = t.termin.id;

  // 1) Frist vorbei → Zahlung offen
  const X = await verfallen(1, 2, T);
  let bX = await buchung(X.nr);
  pruef('X abgelaufen, Zahlung offen', bX.status === 'abgelaufen' && bX.zahlungOffen === true, bX.status + ' offen=' + bX.zahlungOffen);
  pruef('Platz wieder frei (0/3)', (await liste()).termine.find((x) => x.id === T).belegtePersonen === 0);

  // 2) Termin wird voll, dann kommt X' Geld → erstattet
  const Y = await buchen(2, 2, T);
  await attrappe(Y.nr, Y.s, 'bezahlt');
  pruef('Y bezahlt (2/3 belegt)', (await buchung(Y.nr)).status === 'bezahlt');
  let w = await attrappe(X.nr, X.s, 'ueberweisung-eingegangen');
  bX = await buchung(X.nr);
  pruef('X spätes Geld, kein Platz → erstattet', bX.status === 'erstattet', bX.status + ' ' + JSON.stringify(w.webhook));
  pruef('X Storno-Mail nennt „ausgebucht“', mail(X.nr, 'ausgebucht'));
  pruef('Belegung bleibt 2/3', (await liste()).termine.find((x) => x.id === T).belegtePersonen === 2);

  // 3) + 4) Termin vorbei
  const Z = await verfallen(3, 1, T);
  const W = await verfallen(4, 1, T);
  pruef('Z und W abgelaufen mit offener Zahlung', (await buchung(Z.nr)).zahlungOffen === true && (await buchung(W.nr)).zahlungOffen === true);
  const tv = await attrappe(Z.nr, Z.s, 'termin-vorbei');
  pruef('Prüffall: Termin 20 Tage in der Vergangenheit', tv.ok, JSON.stringify(tv));
  w = await attrappe(Z.nr, Z.s, 'ueberweisung-eingegangen');
  const bZ = await buchung(Z.nr);
  pruef('Z Geld nach dem Termin → erstattet', bZ.status === 'erstattet', bZ.status + ' ' + JSON.stringify(w.webhook));
  pruef('Z Protokoll zahlung-nach-termin', (await protokollZu(Z.nr)).some((e) => e.art === 'zahlung-nach-termin'));
  pruef('Z Storno-Mail nennt „nach dem Termin“', mail(Z.nr, 'nach dem Termin'));
  await fetch(B + 'aufraeumen');
  const bW = await buchung(W.nr);
  pruef('W: offene Zahlung 14 Tage nach dem Termin geschlossen', bW.zahlungOffen === false && (await protokollZu(W.nr)).some((e) => e.art === 'zahlung-abgebrochen'), 'offen=' + bW.zahlungOffen);

  console.log('');
  console.log(fehler === 0 ? 'ALLE PRÜFPUNKTE BESTANDEN' : fehler + ' PRÜFPUNKT(E) FEHLGESCHLAGEN');
  process.exit(fehler === 0 ? 0 : 1);
})().catch((e) => { console.error('ABBRUCH:', e.message); process.exit(1); });
