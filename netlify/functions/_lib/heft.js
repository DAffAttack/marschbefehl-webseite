// Heft zum Dazubuchen ("Die Akte zur Führung"). Eine Führung bietet das Heft an, wenn in der
// Verwaltung ein Heftpreis eingetragen ist (fuehrung.heftPreis > 0). Einen Bestellschluss gibt
// es nicht (Entscheidung 29.11.2026: Hefte liegen vorrätig): Solange der Termin buchbar ist,
// ist auch das Heft buchbar.
//
// Der Betrag wird ausschließlich hier und in buchung-anlegen.js auf dem Server berechnet,
// nie aus dem Browser übernommen.

const HEFT_TITEL = 'Die Akte zur Führung';
const HEFT_MAX = 10; // höchstens so viele Hefte je Buchung

/** Preis in Cent, 0 = diese Führung hat kein Heft. */
function heftPreisCent(fuehrung) {
  const p = fuehrung && Number(fuehrung.heftPreis);
  return Number.isFinite(p) && p > 0 ? Math.round(p * 100) : 0;
}

/**
 * Das Angebot für einen Termin oder null (die Führung hat kein Heft).
 * @returns {{preisCent:number, titel:string}|null}
 */
function heftAngebot(fuehrung, termin) {
  const preisCent = heftPreisCent(fuehrung);
  if (!preisCent || !termin) return null;
  return { preisCent, titel: HEFT_TITEL };
}

/** Zahl der Hefte einer Buchung (alte Buchungen ohne Feld = 0). */
function hefteVon(buchung) {
  const n = buchung && Number(buchung.hefte);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Anteil der Hefte am Betrag einer Buchung in Cent. */
function heftBetragCent(buchung) {
  return hefteVon(buchung) * (Number(buchung.heftPreisCent) || 0);
}

module.exports = { HEFT_TITEL, HEFT_MAX, heftPreisCent, heftAngebot, hefteVon, heftBetragCent };
