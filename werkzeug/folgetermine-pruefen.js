// Prüft die Automatik „Folgetermine“ (_lib/folgetermine.js) ohne Server und ohne zu schreiben.
// Aufruf: node werkzeug/folgetermine-pruefen.js
// Mit echtem Stand (nur lesen): npx netlify blobs:get fuehrungen-live state | node werkzeug/folgetermine-pruefen.js --stand

const assert = require('assert');
const { folgetermineAnlegen, FOLGETERMINE } = require('../netlify/functions/_lib/folgetermine');

const F = 'fuehrung-1';
function stand(belegtFeb, belegtMaerz) {
  const s = { termine: [], buchungen: [], ereignisse: [] };
  s.termine.push({ id: 'jan', fuehrungId: F, datumIso: '2027-01-30', uhrzeit: '09:00', maxPersonen: 20 });
  s.termine.push({ id: 'feb', fuehrungId: F, datumIso: '2027-02-27', uhrzeit: '09:00', maxPersonen: 20 });
  s.buchungen.push({ terminId: 'jan', personen: 20, status: 'bezahlt' });
  if (belegtFeb) s.buchungen.push({ terminId: 'feb', personen: belegtFeb, status: 'bezahlt' });
  if (belegtMaerz !== undefined) {
    s.termine.push({ id: 'mrz', fuehrungId: F, datumIso: '2027-03-27', uhrzeit: '09:00', maxPersonen: 20 });
    if (belegtMaerz) s.buchungen.push({ terminId: 'mrz', personen: belegtMaerz, status: 'bezahlt' });
  }
  return s;
}
let n = 0;
function pruefe(name, fn) { fn(); n++; console.log('ok  ' + name); }

pruefe('Februar 11/20: nichts', () => { const s = stand(11); assert.deepStrictEqual(folgetermineAnlegen(s), []); assert.strictEqual(s.termine.length, 2); });
pruefe('Februar 19/20: nichts', () => { assert.strictEqual(folgetermineAnlegen(stand(19)).length, 0); });
pruefe('Februar 20/20: 27.03. 09:00 mit 20 Plätzen', () => {
  const s = stand(20); const a = folgetermineAnlegen(s);
  assert.strictEqual(a.length, 1); const t = s.termine.find((x) => x.datumIso === '2027-03-27');
  assert.ok(t && t.uhrzeit === '09:00' && t.maxPersonen === 20 && t.fuehrungId === F && !t.fuerAlleAb);
  assert.strictEqual(s.ereignisse[0].art, 'termin-automatisch');
});
pruefe('Zweiter Lauf legt nichts doppelt an', () => { const s = stand(20); folgetermineAnlegen(s); assert.strictEqual(folgetermineAnlegen(s).length, 0); assert.strictEqual(s.termine.length, 3); });
pruefe('Reservierung (läuft) zählt wie auf der Webseite', () => {
  const s = stand(15); s.buchungen.push({ terminId: 'feb', personen: 5, status: 'reserviert', reserviertBis: new Date(Date.now() + 600000).toISOString() });
  assert.strictEqual(folgetermineAnlegen(s).length, 1);
});
pruefe('Abgelaufene Reservierung zählt nicht', () => {
  const s = stand(15); s.buchungen.push({ terminId: 'feb', personen: 5, status: 'reserviert', reserviertBis: new Date(Date.now() - 1000).toISOString() });
  assert.strictEqual(folgetermineAnlegen(s).length, 0);
});
pruefe('März leer: kein April', () => { const s = stand(20, 0); assert.strictEqual(folgetermineAnlegen(s).length, 0); });
pruefe('März voll: 17.04. 09:00', () => {
  const s = stand(20, 20); const a = folgetermineAnlegen(s);
  assert.deepStrictEqual(a.map((x) => x.datumIso), ['2027-04-17']);
});
pruefe('Abgesagter März-Termin wird nicht neu angelegt', () => {
  const s = stand(20); s.termine.push({ id: 'x', fuehrungId: F, datumIso: '2027-03-27', uhrzeit: '09:00', maxPersonen: 20, status: 'abgesagt' });
  assert.strictEqual(folgetermineAnlegen(s).length, 0);
});
pruefe('Kette steht: 27.02.→27.03.→17.04., Samstage', () => {
  assert.deepStrictEqual(FOLGETERMINE.map((r) => r.neu), ['2027-03-27', '2027-04-17']);
  for (const r of FOLGETERMINE) assert.strictEqual(new Date(r.neu + 'T12:00:00').getDay(), 6);
});
console.log(n + ' Prüfpunkte bestanden.');

if (process.argv.includes('--stand')) {
  let roh = '';
  process.stdin.on('data', (d) => { roh += d; }).on('end', () => {
    const s = JSON.parse(roh); s.ereignisse = s.ereignisse || [];
    const a = folgetermineAnlegen(s);
    console.log('Echter Stand jetzt: ' + (a.length ? 'würde anlegen ' + a.map((x) => x.datumIso).join(', ') : 'nichts anzulegen (kein Kettentermin voll)') + '. Nichts geschrieben.');
  });
}
