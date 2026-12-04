// Prüflauf Heftlager (04.12.2026).
// Teil A rechnet den Bestand an einem erfundenen Stand nach (auch vergangene Führungen,
// die sich über die Buchung nicht anlegen lassen). Teil B spielt den echten Ablauf gegen
// einen laufenden lokalen Server durch: Lieferung, Verkauf vor Ort, Online-Buchung mit Heft
// (reserviert), Storno (wieder frei), Warngrenze, Löschen, falsche Eingaben.
//
// Aufruf:  node werkzeug/heftlager-pruefen.js [http://localhost:8894]
// Braucht die Prüf-Führung aus testdaten-anlegen.js. Eigene Einträge werden am Ende gelöscht,
// Prüfbuchungen storniert, die Warngrenze zurückgesetzt. Exit-Code 1 bei Fehlern.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { bestandBerechnen } = require('../netlify/functions/_lib/heftlager');

let fehler = 0;
function pruef(name, ok, info) { console.log((ok ? 'OK   ' : 'FEHL ') + name + (info !== undefined && info !== '' ? '  → ' + info : '')); if (!ok) fehler++; }

// ---------- Teil A: Rechnung ----------
(function teilA() {
  console.log('Teil A: Bestandsrechnung');
  const jetzt = new Date('2026-12-10T12:00:00').getTime();
  const state = {
    termine: [
      { id: 'alt', datumIso: '2026-12-01', uhrzeit: '10:00' },
      { id: 'neu', datumIso: '2026-12-20', uhrzeit: '10:00' },
    ],
    buchungen: [
      { terminId: 'alt', hefte: 4, status: 'bezahlt' },
      { terminId: 'alt', hefte: 2, status: 'storniert' },
      { terminId: 'neu', hefte: 3, status: 'bezahlt' },
      { terminId: 'neu', hefte: 1, status: 'wartet-ueberweisung' },
      { terminId: 'neu', hefte: 5, status: 'reserviert' }, // steckt noch in der Kasse, zählt nicht
      { terminId: 'neu', hefte: 2, status: 'abgelaufen' },
      { terminId: 'weg', hefte: 1, status: 'bezahlt' }, // Termin gelöscht -> ausgegeben
      { terminId: 'neu', personen: 2 }, // alte Buchung ohne Heft
    ],
    heftlager: {
      warnGrenze: 85,
      bewegungen: [
        { art: 'lieferung', menge: 100 },
        { art: 'verkauf', menge: 2, terminId: 'alt' },
        { art: 'verkauf', menge: 1, terminId: 'neu' },
      ],
    },
  };
  const b = bestandBerechnen(state, jetzt);
  pruef('geliefert 100', b.geliefert === 100, b.geliefert);
  pruef('vor Ort verkauft 3', b.verkauft === 3, b.verkauft);
  pruef('ausgegeben 5 (4 vergangene Führung + 1 gelöschter Termin, Storno zählt nicht)', b.ausgegeben === 5, b.ausgegeben);
  pruef('reserviert 4 (bezahlt + Überweisung offen; Kasse und abgelaufen zählen nicht)', b.reserviert === 4, b.reserviert);
  pruef('im Lager 92 = 100 − 3 − 5', b.imLager === 92, b.imLager);
  pruef('frei 88 = 92 − 4', b.frei === 88, b.frei);
  pruef('keine Warnung bei 88 ≥ 85', b.warnung === false);
  state.heftlager.warnGrenze = 89;
  pruef('Warnung bei 88 < 89', bestandBerechnen(state, jetzt).warnung === true);
  const alt = b.jeTermin.find((e) => e.terminId === 'alt');
  const neu = b.jeTermin.find((e) => e.terminId === 'neu');
  pruef('je Führung alt: 4 gebucht, 2 verkauft, vorbei', alt && alt.gebucht === 4 && alt.verkauft === 2 && alt.vorbei === true, JSON.stringify(alt));
  pruef('je Führung neu: 4 gebucht, 1 verkauft, steht an', neu && neu.gebucht === 4 && neu.verkauft === 1 && neu.vorbei === false, JSON.stringify(neu));
  const leer = bestandBerechnen({ termine: [], buchungen: [] }, jetzt);
  pruef('leerer Stand: alles 0, keine Warnung', leer.frei === 0 && leer.imLager === 0 && leer.warnung === false && leer.warnGrenze === null);
})();

// ---------- Teil B: gegen den Server ----------
const BASIS = (process.argv[2] || 'http://localhost:8894').replace(/\/$/, '');
const B = BASIS + '/.netlify/functions/';
const PW = process.env.FUEHRUNGEN_ADMIN_PASSWORD;
async function post(fn, body) {
  const r = await fetch(B + fn, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { roh: t }; }
  return { status: r.status, j };
}
const admin = (action, body) => post('admin-api', { action, password: PW, ...(body || {}) });
const lager = async () => (await admin('heftlager')).j;

(async () => {
  if (!PW || !/localhost|127\.0\.0\.1/.test(BASIS)) { console.log('Teil B übersprungen (nur lokal mit Passwort).'); process.exit(fehler ? 1 : 0); }
  console.log('Teil B: gegen', BASIS);
  const l = (await admin('list')).j;
  const f = l.fuehrungen && l.fuehrungen.find((x) => x.titel === 'Prüf-Führung (TEST)');
  if (!f) { console.error('Prüf-Führung fehlt. Erst: node werkzeug/testdaten-anlegen.js ' + BASIS); process.exit(2); }
  const termin = l.termine.find((t) => t.fuehrungId === f.id && !t.istVergangenheit && t.freiePlaetze >= 2 && t.status !== 'abgesagt');
  if (!termin) { console.error('Kein freier Termin der Prüf-Führung.'); process.exit(2); }
  const fuehrungFelder = (mehr) => ({ fuehrungId: f.id, titel: f.titel, kurzbeschreibung: f.kurzbeschreibung, langbeschreibung: f.langbeschreibung, ort: f.ort, preisProPerson: f.preisProPerson, ...mehr });
  const eigene = [];
  let buchungNr = null;
  const start = await lager();
  pruef('Heftlager lesbar', start.ok === true && !!start.bestand, start.error);
  const s0 = start.bestand;
  const alteGrenze = s0.warnGrenze;
  try {
    let r = await admin('heftlager-buchen', { art: 'lieferung', menge: 50, datum: '2026-12-04', notiz: 'Prüflauf Druckerei' });
    pruef('Lieferung 50 einbuchen', r.j.ok === true, r.j.error); if (r.j.bewegung) eigene.push(r.j.bewegung.id);
    r = await admin('heftlager-buchen', { art: 'verkauf', menge: 3, datum: termin.datumIso, terminId: termin.id });
    pruef('Verkauf 3 bei der Führung', r.j.ok === true, r.j.error); if (r.j.bewegung) eigene.push(r.j.bewegung.id);
    let s = (await lager()).bestand;
    pruef('geliefert +50, verkauft +3, frei +47', s.geliefert === s0.geliefert + 50 && s.verkauft === s0.verkauft + 3 && s.frei === s0.frei + 47, `frei ${s0.frei} → ${s.frei}`);

    for (const [name, body] of [
      ['Menge 0', { art: 'lieferung', menge: 0, datum: '2026-12-04' }],
      ['Menge 1,5', { art: 'lieferung', menge: 1.5, datum: '2026-12-04' }],
      ['ohne Datum', { art: 'lieferung', menge: 5 }],
      ['Verkauf ohne Führung', { art: 'verkauf', menge: 1, datum: '2026-12-04' }],
      ['Verkauf an unbekannte Führung', { art: 'verkauf', menge: 1, datum: '2026-12-04', terminId: 'gibtsnicht' }],
      ['unbekannte Art', { art: 'schenkung', menge: 1, datum: '2026-12-04' }],
    ]) {
      r = await admin('heftlager-buchen', body);
      pruef(name + ' → 400', r.status === 400, r.j.error);
    }
    const ohneLogin = await post('admin-api', { action: 'heftlager' });
    pruef('ohne Anmeldung → 401', ohneLogin.status === 401);

    // Online-Buchung mit 2 Heften: reserviert, nach Storno wieder frei
    await admin('edit-fuehrung', fuehrungFelder({ heftPreis: 12 }));
    r = await post('buchung-anlegen', { terminId: termin.id, name: 'Heftlager-Prüfgast', email: 'heftlager-' + Date.now() + '@example.com', strasse: 'Probeweg 1', plz: '15306', ort: 'Seelow', telefon: '0170 1', personen: 1, hefte: 2, fahrzeug: 'eigen', agb: true, firma: '' });
    pruef('Buchung mit 2 Heften angelegt', r.status === 200, r.j.error);
    buchungNr = r.j.nummer;
    s = (await lager()).bestand;
    pruef('noch in der Kasse: zählt nicht als reserviert', s.reserviert === s0.reserviert, s.reserviert);
    await post('attrappe-bezahlen', { nr: buchungNr, s: new URL(r.j.url).searchParams.get('s'), ergebnis: 'bezahlt' });
    s = (await lager()).bestand;
    pruef('bezahlt: 2 reserviert, frei −2', s.reserviert === s0.reserviert + 2 && s.frei === s0.frei + 45, `reserviert ${s.reserviert}, frei ${s.frei}`);
    const jt = s.jeTermin.find((e) => e.terminId === termin.id);
    pruef('je Führung: 2 online, 3 vor Ort', jt && jt.gebucht >= 2 && jt.verkauft >= 3, JSON.stringify(jt));
    const b = (await admin('list')).j.buchungen.find((x) => x.nummer === buchungNr);
    await admin('cancel-buchung', { buchungId: b.id, erstatten: true, grund: 'Heftlager-Prüflauf' });
    s = (await lager()).bestand;
    pruef('nach Storno wieder frei', s.reserviert === s0.reserviert && s.frei === s0.frei + 47, `reserviert ${s.reserviert}, frei ${s.frei}`);
    buchungNr = null;

    // Warngrenze
    r = await admin('heftlager-warngrenze', { warnGrenze: s.frei + 1 });
    s = (await lager()).bestand;
    pruef('Warngrenze über frei → Warnung', r.j.ok === true && s.warnung === true, s.warnGrenze);
    r = await admin('heftlager-warngrenze', { warnGrenze: -1 });
    pruef('Warngrenze −1 → 400', r.status === 400);
    await admin('heftlager-warngrenze', { warnGrenze: null });
    s = (await lager()).bestand;
    pruef('Warngrenze leer → aus', s.warnGrenze === null && s.warnung === false);

    // Löschen
    r = await admin('heftlager-loeschen', { id: eigene[1] });
    s = (await lager()).bestand;
    pruef('Verkauf gelöscht: frei +3', r.j.ok === true && s.frei === s0.frei + 50, s.frei);
    eigene.splice(1, 1);
    r = await admin('heftlager-loeschen', { id: 'gibtsnicht' });
    pruef('Löschen unbekannt → 404', r.status === 404);
  } finally {
    for (const id of eigene) await admin('heftlager-loeschen', { id });
    await admin('heftlager-warngrenze', { warnGrenze: alteGrenze });
    await admin('edit-fuehrung', fuehrungFelder({ heftPreis: f.heftPreis || 0 }));
    if (buchungNr) {
      const b = (await admin('list')).j.buchungen.find((x) => x.nummer === buchungNr);
      if (b) await admin('cancel-buchung', { buchungId: b.id, erstatten: true, grund: 'Heftlager-Prüflauf' });
    }
    const ende = (await lager()).bestand;
    pruef('aufgeräumt: Bestand wie vorher', ende.frei === s0.frei && ende.geliefert === s0.geliefert && ende.verkauft === s0.verkauft, `frei ${s0.frei} → ${ende.frei}`);
  }
  console.log(fehler ? fehler + ' Fehler' : 'Alles bestanden');
  process.exit(fehler ? 1 : 0);
})();
