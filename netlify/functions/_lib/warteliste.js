// Warteliste je Führung mit Double-Opt-in (Auftrag 14.12.2026).
//
// Unter den Terminen einer Führung kann man sich immer mit seiner E-Mail-Adresse eintragen (auch
// wenn noch Plätze frei sind, der Termin aber nicht passt, Wunsch 14.12.2026). Erst nach dem Klick in der Bestätigungsmail steht die Adresse auf der
// Liste. Sobald danach ein neuer Termin dieser Führung online und für alle buchbar ist, geht
// automatisch eine Mail mit dem Buchungslink raus (warteliste-versand.js, alle 10 Minuten).
// Die Adresse BLEIBT danach auf der Liste (Entscheidung 14.12.2026) und bekommt bei jedem
// weiteren neuen Termin wieder eine Mail, bis sie sich abmeldet.
//
// Speicher "fuehrungen-warteliste" (mit -live im Produktivbetrieb), ein Blob je Adresse und Führung:
//   m/<fuehrungId>/<sha256(email)>  {email, fuehrungId, status:'wartet'|'bestaetigt', token,
//                                    angemeldet, bestaetigt, basis, benachrichtigt:{terminId: zeit}}
//   t/<token>                       -> Schlüssel des Eintrags (für Bestätigen/Abmelden)
// Ein Blob je Eintrag: Eintragungen kommen sich nie gegenseitig oder den Buchungen in die Quere.

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');
const { speicherName, belegtePersonen, buchbarePlaetze, terminDatumZeit } = require('./store');

const UNBESTAETIGT_TAGE = 7;
const TOKEN_RE = /^[0-9a-f]{48}$/;

function speicher() {
  return getStore({ name: speicherName('fuehrungen-warteliste'), consistency: 'strong' });
}

function eintragSchluessel(fuehrungId, email) {
  return 'm/' + fuehrungId + '/' + crypto.createHash('sha256').update(email).digest('hex');
}

function neuerToken() {
  return crypto.randomBytes(24).toString('hex');
}

// Adresse für Links in den Mails. Nur bekannte Hosts, sonst die echte Domain: Ein gefälschter
// Host-Kopf darf nie einen fremden Link in eine Mail bringen.
function basisAus(event) {
  const h = (event && event.headers) || {};
  const host = String(h['x-forwarded-host'] || h.host || '').toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return 'http://' + host;
  if (/(^|\.)marschbefehl\.com$/.test(host) || /\.netlify\.app$/.test(host)) return 'https://' + host;
  return 'https://marschbefehl.com';
}

function links(basis, fuehrungId, token) {
  const f = basis + '/.netlify/functions/warteliste';
  return {
    bestaetigen: f + '?bestaetigen=' + token,
    abmelden: f + '?abmelden=' + token,
    buchen: basis + '/fuehrung.html?id=' + encodeURIComponent(fuehrungId) + '#termine',
  };
}

// Ist der Termin gerade für jeden buchbar? (nicht abgesagt, in der Zukunft, kein Vorab-Zeitraum
// mehr, mindestens ein freier Platz). Ein Termin mit Vorab-Code für Mitglieder wird erst gemeldet,
// wenn er für alle offen ist – sonst bekäme die Warteliste einen Link, mit dem sie nicht buchen kann.
function frischBuchbar(state, termin, jetztMs) {
  if (termin.status === 'abgesagt') return false;
  if (terminDatumZeit(termin).getTime() < jetztMs) return false;
  if (termin.fuerAlleAb && jetztMs < new Date(termin.fuerAlleAb).getTime()) return false; // wie vorabAktiv, aber mit jetztMs
  return buchbarePlaetze(termin) - belegtePersonen(state, termin.id) > 0;
}

// Welche Termine muss dieser bestätigte Eintrag noch erfahren? Neu ist ein Termin, der NACH der
// Eintragung angelegt wurde (nicht nach der Bestätigung: wer sich einträgt und erst Stunden später
// klickt, soll einen Termin aus der Zwischenzeit nicht verpassen). Ältere Termine ohne erstelltAm
// gelten als alt.
function faelligeTermine(state, eintrag, jetztMs) {
  if (!eintrag || eintrag.status !== 'bestaetigt') return [];
  const seit = new Date(eintrag.angemeldet).getTime();
  const schon = eintrag.benachrichtigt || {};
  return state.termine
    .filter((t) => t.fuehrungId === eintrag.fuehrungId)
    .filter((t) => t.erstelltAm && new Date(t.erstelltAm).getTime() > seit)
    .filter((t) => !schon[t.id])
    .filter((t) => frischBuchbar(state, t, jetztMs))
    .sort((a, b) => terminDatumZeit(a).getTime() - terminDatumZeit(b).getTime());
}

module.exports = { speicher, eintragSchluessel, neuerToken, basisAus, links, frischBuchbar, faelligeTermine, TOKEN_RE, UNBESTAETIGT_TAGE };
