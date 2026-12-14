// Prüflauf Warteliste (14.12.2026). Teil 1 ohne Server (welche Termine fällig sind),
// Teil 2 gegen einen laufenden lokalen Server mit Mail-Attrappe: Eintragen, Bestätigen,
// neuer Termin → Mail, keine Doppelmail, Vorab-Termin wartet, Abmelden. Räumt danach auf.
//
// Aufruf: node werkzeug/warteliste-pruefen.js [http://localhost:8871]
// Passwort aus FUEHRUNGEN_ADMIN_PASSWORD (.env). Nur lokal (Mails landen in .netlify/mail-ausgang).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { faelligeTermine } = require('../netlify/functions/_lib/warteliste');

let fehler = 0;
let n = 0;
function pruef(name, ok, info) { n++; console.log((ok ? 'OK   ' : 'FEHL ') + name + (info ? '  → ' + info : '')); if (!ok) fehler++; }

// ---------------------------------------------------------------- Teil 1: ohne Server
(() => {
  const F = 'f1';
  const jetzt = Date.now();
  const tag = (d) => new Date(jetzt + d * 864e5).toISOString().slice(0, 10);
  const vor = (min) => new Date(jetzt - min * 60000).toISOString();
  const s = {
    termine: [
      { id: 'alt', fuehrungId: F, datumIso: tag(30), uhrzeit: '09:00', maxPersonen: 20, erstelltAm: vor(600) },
      { id: 'neu', fuehrungId: F, datumIso: tag(60), uhrzeit: '09:00', maxPersonen: 20, erstelltAm: vor(5) },
      { id: 'voll', fuehrungId: F, datumIso: tag(70), uhrzeit: '09:00', maxPersonen: 2, erstelltAm: vor(5) },
      { id: 'abgesagt', fuehrungId: F, datumIso: tag(80), uhrzeit: '09:00', maxPersonen: 20, erstelltAm: vor(5), status: 'abgesagt' },
      { id: 'vorab', fuehrungId: F, datumIso: tag(90), uhrzeit: '09:00', maxPersonen: 20, erstelltAm: vor(5), fuerAlleAb: new Date(jetzt + 864e5).toISOString() },
      { id: 'fremd', fuehrungId: 'f2', datumIso: tag(60), uhrzeit: '09:00', maxPersonen: 20, erstelltAm: vor(5) },
      { id: 'ohneZeit', fuehrungId: F, datumIso: tag(65), uhrzeit: '09:00', maxPersonen: 20 },
    ],
    buchungen: [{ terminId: 'voll', personen: 2, status: 'bezahlt' }],
  };
  const e = { status: 'bestaetigt', fuehrungId: F, angemeldet: vor(60), benachrichtigt: {} };
  try {
    assert.deepStrictEqual(faelligeTermine(s, e, jetzt).map((t) => t.id), ['neu']);
    pruef('Fällig nur: neu angelegt, frei, für alle, eigene Führung', true);
  } catch (err) { pruef('Fällig nur: neu angelegt, frei, für alle, eigene Führung', false, faelligeTermine(s, e, jetzt).map((t) => t.id).join(',')); }
  pruef('Unbestätigt bekommt nichts', faelligeTermine(s, { ...e, status: 'wartet' }, jetzt).length === 0);
  pruef('Schon informiert: keine zweite Mail', faelligeTermine(s, { ...e, benachrichtigt: { neu: vor(1) } }, jetzt).length === 0);
  pruef('Vorab-Termin kommt, sobald er für alle offen ist', faelligeTermine(s, e, jetzt + 2 * 864e5).map((t) => t.id).includes('vorab'));
  pruef('Termin vor der Eintragung zählt nicht als neu', faelligeTermine(s, { ...e, angemeldet: vor(1) }, jetzt).length === 0);
})();

// ---------------------------------------------------------------- Teil 2: gegen den Server
const BASIS = (process.argv[2] || 'http://localhost:8871').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
const AUSGANG = path.join(__dirname, '..', '.netlify', 'mail-ausgang');
const lauf = Date.now().toString(36);
const EMAIL = 'warteliste-' + lauf + '@example.com';

async function post(fn, body) {
  const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; }
  return { status: r.status, j, kopf: r.headers };
}
const admin = (action, x) => post('admin-api', { action, password: PW, ...x });
// Stand des Mailausgangs: Menge der vorhandenen Dateien. mailsSeit(stand) liefert nur Mails,
// die danach dazugekommen sind (über Zeitstempel war es zu ungenau).
function ausgangStand() { return new Set(fs.existsSync(AUSGANG) ? fs.readdirSync(AUSGANG) : []); }
function mailsSeit(stand, an) {
  if (!fs.existsSync(AUSGANG)) return [];
  return fs.readdirSync(AUSGANG).filter((f) => f.endsWith('.json') && !stand.has(f))
    .map((f) => ({ f, j: JSON.parse(fs.readFileSync(path.join(AUSGANG, f), 'utf8')) }))
    .filter((m) => !an || m.j.an === an)
    .map((m) => ({ ...m.j, text: fs.readFileSync(path.join(AUSGANG, m.f.replace(/\.json$/, '.txt')), 'utf8'), html: path.join(AUSGANG, m.f.replace(/\.json$/, '.html')) }));
}
const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function versand() { await fetch(B + 'warteliste-versand'); await warte(1500); }
function tagIn(d) { return new Date(Date.now() + d * 864e5).toISOString().slice(0, 10); }

(async () => {
  if (!PW) { console.error('FUEHRUNGEN_ADMIN_PASSWORD fehlt.'); process.exit(2); }
  if (!/localhost|127\.0\.0\.1/.test(BASIS)) { console.error('Nur lokal (Mail-Attrappe).'); process.exit(2); }
  console.log('\nTeil 2 gegen', BASIS);

  // Aufbau: Prüfführung mit einem ausgebuchten Termin (0 Plätze freigeschaltet)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bild = await post('fuehrungen-bild-upload', { password: PW, contentType: 'image/png', imageBase64: png, filename: 'p.png' });
  const bildId = bild.j.imageId || bild.j.id;
  const f = await admin('create-fuehrung', { titel: 'Prüfführung Warteliste ' + lauf, kurzbeschreibung: 'Probe', langbeschreibung: 'Probe für die Warteliste.', ort: 'Seelow', preisProPerson: 49, bildUebersichtId: bildId, bildDetailId: bildId });
  const F = f.j.fuehrung && f.j.fuehrung.id;
  pruef('Prüfführung angelegt', !!F, f.j.error);
  if (!F) process.exit(1);
  const t1 = await admin('create-termin', { fuehrungId: F, datumIso: tagIn(20), uhrzeit: '09:00', maxPersonen: 20 });
  await admin('freischalten', { terminId: t1.j.termin.id, freigeschaltet: 0 });
  const oeff = await fetch(B + 'termine-oeffentlich?fuehrungId=' + F).then((r) => r.json());
  pruef('Termin erscheint als ausgebucht (Feld wird gezeigt)', oeff.termine.length === 1 && oeff.termine[0].ausgebucht);
  const angelegt = [t1.j.termin.id];

  // Eintragen
  let r = await post('warteliste', { fuehrungId: F, email: EMAIL, einwilligung: false });
  pruef('Ohne Haken → 400', r.status === 400, r.j.error);
  r = await post('warteliste', { fuehrungId: F, email: 'kaputt', einwilligung: true });
  pruef('Ungültige Adresse → 400', r.status === 400, r.j.error);
  let t0 = ausgangStand();
  r = await post('warteliste', { fuehrungId: F, email: 'bot@example.com', einwilligung: true, firma: 'Spam' });
  pruef('Honigtopf: ok, aber keine Mail', r.status === 200 && mailsSeit(t0, 'bot@example.com').length === 0);
  t0 = ausgangStand();
  r = await post('warteliste', { fuehrungId: F, email: EMAIL.toUpperCase(), einwilligung: true });
  const best = mailsSeit(t0, EMAIL);
  pruef('Eintragen → genau eine Bestätigungsmail', r.status === 200 && best.length === 1, best[0] && best[0].betreff);
  const linkB = (best[0].text.match(/https?:\/\/\S+\?bestaetigen=[0-9a-f]+/) || [])[0];
  const linkA = (best[0].text.match(/https?:\/\/\S+\?abmelden=[0-9a-f]+/) || [])[0];
  pruef('Bestätigungsmail hat Bestätigungs- und Abmeldelink auf diesen Server', !!linkB && !!linkA && linkB.startsWith(BASIS));
  t0 = ausgangStand();
  r = await post('warteliste', { fuehrungId: F, email: EMAIL, einwilligung: true });
  pruef('Sofort nochmal eintragen → keine zweite Mail', r.status === 200 && mailsSeit(t0, EMAIL).length === 0);

  // Neuer Termin VOR der Bestätigung → wird nach der Bestätigung trotzdem gemeldet
  const t2 = await admin('create-termin', { fuehrungId: F, datumIso: tagIn(40), uhrzeit: '10:00', maxPersonen: 20 });
  angelegt.push(t2.j.termin.id);
  t0 = ausgangStand();
  await versand();
  pruef('Unbestätigt → keine Terminmail', mailsSeit(t0, EMAIL).length === 0);

  const bst = await fetch(linkB, { redirect: 'manual' });
  pruef('Bestätigungslink → Seite „Sie stehen auf der Liste“', bst.status === 303 && /ergebnis=bestaetigt/.test(bst.headers.get('location')), bst.headers.get('location'));

  t0 = ausgangStand();
  await versand();
  let neu = mailsSeit(t0, EMAIL);
  pruef('Neuer Termin → genau eine Terminmail', neu.length === 1, neu.map((m) => m.betreff).join(' | '));
  if (neu[0]) {
    pruef('Terminmail enthält Buchungslink zur Führung', neu[0].text.includes(BASIS + '/fuehrung.html?id=' + F));
    pruef('Terminmail hat Ein-Klick-Abmeldung im Kopf', /abmelden=/.test((neu[0].kopfzeilen || {})['List-Unsubscribe'] || ''));
    console.log('     Betreff: ' + neu[0].betreff + '\n     Ansicht: ' + neu[0].html);
  }
  t0 = ausgangStand();
  await versand();
  pruef('Zweiter Lauf → keine Doppelmail', mailsSeit(t0, EMAIL).length === 0);

  // Vorab-Termin (nur Mitglieder) → noch keine Mail
  const t3 = await admin('create-termin', { fuehrungId: F, datumIso: tagIn(60), uhrzeit: '09:00', maxPersonen: 20, fuerAlleAb: new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 16) });
  if (t3.j.termin) angelegt.push(t3.j.termin.id);
  t0 = ausgangStand();
  await versand();
  pruef('Vorab-Termin für Mitglieder → noch keine Mail', t3.j.ok && mailsSeit(t0, EMAIL).length === 0, t3.j.error);

  // Bleibt auf der Liste: nächster neuer Termin → wieder Mail
  const t4 = await admin('create-termin', { fuehrungId: F, datumIso: tagIn(80), uhrzeit: '09:00', maxPersonen: 20 });
  angelegt.push(t4.j.termin.id);
  t0 = ausgangStand();
  await versand();
  pruef('Adresse bleibt auf der Liste: nächster Termin → wieder eine Mail', mailsSeit(t0, EMAIL).length === 1);

  // Abmelden
  const ab = await fetch(linkA, { redirect: 'manual' });
  pruef('Abmeldelink → Seite „Sie sind abgemeldet“', ab.status === 303 && /ergebnis=abgemeldet/.test(ab.headers.get('location')));
  const t5 = await admin('create-termin', { fuehrungId: F, datumIso: tagIn(100), uhrzeit: '09:00', maxPersonen: 20 });
  angelegt.push(t5.j.termin.id);
  t0 = ausgangStand();
  await versand();
  pruef('Nach dem Abmelden → keine Mail mehr', mailsSeit(t0, EMAIL).length === 0);
  const ab2 = await fetch(linkA, { redirect: 'manual' });
  pruef('Alter Link danach → „nicht mehr gültig“', /ergebnis=unbekannt/.test(ab2.headers.get('location') || ''));

  // Aufräumen
  for (const id of angelegt) await admin('delete-termin', { terminId: id });
  const del = await admin('delete-fuehrung', { fuehrungId: F });
  pruef('Aufgeräumt (Termine und Prüfführung gelöscht)', del.j.ok, del.j.error);

  console.log('\n' + (n - fehler) + ' von ' + n + ' Prüfpunkten bestanden.');
  process.exit(fehler ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
