// Webhook: Stripe meldet hier das Ergebnis einer Bezahlsitzung – und Überweisungsgeld,
// das keiner offenen Zahlung zugeordnet werden konnte (cash_balance.funds_available).
//
// Sicherheit:
//   - Signatur wird mit STRIPE_WEBHOOK_SECRET geprüft (ungültig -> 400, nichts passiert).
//   - Jede Ereignis-ID wird nur einmal verarbeitet (Idempotenz: Stripe schickt bei
//     Zeitüberschreitung dasselbe Ereignis erneut).
//   - Die Buchung wird über metadata.buchungId gefunden UND die Sitzungs-ID muss zur
//     gespeicherten passen.
//   - Betrag und Währung müssen exakt zur Buchung passen; sonst Status "pruefen"
//     (Abgleich zeigt das rot an), nie stillschweigend "bezahlt".
//
// Rückgabe immer 200 nach erfolgreicher Verarbeitung, auch wenn wir das Ereignis nicht
// brauchen — sonst versucht Stripe es tagelang erneut.

const { withState, protokoll, ereignisSchonVerarbeitet, ereignisMerken, blobsVerbinden, ueberweisungFrist, belegtPlatz, buchbarePlaetze, terminZeitMs } = require('./_lib/store');
const { buchungStornieren } = require('./_lib/storno');
const { mailSenden, kopieAn } = require('./_lib/mail');
const { webhookEreignisLesen, ueberweisungDetails, WAEHRUNG } = require('./_lib/zahlung');
const { json, errorResponse } = require('./_lib/http');
const { nachZahlung } = require('./_lib/nachzahlung');
const { nachUeberweisungGewaehlt } = require('./_lib/ueberweisung');

// ueberweisung: Überweisungsdaten (IBAN, Verwendungszweck …), wenn der Gast Banküberweisung
// gewählt hat – vorher außerhalb des Speicherzugriffs bei Stripe abgefragt (E7).
function sitzungVerarbeiten(state, ereignis, ueberweisung) {
  const sitzung = ereignis.data && ereignis.data.object;
  if (!sitzung || sitzung.object !== 'checkout.session') return { ok: true, hinweis: 'kein Checkout-Objekt' };

  const buchungId = sitzung.metadata && sitzung.metadata.buchungId;
  const b = buchungId ? state.buchungen.find((x) => x.id === buchungId) : null;
  if (!b) {
    protokoll(state, { art: 'webhook-ohne-buchung', text: `${ereignis.type} ${sitzung.id}` });
    return { ok: true, hinweis: 'Buchung unbekannt' };
  }
  if (b.stripeSessionId && b.stripeSessionId !== sitzung.id) {
    protokoll(state, { art: 'webhook-sitzung-fremd', buchungId: b.id, nummer: b.nummer, text: `${sitzung.id} statt ${b.stripeSessionId}` });
    return { ok: true, hinweis: 'Sitzung passt nicht zur Buchung' };
  }

  const bezahlt = ereignis.type === 'checkout.session.async_payment_succeeded'
    || (ereignis.type === 'checkout.session.completed' && sitzung.payment_status === 'paid');

  if (bezahlt) {
    const betragOk = sitzung.amount_total === b.betragCent && String(sitzung.currency).toLowerCase() === WAEHRUNG;
    if (!betragOk) {
      b.status = 'pruefen';
      b.stripePaymentIntent = typeof sitzung.payment_intent === 'string' ? sitzung.payment_intent : b.stripePaymentIntent;
      protokoll(state, { art: 'zahlung-betrag-abweichung', buchungId: b.id, nummer: b.nummer, text: `erwartet ${b.betragCent} ${WAEHRUNG}, gemeldet ${sitzung.amount_total} ${sitzung.currency}` });
      return { ok: true, hinweis: 'Betrag weicht ab' };
    }
    if (b.status === 'bezahlt') return { ok: true, hinweis: 'schon bezahlt' };
    const warAbgelaufen = b.status === 'abgelaufen' || b.status === 'storniert';
    // Platzprüfung bei jeder Zahlung (28.11.2026): Die Stripe-Bezahlseite bleibt 30 Minuten
    // offen, die Reservierung nur 15. Zahlt jemand danach (oder kommt eine Überweisung nach
    // der Frist), kann der Platz schon an einen anderen Gast gegangen sein. Gezählt werden
    // alle anderen Buchungen, die gerade einen Platz belegen; die eigene nicht.
    const termin = state.termine.find((t) => t.id === b.terminId);
    b.zahlungOffen = false;
    // Spätes Geld nach dem Termin (14.12.2026, Zahlung bleibt nach Fristablauf offen): kein
    // Platz mehr möglich → wie bei Überbuchung automatisch erstatten.
    if (termin && terminZeitMs(termin) <= Date.now()) {
      const vorher = b.status;
      b.status = 'bezahlt';
      b.bezahltAm = new Date().toISOString();
      b.stripePaymentIntent = typeof sitzung.payment_intent === 'string' ? sitzung.payment_intent : b.stripePaymentIntent;
      b.ueberbucht = true;
      protokoll(state, { art: 'zahlung-nach-termin', buchungId: b.id, nummer: b.nummer, text: `${b.betragCent / 100} €, Termin war schon (vorher ${vorher}) – wird erstattet` });
      return { ok: true, hinweis: 'ueberbucht', buchungId: b.id, grundArt: 'termin-vorbei' };
    }
    if (termin) {
      const jetzt = Date.now();
      const belegtAndere = state.buchungen
        .filter((x) => x.id !== b.id && x.terminId === b.terminId && belegtPlatz(x, jetzt))
        .reduce((sum, x) => sum + x.personen, 0);
      const frei = buchbarePlaetze(termin) - belegtAndere;
      if (b.personen > frei) {
        // Geld ist da, Platz nicht: als bezahlt festhalten (damit storno.js erstatten kann)
        // und gleich nach dem Speichern automatisch erstatten.
        const vorher = b.status;
        b.status = 'bezahlt';
        b.bezahltAm = new Date().toISOString();
        b.stripePaymentIntent = typeof sitzung.payment_intent === 'string' ? sitzung.payment_intent : b.stripePaymentIntent;
        b.ueberbucht = true;
        protokoll(state, { art: 'zahlung-ueberbucht', buchungId: b.id, nummer: b.nummer, text: `${b.betragCent / 100} €, ${b.personen} Pers., frei waren ${Math.max(0, frei)} (vorher ${vorher}) – wird erstattet` });
        return { ok: true, hinweis: 'ueberbucht', buchungId: b.id };
      }
    }
    b.status = 'bezahlt';
    b.bezahltAm = new Date().toISOString();
    b.stripePaymentIntent = typeof sitzung.payment_intent === 'string' ? sitzung.payment_intent : b.stripePaymentIntent;
    b.zahlungsEmail = sitzung.customer_email || sitzung.customer_details && sitzung.customer_details.email || b.email;
    protokoll(state, { art: warAbgelaufen ? 'zahlung-nach-ablauf' : 'zahlung-eingegangen', buchungId: b.id, nummer: b.nummer, text: `${b.betragCent / 100} €` });
    // Zahlung nach Ablauf der Reservierung: gilt nur, wenn der Platz noch frei war
    // (Prüfung oben); sonst automatische Erstattung.
    return { ok: true, hinweis: 'bezahlt', buchungId: b.id };
  }

  if (ereignis.type === 'checkout.session.async_payment_failed' || ereignis.type === 'checkout.session.expired') {
    if (b.status === 'reserviert' || b.status === 'wartet-ueberweisung') {
      b.status = 'abgelaufen';
      protokoll(state, { art: ereignis.type === 'checkout.session.expired' ? 'bezahlsitzung-abgelaufen' : 'zahlung-fehlgeschlagen', buchungId: b.id, nummer: b.nummer });
    }
    return { ok: true, hinweis: 'freigegeben' };
  }

  if (ereignis.type === 'checkout.session.completed') {
    if (ueberweisung && b.status === 'reserviert') {
      // Banküberweisung gewählt (E7): Platz bleibt bis zur Überweisungsfrist gehalten,
      // die Zahlung kommt später per async_payment_succeeded.
      const termin = state.termine.find((t) => t.id === b.terminId);
      b.status = 'wartet-ueberweisung';
      b.ueberweisungGewaehltAm = new Date().toISOString();
      b.ueberweisungFrist = termin ? ueberweisungFrist(termin, Date.now()) : new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
      b.ueberweisung = ueberweisung;
      b.stripePaymentIntent = typeof sitzung.payment_intent === 'string' ? sitzung.payment_intent : b.stripePaymentIntent;
      protokoll(state, { art: 'ueberweisung-gewaehlt', buchungId: b.id, nummer: b.nummer, text: 'Frist ' + b.ueberweisungFrist.slice(0, 10) + (ueberweisung.referenz ? ', Zweck ' + ueberweisung.referenz : '') });
      return { ok: true, hinweis: 'ueberweisung-wartet', buchungId: b.id };
    }
    if (b.status === 'wartet-ueberweisung') return { ok: true, hinweis: 'ueberweisung-wartet (schon vermerkt)' };
    // completed mit payment_status "unpaid" ohne Überweisungsanweisung: Zahlung läuft noch
    // (z. B. Lastschrift) — warten auf async_payment_succeeded. Reservierung bleibt bis zum Ablauf.
    protokoll(state, { art: 'zahlung-ausstehend', buchungId: b.id, nummer: b.nummer, text: sitzung.payment_status });
    return { ok: true, hinweis: 'ausstehend' };
  }

  return { ok: true, hinweis: 'ignoriert' };
}

// Guthaben ohne Zuordnung (29.11.2026): Überweist ein Gast auf die Stripe-Kontodaten einer
// schon verfallenen Buchung (Zahlung storniert) oder einen falschen Betrag, kann Stripe das
// Geld keiner offenen Zahlung zuordnen. Es bleibt als Guthaben am Stripe-Kunden liegen und
// Stripe meldet "cash_balance.funds_available". Wir buchen dabei nichts um, sondern halten
// es im Protokoll fest und benachrichtigen den Betreiber (Entscheidung: erstatten oder Platz geben).
function guthabenVerarbeiten(state, ereignis) {
  const g = ereignis.data && ereignis.data.object;
  if (!g || g.object !== 'cash_balance') return { ok: true, hinweis: 'kein Guthaben-Objekt' };
  const kunde = typeof g.customer === 'string' ? g.customer : (g.customer && g.customer.id) || '';
  const verfuegbar = g.available && typeof g.available === 'object' ? g.available : {};
  const cent = Number(verfuegbar[WAEHRUNG] || 0);
  const andere = Object.keys(verfuegbar).filter((w) => w !== WAEHRUNG && Number(verfuegbar[w]) > 0)
    .map((w) => (Number(verfuegbar[w]) / 100).toFixed(2) + ' ' + w.toUpperCase());
  if (!(cent > 0) && !andere.length) return { ok: true, hinweis: 'guthaben-leer' };

  const jetzt = Date.now();
  const buchungen = kunde ? state.buchungen.filter((x) => x.stripeCustomerId === kunde) : [];
  const liste = buchungen.map((b) => {
    const termin = state.termine.find((t) => t.id === b.terminId);
    let frei = null;
    if (termin) {
      const belegt = state.buchungen
        .filter((x) => x.terminId === b.terminId && belegtPlatz(x, jetzt))
        .reduce((sum, x) => sum + x.personen, 0);
      frei = Math.max(0, buchbarePlaetze(termin) - belegt);
    }
    return { id: b.id, nummer: b.nummer, name: b.name, email: b.email, personen: b.personen, betragCent: b.betragCent, status: b.status, frei };
  });
  const wer = liste.length ? liste[0].name + ' (' + liste.map((x) => x.nummer + ' ' + x.status).join(', ') + ')' : 'Kunde ohne Buchung ' + kunde;
  const betragText = (cent / 100).toFixed(2).replace('.', ',') + ' €' + (andere.length ? ' + ' + andere.join(', ') : '');
  protokoll(state, {
    art: 'guthaben-ohne-buchung',
    buchungId: liste.length ? liste[0].id : undefined,
    nummer: liste.length ? liste[0].nummer : undefined,
    text: betragText + ' Guthaben ohne Zuordnung bei Stripe – ' + wer,
  });
  return { ok: true, hinweis: 'guthaben', kunde, betragText, liste, livemode: !!ereignis.livemode };
}

function guthabenMailText(r) {
  const z = [];
  z.push('Bei Stripe ist eine Überweisung eingegangen, die keiner offenen Zahlung zugeordnet werden konnte.');
  z.push('Betrag ohne Zuordnung: ' + r.betragText);
  z.push('');
  if (r.liste.length) {
    z.push('Gast: ' + r.liste[0].name + ' <' + r.liste[0].email + '>');
    for (const x of r.liste) {
      z.push('- ' + x.nummer + ': ' + x.personen + ' Pers., ' + (x.betragCent / 100).toFixed(2).replace('.', ',') + ' €, Status „' + x.status + '“' + (x.frei !== null ? ', auf dem Termin derzeit ' + x.frei + ' Plätze frei' : ''));
    }
  } else {
    z.push('Zu diesem Stripe-Kunden gibt es keine Buchung im System.');
  }
  z.push('');
  z.push('Das Geld liegt als Guthaben beim Stripe-Kunden. Im Buchungssystem hat sich nichts geändert.');
  z.push('Entscheiden: Platz geben = in der Verwaltung an der verfallenen Buchung auf „Guthaben verbuchen“ klicken (Buchung wird bezahlt, Rechnung und Bestätigung gehen raus). Oder in Stripe erstatten.');
  z.push('Stripe-Kunde: https://dashboard.stripe.com/' + (r.livemode ? '' : 'test/') + 'customers/' + r.kunde);
  return z.join('\n');
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  if (event.httpMethod !== 'POST') return errorResponse(405, 'Nur POST erlaubt.');

  let ereignis;
  try {
    ereignis = webhookEreignisLesen(event);
  } catch (err) {
    console.error('stripe-webhook: Signatur ungültig:', err.message);
    return errorResponse(400, 'Ungültige Signatur.');
  }

  try {
    // Überweisung gewählt? Nur bei "abgeschlossen, aber unbezahlt" nachsehen (Stripe-Abfrage
    // außerhalb des Speicherzugriffs; bei Fehlern gilt die Zahlung als "ausstehend").
    let ueberweisung = null;
    const s0 = ereignis.data && ereignis.data.object;
    if (ereignis.type === 'checkout.session.completed' && s0 && s0.payment_status !== 'paid') {
      try {
        ueberweisung = await ueberweisungDetails({ paymentIntentId: typeof s0.payment_intent === 'string' ? s0.payment_intent : null, sitzung: s0 });
      } catch (err) {
        console.error('stripe-webhook: Überweisungsdaten nicht abrufbar:', err.message);
      }
    }
    const result = await withState((state) => {
      if (ereignisSchonVerarbeitet(state, ereignis.id)) return { ok: true, hinweis: 'schon verarbeitet' };
      ereignisMerken(state, ereignis.id);
      if (ereignis.type === 'cash_balance.funds_available') return guthabenVerarbeiten(state, ereignis);
      return sitzungVerarbeiten(state, ereignis, ueberweisung);
    }, {
      bestaetigen: (state) => ereignisSchonVerarbeitet(state, ereignis.id),
    });
    // Nach bestätigter Zahlung: Rechnung erzeugen und Bestätigungsmail senden. Fehler dabei
    // ändern nichts am Status "bezahlt" (Protokoll + "Mail erneut senden" in der Verwaltung).
    let nach = null;
    if (result.hinweis === 'bezahlt' && result.buchungId) {
      try {
        nach = await nachZahlung(result.buchungId);
      } catch (err) {
        console.error('stripe-webhook: Nachbereitung fehlgeschlagen:', err);
        nach = { ok: false, error: String(err && err.message) };
      }
    }
    // Termin war bei Zahlungseingang voll: Geld sofort zurück, Gast bekommt die Storno-Mail
    // mit Grund, der Betreiber eine kurze Nachricht. Scheitert die Erstattung, bleibt die
    // Buchung "bezahlt" mit Protokoll (rot in der Verwaltung) – dann von Hand stornieren.
    if (result.hinweis === 'ueberbucht' && result.buchungId) {
      try {
        nach = await buchungStornieren(result.buchungId, {
          erstatten: true,
          grund: result.grundArt === 'termin-vorbei'
            ? 'Ihre Zahlung ist erst nach dem Termin eingegangen (die Reservierung war bereits abgelaufen). Wir erstatten den Betrag vollständig.'
            : 'Der Termin war ausgebucht, als Ihre Zahlung einging (die Reservierung war bereits abgelaufen). Wir bitten um Entschuldigung.',
        });
      } catch (err) {
        console.error('stripe-webhook: Erstattung bei Überbuchung fehlgeschlagen:', err);
        nach = { ok: false, error: String(err && err.message) };
      }
      try {
        const an = kopieAn();
        if (an) {
          const zeile = 'Buchung ' + (nach && nach.nummer || result.buchungId) + ': Zahlung kam an, als der Termin ' + (result.grundArt === 'termin-vorbei' ? 'schon vorbei' : 'schon voll') + ' war. ' + (nach && nach.ok ? 'Automatisch erstattet (' + (nach.erstattungId || '') + '), Gast hat die Storno-Mail bekommen.' : 'ERSTATTUNG FEHLGESCHLAGEN – bitte in der Verwaltung von Hand stornieren: ' + (nach && nach.error || ''));
          await mailSenden({ an, betreff: 'Überbuchung abgefangen: ' + (nach && nach.nummer || ''), text: zeile + '\n', html: '<p>' + zeile.replace(/[<>&]/g, '') + '</p>' });
        }
      } catch (err) {
        console.error('stripe-webhook: Betreiber-Mail Überbuchung fehlgeschlagen:', err.message);
      }
    }
    if (result.hinweis === 'guthaben') {
      try {
        const an = kopieAn();
        if (an) {
          const text = guthabenMailText(result);
          const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          await mailSenden({
            an,
            betreff: 'Geld ohne Buchung eingegangen: ' + (result.liste.length ? result.liste[0].name + ', ' : '') + result.betragText,
            text: text + '\n',
            html: '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>',
          });
          nach = { ok: true, hinweis: 'betreiber-benachrichtigt' };
        }
      } catch (err) {
        console.error('stripe-webhook: Betreiber-Mail Guthaben fehlgeschlagen:', err.message);
        nach = { ok: false, error: String(err && err.message) };
      }
    }
    if (result.hinweis === 'ueberweisung-wartet' && result.buchungId) {
      try {
        nach = await nachUeberweisungGewaehlt(result.buchungId);
      } catch (err) {
        console.error('stripe-webhook: Überweisungsmail fehlgeschlagen:', err);
        nach = { ok: false, error: String(err && err.message) };
      }
    }
    return json(200, { ok: true, hinweis: result.hinweis || '', nach: nach ? { ok: nach.ok, hinweis: nach.hinweis || nach.error || '', rechnungsnummer: nach.rechnungsnummer || null } : undefined });
  } catch (err) {
    console.error('stripe-webhook Fehler:', err);
    // 500 -> Stripe versucht es später erneut (Idempotenz fängt Doppelungen ab).
    return errorResponse(500, 'Verarbeitung fehlgeschlagen.');
  }
};
