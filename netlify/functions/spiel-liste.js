// Interessentenliste für das Spiel (ODERFRONT-Kampagne, 23.11.2026) mit Double-Opt-in.
//
// POST {email, einwilligung:true, firma:''}   -> öffentlich: Eintrag "wartet", Bestätigungsmail mit Link
// GET  ?bestaetigen=<token>                   -> Eintrag "bestaetigt", Weiterleitung auf /spiel/danke/
// GET  ?abmelden=<token>                      -> Eintrag gelöscht, Weiterleitung auf /spiel/abgemeldet/
// GET  ?zahl=1                                -> nur mit Verwaltungs-Sitzung: Anzahl wartend/bestätigt
//
// SPERRE: Solange die Umgebungsvariable SPIEL_LISTE_OFFEN nicht "ja" ist, nimmt die Function nichts an
// (503). Geöffnet wird erst mit seiner Freigabe der Phase B (Kampagne in der YTZ).
// Gespeichert werden nur E-Mail, Zeitpunkte und Token. Die IP dient nur flüchtig der Bremse.

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');
const { blobsVerbinden, speicherName } = require('./_lib/store');
const { angemeldet } = require('./_lib/sitzung');
const { json, errorResponse, parseBody, istGueltigeEmail } = require('./_lib/http');
const { mailSenden } = require('./_lib/mail');

const MAX_JE_STUNDE = 5;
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
const offen = () => String(process.env.SPIEL_LISTE_OFFEN || '').trim() === 'ja';
const speicher = () => getStore({ name: speicherName('spiel-interessenten'), consistency: 'strong' });
const schluessel = (mail) => 'm/' + crypto.createHash('sha256').update(mail).digest('hex');
const TOKEN_RE = /^[0-9a-f]{48}$/;

function basis(event) {
  const h = event.headers || {};
  const host = h['x-forwarded-host'] || h.host || 'marschbefehl.com';
  const proto = /^(localhost|127\.)/.test(host) ? 'http' : 'https';
  return proto + '://' + host;
}

function weiter(ort) {
  return { statusCode: 303, headers: { Location: ort, 'Cache-Control': 'no-store' }, body: '' };
}

function bestaetigungsMail(an, link, abmelden) {
  const text = 'Hallo,\n\nbitte bestätige mit diesem Link, dass ich dich benachrichtigen darf, sobald es Neuigkeiten zum Spiel gibt:\n' + link +
    '\n\nWenn du dich nicht eingetragen hast, ignoriere diese Mail einfach. Ohne Bestätigung wird die Adresse nach 7 Tagen gelöscht.\n\n' +
    'Abmelden geht jederzeit: ' + abmelden + '\n\nEnrico Holland · Zeitreise Seelower Höhen · marschbefehl.com';
  const html = '<!DOCTYPE html><html lang="de"><body style="margin:0;background:#0b0d0e;font-family:Segoe UI,Arial,sans-serif;color:#ece7da;">' +
    '<div style="max-width:560px;margin:0 auto;padding:32px 20px;">' +
    '<div style="font-weight:700;letter-spacing:.2em;font-size:13px;color:#f0a83a;margin-bottom:18px;">SPIEL · INTERESSENTENLISTE</div>' +
    '<p style="font-size:16px;line-height:1.6;">Bitte bestätige, dass ich dich benachrichtigen darf, sobald es Neuigkeiten zum Spiel gibt.</p>' +
    '<p style="margin:26px 0;"><a href="' + link + '" style="background:#f0a83a;color:#14110a;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:8px;display:inline-block;">Anmeldung bestätigen</a></p>' +
    '<p style="color:#9aa0a6;font-size:13px;line-height:1.6;">Wenn du dich nicht eingetragen hast, ignoriere diese Mail. Ohne Bestätigung wird die Adresse nach 7 Tagen gelöscht. ' +
    '<a href="' + abmelden + '" style="color:#9aa0a6;">Abmelden</a></p>' +
    '<p style="color:#6f7466;font-size:12px;margin-top:28px;">Enrico Holland · Zeitreise Seelower Höhen · <a style="color:#6f7466;" href="https://marschbefehl.com/datenschutz.html">Datenschutz</a></p>' +
    '</div></body></html>';
  return { an, betreff: 'Bitte bestätigen: Neuigkeiten zum Spiel', text, html };
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  const q = event.queryStringParameters || {};

  if (event.httpMethod === 'GET') {
    const store = speicher();
    if (q.zahl) {
      const a = angemeldet(event, {});
      if (!a.ok) return errorResponse(401, 'Bitte anmelden.');
      const { blobs } = await store.list({ prefix: 'm/' });
      let wartet = 0, bestaetigt = 0;
      for (const b of blobs) {
        const d = await store.get(b.key, { type: 'json' });
        if (d && d.status === 'bestaetigt') bestaetigt++; else if (d) wartet++;
      }
      return json(200, { ok: true, offen: offen(), wartet, bestaetigt });
    }
    const token = q.bestaetigen || q.abmelden;
    if (!token || !TOKEN_RE.test(token)) return weiter('/spiel/');
    const k = await store.get('t/' + token, { type: 'text' });
    if (!k) return weiter('/spiel/');
    const d = await store.get(k, { type: 'json' });
    if (q.abmelden) {
      await store.delete(k);
      await store.delete('t/' + token);
      return weiter('/spiel/abgemeldet/');
    }
    if (d && d.status !== 'bestaetigt') {
      d.status = 'bestaetigt';
      d.bestaetigt = new Date().toISOString();
      await store.setJSON(k, d);
    }
    return weiter('/spiel/danke/');
  }

  if (event.httpMethod !== 'POST') return errorResponse(405, 'Nur GET oder POST erlaubt.');
  if (!offen()) return errorResponse(503, 'Die Interessentenliste öffnet mit der offiziellen Ankündigung.');
  const body = parseBody(event);
  if (body === null) return errorResponse(400, 'Ungültige Anfrage.');
  if (typeof body.firma === 'string' && body.firma.trim() !== '') return json(200, { ok: true });   // Honigtopf
  if (bremseGreift(clientIp(event))) return errorResponse(429, 'Bitte später noch einmal versuchen.');
  if (!istGueltigeEmail(body.email)) return errorResponse(400, 'Bitte eine gültige E-Mail-Adresse eingeben.');
  if (body.einwilligung !== true) return errorResponse(400, 'Bitte die Einwilligung bestätigen.');

  const mail = body.email.trim().toLowerCase();
  const store = speicher();
  const k = schluessel(mail);
  const alt = await store.get(k, { type: 'json' });
  if (alt && alt.status === 'bestaetigt') return json(200, { ok: true, schon: true });
  const token = alt && alt.token ? alt.token : crypto.randomBytes(24).toString('hex');
  const eintrag = { email: mail, status: 'wartet', token, angemeldet: new Date().toISOString(), quelle: String(body.quelle || '').slice(0, 40) };
  await store.setJSON(k, eintrag);
  await store.set('t/' + token, k);
  const b = basis(event) + '/.netlify/functions/spiel-liste';
  try {
    await mailSenden(bestaetigungsMail(mail, b + '?bestaetigen=' + token, b + '?abmelden=' + token));
  } catch (err) {
    console.error('spiel-liste: Mail fehlgeschlagen', err.message);
    return errorResponse(502, 'Die Bestätigungsmail konnte gerade nicht verschickt werden. Bitte später noch einmal.');
  }
  return json(200, { ok: true });
};
