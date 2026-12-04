// Heftlager (04.12.2026): Bestand der Hefte „Die Akte zur Führung“.
//
// Zugänge trägt er von Hand ein (Lieferung der Druckerei), Einzelverkäufe vor Ort ebenfalls
// (immer einer Führung zugeordnet). Online gebuchte Hefte zählen von selbst:
//   - Termin liegt noch vor uns  -> "reserviert" (Heft liegt noch im Lager, ist aber vergeben)
//   - Termin ist vorbei           -> "ausgegeben" (Heft ist weg)
//   - Buchung storniert/abgelaufen -> zählt gar nicht (Heft wird wieder frei)
// Gezählt werden dieselben Buchungen wie bei „Hefte drucken“ in der Übersicht:
// bezahlt, in Prüfung, Überweisung offen.
//
// Gespeichert in state.heftlager = { warnGrenze, bewegungen: [{id, art, menge, datum, terminId, notiz, erstelltAm}] }.

const { hefteVon } = require('./heft');

const ZAEHLENDE_STATUS = ['bezahlt', 'pruefen', 'wartet-ueberweisung'];
const ARTEN = ['lieferung', 'verkauf'];
const MENGE_MAX = 10000;
const NOTIZ_MAX = 200;

function lagerErgaenzen(state) {
  if (!state.heftlager || typeof state.heftlager !== 'object') state.heftlager = {};
  const l = state.heftlager;
  if (!Array.isArray(l.bewegungen)) l.bewegungen = [];
  if (!(Number.isInteger(l.warnGrenze) && l.warnGrenze >= 0)) l.warnGrenze = null;
  return l;
}

function terminVorbei(termin, jetztMs) {
  const d = new Date(`${termin.datumIso}T${termin.uhrzeit || '00:00'}:00`);
  return d.getTime() < jetztMs;
}

/** Bestand und Aufteilung je Termin. */
function bestandBerechnen(state, jetztMs) {
  const jetzt = jetztMs || Date.now();
  const lager = lagerErgaenzen(state);
  const termine = new Map(state.termine.map((t) => [t.id, t]));

  let geliefert = 0;
  let verkauft = 0;
  for (const b of lager.bewegungen) {
    if (b.art === 'lieferung') geliefert += b.menge;
    else if (b.art === 'verkauf') verkauft += b.menge;
  }

  let reserviert = 0;
  let ausgegeben = 0;
  const jeTermin = new Map();
  const eintrag = (terminId) => {
    if (!jeTermin.has(terminId)) jeTermin.set(terminId, { terminId, gebucht: 0, verkauft: 0 });
    return jeTermin.get(terminId);
  };
  for (const b of state.buchungen) {
    const n = hefteVon(b);
    if (!n || !ZAEHLENDE_STATUS.includes(b.status || 'bezahlt')) continue;
    const t = termine.get(b.terminId);
    // Termin gelöscht: Heft wurde ausgegeben oder ist verloren -> wie vorbei zählen.
    if (!t || terminVorbei(t, jetzt)) ausgegeben += n; else reserviert += n;
    eintrag(b.terminId).gebucht += n;
  }
  for (const b of lager.bewegungen) {
    if (b.art === 'verkauf' && b.terminId) eintrag(b.terminId).verkauft += b.menge;
  }

  const imLager = geliefert - verkauft - ausgegeben;
  const frei = imLager - reserviert;
  return {
    geliefert,
    verkauft,
    ausgegeben,
    reserviert,
    imLager,
    frei,
    warnGrenze: lager.warnGrenze,
    warnung: lager.warnGrenze !== null && frei < lager.warnGrenze,
    jeTermin: Array.from(jeTermin.values()).map((e) => {
      const t = termine.get(e.terminId);
      return { ...e, datumIso: t ? t.datumIso : null, uhrzeit: t ? t.uhrzeit : null, vorbei: t ? terminVorbei(t, jetzt) : true };
    }),
  };
}

/** Prüft eine neue Bewegung aus der Anfrage. Liefert {fehler} oder {bewegung}. */
function bewegungAusBody(body, state) {
  const art = body.art;
  if (!ARTEN.includes(art)) return { fehler: 'Unbekannte Art (Lieferung oder Verkauf).' };
  const menge = Number(body.menge);
  if (!Number.isInteger(menge) || menge < 1 || menge > MENGE_MAX) return { fehler: 'Bitte eine ganze Zahl ab 1 als Menge angeben.' };
  const datum = typeof body.datum === 'string' ? body.datum.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datum) || Number.isNaN(new Date(datum + 'T00:00:00').getTime())) return { fehler: 'Ungültiges Datum.' };
  const notiz = typeof body.notiz === 'string' ? body.notiz.trim().slice(0, NOTIZ_MAX) : '';
  let terminId = null;
  if (art === 'verkauf') {
    terminId = typeof body.terminId === 'string' ? body.terminId.trim() : '';
    if (!terminId) return { fehler: 'Bitte die Führung wählen, bei der verkauft wurde.' };
    if (!state.termine.some((t) => t.id === terminId)) return { fehler: 'Diese Führung gibt es nicht (mehr).' };
  }
  return { bewegung: { art, menge, datum, terminId, notiz } };
}

module.exports = { lagerErgaenzen, bestandBerechnen, bewegungAusBody, ZAEHLENDE_STATUS };
