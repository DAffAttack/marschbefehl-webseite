// Prüflauf Überbuchungsschutz im Webhook (28.11.2026). Nur lokal (netlify dev mit Zahlungs-
// und Mail-Attrappe):
//   node werkzeug/ueberbuchung-pruefen.js [Basis-URL, Vorgabe http://localhost:8888]
//
// Fall 1: Termin mit 2 Plätzen. Gast A bucht 2 Personen per Überweisung, die Frist läuft ab
//         (Platz frei). Gast B bucht die 2 Plätze und zahlt. Danach kommt A's Überweisung
//         doch noch an → A muss automatisch erstattet werden, Belegung bleibt 2/2.
// Fall 2: Termin mit 4 Plätzen. Gast C bucht 2 per Überweisung, Frist läuft ab, niemand
//         sonst bucht, dann kommt das Geld → C gilt als bezahlt (Platz war noch frei).

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASIS = (process.argv[2] || 'http://localhost:8888').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
if (!PW) { console.error('FUEHRUNGEN_ADMIN_PASSWORD fehlt (.env).'); process.exit(2); }
let fehler = 0;
function pruef(name, ok, info) { console.log((ok ? 'OK   ' : 'FEHL ') + name + (info ? '  → ' + info : '')); if (!ok) fehler++; }
async function post(fn, body) { const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; } return { status: r.status, j }; }
async function admin(action, body) { return post('admin-api', { action, password: PW, ...(body || {}) }); }
const lauf = Date.now().toString(36);
async function buchen(terminId, n, personen) {
  const r = await post('buchung-anlegen', { terminId, name: 'Überbuchung-Gast ' + lauf + '-' + n, email: 'ueberbuchung-' + lauf + '-' + n + '@example.com', strasse: 'Probeweg 1', plz: '15306', ort: 'Seelow', telefon: '0170 6' + n, personen, fahrzeug: 'eigen', agb: true, firma: '' });
  if (r.status !== 200) throw new Error('Buchung fehlgeschlagen: ' + JSON.stringify(r.j));
  return { nummer: r.j.nummer, s: new URL(r.j.url).searchParams.get('s') };
}
async function attrappe(b, ergebnis) { return post('attrappe-bezahlen', { nr: b.nummer, s: b.s, ergebnis }); }
async function liste() { return (await admin('list')).j; }
async function buchungNach(nummer) { return (await liste()).buchungen.find((x) => x.nummer === nummer); }
async function belegt(terminId) { const t = (await liste()).termine.find((x) => x.id === terminId); return t ? t.belegtePersonen : null; }

(async () => {
  let bild = (await liste()).fuehrungen[0];
  if (!bild) {
    // Leerer lokaler Speicher: 1×1-PNG als Bild hochladen.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const up = await post('fuehrungen-bild-upload', { password: PW, contentType: 'image/png', imageBase64: png, filename: 'pruef.png' });
    bild = { bildUebersichtId: up.j.imageId, bildDetailId: up.j.imageId };
  }
  const f = await admin('create-fuehrung', { titel: 'Überbuchung-Prüfung ' + lauf, kurzbeschreibung: 'nur Prüflauf', langbeschreibung: 'nur Prüflauf', ort: 'Prüfplatz', preisProPerson: 30, bildUebersichtId: bild.bildUebersichtId, bildDetailId: bild.bildDetailId });
  if (!f.j.ok) { console.error('Führung anlegen fehlgeschlagen', f.j); process.exit(2); }
  const fId = f.j.fuehrung.id;
  const t1 = (await admin('create-termin', { fuehrungId: fId, datumIso: '2027-04-10', uhrzeit: '09:00', maxPersonen: 2 })).j.termin;
  const t2 = (await admin('create-termin', { fuehrungId: fId, datumIso: '2027-04-17', uhrzeit: '09:00', maxPersonen: 4 })).j.termin;

  // Fall 1
  const a = await buchen(t1.id, 1, 2);
  let r = await attrappe(a, 'ueberweisung-gewaehlt');
  pruef('Fall 1: A wartet auf Überweisung', (await buchungNach(a.nummer)).status === 'wartet-ueberweisung', JSON.stringify(r.j.webhook || r.j).slice(0, 120));
  await attrappe(a, 'ueberweisung-frist-vorbei');
  pruef('Fall 1: nach Fristablauf ist der Termin frei', (await belegt(t1.id)) === 0);
  const bb = await buchen(t1.id, 2, 2);
  await attrappe(bb, 'bezahlt');
  pruef('Fall 1: B bezahlt, Termin 2/2', (await buchungNach(bb.nummer)).status === 'bezahlt' && (await belegt(t1.id)) === 2);
  r = await attrappe(a, 'ueberweisung-eingegangen');
  const a2 = await buchungNach(a.nummer);
  pruef('Fall 1: späte Überweisung von A wird erkannt', r.j.webhook && r.j.webhook.hinweis === 'ueberbucht', JSON.stringify(r.j.webhook || r.j).slice(0, 160));
  pruef('Fall 1: A ist automatisch erstattet', a2.status === 'erstattet', 'Status ' + a2.status);
  pruef('Fall 1: Belegung bleibt 2/2', (await belegt(t1.id)) === 2, 'belegt ' + (await belegt(t1.id)));
  const prot = (await admin('protokoll')).j;
  const eintraege = (prot.eintraege || []).filter((e) => e.nummer === a.nummer).map((e) => e.art);
  pruef('Fall 1: Protokoll zahlung-ueberbucht + buchung-erstattet + mail-storno', ['zahlung-ueberbucht', 'buchung-erstattet', 'mail-storno'].every((x) => eintraege.includes(x)), eintraege.join(', '));

  // Fall 2
  const c = await buchen(t2.id, 3, 2);
  await attrappe(c, 'ueberweisung-gewaehlt');
  await attrappe(c, 'ueberweisung-frist-vorbei');
  r = await attrappe(c, 'ueberweisung-eingegangen');
  const c2 = await buchungNach(c.nummer);
  pruef('Fall 2: späte Zahlung bei freiem Platz gilt als bezahlt', c2.status === 'bezahlt', 'Status ' + c2.status + ' ' + JSON.stringify(r.j.webhook || r.j).slice(0, 120));
  pruef('Fall 2: Belegung 2/4', (await belegt(t2.id)) === 2);

  // Aufräumen: Prüf-Termine absagen
  for (const t of [t1, t2]) await admin('cancel-termin', { terminId: t.id, grund: 'Prüflauf' });

  console.log(fehler ? '\n' + fehler + ' Fehler.' : '\nAlles bestanden.');
  process.exit(fehler ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
