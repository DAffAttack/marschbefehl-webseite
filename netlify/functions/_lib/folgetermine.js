// Folgetermine automatisch anlegen (Auftrag 08.12.2026).
// Ist ein Termin ausgebucht (gleiche Rechnung wie die öffentliche Anzeige „Ausgebucht“),
// wird der nächste Termin derselben Führung angelegt, sofort für alle buchbar.
//
// Die Kette steht hier fest. Neuer Block → eine Zeile ergänzen.
// Ein Folgetermin wird nie doppelt angelegt: Steht an dem Tag schon ein Termin der Führung
// (auch ein abgesagter), passiert nichts. So bleibt eine Absage von Hand eine Absage.

const { belegtePersonen, buchbarePlaetze, neueId, protokoll } = require('./store');

const FOLGETERMINE = [
  { wennVoll: '2027-02-27', neu: '2027-03-27', uhrzeit: '09:00', plaetze: 20 },
  { wennVoll: '2027-03-27', neu: '2027-04-17', uhrzeit: '09:00', plaetze: 20 },
];

function folgetermineAnlegen(state, kette = FOLGETERMINE) {
  const angelegt = [];
  for (const regel of kette) {
    const vorher = state.termine.find((t) => t.datumIso === regel.wennVoll && t.status !== 'abgesagt');
    if (!vorher) continue;
    const schon = state.termine.some((t) => t.fuehrungId === vorher.fuehrungId && t.datumIso === regel.neu);
    if (schon) continue;
    const frei = buchbarePlaetze(vorher) - belegtePersonen(state, vorher.id);
    if (frei > 0) continue;
    const termin = {
      id: neueId(),
      fuehrungId: vorher.fuehrungId,
      datumIso: regel.neu,
      uhrzeit: regel.uhrzeit,
      maxPersonen: regel.plaetze,
      erstelltAm: new Date().toISOString(),
      angelegtVon: 'automatik',
    };
    state.termine.push(termin);
    protokoll(state, { art: 'termin-automatisch', text: regel.wennVoll + ' ausgebucht → ' + regel.neu + ' ' + regel.uhrzeit + ' mit ' + regel.plaetze + ' Plätzen angelegt' });
    angelegt.push({ wennVoll: regel.wennVoll, datumIso: regel.neu, uhrzeit: regel.uhrzeit, plaetze: regel.plaetze, id: termin.id });
  }
  return angelegt;
}

module.exports = { FOLGETERMINE, folgetermineAnlegen };
