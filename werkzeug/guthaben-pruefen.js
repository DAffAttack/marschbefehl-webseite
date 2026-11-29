// Prüflauf: Meldung bei Überweisungsgeld ohne Zuordnung (cash_balance.funds_available).
//
//   node werkzeug/guthaben-pruefen.js [URL]      (Standard http://localhost:8896, nur lokal mit Attrappe)
//
// Teil 1 (ohne Server): Die Logik im Webhook wird mit einem nachgebauten Speicher geprüft –
//   bekannter Stripe-Kunde mit verfallener Buchung, unbekannter Kunde, leeres Guthaben,
//   Mailtext.
// Teil 2 (mit lokalem Server): Ein signiertes Ereignis geht durch den echten Webhook.
//   Erwartet: Antwort "guthaben", Protokolleintrag "guthaben-ohne-buchung", Mail an
//   MAIL_KOPIE_AN im Mail-Ausgang (falls gesetzt). Ein zweites Senden desselben Ereignisses
//   wird als "schon verarbeitet" erkannt.

const path = require('path');
const fs = require('fs');
const Module = require('module');

const BASIS = process.argv[2] || 'http://localhost:8896';
let fehler = 0;
function pruefe(name, ok, info) {
  console.log((ok ? 'OK   ' : 'FEHLER ') + name + (info ? '  – ' + info : ''));
  if (!ok) fehler++;
}

// --- Teil 1: Logik direkt ---------------------------------------------------------------
function webhookInnereien() {
  const datei = path.resolve(__dirname, '..', 'netlify', 'functions', 'stripe-webhook.js');
  const quelle = fs.readFileSync(datei, 'utf8') + '\nmodule.exports.__test = { guthabenVerarbeiten, guthabenMailText };\n';
  const m = new Module(datei, module);
  m.filename = datei;
  m.paths = Module._nodeModulePaths(path.dirname(datei));
  m._compile(quelle, datei);
  return m.exports.__test;
}

function teil1() {
  const { guthabenVerarbeiten, guthabenMailText } = webhookInnereien();
  const zukunft = new Date(Date.now() + 86400000).toISOString();
  const state = {
    termine: [{ id: 't1', maxPersonen: 20 }],
    buchungen: [
      { id: 'b1', nummer: 'ZSH-T-0010', terminId: 't1', name: 'Kirsten', email: 'k@example.org', personen: 2, betragCent: 10000, status: 'abgelaufen', stripeCustomerId: 'cus_K' },
      { id: 'b2', nummer: 'ZSH-T-0002', terminId: 't1', name: 'A', email: 'a@example.org', personen: 15, betragCent: 75000, status: 'bezahlt', stripeCustomerId: 'cus_A' },
      { id: 'b3', nummer: 'ZSH-T-0013', terminId: 't1', name: 'E', email: 'e@example.org', personen: 4, betragCent: 20000, status: 'wartet-ueberweisung', ueberweisungFrist: zukunft, stripeCustomerId: 'cus_E' },
    ],
    ereignisse: [],
  };
  const ev = (kunde, eur) => ({ id: 'evt_x', type: 'cash_balance.funds_available', livemode: true, data: { object: { object: 'cash_balance', customer: kunde, available: { eur } } } });

  const r = guthabenVerarbeiten(state, ev('cus_K', 10000));
  pruefe('bekannter Kunde → Hinweis guthaben', r.hinweis === 'guthaben', r.hinweis);
  pruefe('Buchung gefunden', r.liste.length === 1 && r.liste[0].nummer === 'ZSH-T-0010');
  pruefe('freie Plätze richtig (20 − 15 − 4 = 1)', r.liste[0].frei === 1, String(r.liste[0].frei));
  pruefe('Betrag 100,00 €', r.betragText === '100,00 €', r.betragText);
  const p = state.ereignisse[state.ereignisse.length - 1] || {};
  pruefe('Protokoll guthaben-ohne-buchung', p.art === 'guthaben-ohne-buchung' && p.nummer === 'ZSH-T-0010', p.text);
  pruefe('Buchung unverändert abgelaufen', state.buchungen[0].status === 'abgelaufen');
  const text = guthabenMailText(r);
  pruefe('Mailtext nennt Gast, Nummer, Link', /Kirsten/.test(text) && /ZSH-T-0010/.test(text) && /dashboard\.stripe\.com\/customers\/cus_K/.test(text));

  const r2 = guthabenVerarbeiten(state, ev('cus_unbekannt', 5000));
  pruefe('unbekannter Kunde wird trotzdem gemeldet', r2.hinweis === 'guthaben' && r2.liste.length === 0);
  pruefe('Mailtext: keine Buchung', /keine Buchung im System/.test(guthabenMailText(r2)));

  const vorher = state.ereignisse.length;
  const r3 = guthabenVerarbeiten(state, ev('cus_K', 0));
  pruefe('leeres Guthaben → keine Meldung', r3.hinweis === 'guthaben-leer' && state.ereignisse.length === vorher);
}

// --- Teil 2: durch den lokalen Webhook ------------------------------------------------------
async function teil2() {
  const Stripe = require(path.resolve(__dirname, '..', 'node_modules', 'stripe'));
  const stripe = new Stripe('sk_test_attrappe');
  const evId = 'evt_guthaben_' + Date.now();
  const kunde = 'cus_pruef_' + Date.now();
  const body = JSON.stringify({ id: evId, object: 'event', type: 'cash_balance.funds_available', livemode: false, data: { object: { object: 'cash_balance', customer: kunde, available: { eur: 4200 }, livemode: false } } });
  const senden = async () => {
    const sig = stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_attrappe_nur_lokal' });
    const res = await fetch(BASIS + '/.netlify/functions/stripe-webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body });
    return { status: res.status, j: await res.json().catch(() => ({})) };
  };
  const a = await senden();
  pruefe('Webhook antwortet 200 mit guthaben', a.status === 200 && a.j.hinweis === 'guthaben', a.status + ' ' + JSON.stringify(a.j));
  const b = await senden();
  pruefe('zweites Senden: schon verarbeitet', b.status === 200 && b.j.hinweis === 'schon verarbeitet', b.j.hinweis);

  const ordner = path.resolve(__dirname, '..', '.netlify', 'mail-ausgang');
  if (fs.existsSync(ordner)) {
    const treffer = fs.readdirSync(ordner).map((f) => path.join(ordner, f)).filter((f) => {
      try { return fs.readFileSync(f, 'utf8').includes(kunde); } catch (e) { return false; }
    });
    pruefe('Betreiber-Mail im Mail-Ausgang', treffer.length >= 1, treffer.length + ' Datei(en)' + (a.j.nach ? ', nach=' + JSON.stringify(a.j.nach) : ''));
  } else {
    console.log('HINWEIS kein Mail-Ausgang-Ordner (MAIL_KOPIE_AN lokal nicht gesetzt?) – nach=' + JSON.stringify(a.j.nach));
  }
}

(async () => {
  teil1();
  if (!process.argv.includes('--ohne-server')) await teil2();
  console.log(fehler ? '\n' + fehler + ' Fehler' : '\nAlles bestanden');
  process.exitCode = fehler ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
