// Zeitgesteuert (netlify.toml: alle 10 Minuten), Auftrag 14.12.2026:
// Ist ein neuer Termin irgendeiner Führung online und für alle buchbar, bekommt jede bestätigte
// Adresse der Warteliste (eine Liste für alle Führungen, 15.12.2026) eine Mail mit dem Buchungslink. Egal, ob der Termin in der
// Verwaltung angelegt wurde oder von der Folgetermin-Automatik (termin-nachschub).
// Die Adresse bleibt danach auf der Liste; gemerkt wird je Termin, dass sie informiert ist.
// Nebenbei: unbestätigte Eintragungen nach 7 Tagen löschen.
//
// Lokal von Hand auslösen: npx netlify functions:invoke warteliste-versand

const { blobsVerbinden, readState, findFuehrung } = require('./_lib/store');
const { mailSenden, kopieAn, wartelisteTerminMail, wartelisteBetreiberMail } = require('./_lib/mail');
const W = require('./_lib/warteliste');

// Resend erlaubt etwa 2 Mails pro Sekunde; eine Zeitfunktion darf 30 Sekunden laufen.
// Was in einem Lauf nicht fertig wird, geht 10 Minuten später raus.
const MAX_MAILS_JE_LAUF = 30;
const PAUSE_MS = 600;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function lauf() {
  const store = W.speicher();
  const state = await readState();
  const jetzt = Date.now();
  await W.altBestandUmziehen(store);
  const { blobs } = await store.list({ prefix: 'a/' });

  let gesendet = 0;
  let geloescht = 0;
  let rest = 0;
  const bericht = new Map(); // terminIds -> {gruppen, anzahl}

  for (const b of blobs) {
    const d = await store.get(b.key, { type: 'json' });
    if (!d) continue;

    if (d.status !== 'bestaetigt') {
      if (jetzt - new Date(d.angemeldet).getTime() > W.UNBESTAETIGT_TAGE * 864e5) {
        await store.delete(b.key);
        if (d.token) await store.delete('t/' + d.token);
        geloescht++;
      }
      continue;
    }

    const termine = W.faelligeTermine(state, d, jetzt);
    if (termine.length === 0) continue;
    if (gesendet >= MAX_MAILS_JE_LAUF) { rest++; continue; }

    const basis = d.basis || 'https://marschbefehl.com';
    const l = W.links(basis, d.token);
    // Termine nach Führung gruppieren, Reihenfolge nach dem frühesten Termin.
    const gruppen = [];
    for (const t of termine) {
      let g = gruppen.find((x) => x.fuehrung.id === t.fuehrungId);
      if (!g) { g = { fuehrung: findFuehrung(state, t.fuehrungId), termine: [], buchen: W.buchenLink(basis, t.fuehrungId) }; gruppen.push(g); }
      g.termine.push(t);
    }
    try {
      if (gesendet > 0) await pause(PAUSE_MS);
      const m = wartelisteTerminMail({ gruppen, abmelden: l.abmelden });
      await mailSenden({
        an: d.email,
        ...m,
        kopfzeilen: { 'List-Unsubscribe': '<' + l.abmelden + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      });
    } catch (err) {
      console.error('warteliste-versand: Mail fehlgeschlagen (nächster Lauf versucht es erneut):', err.message);
      continue;
    }
    gesendet++;
    const zeit = new Date().toISOString();
    d.benachrichtigt = d.benachrichtigt || {};
    for (const t of termine) d.benachrichtigt[t.id] = zeit;
    await store.setJSON(b.key, d);

    const schluessel = termine.map((t) => t.id).join(',');
    const eintrag = bericht.get(schluessel) || { gruppen, anzahl: 0 };
    eintrag.anzahl++;
    bericht.set(schluessel, eintrag);
  }

  // Kurze Meldung an den Betreiber, wie viele informiert wurden.
  const an = kopieAn();
  if (an) {
    for (const e of bericht.values()) {
      try {
        await pause(PAUSE_MS);
        await mailSenden({ an, ...wartelisteBetreiberMail(e) });
      } catch (err) {
        console.error('warteliste-versand: Betreiber-Mail fehlgeschlagen:', err.message);
      }
    }
  }
  return { gesendet, geloescht, rest };
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  try {
    const r = await lauf();
    console.log('warteliste-versand: ' + r.gesendet + ' Mails, ' + r.geloescht + ' unbestätigte gelöscht' + (r.rest ? ', ' + r.rest + ' im nächsten Lauf' : ''));
    return { statusCode: 200, body: JSON.stringify({ ok: true, ...r }) };
  } catch (err) {
    console.error('warteliste-versand Fehler:', err);
    return { statusCode: 500 };
  }
};
