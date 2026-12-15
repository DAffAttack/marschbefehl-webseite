// Warteliste für neue Führungstermine mit Double-Opt-in (Auftrag 14.12.2026), EINE Liste für alle
// Führungen (15.12.2026). Erklärung in _lib/warteliste.js.
//
// POST {fuehrungId?, email, einwilligung:true, firma:''}  öffentlich: Eintrag "wartet" + Bestätigungsmail
//                               (fuehrungId nur als Herkunft: auf welcher Seite eingetragen)
// GET  ?bestaetigen=<token>     Eintrag "bestaetigt" -> /warteliste.html?ergebnis=bestaetigt
// GET  ?abmelden=<token>        Eintrag gelöscht     -> /warteliste.html?ergebnis=abgemeldet
// POST ?abmelden=<token>        Ein-Klick-Abmeldung aus dem Mailprogramm (List-Unsubscribe-Post)
// GET  ?zahl=1                  nur mit Verwaltungs-Sitzung: Anzahl {wartet, bestaetigt}
//
// Gespeichert werden nur E-Mail, Herkunftsseite, Zeitpunkte und ein Zufallsschlüssel. Die IP dient nur
// flüchtig der Bremse. Die Antwort auf eine Eintragung verrät nie, ob die Adresse schon drauf ist.

const { blobsVerbinden, readState, findFuehrung } = require('./_lib/store');
const { angemeldet } = require('./_lib/sitzung');
const { json, errorResponse, parseBody, istGueltigeEmail, istGueltigeId } = require('./_lib/http');
const { mailSenden, wartelisteBestaetigungMail } = require('./_lib/mail');
const W = require('./_lib/warteliste');

const MAX_JE_STUNDE = Number(process.env.WARTELISTE_BREMSE_JE_STUNDE) > 0 ? Number(process.env.WARTELISTE_BREMSE_JE_STUNDE) : 5;
const ERNEUT_FRUEHESTENS_MS = 10 * 60 * 1000; // Bestätigungsmail an dieselbe Adresse höchstens alle 10 Min.
const versuche = new Map();
function bremseGreift(ip) {
  const jetzt = Date.now();
  const liste = (versuche.get(ip) || []).filter((t) => jetzt - t < 3600e3);
  liste.push(jetzt);
  versuche.set(ip, liste);
  return liste.length > MAX_JE_STUNDE;
}
function clientIp(event) {
  const h = event.headers || {};
  return h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0].trim() || 'unbekannt';
}
function weiter(ergebnis, fuehrungId) {
  const ort = '/warteliste.html?ergebnis=' + ergebnis + (fuehrungId ? '&id=' + encodeURIComponent(fuehrungId) : '');
  return { statusCode: 303, headers: { Location: ort, 'Cache-Control': 'no-store' }, body: '' };
}

async function eintragZumToken(store, token) {
  if (!token || !W.TOKEN_RE.test(token)) return null;
  const k = await store.get('t/' + token, { type: 'text' });
  if (!k) return null;
  const d = await store.get(k, { type: 'json' });
  return d ? { k, d } : null;
}

async function abmelden(store, token) {
  const e = await eintragZumToken(store, token);
  if (!e) return null;
  await store.delete(e.k);
  await store.delete('t/' + token);
  return e.d;
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  const q = event.queryStringParameters || {};
  const store = W.speicher();

  try {
    // Ein-Klick-Abmeldung (RFC 8058): Mailprogramme schicken POST ohne Seite dazwischen.
    if (event.httpMethod === 'POST' && q.abmelden) {
      await abmelden(store, q.abmelden);
      return json(200, { ok: true });
    }

    if (event.httpMethod === 'GET') {
      if (q.zahl) {
        const a = angemeldet(event, {});
        if (!a.ok) return errorResponse(401, 'Bitte anmelden.');
        await W.altBestandUmziehen(store);
        const { blobs } = await store.list({ prefix: 'a/' });
        const zahl = { wartet: 0, bestaetigt: 0 };
        for (const b of blobs) {
          const d = await store.get(b.key, { type: 'json' });
          if (!d) continue;
          if (d.status === 'bestaetigt') zahl.bestaetigt++; else zahl.wartet++;
        }
        return json(200, { ok: true, ...zahl });
      }
      if (q.abmelden) {
        const d = await abmelden(store, q.abmelden);
        return weiter(d ? 'abgemeldet' : 'unbekannt', d && (d.quelle || d.fuehrungId));
      }
      if (q.bestaetigen) {
        const e = await eintragZumToken(store, q.bestaetigen);
        if (!e) return weiter('unbekannt');
        if (e.d.status !== 'bestaetigt') {
          e.d.status = 'bestaetigt';
          e.d.bestaetigt = new Date().toISOString();
          await store.setJSON(e.k, e.d);
        }
        return weiter('bestaetigt', e.d.quelle || e.d.fuehrungId);
      }
      return weiter('unbekannt');
    }

    if (event.httpMethod !== 'POST') return errorResponse(405, 'Nur GET oder POST erlaubt.');
    const body = parseBody(event);
    if (body === null) return errorResponse(400, 'Ungültige Anfrage.');
    if (typeof body.firma === 'string' && body.firma.trim() !== '') return json(200, { ok: true }); // Honigtopf
    if (bremseGreift(clientIp(event))) return errorResponse(429, 'Zu viele Versuche. Bitte in einer Stunde noch einmal.');
    if (!istGueltigeEmail(body.email)) return errorResponse(400, 'Bitte eine gültige E-Mail-Adresse eingeben.');
    if (body.einwilligung !== true) return errorResponse(400, 'Bitte setzen Sie den Haken, damit wir Ihnen schreiben dürfen.');
    // Herkunft (Führungsseite) nur merken, wenn es die Führung gibt; nötig ist sie nicht.
    let quelle = null;
    const fid = typeof body.fuehrungId === 'string' ? body.fuehrungId.trim() : '';
    if (fid && istGueltigeId(fid)) {
      const state = await readState();
      if (findFuehrung(state, fid)) quelle = fid;
    }

    const email = body.email.trim().toLowerCase();
    const k = W.eintragSchluessel(email);
    const alt = await store.get(k, { type: 'json' });
    // Schon bestätigt: nichts tun, gleiche Antwort wie sonst.
    if (alt && alt.status === 'bestaetigt') return json(200, { ok: true });
    // Gerade erst eine Bestätigungsmail bekommen: keine zweite hinterher (Schutz vor Mailbomben).
    if (alt && alt.letzteMail && Date.now() - new Date(alt.letzteMail).getTime() < ERNEUT_FRUEHESTENS_MS) return json(200, { ok: true });

    const jetzt = new Date().toISOString();
    const token = alt && alt.token ? alt.token : W.neuerToken();
    const basis = W.basisAus(event);
    const eintrag = {
      email,
      quelle: quelle || (alt && alt.quelle) || null,
      status: 'wartet',
      token,
      angemeldet: alt && alt.angemeldet ? alt.angemeldet : jetzt,
      basis,
      letzteMail: jetzt,
      benachrichtigt: {},
    };
    await store.setJSON(k, eintrag);
    await store.set('t/' + token, k);

    const l = W.links(basis, token);
    try {
      const m = wartelisteBestaetigungMail({ bestaetigen: l.bestaetigen, abmelden: l.abmelden });
      await mailSenden({ an: email, ...m });
    } catch (err) {
      console.error('warteliste: Bestätigungsmail fehlgeschlagen', err.message);
      return errorResponse(502, 'Die Bestätigungsmail konnte gerade nicht verschickt werden. Bitte später noch einmal versuchen.');
    }
    return json(200, { ok: true });
  } catch (err) {
    console.error('warteliste Fehler:', err);
    return errorResponse(500, 'Es ist ein Fehler aufgetreten. Bitte später noch einmal versuchen.');
  }
};
