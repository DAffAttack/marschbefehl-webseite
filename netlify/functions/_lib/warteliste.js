// Warteliste für neue Führungstermine mit Double-Opt-in (Auftrag 14.12.2026).
//
// EINE Liste für alle Führungen (Entscheidung 15.12.2026): Wer sich auf irgendeiner Führungsseite
// einträgt, bekommt bei jedem neuen Termin JEDER Führung eine Mail, auch für Führungen, die es
// beim Eintragen noch gar nicht gab. Das Feld steht immer unter den Terminen, auch wenn noch
// Plätze frei sind (Wunsch 14.12.2026). Erst nach dem Klick in der Bestätigungsmail steht die
// Adresse auf der Liste. Neue Termine meldet warteliste-versand.js (alle 10 Minuten).
// Die Adresse BLEIBT danach auf der Liste (Entscheidung 14.12.2026), bis sie sich abmeldet.
//
// Speicher "fuehrungen-warteliste" (mit -live im Produktivbetrieb), ein Blob je Adresse:
//   a/<sha256(email)>  {email, quelle:fuehrungId, status:'wartet'|'bestaetigt', token,
//                       angemeldet, bestaetigt, basis, benachrichtigt:{terminId: zeit}}
//   t/<token>          -> Schlüssel des Eintrags (für Bestätigen/Abmelden)
// Altbestand bis 15.12.2026: m/<fuehrungId>/<sha256> (Liste je Führung). altBestandUmziehen()
// führt solche Einträge in a/ zusammen; alte Links in Mails funktionieren weiter.

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');
const { speicherName, belegtePersonen, buchbarePlaetze, terminDatumZeit } = require('./store');

const UNBESTAETIGT_TAGE = 7;
const TOKEN_RE = /^[0-9a-f]{48}$/;

function speicher() {
  return getStore({ name: speicherName('fuehrungen-warteliste'), consistency: 'strong' });
}

function eintragSchluessel(email) {
  return 'a/' + crypto.createHash('sha256').update(email).digest('hex');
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

function links(basis, token) {
  const f = basis + '/.netlify/functions/warteliste';
  return { bestaetigen: f + '?bestaetigen=' + token, abmelden: f + '?abmelden=' + token };
}

function buchenLink(basis, fuehrungId) {
  return basis + '/fuehrung.html?id=' + encodeURIComponent(fuehrungId) + '#termine';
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

// Welche Termine (aller Führungen) muss dieser bestätigte Eintrag noch erfahren? Neu ist ein
// Termin, der NACH der Eintragung angelegt wurde (nicht nach der Bestätigung: wer sich einträgt
// und erst Stunden später klickt, soll einen Termin aus der Zwischenzeit nicht verpassen).
// Ältere Termine ohne erstelltAm gelten als alt. Termine ohne existierende Führung zählen nicht.
function faelligeTermine(state, eintrag, jetztMs) {
  if (!eintrag || eintrag.status !== 'bestaetigt') return [];
  const seit = new Date(eintrag.angemeldet).getTime();
  const schon = eintrag.benachrichtigt || {};
  const fuehrungen = new Set((state.fuehrungen || []).map((f) => f.id));
  return state.termine
    .filter((t) => fuehrungen.has(t.fuehrungId))
    .filter((t) => t.erstelltAm && new Date(t.erstelltAm).getTime() > seit)
    .filter((t) => !schon[t.id])
    .filter((t) => frischBuchbar(state, t, jetztMs))
    .sort((a, b) => terminDatumZeit(a).getTime() - terminDatumZeit(b).getTime());
}

// Zwei Einträge derselben Adresse zusammenführen: bestätigt gewinnt, früheste Eintragung zählt,
// bereits gemeldete Termine aus beiden bleiben gemeldet.
function zusammenfuehren(a, b) {
  if (!a) return b;
  const best = a.status === 'bestaetigt' ? a : b.status === 'bestaetigt' ? b : a;
  const frueh = (x, y) => (!x ? y : !y ? x : (x < y ? x : y));
  return {
    ...best,
    quelle: a.quelle || b.quelle || a.fuehrungId || b.fuehrungId || null,
    angemeldet: frueh(a.angemeldet, b.angemeldet),
    benachrichtigt: { ...(b.benachrichtigt || {}), ...(a.benachrichtigt || {}) },
  };
}

// Altbestand (m/<fuehrungId>/<hash>) in a/<hash> überführen. Beide Tokens bleiben gültig:
// t/<alterToken> zeigt danach auf den neuen Schlüssel.
async function altBestandUmziehen(store) {
  const { blobs } = await store.list({ prefix: 'm/' });
  let umgezogen = 0;
  for (const b of blobs) {
    const alt = await store.get(b.key, { type: 'json' });
    if (!alt) { await store.delete(b.key); continue; }
    const k = eintragSchluessel(alt.email);
    const vorhanden = await store.get(k, { type: 'json' });
    const neu = zusammenfuehren(vorhanden, { ...alt, quelle: alt.fuehrungId });
    delete neu.fuehrungId;
    await store.setJSON(k, neu);
    if (alt.token) await store.set('t/' + alt.token, k);
    if (vorhanden && vorhanden.token && vorhanden.token !== neu.token) await store.set('t/' + vorhanden.token, k);
    await store.delete(b.key);
    umgezogen++;
  }
  return umgezogen;
}

module.exports = { speicher, eintragSchluessel, neuerToken, basisAus, links, buchenLink, frischBuchbar, faelligeTermine, zusammenfuehren, altBestandUmziehen, TOKEN_RE, UNBESTAETIGT_TAGE };
