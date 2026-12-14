// Zahlungsschicht: alles, was Stripe berührt, liegt hier — die Functions kennen nur
// checkoutAnlegen(), webhookEreignisLesen() und erstatten().
//
// Zwei Betriebsarten:
//   1. Stripe (Regelfall): STRIPE_SECRET_KEY und STRIPE_WEBHOOK_SECRET als Umgebungs-
//      variablen gesetzt. Kartendaten berühren unser System nie — der Gast zahlt auf der
//      von Stripe gehosteten Bezahlseite (Checkout), Stripe meldet das Ergebnis per
//      Webhook, dessen Signatur wir prüfen.
//   2. Attrappe (nur lokal): kein STRIPE_SECRET_KEY UND NETLIFY_DEV === 'true'. Statt der
//      Stripe-Bezahlseite öffnet sich zahlung-attrappe.html; ein Knopf dort erzeugt ein
//      korrekt signiertes Test-Ereignis und schickt es durch denselben Webhook-Code wie
//      Stripe. So lässt sich der ganze Ablauf ohne Stripe-Konto durchspielen. Auf Netlify
//      (NETLIFY_DEV nicht gesetzt) ist die Attrappe hart abgeschaltet: ohne Schlüssel
//      gibt es dort nur eine Fehlermeldung, nie eine Scheinzahlung.

const Stripe = require('stripe');
const { speicherIstLive } = require('./store');

const ATTRAPPE_WEBHOOK_SECRET = 'whsec_attrappe_nur_lokal';
const WAEHRUNG = 'eur';

function stripeSchluessel() {
  const k = process.env.STRIPE_SECRET_KEY;
  return typeof k === 'string' && k.trim() ? k.trim() : null;
}

function attrappeAktiv() {
  return !stripeSchluessel() && process.env.NETLIFY_DEV === 'true';
}

// Schutz (05.11.2026): Echter Schlüssel nur mit echtem Speicher, Testschlüssel nur mit
// Testspeicher. Passt es nicht, gilt die Zahlung als nicht eingerichtet und niemand kann
// buchen. So kann weder echtes Geld im Testspeicher landen noch eine Testkarte echte Plätze
// belegen. Prüflauf: werkzeug/speicher-pruefen.js
function speicherKonflikt() {
  const key = stripeSchluessel();
  if (!key) return false;
  return /^(sk|rk)_live_/.test(key) !== speicherIstLive();
}

function betriebsart() {
  if (speicherKonflikt()) {
    console.error('Zahlung gesperrt: Stripe-Schlüssel und BUCHUNG_SPEICHER passen nicht zusammen.');
    return 'nicht-konfiguriert';
  }
  if (stripeSchluessel()) return 'stripe';
  if (attrappeAktiv()) return 'attrappe';
  return 'nicht-konfiguriert';
}

function client() {
  const key = stripeSchluessel();
  if (!key) return null;
  return new Stripe(key, { apiVersion: undefined, appInfo: { name: 'marschbefehl.com Buchung' } });
}

// Basis-Adresse der Seite für Rücksprung-Links: die Adresse, über die der Gast gerade
// bucht (Host-Header). So landet er nach der Zahlung wieder dort, wo er war —
// Produktion, Branch-Deploy oder lokal. Erst wenn kein Host bekannt ist, greifen die
// Netlify-Variablen. (netlify dev injiziert DEPLOY_PRIME_URL des Branches, deshalb
// darf die Variable lokal NICHT Vorrang haben — 03.11.2026 gelernt.)
function basisUrl(event) {
  const h = (event && event.headers) || {};
  const host = h['x-forwarded-host'] || h.host;
  if (host) {
    const lokal = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    const proto = h['x-forwarded-proto'] || (lokal ? 'http' : 'https');
    return proto + '://' + host;
  }
  const env = process.env.URL || process.env.DEPLOY_PRIME_URL;
  return env ? env.replace(/\/$/, '') : 'https://marschbefehl.com';
}

function datumLesbar(datumIso, uhrzeit) {
  const d = new Date(datumIso + 'T' + uhrzeit + ':00');
  const tage = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const [j, m, t] = datumIso.split('-');
  return tage[d.getDay()] + ', ' + t + '.' + m + '.' + j + ', ' + uhrzeit + ' Uhr';
}

/**
 * Legt die Bezahlsitzung an. Der Betrag kommt ausschließlich aus der Buchung
 * (serverseitig berechnet), nie aus dem Browser.
 * @returns {Promise<{sessionId:string, url:string, betriebsart:string}>}
 */
async function checkoutAnlegen({ buchung, fuehrung, termin, event }) {
  const basis = basisUrl(event);
  const erfolgUrl = basis + '/danke.html?nr=' + encodeURIComponent(buchung.nummer) + '&s={CHECKOUT_SESSION_ID}';
  const abbruchUrl = basis + '/fuehrung.html?id=' + encodeURIComponent(fuehrung.id) + '&abbruch=' + encodeURIComponent(buchung.nummer);
  const art = betriebsart();

  if (art === 'attrappe') {
    const sessionId = 'cs_attrappe_' + buchung.id.replace(/-/g, '').slice(0, 24);
    const url = basis + '/zahlung-attrappe.html?nr=' + encodeURIComponent(buchung.nummer) + '&s=' + sessionId;
    // Kunden-ID wie bei Stripe (14.12.2026), damit lokale Guthaben-Meldungen der Buchung zugeordnet werden.
    const stripeCustomerId = zahlungsarten(termin).includes('customer_balance') ? 'cus_attrappe_' + buchung.id.replace(/-/g, '').slice(0, 16) : null;
    return { sessionId, url, betriebsart: art, stripeCustomerId, zahlungsarten: zahlungsarten(termin), zahlungsartenHinweis: '' };
  }
  if (art !== 'stripe') {
    throw new Error('Zahlung ist noch nicht eingerichtet (STRIPE_SECRET_KEY fehlt).');
  }

  const stripe = client();
  const arten = zahlungsarten(termin);
  const grund = {
    mode: 'payment',
    locale: 'de',
    // Filterliste statt Stripe-Vorgaben (Entscheidung 04.11.2026): Karte (dazu automatisch
    // Apple Pay und Google Pay), PayPal, Klarna (= Sofortüberweisung) und Banküberweisung
    // (customer_balance, E7). Die Banküberweisung fällt weg, wenn der Termin näher als
    // UEBERWEISUNG_MIN_VORLAUF_TAGE liegt. Über ZAHLUNGSARTEN änderbar.
    // Seit Stripe-API 2026-09-30 gibt es "payment_method_types" für Checkout nicht mehr;
    // "allowed_payment_method_types" filtert die im Dashboard aktiven Zahlarten – eine dort
    // nicht aktive Zahlart (z. B. Banküberweisung noch nicht freigeschaltet) wird still
    // weggelassen statt die Buchung zu blockieren.
    allowed_payment_method_types: arten,
    customer_email: buchung.email,
  };
  let stripeCustomerId = null;
  if (arten.includes('customer_balance')) {
    // Banküberweisung: Stripe stellt je Zahlung eine eigene IBAN mit Verwendungszweck und
    // meldet den Eingang per Webhook (async_payment_succeeded). Laut Stripe-Anleitung nur
    // für Sitzungen mit einem VORHANDENEN Kunden – customer_creation reicht nicht. Deshalb
    // wird der Gast vorher als Stripe-Kunde angelegt (idempotent je Buchung).
    const kunde = await stripe.customers.create(
      { email: buchung.email, name: buchung.name, metadata: { buchungId: buchung.id, nummer: buchung.nummer } },
      { idempotencyKey: 'kunde-' + buchung.id }
    );
    stripeCustomerId = kunde.id;
    grund.customer = kunde.id;
    delete grund.customer_email; // nicht zusammen mit customer erlaubt
    grund.payment_method_options = {
      customer_balance: { funding_type: 'bank_transfer', bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'DE' } } },
    };
  }
  let zahlungsartenHinweis = '';
  let session;
  try {
    session = await stripe.checkout.sessions.create(sitzungsDaten(grund), { idempotencyKey: 'checkout-' + buchung.id });
  } catch (err) {
    // Typischer Fall: eine Zahlart ist im Stripe-Konto (noch) nicht freigeschaltet. Dann
    // lieber nur mit Karte buchen lassen als gar nicht – und das im Protokoll festhalten.
    const text = String(err && err.message || '');
    if (!/payment_method_types|payment method|customer_balance|customer_creation|paypal|klarna/i.test(text)) throw err;
    console.error('checkoutAnlegen: Zahlarten ' + arten.join(',') + ' abgelehnt, Rückfall auf Stripe-Vorgaben:', text);
    zahlungsartenHinweis = 'Rückfall auf Stripe-Vorgaben: ' + text.slice(0, 160);
    delete grund.payment_method_options;
    delete grund.allowed_payment_method_types;
    session = await stripe.checkout.sessions.create(sitzungsDaten(grund), { idempotencyKey: 'checkout-card-' + buchung.id });
  }
  return { sessionId: session.id, url: session.url, betriebsart: art, stripeCustomerId, zahlungsarten: zahlungsartenHinweis ? (session.payment_method_types || ['card']) : arten, zahlungsartenHinweis };

  function sitzungsDaten(basisDaten) {
    return {
      ...basisDaten,
      line_items: [
        {
          quantity: buchung.personen,
          price_data: {
            currency: WAEHRUNG,
            unit_amount: buchung.preisCentProPerson,
            product_data: {
              name: fuehrung.titel,
              description: 'Führung am ' + datumLesbar(termin.datumIso, termin.uhrzeit) + ' · Buchung ' + buchung.nummer,
            },
          },
        },
        // Heft zum Dazubuchen als eigener Posten; die Summe beider Posten ist buchung.betragCent.
        ...(buchung.hefte > 0
          ? [{
              quantity: buchung.hefte,
              price_data: {
                currency: WAEHRUNG,
                unit_amount: buchung.heftPreisCent,
                product_data: {
                  name: 'Heft „' + (buchung.heftTitel || 'Die Akte zur Führung') + '“',
                  description: 'Übergabe am Tag der Führung · Buchung ' + buchung.nummer,
                },
              },
            }]
          : []),
      ],
      metadata: { buchungId: buchung.id, nummer: buchung.nummer },
      payment_intent_data: {
        description: fuehrung.titel + ' · ' + datumLesbar(termin.datumIso, termin.uhrzeit) + ' · ' + buchung.nummer,
        metadata: { buchungId: buchung.id, nummer: buchung.nummer },
      },
      // Stripe erlaubt frühestens 30 Minuten; unsere Reservierung läuft nach 15 Minuten
      // ab. Zahlt jemand danach und der Platz ist inzwischen weg, erstattet der Webhook
      // automatisch (stripe-webhook.js, Platzprüfung seit 28.11.2026).
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: erfolgUrl,
      cancel_url: abbruchUrl,
    };
  }
}

/**
 * Zahlarten für eine Bezahlsitzung: ZAHLUNGSARTEN (Vorgabe card,paypal,klarna,customer_balance),
 * ohne customer_balance, wenn der Termin zu nah ist (store.ueberweisungMoeglich).
 */
function zahlungsarten(termin) {
  const { ueberweisungMoeglich } = require('./store');
  let liste = String(process.env.ZAHLUNGSARTEN || 'card,paypal,klarna,customer_balance').split(',').map((s) => s.trim()).filter(Boolean);
  if (termin && !ueberweisungMoeglich(termin)) liste = liste.filter((a) => a !== 'customer_balance');
  return liste.length ? liste : ['card'];
}

/**
 * Überweisungsdaten einer offenen Zahlung (E7): IBAN, BIC, Empfänger, Verwendungszweck,
 * Betrag und die Anleitungsseite von Stripe. Liefert null, wenn die Zahlung keine
 * Banküberweisung ist (z. B. Karte noch in Bearbeitung).
 */
async function ueberweisungDetails({ paymentIntentId, sitzung }) {
  const art = betriebsart();
  if (art === 'attrappe') {
    const arten = (sitzung && sitzung.payment_method_types) || [];
    if (!arten.includes('customer_balance')) return null;
    return {
      hostedUrl: '',
      empfaenger: 'Stripe Payments Europe (Attrappe)',
      iban: 'DE00 0000 0000 0000 0000 00',
      bic: 'ATTRDE00',
      referenz: 'ATTRAPPE-' + ((sitzung && sitzung.metadata && sitzung.metadata.nummer) || ''),
      betragCent: sitzung ? sitzung.amount_total : 0,
    };
  }
  if (art !== 'stripe' || !paymentIntentId) return null;
  const stripe = client();
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
  const na = pi.next_action;
  if (!na || na.type !== 'display_bank_transfer_instructions') return null;
  const d = na.display_bank_transfer_instructions || {};
  const adr = (d.financial_addresses || []).find((a) => a.type === 'iban') || (d.financial_addresses || [])[0] || {};
  const iban = adr.iban || {};
  return {
    hostedUrl: d.hosted_instructions_url || '',
    empfaenger: iban.account_holder_name || '',
    iban: iban.iban || '',
    bic: iban.bic || '',
    referenz: d.reference || '',
    betragCent: typeof d.amount_remaining === 'number' ? d.amount_remaining : pi.amount,
  };
}

/**
 * NUR TESTMODUS (sk_test_…): simuliert den Geldeingang einer Banküberweisung, indem das
 * Kundenguthaben bei Stripe aufgefüllt wird – Stripe ordnet es der offenen Zahlung zu und
 * meldet async_payment_succeeded per Webhook. Mit Live-Schlüssel lehnt Stripe den Aufruf ab.
 */
async function testUeberweisungEingang({ buchung }) {
  const art = betriebsart();
  if (art !== 'stripe') throw new Error('Nur mit Stripe-Testschlüssel möglich.');
  const key = stripeSchluessel();
  if (!key.startsWith('sk_test_')) throw new Error('Nur im Testmodus (sk_test_) erlaubt.');
  if (!buchung.stripeSessionId) throw new Error('Keine Bezahlsitzung an der Buchung.');
  const stripe = client();
  const s = await stripe.checkout.sessions.retrieve(buchung.stripeSessionId);
  const kunde = typeof s.customer === 'string' ? s.customer : s.customer && s.customer.id;
  if (!kunde) throw new Error('Die Sitzung hat keinen Stripe-Kunden (Überweisung noch nicht gewählt?).');
  const referenz = buchung.ueberweisung && buchung.ueberweisung.referenz ? buchung.ueberweisung.referenz : undefined;
  const r = await stripe.testHelpers.customers.fundCashBalance(kunde, { amount: buchung.betragCent, currency: WAEHRUNG, ...(referenz ? { reference: referenz } : {}) });
  return { ok: true, kunde, transaktion: r.id, betragCent: buchung.betragCent };
}

/**
 * Bricht eine noch offene Zahlung ab (Überweisungsfrist verstrichen, Storno vor Zahlung).
 * Danach kann ein später überwiesener Betrag nicht mehr der Buchung zugeordnet werden – er
 * landet als Guthaben beim Kunden bei Stripe und wird dort manuell erstattet.
 */
async function zahlungAbbrechen({ buchung }) {
  const art = betriebsart();
  if (art !== 'stripe') return { ok: true, betriebsart: art, hinweis: 'keine Stripe-Zahlung' };
  if (!buchung.stripePaymentIntent) return { ok: true, betriebsart: art, hinweis: 'kein PaymentIntent' };
  const stripe = client();
  try {
    const pi = await stripe.paymentIntents.cancel(buchung.stripePaymentIntent, { cancellation_reason: 'abandoned' });
    return { ok: true, betriebsart: art, status: pi.status };
  } catch (err) {
    // schon bezahlt oder schon abgebrochen: nichts zu tun
    return { ok: false, betriebsart: art, error: String(err && err.message).slice(0, 200) };
  }
}

/**
 * Guthaben verbuchen (14.12.2026): Kommt eine Überweisung erst nach Fristablauf an, ist die
 * alte Zahlung schon abgebrochen und das Geld liegt als Guthaben (cash balance) beim
 * Stripe-Kunden der Buchung. Hier wird daraus eine neue, sofort bezahlte Zahlung zur
 * Buchung: Stripe zieht den Betrag aus dem Guthaben. Reicht das Guthaben nicht, passiert
 * nichts (vorher geprüft; eine halb gedeckte Zahlung wird abgebrochen, das Geld bleibt).
 * Attrappe (lokal): Guthaben je Buchungsnummer aus .netlify/attrappe-guthaben.json.
 * @returns {Promise<{paymentIntent:string, betragCent:number, guthabenVorherCent:number, betriebsart:string}>}
 */
async function guthabenVerbuchen({ buchung, beschreibung }) {
  const art = betriebsart();
  const betrag = buchung.betragCent;
  if (!(betrag > 0)) throw new Error('Die Buchung hat keinen Betrag.');
  if (art === 'attrappe') {
    const fs = require('fs');
    const path = require('path');
    const datei = path.resolve(process.cwd(), '.netlify', 'attrappe-guthaben.json');
    const daten = fs.existsSync(datei) ? JSON.parse(fs.readFileSync(datei, 'utf8')) : {};
    const vorher = Number(daten[buchung.nummer] || 0);
    if (vorher < betrag) throw new Error('Beim Gast liegt nicht genug Guthaben (' + (vorher / 100).toFixed(2).replace('.', ',') + ' € statt ' + (betrag / 100).toFixed(2).replace('.', ',') + ' €).');
    daten[buchung.nummer] = vorher - betrag;
    fs.writeFileSync(datei, JSON.stringify(daten, null, 2));
    return { paymentIntent: 'pi_attrappe_guthaben_' + buchung.id.replace(/-/g, '').slice(0, 16), betragCent: betrag, guthabenVorherCent: vorher, betriebsart: art };
  }
  if (art !== 'stripe') throw new Error('Zahlung ist noch nicht eingerichtet (STRIPE_SECRET_KEY fehlt).');
  if (!buchung.stripeCustomerId) throw new Error('Zu dieser Buchung gibt es keinen Stripe-Kunden (keine Überweisung gewählt).');
  const stripe = client();
  const kasse = await stripe.customers.retrieveCashBalance(buchung.stripeCustomerId);
  const vorher = Number((kasse && kasse.available && kasse.available[WAEHRUNG]) || 0);
  if (vorher < betrag) throw new Error('Beim Gast liegt nicht genug Guthaben bei Stripe (' + (vorher / 100).toFixed(2).replace('.', ',') + ' € statt ' + (betrag / 100).toFixed(2).replace('.', ',') + ' €).');
  const pi = await stripe.paymentIntents.create(
    {
      amount: betrag,
      currency: WAEHRUNG,
      customer: buchung.stripeCustomerId,
      // Seit API 2026-09-30 kein payment_method_types mehr (auch nicht bei PaymentIntents).
      allowed_payment_method_types: ['customer_balance'],
      payment_method_data: { type: 'customer_balance' },
      payment_method_options: {
        customer_balance: { funding_type: 'bank_transfer', bank_transfer: { type: 'eu_bank_transfer', eu_bank_transfer: { country: 'DE' } } },
      },
      confirm: true,
      description: (beschreibung || 'Buchung') + ' · ' + buchung.nummer + ' (aus Guthaben)',
      metadata: { buchungId: buchung.id, nummer: buchung.nummer, quelle: 'guthaben-verbuchen' },
    },
    // Schutz gegen Doppelklick: dieselbe Minute = dieselbe Zahlung.
    { idempotencyKey: 'guthaben-' + buchung.id + '-' + Math.floor(Date.now() / 60000) }
  );
  if (pi.status !== 'succeeded') {
    try { await stripe.paymentIntents.cancel(pi.id); } catch (err) { /* schon erledigt */ }
    throw new Error('Stripe hat die Zahlung aus dem Guthaben nicht abgeschlossen (Status ' + pi.status + '). Das Guthaben bleibt beim Gast.');
  }
  return { paymentIntent: pi.id, betragCent: betrag, guthabenVorherCent: vorher, betriebsart: art };
}

/**
 * Stand einer einzelnen Zahlung (für den Abgleich von Buchungen, die aus Guthaben bezahlt
 * wurden und deshalb keine bezahlte Checkout-Sitzung haben).
 */
async function zahlungsStand(paymentIntentId) {
  const art = betriebsart();
  if (art === 'attrappe') return { bezahlt: true, betragCent: null, erstattetCent: 0 };
  if (art !== 'stripe') throw new Error('Zahlung ist noch nicht eingerichtet (STRIPE_SECRET_KEY fehlt).');
  const pi = await client().paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  return { bezahlt: pi.status === 'succeeded', betragCent: pi.amount, erstattetCent: ch ? ch.amount_refunded || 0 : 0 };
}

function rohBody(event) {
  if (!event.body) return '';
  return event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
}

/**
 * Prüft die Signatur eines Webhook-Aufrufs und liefert das Stripe-Ereignis.
 * Wirft bei ungültiger Signatur.
 */
function webhookEreignisLesen(event) {
  const art = betriebsart();
  if (art === 'nicht-konfiguriert') throw new Error('Zahlung nicht eingerichtet oder Schlüssel passt nicht zum Speicher.');
  const secret = art === 'attrappe' ? ATTRAPPE_WEBHOOK_SECRET : process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET fehlt.');
  const h = event.headers || {};
  const signatur = h['stripe-signature'] || h['Stripe-Signature'];
  if (!signatur) throw new Error('Keine Stripe-Signatur im Aufruf.');
  // Für die Signaturprüfung reicht ein Client ohne echten Schlüssel.
  const stripe = client() || new Stripe('sk_test_attrappe');
  return stripe.webhooks.constructEvent(rohBody(event), signatur, secret);
}

/**
 * Nur für die lokale Attrappe: erzeugt ein signiertes Ereignis im Stripe-Format.
 */
function attrappeEreignis({ typ, sessionId, buchung, betragCent, zahlungsstatus, zahlungsart }) {
  if (!attrappeAktiv()) throw new Error('Attrappe ist nur lokal verfügbar.');
  const stripe = new Stripe('sk_test_attrappe');
  const ereignis = {
    id: 'evt_attrappe_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    object: 'event',
    api_version: '2024-06-20',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type: typ,
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        mode: 'payment',
        status: typ === 'checkout.session.expired' ? 'expired' : 'complete',
        payment_method_types: [zahlungsart || 'card'],
        payment_status: zahlungsstatus || (typ === 'checkout.session.completed' ? 'paid' : typ === 'checkout.session.async_payment_succeeded' ? 'paid' : 'unpaid'),
        amount_total: typeof betragCent === 'number' ? betragCent : buchung.betragCent,
        currency: WAEHRUNG,
        customer_email: buchung.email,
        payment_intent: 'pi_attrappe_' + buchung.id.replace(/-/g, '').slice(0, 24),
        metadata: { buchungId: buchung.id, nummer: buchung.nummer },
      },
    },
  };
  const payload = JSON.stringify(ereignis);
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: ATTRAPPE_WEBHOOK_SECRET });
  return { payload, header };
}

/**
 * Erstattet eine bezahlte Buchung vollständig (für Storno/Absage, E5).
 */
async function erstatten({ buchung }) {
  const art = betriebsart();
  if (art === 'attrappe') {
    return { erstattungId: 're_attrappe_' + Date.now(), betriebsart: art };
  }
  if (art !== 'stripe') throw new Error('Zahlung ist noch nicht eingerichtet (STRIPE_SECRET_KEY fehlt).');
  if (!buchung.stripePaymentIntent) throw new Error('Zu dieser Buchung ist keine Zahlung hinterlegt.');
  const stripe = client();
  const daten = { payment_intent: buchung.stripePaymentIntent, metadata: { buchungId: buchung.id, nummer: buchung.nummer } };
  let r;
  try {
    r = await stripe.refunds.create(daten, { idempotencyKey: 'erstattung-' + buchung.id });
  } catch (err) {
    // Banküberweisung (14.12.2026): Stripe kann dorthin nicht selbst zurücküberweisen und
    // verlangt eine Adresse, an die es die Bitte um Bankdaten schickt (instructions_email).
    // Nur in diesem Fall mit der Adresse des Gastes erneut versuchen.
    const text = String(err && err.message || '');
    if (!buchung.email || !/instructions_email|e-?mail/i.test(text)) throw err;
    r = await stripe.refunds.create({ ...daten, instructions_email: buchung.email }, { idempotencyKey: 'erstattung-mail-' + buchung.id });
  }
  return { erstattungId: r.id, betriebsart: art };
}

/**
 * Zahlungen der letzten Zeit beim Zahlungsanbieter (für den Abgleich).
 * Stripe: Checkout-Sitzungen + Erstattungen. Attrappe (lokal): aus
 * website/.netlify/attrappe-zahlungen.json, falls vorhanden (Prüfläufe können dort
 * Abweichungen einbauen), sonst aus den eigenen Buchungen abgeleitet.
 * @returns {Promise<{sessionId:string, paymentIntent:string|null, betragCent:number, waehrung:string, bezahlt:boolean, erstattetCent:number, email:string, nummer:string, erstellt:string}[]>}
 */
async function zahlungenAbrufen({ seit }) {
  const art = betriebsart();
  if (art === 'attrappe') {
    const fs = require('fs');
    const path = require('path');
    const datei = path.resolve(process.cwd(), '.netlify', 'attrappe-zahlungen.json');
    if (fs.existsSync(datei)) {
      return JSON.parse(fs.readFileSync(datei, 'utf8'));
    }
    const { readState } = require('./store');
    const state = await readState();
    return state.buchungen
      .filter((b) => b.stripeSessionId && (b.status === 'bezahlt' || b.status === 'pruefen' || b.status === 'erstattet') && new Date(b.erstelltAm) >= seit)
      .map((b) => ({ sessionId: b.stripeSessionId, paymentIntent: b.stripePaymentIntent || null, betragCent: b.betragCent, waehrung: WAEHRUNG, bezahlt: true, erstattetCent: b.status === 'erstattet' ? b.betragCent : 0, email: b.email, nummer: b.nummer, erstellt: b.erstelltAm }));
  }
  if (art !== 'stripe') throw new Error('Zahlung ist noch nicht eingerichtet (STRIPE_SECRET_KEY fehlt).');
  const stripe = client();
  const gte = Math.floor(seit.getTime() / 1000);
  const sitzungen = await stripe.checkout.sessions.list({ created: { gte }, limit: 100, expand: ['data.payment_intent'] }).autoPagingToArray({ limit: 1000 });
  const erstattungen = await stripe.refunds.list({ created: { gte }, limit: 100 }).autoPagingToArray({ limit: 1000 });
  const erstattetJePi = new Map();
  for (const r of erstattungen) {
    if (r.status === 'succeeded' || r.status === 'pending') {
      erstattetJePi.set(r.payment_intent, (erstattetJePi.get(r.payment_intent) || 0) + r.amount);
    }
  }
  return sitzungen.map((s) => {
    const pi = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent.id : s.payment_intent || null;
    return {
      sessionId: s.id,
      paymentIntent: pi,
      betragCent: s.amount_total || 0,
      waehrung: String(s.currency || '').toLowerCase(),
      bezahlt: s.payment_status === 'paid',
      erstattetCent: pi ? erstattetJePi.get(pi) || 0 : 0,
      email: (s.customer_details && s.customer_details.email) || s.customer_email || '',
      nummer: (s.metadata && s.metadata.nummer) || '',
      erstellt: new Date(s.created * 1000).toISOString(),
    };
  });
}

/**
 * Womit der Gast bezahlt hat (für die Verwaltung). Fragt bei Stripe die Zahlung ab und
 * liefert { typ, text }, z. B. { typ:'paypal', text:'PayPal' } oder
 * { typ:'card', text:'Karte Visa · Apple Pay' }. null, wenn (noch) nicht bestimmbar.
 */
const ZAHLART_TEXT = { card: 'Kredit-/Debitkarte', paypal: 'PayPal', klarna: 'Klarna', customer_balance: 'Banküberweisung', sepa_debit: 'Lastschrift', link: 'Link', sofort: 'Sofort', giropay: 'Giropay', eps: 'EPS', amazon_pay: 'Amazon Pay', revolut_pay: 'Revolut Pay' };
const MARKE_TEXT = { visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', maestro: 'Maestro', discover: 'Discover', jcb: 'JCB', unionpay: 'UnionPay', diners: 'Diners', cartes_bancaires: 'CB' };
const WALLET_TEXT = { apple_pay: 'Apple Pay', google_pay: 'Google Pay', link: 'Link', samsung_pay: 'Samsung Pay' };

function zahlartAusDetails(d) {
  if (!d || !d.type) return null;
  if (d.type === 'card' && d.card) {
    const marke = MARKE_TEXT[d.card.brand] || (d.card.brand ? d.card.brand : '');
    const wallet = d.card.wallet && WALLET_TEXT[d.card.wallet.type];
    // Anzeige nur die Kartenmarke (sein Wunsch 14.11.2026: „Visa würde reichen“), auch bei Apple Pay, Google Pay, Link.
    return { typ: wallet ? d.card.wallet.type : 'card', text: marke || wallet || 'Kredit-/Debitkarte', wallet: wallet || '' };
  }
  return { typ: d.type, text: ZAHLART_TEXT[d.type] || d.type };
}

async function zahlartErmitteln(buchung) {
  if (buchung.ueberweisung && buchung.status === 'wartet-ueberweisung') return { typ: 'customer_balance', text: 'Banküberweisung' };
  const art = betriebsart();
  if (art === 'attrappe') return buchung.ueberweisung ? { typ: 'customer_balance', text: 'Banküberweisung' } : { typ: 'card', text: 'Karte (Probe)' };
  if (art !== 'stripe' || !buchung.stripePaymentIntent) return null;
  const pi = await client().paymentIntents.retrieve(buchung.stripePaymentIntent, { expand: ['latest_charge'] });
  const ch = pi && pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  if (ch && ch.payment_method_details) return zahlartAusDetails(ch.payment_method_details);
  if (buchung.ueberweisung) return { typ: 'customer_balance', text: 'Banküberweisung' };
  return null;
}

module.exports = {
  zahlartErmitteln,
  zahlartAusDetails,
  betriebsart,
  attrappeAktiv,
  basisUrl,
  datumLesbar,
  checkoutAnlegen,
  zahlungsarten,
  ueberweisungDetails,
  zahlungAbbrechen,
  guthabenVerbuchen,
  zahlungsStand,
  testUeberweisungEingang,
  webhookEreignisLesen,
  attrappeEreignis,
  erstatten,
  zahlungenAbrufen,
  WAEHRUNG,
};
