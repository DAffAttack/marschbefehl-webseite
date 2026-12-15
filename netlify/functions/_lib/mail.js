// Mailschicht: Versand über Resend (https://resend.com) per HTTP, ohne eigenes SDK.
//
// Betriebsarten:
//   resend             RESEND_API_KEY gesetzt. Absender MAIL_ABSENDER (Domain muss bei Resend
//                      bestätigt sein), Antworten an MAIL_ANTWORT_AN, Kopie an MAIL_KOPIE_AN.
//   attrappe           kein RESEND_API_KEY und NETLIFY_DEV === 'true': jede Mail landet als
//                      Dateien in website/.netlify/mail-ausgang/ (HTML, Text, Anhänge, JSON).
//   nicht-konfiguriert auf Netlify ohne Schlüssel: mailSenden wirft, der Aufrufer protokolliert
//                      "mail-fehlgeschlagen" — die Buchung selbst bleibt davon unberührt.

const fs = require('fs');
const path = require('path');
const { datumLesbar } = require('./zahlung');
const { euro, treffpunktVon } = require('./rechnung');
const { zelloBlock } = require('./zello');

function betriebsart() {
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.NETLIFY_DEV === 'true') return 'attrappe';
  return 'nicht-konfiguriert';
}

function absender() {
  return process.env.MAIL_ABSENDER || 'Zeitreise Seelower Höhen <buchung@marschbefehl.com>';
}
function antwortAn() {
  return process.env.MAIL_ANTWORT_AN || 'mail.zsh@proton.me';
}
function kopieAn() {
  return process.env.MAIL_KOPIE_AN || '';
}

function attrappeOrdner() {
  return process.env.MAIL_ATTRAPPE_ORDNER || path.resolve(process.cwd(), '.netlify', 'mail-ausgang');
}

function slug(t) {
  return String(t).toLowerCase().replace(/[äöüß]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' }[c])).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

/**
 * @param {{an:string, betreff:string, text:string, html:string, anhaenge?:{dateiname:string, inhalt:Buffer|Uint8Array, typ:string}[], kopie?:boolean, kopfzeilen?:Object<string,string>}} m
 * @returns {Promise<{id:string, betriebsart:string}>}
 */
async function mailSenden(m) {
  const art = betriebsart();
  const anhaenge = (m.anhaenge || []).map((a) => ({ dateiname: a.dateiname, inhalt: Buffer.from(a.inhalt), typ: a.typ, inlineId: a.inlineId || '' }));

  if (art === 'attrappe') {
    const ordner = attrappeOrdner();
    fs.mkdirSync(ordner, { recursive: true });
    const stempel = new Date().toISOString().replace(/[:.]/g, '-');
    const basis = path.join(ordner, stempel + '_' + slug(m.betreff));
    fs.writeFileSync(basis + '.html', m.html, 'utf8');
    fs.writeFileSync(basis + '.txt', 'An: ' + m.an + '\nVon: ' + absender() + '\nBetreff: ' + m.betreff + '\n\n' + m.text, 'utf8');
    for (const a of anhaenge) fs.writeFileSync(basis + '_' + a.dateiname, a.inhalt);
    fs.writeFileSync(basis + '.json', JSON.stringify({ an: m.an, von: absender(), antwortAn: antwortAn(), kopieAn: m.kopie ? kopieAn() : '', betreff: m.betreff, anhaenge: anhaenge.map((a) => a.dateiname), kopfzeilen: m.kopfzeilen || {}, zeit: new Date().toISOString() }, null, 2));
    return { id: 'attrappe_' + stempel, betriebsart: art };
  }
  if (art !== 'resend') {
    throw new Error('Mailversand ist noch nicht eingerichtet (RESEND_API_KEY fehlt).');
  }

  const body = {
    from: absender(),
    to: [m.an],
    reply_to: antwortAn(),
    subject: m.betreff,
    text: m.text,
    html: m.html,
  };
  if (m.kopie && kopieAn()) body.bcc = [kopieAn()];
  // Zusätzliche Kopfzeilen, z. B. List-Unsubscribe bei der Warteliste (14.12.2026).
  if (m.kopfzeilen && Object.keys(m.kopfzeilen).length) body.headers = m.kopfzeilen;
  if (anhaenge.length) body.attachments = anhaenge.map((a) => (a.inlineId
    ? { filename: a.dateiname, content: a.inhalt.toString('base64'), content_type: a.typ, content_id: a.inlineId } // im HTML als cid:<inlineId>
    : { filename: a.dateiname, content: a.inhalt.toString('base64') }));

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const antwort = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Resend antwortet ' + r.status + ': ' + JSON.stringify(antwort).slice(0, 300));
  return { id: antwort.id || '', betriebsart: art };
}

// ------------------------------------------------------------------ Mailtexte

function htmlRahmen(titel, inhaltHtml) {
  return (
    '<!DOCTYPE html><html lang="de"><body style="margin:0;background:#F7F7F2;font-family:Segoe UI,Arial,sans-serif;color:#1E1E1E;">' +
    '<div style="max-width:600px;margin:0 auto;padding:28px 20px;">' +
    '<div style="font-weight:700;color:#6F8F2E;font-size:18px;margin-bottom:18px;">Zeitreise Seelower Höhen</div>' +
    '<div style="background:#fff;border:1px solid #E3E3DC;border-radius:12px;padding:24px;">' +
    '<h1 style="font-size:20px;margin:0 0 12px;">' + titel + '</h1>' + inhaltHtml + '</div>' +
    '<p style="color:#777;font-size:12px;margin-top:18px;">Antworten auf diese Mail gehen an ' + antwortAn() + '. Impressum und Datenschutz: https://marschbefehl.com/impressum.html</p>' +
    '</div></body></html>'
  );
}

function tabelle(zeilen) {
  return (
    '<table style="border-collapse:collapse;width:100%;margin:14px 0;">' +
    zeilen.map(([k, v]) => '<tr><td style="padding:6px 0;color:#777;width:40%;border-bottom:1px solid #eee;">' + k + '</td><td style="padding:6px 0;font-weight:600;border-bottom:1px solid #eee;">' + v + '</td></tr>').join('') +
    '</table>'
  );
}

function esc(t) {
  return String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// QR-Code für den Einlass am Treffpunkt (Bild hängt als Inline-Anhang cid:einlass-qr an,
// zusätzlich als Ticket-PDF). Ohne Code (Altbuchung) bleibt der Block leer.
function einlassBlock(buchung) {
  if (!buchung.einlassCode) return { text: '', html: '' };
  return {
    text: 'Ihr Ticket: Bitte zeigen Sie am Treffpunkt den QR-Code vor (im Anhang als Ticket-' + buchung.nummer + '.pdf, auf dem Handy oder ausgedruckt). Ein Code gilt für alle Personen dieser Buchung. Einlass-Code: ' + buchung.nummer + '.' + buchung.einlassCode + '\n\n',
    html:
      '<div style="text-align:center;border:1px solid #E3E3DC;border-radius:12px;padding:18px;margin:18px 0;">' +
      '<p style="font-weight:600;margin:0 0 4px;">Ihr Ticket für den Treffpunkt</p>' +
      '<p style="color:#555;font-size:13px;margin:0 0 12px;">Bitte diesen Code am Treffpunkt vorzeigen. Er gilt für alle Personen dieser Buchung.</p>' +
      '<img src="cid:einlass-qr" width="220" height="220" alt="QR-Code ' + esc(buchung.nummer) + '" style="display:block;margin:0 auto;width:220px;height:220px;">' +
      '<p style="font-weight:700;font-size:16px;margin:10px 0 0;">' + esc(buchung.nummer) + '</p>' +
      '<p style="color:#777;font-size:12px;margin:4px 0 0;">Wird das Bild nicht angezeigt: Das Ticket hängt auch als PDF an.</p></div>',
  };
}

/** Zeile "Heft" für die Datentabellen der Mails; leer, wenn kein Heft gebucht ist. */
function heftZeile(buchung) {
  const n = Number(buchung.hefte) > 0 ? Number(buchung.hefte) : 0;
  if (!n) return [];
  return [['Heft', n + ' × „' + (buchung.heftTitel || 'Die Akte zur Führung') + '“, Übergabe am Tag der Führung']];
}

/** Kurzangabe für die Textfassung der Betreiber-Mails: ", 3 Hefte" oder leer. */
function heftKurz(buchung) {
  const n = Number(buchung.hefte) > 0 ? Number(buchung.hefte) : 0;
  return n ? ', ' + n + (n === 1 ? ' Heft' : ' Hefte') : '';
}

function bestaetigungsMail({ buchung, fuehrung, termin, rechnungsnummer }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  const betreff = 'Buchung ' + buchung.nummer + ' bestätigt: ' + fuehrung.titel + ' am ' + wann;
  const daten = [
    ['Buchungsnummer', buchung.nummer],
    ['Führung', fuehrung.titel],
    ['Termin', wann],
    ['Treffpunkt', treffpunktVon(fuehrung) || 'wird noch mitgeteilt'],
    ['Personen', String(buchung.personen)],
    ['Anreise', buchung.fahrzeug === 'eigen' ? 'mit eigenem Fahrzeug (Kolonnenfahrt)' : 'als Mitfahrer'],
    ...heftZeile(buchung),
    ['Betrag', euro(buchung.betragCent) + ' (bezahlt)'],
    ['Rechnung', rechnungsnummer + ' (im Anhang)'],
  ];
  const hinweise = [
    'Festes Schuhwerk und wetterfeste Kleidung mitbringen, wir sind den ganzen Tag im Gelände.',
    'Die Stationen werden in Kolonnenfahrt mit den eigenen Fahrzeugen angefahren; an jeder Station sammeln wir uns kurz.',
    'Die Erklärungen während der Fahrt hören Sie über die kostenlose App Zello. Bitte richten Sie sie vor dem Termin ein. Die Anleitung steht unten und hängt zusätzlich als PDF an.',
    'Drei Tage vor dem Termin kommt eine Erinnerung mit den letzten Hinweisen.',
    'Stornierung laut Teilnahmebedingungen (https://marschbefehl.com/agb.html). Bei Fragen einfach auf diese Mail antworten.',
  ];
  const zello = zelloBlock({ mitfahrer: buchung.fahrzeug !== 'eigen' });
  const text =
    'Hallo ' + buchung.name + ',\n\nvielen Dank, die Buchung ist bestätigt und bezahlt.\n\n' +
    daten.map(([k, v]) => k + ': ' + v).join('\n') +
    '\n\n' + einlassBlock(buchung).text +
    'Hinweise:\n' + hinweise.map((h) => '- ' + h).join('\n') +
    '\n\n' + zello.text +
    '\n\nBis bald im Oderbruch\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(
    'Buchung bestätigt',
    '<p>Hallo ' + esc(buchung.name) + ',</p><p>vielen Dank, die Buchung ist bestätigt und bezahlt. Die Rechnung hängt als PDF an.</p>' +
      tabelle(daten.map(([k, v]) => [esc(k), esc(v)])) +
      einlassBlock(buchung).html +
      '<p style="font-weight:600;margin-bottom:6px;">Hinweise</p><ul style="padding-left:18px;color:#444;">' + hinweise.map((h) => '<li style="margin-bottom:6px;">' + esc(h) + '</li>').join('') + '</ul>' +
      zello.html +
      '<p>Bis bald im Oderbruch<br>Enrico Holland<br>Zeitreise Seelower Höhen · <a href="https://marschbefehl.com" style="color:#6F8F2E;">marschbefehl.com</a></p>'
  );
  return { betreff, text, html };
}

function erinnerungsMail({ buchung, fuehrung, termin }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  const betreff = 'Erinnerung: ' + fuehrung.titel + ' am ' + wann + ' (Buchung ' + buchung.nummer + ')';
  const daten = [
    ['Termin', wann],
    ['Treffpunkt', treffpunktVon(fuehrung) || 'wird noch mitgeteilt'],
    ['Personen', String(buchung.personen)],
    ...heftZeile(buchung),
    ['Buchungsnummer', buchung.nummer],
  ];
  const hinweise = [
    'Bitte 10 Minuten vor Beginn am Treffpunkt sein, damit die Kolonne pünktlich losfahren kann.',
    'Festes Schuhwerk, wetterfeste Kleidung, etwas zu trinken und eine Kleinigkeit zu essen mitnehmen.',
    'Tank voll und Handy geladen; die Telefonnummer aus der Buchung ist für kurzfristige Rückfragen hinterlegt.',
    'Bei Unwetter oder Sperrungen melden wir uns spätestens am Vorabend per Mail und Telefon.',
    'Bitte richten Sie jetzt die App Zello ein, falls noch nicht geschehen. Die Anleitung steht unten und hängt zusätzlich als PDF an.',
  ];
  const zello = zelloBlock({ mitfahrer: buchung.fahrzeug !== 'eigen' });
  const text =
    'Hallo ' + buchung.name + ',\n\nin drei Tagen ist es so weit. Hier die letzten Hinweise:\n\n' +
    daten.map(([k, v]) => k + ': ' + v).join('\n') +
    '\n\n' + einlassBlock(buchung).text +
    hinweise.map((h) => '- ' + h).join('\n') +
    '\n\n' + zello.text +
    '\n\nBis bald im Oderbruch\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(
    'In drei Tagen geht es los',
    '<p>Hallo ' + esc(buchung.name) + ',</p><p>in drei Tagen ist es so weit. Hier die letzten Hinweise:</p>' +
      tabelle(daten.map(([k, v]) => [esc(k), esc(v)])) +
      einlassBlock(buchung).html +
      '<ul style="padding-left:18px;color:#444;">' + hinweise.map((h) => '<li style="margin-bottom:6px;">' + esc(h) + '</li>').join('') + '</ul>' +
      zello.html +
      '<p>Bis bald im Oderbruch<br>Enrico Holland<br>Zeitreise Seelower Höhen · <a href="https://marschbefehl.com" style="color:#6F8F2E;">marschbefehl.com</a></p>'
  );
  return { betreff, text, html };
}

function neueBuchungMail({ buchung, fuehrung, termin }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  // Überweisung war schon angekündigt („Neue Buchung … (Überweisung offen)“): Diese Kopie meldet
  // nur den Geldeingang, keine neue Buchung (14.12.2026, Betreff hatte verwirrt).
  const geldEingang = !!buchung.ueberweisungGewaehltAm;
  const betreff = geldEingang
    ? 'Geld eingegangen: Buchung ' + buchung.nummer + ' (Überweisung) – jetzt bezahlt, ' + buchung.personen + ' Pers. für ' + wann
    : 'Neue Buchung ' + buchung.nummer + ': ' + buchung.personen + ' Pers. für ' + wann;
  const text = (geldEingang ? 'Keine neue Buchung: Für diese Überweisungsbuchung ist das Geld eingegangen, sie ist jetzt bezahlt.\n\n' : '') + buchung.nummer + '\n' + fuehrung.titel + ' am ' + wann + '\n' + buchung.name + ' · ' + buchung.email + ' · ' + buchung.telefon + '\n' + buchung.personen + ' Pers., ' + (buchung.fahrzeug === 'eigen' ? 'eigenes Kfz' : 'Mitfahrer') + heftKurz(buchung) + ', ' + euro(buchung.betragCent) + ' bezahlt\nVerwaltung: https://marschbefehl.com/fuehrungen-verwaltung.html\n';
  const html = htmlRahmen(
    geldEingang ? 'Geld eingegangen' : 'Neue Buchung',
    (geldEingang ? '<p style="margin:0 0 14px;">Keine neue Buchung: Für diese Überweisungsbuchung ist das Geld eingegangen, sie ist jetzt bezahlt.</p>' : '') +
    tabelle(betreiberZeilen(buchung, fuehrung, wann, euro(buchung.betragCent) + ' (bezahlt)')) + verwaltungKnopf()
  );
  return { betreff, text, html };
}

// Betreiber-Kopien als Tabelle (wie die Gäste-Mails), nicht als Textblock: Proton & Co.
// brechen lange Zeilen im <pre> sonst mitten im Satz um.
function betreiberZeilen(buchung, fuehrung, wann, betrag) {
  return [
    ['Buchungsnummer', buchung.nummer],
    ['Führung', fuehrung.titel],
    ['Termin', wann],
    ['Name', buchung.name],
    ['E-Mail', buchung.email],
    ['Telefon', buchung.telefon || '–'],
    ['Personen', String(buchung.personen)],
    ...heftZeile(buchung),
    ['Anreise', buchung.fahrzeug === 'eigen' ? 'eigenes Kfz' : 'Mitfahrer'],
    ['Betrag', betrag],
  ].map(([k, v]) => [esc(k), esc(v)]);
}

function verwaltungKnopf() {
  return '<p style="margin:18px 0 0;"><a href="https://marschbefehl.com/fuehrungen-verwaltung.html" style="display:inline-block;background:#6F8F2E;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px;">Verwaltung öffnen</a></p>';
}

// Kopie an den Nutzer, sobald ein Gast Überweisung gewählt hat (Geld noch nicht da).
// Geht das Geld ein, kommt zusätzlich die normale „Neue Buchung … bezahlt“-Kopie.
function neueUeberweisungBuchungMail({ buchung, fuehrung, termin }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  const u = buchung.ueberweisung || {};
  const betreff = 'Neue Buchung ' + buchung.nummer + ' (Überweisung offen): ' + buchung.personen + ' Pers. für ' + wann;
  const text = buchung.nummer + ' – ÜBERWEISUNG OFFEN\n' + fuehrung.titel + ' am ' + wann + '\n' + buchung.name + ' · ' + buchung.email + ' · ' + buchung.telefon + '\n' + buchung.personen + ' Pers., ' + (buchung.fahrzeug === 'eigen' ? 'eigenes Kfz' : 'Mitfahrer') + heftKurz(buchung) + ', ' + euro(buchung.betragCent) + ' noch nicht bezahlt\nPlatz gehalten bis ' + fristLesbar(buchung.ueberweisungFrist) + ', Verwendungszweck ' + (u.referenz || buchung.nummer) + '\nDer Gast hat die Zahlungsanweisung per Mail bekommen. Bestätigung und Rechnung gehen automatisch raus, sobald das Geld eingeht; dann kommt hier noch eine Kopie „bezahlt“.\nVerwaltung: https://marschbefehl.com/fuehrungen-verwaltung.html\n';
  const html = htmlRahmen(
    'Neue Buchung – Überweisung offen',
    tabelle(betreiberZeilen(buchung, fuehrung, wann, euro(buchung.betragCent) + ' (noch nicht bezahlt)').concat([
      ['Platz gehalten bis', esc(fristLesbar(buchung.ueberweisungFrist))],
      ['Verwendungszweck', esc(u.referenz || buchung.nummer)],
    ])) +
      '<p style="color:#555;margin:0;">Der Gast hat die Zahlungsanweisung per Mail bekommen. Bestätigung und Rechnung gehen automatisch raus, sobald das Geld eingeht; dann kommt hier noch eine Kopie „bezahlt“.</p>' +
      verwaltungKnopf()
  );
  return { betreff, text, html };
}

function stornoMail({ buchung, fuehrung, termin, grund, erstattet }) {
  const wann = termin ? datumLesbar(termin.datumIso, termin.uhrzeit) : '';
  const betreff = 'Buchung ' + buchung.nummer + ' storniert' + (erstattet ? ', Betrag wird erstattet' : '');
  const geld = erstattet
    ? 'Der Betrag von ' + euro(buchung.betragCent) + ' wird über den Zahlungsanbieter erstattet und erscheint je nach Bank innerhalb von 5 bis 10 Werktagen auf dem Konto bzw. der Kredit- oder Debitkarte, mit der bezahlt wurde.'
    : (buchung.status === 'storniert' && buchung.bezahltAm ? 'Eine Erstattung erfolgt laut Teilnahmebedingungen nicht.' : 'Es war noch keine Zahlung eingegangen, es ist nichts zu erstatten.');
  const text = 'Hallo ' + buchung.name + ',\n\ndie Buchung ' + buchung.nummer + (fuehrung ? ' für "' + fuehrung.titel + '"' : '') + (wann ? ' am ' + wann : '') + ' wurde storniert.' + (grund ? '\nGrund: ' + grund : '') + '\n\n' + geld + '\n\nBei Fragen einfach auf diese Mail antworten.\n\nViele Grüße\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen('Buchung storniert', '<p>Hallo ' + esc(buchung.name) + ',</p><p>die Buchung <strong>' + esc(buchung.nummer) + '</strong>' + (fuehrung ? ' für „' + esc(fuehrung.titel) + '“' : '') + (wann ? ' am ' + esc(wann) : '') + ' wurde storniert.' + (grund ? '<br>Grund: ' + esc(grund) : '') + '</p><p>' + esc(geld) + '</p><p>Bei Fragen einfach auf diese Mail antworten.</p><p>Viele Grüße<br>Enrico Holland<br>Zeitreise Seelower Höhen · <a href="https://marschbefehl.com" style="color:#6F8F2E;">marschbefehl.com</a></p>');
  return { betreff, text, html };
}

function absageMail({ buchung, fuehrung, termin, grund, erstattet }) {
  const wann = termin ? datumLesbar(termin.datumIso, termin.uhrzeit) : '';
  const betreff = 'Termin abgesagt: ' + (fuehrung ? fuehrung.titel : 'Führung') + (wann ? ' am ' + wann : '') + ' (Buchung ' + buchung.nummer + ')';
  const geld = erstattet
    ? 'Der volle Betrag von ' + euro(buchung.betragCent) + ' wird automatisch erstattet und erscheint je nach Bank innerhalb von 5 bis 10 Werktagen auf dem Konto bzw. der Kredit- oder Debitkarte, mit der bezahlt wurde.'
    : 'Es war noch keine Zahlung eingegangen, es ist nichts zu erstatten.';
  const text = 'Hallo ' + buchung.name + ',\n\nleider muss die Führung' + (fuehrung ? ' "' + fuehrung.titel + '"' : '') + (wann ? ' am ' + wann : '') + ' abgesagt werden.' + (grund ? '\nGrund: ' + grund : '') + '\n\n' + geld + '\n\nNeue Termine stehen auf https://marschbefehl.com/fuehrungen.html. Es tut mir leid für die Umstände.\n\nViele Grüße\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen('Termin abgesagt', '<p>Hallo ' + esc(buchung.name) + ',</p><p>leider muss die Führung' + (fuehrung ? ' „' + esc(fuehrung.titel) + '“' : '') + (wann ? ' am <strong>' + esc(wann) + '</strong>' : '') + ' abgesagt werden.' + (grund ? '<br>Grund: ' + esc(grund) : '') + '</p><p>' + esc(geld) + '</p><p>Neue Termine stehen auf <a href="https://marschbefehl.com/fuehrungen.html" style="color:#6F8F2E;">marschbefehl.com/fuehrungen</a>. Es tut mir leid für die Umstände.</p><p>Viele Grüße<br>Enrico Holland<br>Zeitreise Seelower Höhen</p>');
  return { betreff, text, html };
}

function abgleichMail(e) {
  const betreff = 'Abgleich Buchungen: ' + e.abweichungen.length + ' Abweichung(en) – ' + e.note;
  const zeilen = e.abweichungen.map((a) => '- ' + a.art + ' | Buchung ' + (a.nummer || '–') + ' | Sitzung ' + a.sessionId + ' | Stripe ' + (a.betragStripe != null ? euro(a.betragStripe) : '–') + ' | Buchung ' + (a.betragBuchung != null ? euro(a.betragBuchung) : '–') + '\n  TO-DO: ' + a.todo);
  const text = 'Abgleich vom ' + new Date(e.zeit).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) + ' (' + e.geprueft.zahlungen + ' Zahlungen, ' + e.geprueft.buchungen + ' Buchungen, letzte ' + e.zeitraumTage + ' Tage)\nNote: ' + e.note + ' – ' + e.noteText + '\n\n' + zeilen.join('\n') + '\n\nVerwaltung: https://marschbefehl.com/fuehrungen-verwaltung.html (Abschnitt Abgleich)\n';
  const html = htmlRahmen('Abgleich: ' + esc(e.note), '<pre style="white-space:pre-wrap;font:inherit;">' + esc(text) + '</pre>');
  return { betreff, text, html };
}

// --- Überweisung (E7) -------------------------------------------------------------------
function fristLesbar(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' });
}

function ueberweisungZeilen(buchung) {
  const u = buchung.ueberweisung || {};
  return [
    ['Betrag', euro(typeof u.betragCent === 'number' && u.betragCent > 0 ? u.betragCent : buchung.betragCent)],
    ['Empfänger', u.empfaenger || 'siehe Zahlungsanweisung'],
    ['IBAN', u.iban || 'siehe Zahlungsanweisung'],
    ['BIC', u.bic || '–'],
    ['Verwendungszweck', u.referenz || buchung.nummer],
    ['Überweisen bis', fristLesbar(buchung.ueberweisungFrist)],
  ];
}

function ueberweisungMail({ buchung, fuehrung, termin }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  const betreff = 'Buchung ' + buchung.nummer + ': bitte überweisen bis ' + fristLesbar(buchung.ueberweisungFrist) + ' – ' + fuehrung.titel + ' am ' + wann;
  const daten = [['Buchungsnummer', buchung.nummer], ['Führung', fuehrung.titel], ['Termin', wann], ['Personen', String(buchung.personen)]].concat(ueberweisungZeilen(buchung));
  const u = buchung.ueberweisung || {};
  const hinweise = [
    'Der Verwendungszweck muss genau so angegeben werden, sonst kann die Zahlung nicht zugeordnet werden.',
    'Der Platz ist bis ' + fristLesbar(buchung.ueberweisungFrist) + ' gehalten. Geht der Betrag bis dahin nicht ein, wird er wieder freigegeben. Trifft das Geld danach noch ein, bestätigen wir die Buchung, sofern noch ein Platz frei ist; sonst erstatten wir es.',
    'Sobald das Geld eingegangen ist (in der Regel 1 bis 2 Werktage), kommt die Bestätigung mit Rechnung und Treffpunkt per E-Mail.',
  ];
  const text =
    'Hallo ' + buchung.name + ',\n\nvielen Dank für die Buchung. Sie haben Banküberweisung gewählt – bitte überweisen Sie den Betrag mit genau diesen Angaben:\n\n' +
    daten.map(([k, v]) => k + ': ' + v).join('\n') +
    (u.hostedUrl ? '\n\nZahlungsanweisung des Zahlungsanbieters: ' + u.hostedUrl : '') +
    '\n\nHinweise:\n' + hinweise.map((h) => '- ' + h).join('\n') +
    '\n\nBei Fragen einfach auf diese Mail antworten.\n\nViele Grüße\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(
    'Bitte überweisen',
    '<p>Hallo ' + esc(buchung.name) + ',</p><p>vielen Dank für die Buchung. Sie haben Banküberweisung gewählt – bitte überweisen Sie den Betrag mit genau diesen Angaben:</p>' +
      tabelle(daten.map(([k, v]) => [esc(k), esc(v)])) +
      (u.hostedUrl ? '<p><a href="' + esc(u.hostedUrl) + '" style="color:#6F8F2E;">Zahlungsanweisung des Zahlungsanbieters öffnen</a></p>' : '') +
      '<ul style="padding-left:18px;color:#444;">' + hinweise.map((h) => '<li style="margin-bottom:6px;">' + esc(h) + '</li>').join('') + '</ul>' +
      '<p>Bei Fragen einfach auf diese Mail antworten.</p><p>Viele Grüße<br>Enrico Holland<br>Zeitreise Seelower Höhen · <a href="https://marschbefehl.com" style="color:#6F8F2E;">marschbefehl.com</a></p>'
  );
  return { betreff, text, html };
}

function ueberweisungErinnerungMail({ buchung, fuehrung, termin }) {
  const wann = datumLesbar(termin.datumIso, termin.uhrzeit);
  const betreff = 'Erinnerung: Überweisung für Buchung ' + buchung.nummer + ' noch offen (bis ' + fristLesbar(buchung.ueberweisungFrist) + ')';
  const daten = [['Buchungsnummer', buchung.nummer], ['Führung', fuehrung.titel], ['Termin', wann]].concat(ueberweisungZeilen(buchung));
  const u = buchung.ueberweisung || {};
  const text =
    'Hallo ' + buchung.name + ',\n\nfür die Buchung ' + buchung.nummer + ' ist bisher keine Überweisung eingegangen. Der Platz ist noch bis ' + fristLesbar(buchung.ueberweisungFrist) + ' gehalten. Falls Sie schon überwiesen haben, ist diese Mail gegenstandslos – Überweisungen brauchen 1 bis 2 Werktage.\n\n' +
    daten.map(([k, v]) => k + ': ' + v).join('\n') +
    (u.hostedUrl ? '\n\nZahlungsanweisung: ' + u.hostedUrl : '') +
    '\n\nViele Grüße\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(
    'Überweisung noch offen',
    '<p>Hallo ' + esc(buchung.name) + ',</p><p>für die Buchung <strong>' + esc(buchung.nummer) + '</strong> ist bisher keine Überweisung eingegangen. Der Platz ist noch bis <strong>' + esc(fristLesbar(buchung.ueberweisungFrist)) + '</strong> gehalten. Falls Sie schon überwiesen haben, ist diese Mail gegenstandslos – Überweisungen brauchen 1 bis 2 Werktage.</p>' +
      tabelle(daten.map(([k, v]) => [esc(k), esc(v)])) +
      (u.hostedUrl ? '<p><a href="' + esc(u.hostedUrl) + '" style="color:#6F8F2E;">Zahlungsanweisung öffnen</a></p>' : '') +
      '<p>Viele Grüße<br>Enrico Holland<br>Zeitreise Seelower Höhen</p>'
  );
  return { betreff, text, html };
}

function ueberweisungVerfallenMail({ buchung, fuehrung, termin }) {
  const wann = termin ? datumLesbar(termin.datumIso, termin.uhrzeit) : '';
  const betreff = 'Buchung ' + buchung.nummer + ': Platz nicht mehr reserviert, keine Überweisung eingegangen';
  const text =
    'Hallo ' + buchung.name + ',\n\nfür die Buchung ' + buchung.nummer + (fuehrung ? ' für "' + fuehrung.titel + '"' : '') + (wann ? ' am ' + wann : '') + ' ist bis zur Frist keine Überweisung eingegangen. Der Platz ist deshalb nicht mehr für Sie reserviert.\n\n' +
    'Falls Sie schon überwiesen haben, müssen Sie nichts tun: Geht der Betrag noch ein, bestätigen wir die Buchung automatisch, sofern dann noch ein Platz frei ist. Andernfalls erstatten wir den Betrag vollständig.\n\n' +
    'Wer sicher teilnehmen möchte, bucht am besten neu: https://marschbefehl.com/fuehrungen.html (mit Sofort-Zahlart ist der Platz sofort fest). Bitte überweisen Sie dann nicht zusätzlich.\n\nViele Grüße\nEnrico Holland\nZeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(
    'Platz nicht mehr reserviert',
    '<p>Hallo ' + esc(buchung.name) + ',</p><p>für die Buchung <strong>' + esc(buchung.nummer) + '</strong>' + (fuehrung ? ' für „' + esc(fuehrung.titel) + '“' : '') + (wann ? ' am ' + esc(wann) : '') + ' ist bis zur Frist keine Überweisung eingegangen. Der Platz ist deshalb nicht mehr für Sie reserviert.</p>' +
      '<p>Falls Sie schon überwiesen haben, müssen Sie nichts tun: Geht der Betrag noch ein, bestätigen wir die Buchung automatisch, sofern dann noch ein Platz frei ist. Andernfalls erstatten wir den Betrag vollständig.</p>' +
      '<p><a href="https://marschbefehl.com/fuehrungen.html" style="color:#6F8F2E;">Neu buchen</a> (mit Sofort-Zahlart ist der Platz sofort fest). Bitte überweisen Sie dann nicht zusätzlich.</p><p>Viele Grüße<br>Enrico Holland<br>Zeitreise Seelower Höhen</p>'
  );
  return { betreff, text, html };
}

// ------------------------------------------------------------------ Warteliste (14.12.2026)
// Double-Opt-in: erst die Bestätigungsmail, nach dem Klick die Info bei jedem neuen Termin.

function knopf(link, text) {
  return '<p style="margin:22px 0;"><a href="' + esc(link) + '" style="display:inline-block;background:#A1C74F;color:#1E1E1E;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:9px;">' + esc(text) + '</a></p>';
}
function abmeldeZeile(abmelden) {
  return '<p style="color:#777;font-size:13px;line-height:1.55;margin:18px 0 0;">Sie möchten keine Nachricht mehr zu neuen Führungsterminen? <a href="' + esc(abmelden) + '" style="color:#6F8F2E;">Hier abmelden</a>, dann löschen wir Ihre Adresse sofort.</p>';
}

function wartelisteBestaetigungMail({ bestaetigen, abmelden }) {
  const text = 'Guten Tag,\n\nSie haben sich auf marschbefehl.com für Informationen zu neuen Führungsterminen eingetragen. ' +
    'Bitte bestätigen Sie mit diesem Link, dass wir Ihnen eine E-Mail schicken dürfen, sobald ein neuer Führungstermin online buchbar ist:\n' + bestaetigen +
    '\n\nWenn Sie sich nicht eingetragen haben, ignorieren Sie diese Mail einfach. Ohne Bestätigung löschen wir die Adresse nach 7 Tagen.\n\n' +
    'Abmelden geht jederzeit: ' + abmelden + '\n\nEnrico Holland · Zeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen('Bitte bestätigen Sie Ihre E-Mail-Adresse',
    '<p style="line-height:1.6;margin:0;">Sie haben sich für Informationen zu neuen <strong>Führungsterminen</strong> eingetragen. Bitte bestätigen Sie, dass wir Ihnen eine E-Mail schicken dürfen, sobald ein neuer Führungstermin online buchbar ist.</p>' +
    knopf(bestaetigen, 'E-Mail-Adresse bestätigen') +
    '<p style="color:#777;font-size:13px;line-height:1.55;margin:0;">Wenn Sie sich nicht eingetragen haben, ignorieren Sie diese Mail einfach. Ohne Bestätigung löschen wir die Adresse nach 7 Tagen.</p>' +
    abmeldeZeile(abmelden));
  return { betreff: 'Bitte bestätigen: Info zu neuen Führungsterminen', text, html };
}

// gruppen: [{fuehrung, termine, buchen}] – neue Termine, nach Führung zusammengefasst.
function wartelisteTerminMail({ gruppen, abmelden }) {
  const alle = gruppen.reduce((n, g) => n + g.termine.length, 0);
  const eins = alle === 1;
  const kopf = eins ? 'Ein neuer Führungstermin ist online' : 'Neue Führungstermine sind online';
  const daten = (g) => g.termine.map((t) => datumLesbar(t.datumIso, t.uhrzeit));
  const text = 'Guten Tag,\n\n' + (eins ? 'ein neuer Führungstermin ist' : 'neue Führungstermine sind') + ' online buchbar:\n\n' +
    gruppen.map((g) => g.fuehrung.titel + '\n' + daten(g).map((z) => '  · ' + z).join('\n') + '\n  Buchen: ' + g.buchen).join('\n\n') +
    '\n\nDie Plätze sind begrenzt und werden in der Reihenfolge der Buchung vergeben.\n\n' +
    'Sie erhalten diese Mail, weil Sie sich auf marschbefehl.com für Informationen zu neuen Führungsterminen eingetragen haben. Abmelden: ' + abmelden +
    '\n\nEnrico Holland · Zeitreise Seelower Höhen · marschbefehl.com\n';
  const html = htmlRahmen(kopf,
    '<p style="line-height:1.6;margin:0;">Ab sofort können Sie ' + (eins ? 'diesen Termin' : 'diese Termine') + ' buchen:</p>' +
    gruppen.map((g) => tabelle([['Führung', '<strong>' + esc(g.fuehrung.titel) + '</strong>']].concat(daten(g).map((z) => ['Termin', esc(z)]))) +
      knopf(g.buchen, gruppen.length === 1 ? 'Jetzt Termin buchen' : 'Diesen Termin buchen')).join('') +
    '<p style="color:#555;font-size:14px;line-height:1.55;margin:0;">Die Plätze sind begrenzt und werden in der Reihenfolge der Buchung vergeben.</p>' +
    '<p style="color:#777;font-size:13px;line-height:1.55;margin:18px 0 0;">Sie erhalten diese Mail, weil Sie sich auf marschbefehl.com für Informationen zu neuen Führungsterminen eingetragen haben.</p>' +
    abmeldeZeile(abmelden));
  const tage = gruppen.flatMap((g) => g.termine.map((t) => datumLesbar(t.datumIso, t.uhrzeit)));
  return { betreff: (eins ? 'Neuer Führungstermin online: ' : 'Neue Führungstermine online: ') + tage.join(', '), text, html };
}

function wartelisteBetreiberMail({ gruppen, anzahl }) {
  const was = gruppen.map((g) => g.fuehrung.titel + ', ' + g.termine.map((t) => datumLesbar(t.datumIso, t.uhrzeit)).join(', ')).join('; ');
  const tage = gruppen.flatMap((g) => g.termine.map((t) => datumLesbar(t.datumIso, t.uhrzeit)));
  const satz = anzahl + (anzahl === 1 ? ' Person' : ' Personen') + ' von der Warteliste ' + (anzahl === 1 ? 'hat' : 'haben') + ' die Info zum neuen Termin bekommen: ' + was + '.';
  return { betreff: 'Warteliste: ' + anzahl + ' informiert – ' + tage.join(', '), text: satz + '\n', html: htmlRahmen('Warteliste informiert', '<p style="line-height:1.6;margin:0;">' + esc(satz) + '</p>' + verwaltungKnopf()) };
}

module.exports = { wartelisteBestaetigungMail, wartelisteTerminMail, wartelisteBetreiberMail, betriebsart, mailSenden, bestaetigungsMail, erinnerungsMail, neueBuchungMail, neueUeberweisungBuchungMail,stornoMail, absageMail, abgleichMail, ueberweisungMail, ueberweisungErinnerungMail, ueberweisungVerfallenMail, absender, antwortAn, kopieAn, attrappeOrdner };
