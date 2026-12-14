// Passwortgeschützte Function für den Verwaltungsbereich der Führungen-Seite.
// Ein einzelner Endpunkt, geroutet über body.action — bewusst kein REST-Zoo aus vielen
// Einzeldateien, da es sich um ein einfaches internes Admin-Werkzeug handelt.
//
// Auth-Modell: Das Admin-Passwort liegt NUR als Netlify-Umgebungsvariable
// (FUEHRUNGEN_ADMIN_PASSWORD) auf dem Server, nie im Code/Repo. Das Frontend schickt
// das Passwort bei JEDER Admin-Aktion im Request-Body mit (der Verwaltungsbereich hält
// es nur clientseitig in sessionStorage, nicht in einem Cookie/Token) — jede einzelne
// Function-Ausführung prüft es serverseitig per zeitkonstantem Vergleich neu nach.
// Für ein zahlungsfreies Phase-1-Admin-Tool mit geringem Risiko ist das angemessen;
// für Phase 2 (mit PayPal) sollte das nochmal überdacht werden (z.B. echtes Session-Token).
//
// Datenmodell (seit dem Führungen/Termine-Umbau, 2026-08-16): zwei Ebenen.
// - "Führung" = Tour-Angebot (Titel, Kurz-/Langbeschreibung, Preis pro Person, zwei
//   getrennte Bilder für Übersicht/Detail). Preis liegt HIER, nicht mehr am Termin.
// - "Termin" gehört immer zu genau einer Führung (fuehrungId), hat nur noch
//   Datum/Uhrzeit/max. Personen — kein eigenes Preisfeld mehr.

const crypto = require('crypto');
const { withState, readState, belegtePersonen, buchbarePlaetze, terminDatumZeit, findFuehrung, neueId, getBilderStore, blobsVerbinden, protokoll, speicherIstLive } = require('./_lib/store');
const { testUeberweisungEingang, zahlartErmitteln, guthabenVerbuchen } = require('./_lib/zahlung');
const {
  json,
  errorResponse,
  parseBody,
  isNichtLeererText,
  istGanzzahlInBereich,
  istGueltigeId,
  DATUM_RE,
  UHRZEIT_RE,
} = require('./_lib/http');
const { nachZahlung } = require('./_lib/nachzahlung');
const { buchungStornieren, terminAbsagen, aktiv: buchungAktiv } = require('./_lib/storno');
const { abgleichDurchfuehren } = require('./_lib/abgleich');
const { hefteVon } = require('./_lib/heft');
const { lagerErgaenzen, bestandBerechnen, bewegungAusBody } = require('./_lib/heftlager');

const KURZBESCHREIBUNG_MAX = 100;
const LANGBESCHREIBUNG_MAX = 5000;
const TITEL_MAX = 150;
const ORT_MAX = 200;

// Anmeldung seit E4 über _lib/sitzung.js: einmal Passwort -> Sitzungs-Cookie (12 h).
const { passwortStimmt, angemeldet, tokenErzeugen, cookieSetzen, cookieLoeschen, loginGesperrt, loginFehlversuch, loginErfolg, SPERRE_MINUTEN } = require('./_lib/sitzung');

// Heftpreis aus der Anfrage: undefined = Feld fehlt, 0 = kein Heft, false = ungültig.
function heftPreisAusBody(body) {
  if (body.heftPreis === undefined) return undefined;
  if (body.heftPreis === null || body.heftPreis === '') return 0;
  const v = Number(body.heftPreis);
  return Number.isFinite(v) && v >= 0 && v <= 1000 ? v : false;
}

function gueltigerPreis(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100000;
}

// Vorab-Buchung: gut abtippbarer Code ohne verwechselbare Zeichen (0/O, 1/I).
function neuerVorabCode() {
  const zeichen = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(8);
  const c = Array.from(b, (x) => zeichen[x % zeichen.length]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

// Setzt oder entfernt die Vorab-Phase. Liefert einen Fehlertext oder null.
function vorabSetzen(termin, wert) {
  if (wert === '' || wert === null || wert === undefined) {
    delete termin.fuerAlleAb;
    delete termin.vorabCode;
    return null;
  }
  const ab = typeof wert === 'string' ? new Date(wert) : new Date(NaN);
  if (Number.isNaN(ab.getTime())) return 'Ungültiger Zeitpunkt für „Für alle buchbar ab“.';
  if (ab.getTime() >= terminDatumZeit(termin).getTime()) return '„Für alle buchbar ab“ muss vor dem Termin liegen.';
  termin.fuerAlleAb = ab.toISOString();
  if (!termin.vorabCode) termin.vorabCode = neuerVorabCode();
  return null;
}

function terminAdminFeld(t, state) {
  const belegt = belegtePersonen(state, t.id);
  return {
    id: t.id,
    fuehrungId: t.fuehrungId,
    datumIso: t.datumIso,
    uhrzeit: t.uhrzeit,
    maxPersonen: t.maxPersonen,
    // Für Gäste buchbar (freigeschaltet), höchstens maxPersonen. Ohne Angabe = alle.
    freigeschaltet: buchbarePlaetze(t),
    belegtePersonen: belegt,
    // Hefte, die für diesen Termin gedruckt werden müssen (bezahlt, in Prüfung, Überweisung offen).
    hefteBestellt: state.buchungen
      .filter((b) => b.terminId === t.id && ['bezahlt', 'pruefen', 'wartet-ueberweisung'].includes(b.status || 'bezahlt'))
      .reduce((sum, b) => sum + hefteVon(b), 0),
    freiePlaetze: Math.max(0, buchbarePlaetze(t) - belegt),
    istVergangenheit: terminDatumZeit(t).getTime() < Date.now(),
    status: t.status || 'offen',
    absageGrund: t.absageGrund || '',
    abgesagtAm: t.abgesagtAm || null,
    fuerAlleAb: t.fuerAlleAb || null,
    vorabCode: t.vorabCode || null,
  };
}

async function bildLoeschenBestEffort(imageId) {
  if (!imageId) return;
  try {
    await getBilderStore().delete(imageId);
  } catch (err) {
    // Verwaistes Bild im Blob-Store ist kein kritischer Fehler (kostet nur etwas
    // Speicherplatz) — lieber die eigentliche Aktion nicht daran scheitern lassen.
    console.error('Bild konnte nicht gelöscht werden (nicht kritisch):', imageId, err);
  }
}

// Zahlart (PayPal, Karte, Apple Pay …) für die Verwaltung: Buchungen mit Zahlung, aber
// noch ohne gespeicherte Zahlart, werden beim Laden der Liste bei Stripe nachgefragt
// (höchstens 15 je Aufruf, parallel; Fehler sind still, es wird beim nächsten Mal erneut
// versucht). Einmal ermittelt, steht sie fest in der Buchung (Feld "zahlart").
// Ältere Einträge ("Link (Visa)", "Karte Mastercard") auf die Kartenmarke kürzen.
function zahlartKurz(text) {
  const t = String(text || '');
  const klammer = /\(([^)]+)\)$/.exec(t);
  if (klammer) return klammer[1];
  return t.replace(/^Karte (.+)$/, '$1');
}

// Guthaben verbuchen nur bei verfallenen Überweisungs-Buchungen, die nie bezahlt wurden.
function guthabenVerbuchbar(b) {
  const s = b.status || 'bezahlt';
  return (s === 'abgelaufen' || (s === 'storniert' && !b.erstattungId)) && !b.bezahltAm && !!(b.stripeCustomerId || b.ueberweisung);
}

async function zahlartenNachtragen() {
  try {
    const state = await readState();
    const offen = state.buchungen
      .filter((b) => !b.zahlart && (b.stripePaymentIntent || b.ueberweisung) && (b.bezahltAm || b.status === 'wartet-ueberweisung' || b.status === 'pruefen'))
      .slice(0, 15);
    if (!offen.length) return;
    const ergebnisse = await Promise.all(offen.map((b) => zahlartErmitteln(b).then((z) => ({ id: b.id, z, ueberweisung: b.status === 'wartet-ueberweisung' })).catch((err) => { console.error('zahlart ' + b.nummer + ':', err.message); return null; })));
    const treffer = ergebnisse.filter((e) => e && e.z);
    if (!treffer.length) return;
    await withState((st) => {
      let n = 0;
      for (const e of treffer) {
        const b = st.buchungen.find((x) => x.id === e.id);
        // Bei offener Überweisung nur vorläufig anzeigen, nicht festschreiben (die Zahlung kommt später).
        if (b && !b.zahlart && !e.ueberweisung) { b.zahlart = e.z; n++; }
      }
      return n ? { ok: true } : { ok: false, status: 200, error: 'unverändert' };
    });
  } catch (err) {
    console.error('zahlartenNachtragen:', err.message);
  }
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  if (event.httpMethod !== 'POST') {
    return errorResponse(405, 'Nur POST erlaubt.');
  }

  const body = parseBody(event);
  if (body === null) {
    return errorResponse(400, 'Ungültige Anfrage.');
  }

  const action = body.action;

  // Anmelden: Passwort prüfen, Sitzungs-Cookie setzen. Bremse: 5 Fehlversuche -> 15 Min. Sperre.
  if (action === 'login') {
    if (loginGesperrt(event)) {
      return errorResponse(429, 'Zu viele Fehlversuche. Bitte in ' + SPERRE_MINUTEN + ' Minuten erneut versuchen.');
    }
    const p = passwortStimmt(body.password);
    if (!p.konfiguriert) {
      return errorResponse(500, 'Der Verwaltungsbereich ist noch nicht eingerichtet: Die Umgebungsvariable FUEHRUNGEN_ADMIN_PASSWORD fehlt im Netlify-Projekt.');
    }
    if (!p.stimmt) {
      loginFehlversuch(event);
      return errorResponse(401, 'Falsches Passwort.');
    }
    loginErfolg(event);
    return json(200, { ok: true }, { 'Set-Cookie': cookieSetzen(tokenErzeugen(), event) });
  }
  if (action === 'logout') {
    return json(200, { ok: true }, { 'Set-Cookie': cookieLoeschen(event) });
  }

  const anmeldung = angemeldet(event, body);
  if (!anmeldung.konfiguriert) {
    return errorResponse(500, 'Der Verwaltungsbereich ist noch nicht eingerichtet: Die Umgebungsvariable FUEHRUNGEN_ADMIN_PASSWORD fehlt im Netlify-Projekt.');
  }
  if (!anmeldung.ok) {
    return errorResponse(401, 'Nicht angemeldet.');
  }
  if (action === 'sitzung') {
    return json(200, { ok: true, weg: anmeldung.weg });
  }
  if (action === 'abgleich') {
      const state = await readState();
      return json(200, { ok: true, abgleich: state.abgleich || null });
    }
    if (action === 'abgleich-jetzt') {
      const r = await abgleichDurchfuehren();
      if (!r.ok) return errorResponse(400, r.error);
      return json(200, { ok: true, abgleich: r });
    }
  if (action === 'export') {
    // Sicherung: kompletter Stand (Führungen, Termine, Buchungen, Protokoll, Abgleich) als JSON.
    const state = await readState();
    return json(200, { ok: true, exportiertAm: new Date().toISOString(), stand: state });
  }
  if (action === 'protokoll') {
    const state = await readState();
    const eintraege = state.ereignisse.slice(-300).reverse();
    return json(200, { ok: true, eintraege });
  }

  try {

    if (action === 'list') {
      await zahlartenNachtragen();
      const state = await readState();
      const fuehrungen = state.fuehrungen
        .slice()
        .sort((a, b) => new Date(a.erstelltAm) - new Date(b.erstelltAm))
        .map((f) => {
          const termineDieserFuehrung = state.termine.filter((t) => t.fuehrungId === f.id);
          const zukuenftig = termineDieserFuehrung.filter((t) => terminDatumZeit(t).getTime() >= Date.now());
          const vergangen = termineDieserFuehrung.filter((t) => terminDatumZeit(t).getTime() < Date.now());
          const buchungenAnzahl = vergangen.reduce(
            (sum, t) => sum + state.buchungen.filter((b) => b.terminId === t.id).length,
            0
          );
          return {
            id: f.id,
            titel: f.titel,
            kurzbeschreibung: f.kurzbeschreibung,
            langbeschreibung: f.langbeschreibung,
            ort: f.ort || '',
            treffpunkt: f.treffpunkt || '',
            preisProPerson: f.preisProPerson,
            heftPreis: Number(f.heftPreis) > 0 ? Number(f.heftPreis) : 0,
            bildUebersichtId: f.bildUebersichtId || null,
            bildDetailId: f.bildDetailId || null,
            bildBeschreibungId: f.bildBeschreibungId || null,
            terminAnzahlZukuenftig: zukuenftig.length,
            terminAnzahlVergangen: vergangen.length,
            buchungenAnzahlVergangen: buchungenAnzahl,
          };
        });

      const termine = state.termine
        .map((t) => terminAdminFeld(t, state))
        .sort((a, b) => new Date(`${a.datumIso}T${a.uhrzeit}`) - new Date(`${b.datumIso}T${b.uhrzeit}`));
      // Ausgeblendete Buchungen (14.12.2026): bleiben gespeichert (Protokoll, Abgleich), nur nicht in der Liste.
      const buchungen = state.buchungen
        .filter((b) => !b.ausgeblendetAm)
        .slice()
        .sort((a, b) => new Date(b.erstelltAm) - new Date(a.erstelltAm))
        .map((b) => ({
          id: b.id,
          nummer: b.nummer || null,
          terminId: b.terminId,
          name: b.name,
          email: b.email,
          telefon: b.telefon || '',
          anschrift: b.anschrift || null,
          personen: b.personen,
          hefte: hefteVon(b),
          fahrzeug: b.fahrzeug || '',
          vorab: b.vorab === true,
          status: b.status || 'bezahlt',
          betragCent: typeof b.betragCent === 'number' ? b.betragCent : null,
          reserviertBis: b.reserviertBis || null,
          bezahltAm: b.bezahltAm || null,
          erstelltAm: b.erstelltAm,
          rechnungsnummer: b.rechnungsnummer || null,
          zahlart: b.zahlart ? zahlartKurz(b.zahlart.text) : (b.ueberweisung ? 'Banküberweisung' : null),
          mailBestaetigungAm: b.mailBestaetigungAm || null,
          erinnertAm: b.erinnertAm || null,
          stripeSessionId: b.stripeSessionId || null,
          erstattungId: b.erstattungId || null,
          erstattetAm: b.erstattetAm || null,
          storniertAm: b.storniertAm || null,
          stornoGrund: b.stornoGrund || '',
          // Überweisung (E7)
          ueberweisungFrist: b.ueberweisungFrist || null,
          ueberweisungGewaehltAm: b.ueberweisungGewaehltAm || null,
          ueberweisungErinnertAm: b.ueberweisungErinnertAm || null,
          ueberweisung: b.ueberweisung ? { referenz: b.ueberweisung.referenz || '', iban: b.ueberweisung.iban || '', hostedUrl: b.ueberweisung.hostedUrl || '' } : null,
          // Guthaben verbuchen (14.12.2026): Knopf an verfallenen Überweisungs-Buchungen.
          guthabenMoeglich: guthabenVerbuchbar(b),
          guthabenGemeldet: guthabenVerbuchbar(b) && state.ereignisse.some((e) => e.art === 'guthaben-ohne-buchung' && e.buchungId === b.id),
          guthabenVerbuchtAm: b.guthabenZahlung ? b.guthabenZahlung.am : null,
          zahlungOffen: b.zahlungOffen === true && b.status === 'abgelaufen',
          ausblendbar: b.status === 'abgelaufen' && !b.bezahltAm && b.zahlungOffen !== true,
        }));
      return json(200, { ok: true, fuehrungen, termine, buchungen, speicher: speicherIstLive() ? 'echt' : 'test' });
    }

    // ---------------- Führungen ----------------

    if (action === 'create-fuehrung') {
      const titel = typeof body.titel === 'string' ? body.titel.trim() : '';
      const kurzbeschreibung = typeof body.kurzbeschreibung === 'string' ? body.kurzbeschreibung.trim() : '';
      const langbeschreibung = typeof body.langbeschreibung === 'string' ? body.langbeschreibung.trim() : '';
      const ort = typeof body.ort === 'string' ? body.ort.trim() : '';
      const treffpunkt = typeof body.treffpunkt === 'string' ? body.treffpunkt.trim() : '';
      const preisProPerson = Number(body.preisProPerson);
      const bildUebersichtId = typeof body.bildUebersichtId === 'string' ? body.bildUebersichtId.trim() : '';
      const bildDetailId = typeof body.bildDetailId === 'string' ? body.bildDetailId.trim() : '';
      const bildBeschreibungId = typeof body.bildBeschreibungId === 'string' ? body.bildBeschreibungId.trim() : '';

      if (!isNichtLeererText(titel, TITEL_MAX)) return errorResponse(400, `Bitte einen Titel angeben (max. ${TITEL_MAX} Zeichen).`);
      if (!isNichtLeererText(kurzbeschreibung, KURZBESCHREIBUNG_MAX)) {
        return errorResponse(400, `Kurzbeschreibung fehlt oder ist zu lang (max. ${KURZBESCHREIBUNG_MAX} Zeichen).`);
      }
      if (!isNichtLeererText(langbeschreibung, LANGBESCHREIBUNG_MAX)) {
        return errorResponse(400, `Langbeschreibung fehlt oder ist zu lang (max. ${LANGBESCHREIBUNG_MAX} Zeichen).`);
      }
      if (!isNichtLeererText(ort, ORT_MAX)) return errorResponse(400, `Bitte einen Ort angeben (max. ${ORT_MAX} Zeichen).`);
      if (treffpunkt.length > ORT_MAX) return errorResponse(400, `Der genaue Treffpunkt ist zu lang (max. ${ORT_MAX} Zeichen).`);
      if (!gueltigerPreis(preisProPerson)) return errorResponse(400, 'Ungültiger Preis pro Person.');
      const heftPreisNeu = heftPreisAusBody(body);
      if (heftPreisNeu === false) return errorResponse(400, 'Ungültiger Heftpreis.');
      if (!istGueltigeId(bildUebersichtId)) return errorResponse(400, 'Bitte ein Übersichtsbild hochladen.');
      if (!istGueltigeId(bildDetailId)) return errorResponse(400, 'Bitte ein Detailbild hochladen.');
      if (bildBeschreibungId && !istGueltigeId(bildBeschreibungId)) return errorResponse(400, 'Ungültiges Bild für die Beschreibung.');

      const result = await withState((state) => {
        const fuehrung = {
          id: neueId(),
          titel,
          kurzbeschreibung,
          langbeschreibung,
          ort,
          treffpunkt,
          preisProPerson,
          heftPreis: heftPreisNeu || 0,
          bildUebersichtId,
          bildDetailId,
          bildBeschreibungId: bildBeschreibungId || null,
          erstelltAm: new Date().toISOString(),
        };
        state.fuehrungen.push(fuehrung);
        return { ok: true, fuehrung };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    if (action === 'edit-fuehrung') {
      const fuehrungId = typeof body.fuehrungId === 'string' ? body.fuehrungId.trim() : '';
      const titel = typeof body.titel === 'string' ? body.titel.trim() : '';
      const kurzbeschreibung = typeof body.kurzbeschreibung === 'string' ? body.kurzbeschreibung.trim() : '';
      const langbeschreibung = typeof body.langbeschreibung === 'string' ? body.langbeschreibung.trim() : '';
      const ort = typeof body.ort === 'string' ? body.ort.trim() : '';
      // Ohne Angabe bleibt der bisherige Treffpunkt; ein leerer Text löscht ihn.
      const treffpunkt = typeof body.treffpunkt === 'string' ? body.treffpunkt.trim() : null;
      const preisProPerson = Number(body.preisProPerson);
      // Bild-IDs sind beim Bearbeiten OPTIONAL — nur mitschicken, wenn der Admin ein
      // neues Bild hochgeladen hat. Ohne Angabe bleibt das bisherige Bild bestehen.
      const neuesBildUebersichtId = typeof body.bildUebersichtId === 'string' && body.bildUebersichtId.trim()
        ? body.bildUebersichtId.trim()
        : null;
      const neuesBildDetailId = typeof body.bildDetailId === 'string' && body.bildDetailId.trim()
        ? body.bildDetailId.trim()
        : null;
      const neuesBildBeschreibungId = typeof body.bildBeschreibungId === 'string' && body.bildBeschreibungId.trim()
        ? body.bildBeschreibungId.trim()
        : null;
      const bildBeschreibungEntfernen = body.bildBeschreibungEntfernen === true;

      if (!fuehrungId) return errorResponse(400, 'Keine Führung angegeben.');
      if (!isNichtLeererText(titel, TITEL_MAX)) return errorResponse(400, `Bitte einen Titel angeben (max. ${TITEL_MAX} Zeichen).`);
      if (!isNichtLeererText(kurzbeschreibung, KURZBESCHREIBUNG_MAX)) {
        return errorResponse(400, `Kurzbeschreibung fehlt oder ist zu lang (max. ${KURZBESCHREIBUNG_MAX} Zeichen).`);
      }
      if (!isNichtLeererText(langbeschreibung, LANGBESCHREIBUNG_MAX)) {
        return errorResponse(400, `Langbeschreibung fehlt oder ist zu lang (max. ${LANGBESCHREIBUNG_MAX} Zeichen).`);
      }
      if (!isNichtLeererText(ort, ORT_MAX)) return errorResponse(400, `Bitte einen Ort angeben (max. ${ORT_MAX} Zeichen).`);
      if (treffpunkt !== null && treffpunkt.length > ORT_MAX) return errorResponse(400, `Der genaue Treffpunkt ist zu lang (max. ${ORT_MAX} Zeichen).`);
      if (!gueltigerPreis(preisProPerson)) return errorResponse(400, 'Ungültiger Preis pro Person.');
      const heftPreisEdit = heftPreisAusBody(body);
      if (heftPreisEdit === false) return errorResponse(400, 'Ungültiger Heftpreis.');
      if (neuesBildUebersichtId && !istGueltigeId(neuesBildUebersichtId)) return errorResponse(400, 'Ungültiges Übersichtsbild.');
      if (neuesBildDetailId && !istGueltigeId(neuesBildDetailId)) return errorResponse(400, 'Ungültiges Detailbild.');
      if (neuesBildBeschreibungId && !istGueltigeId(neuesBildBeschreibungId)) return errorResponse(400, 'Ungültiges Bild für die Beschreibung.');

      let altesBildUebersichtId = null;
      let altesBildDetailId = null;
      let altesBildBeschreibungId = null;

      const result = await withState((state) => {
        const fuehrung = state.fuehrungen.find((f) => f.id === fuehrungId);
        if (!fuehrung) return { ok: false, status: 404, error: 'Führung nicht gefunden.' };

        fuehrung.titel = titel;
        fuehrung.kurzbeschreibung = kurzbeschreibung;
        fuehrung.langbeschreibung = langbeschreibung;
        fuehrung.ort = ort;
        if (treffpunkt !== null) fuehrung.treffpunkt = treffpunkt;
        fuehrung.preisProPerson = preisProPerson;
        // Fehlt das Feld (ältere Werkzeuge), bleibt der Heftpreis unverändert.
        if (heftPreisEdit !== undefined) fuehrung.heftPreis = heftPreisEdit;

        if (neuesBildUebersichtId && neuesBildUebersichtId !== fuehrung.bildUebersichtId) {
          altesBildUebersichtId = fuehrung.bildUebersichtId || null;
          fuehrung.bildUebersichtId = neuesBildUebersichtId;
        }
        if (neuesBildDetailId && neuesBildDetailId !== fuehrung.bildDetailId) {
          altesBildDetailId = fuehrung.bildDetailId || null;
          fuehrung.bildDetailId = neuesBildDetailId;
        }
        // Ein neu gewähltes Bild hat Vorrang vor dem Häkchen „entfernen“.
        if (neuesBildBeschreibungId && neuesBildBeschreibungId !== fuehrung.bildBeschreibungId) {
          altesBildBeschreibungId = fuehrung.bildBeschreibungId || null;
          fuehrung.bildBeschreibungId = neuesBildBeschreibungId;
        } else if (!neuesBildBeschreibungId && bildBeschreibungEntfernen) {
          altesBildBeschreibungId = fuehrung.bildBeschreibungId || null;
          fuehrung.bildBeschreibungId = null;
        }

        return { ok: true, fuehrung };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);

      // Erst NACH erfolgreichem Schreiben die alten, jetzt verwaisten Bilder löschen —
      // best-effort, darf die eigentliche Bearbeitung nicht mehr zum Scheitern bringen.
      await bildLoeschenBestEffort(altesBildUebersichtId);
      await bildLoeschenBestEffort(altesBildDetailId);
      await bildLoeschenBestEffort(altesBildBeschreibungId);

      return json(200, result);
    }

    if (action === 'delete-fuehrung') {
      const fuehrungId = typeof body.fuehrungId === 'string' ? body.fuehrungId.trim() : '';
      if (!fuehrungId) return errorResponse(400, 'Keine Führung angegeben.');

      let bilderZumLoeschen = [];

      const result = await withState((state) => {
        const fuehrung = state.fuehrungen.find((f) => f.id === fuehrungId);
        if (!fuehrung) return { ok: false, status: 404, error: 'Führung nicht gefunden.' };

        const termineDieserFuehrung = state.termine.filter((t) => t.fuehrungId === fuehrungId);
        const zukuenftig = termineDieserFuehrung.filter((t) => terminDatumZeit(t).getTime() >= Date.now());
        if (zukuenftig.length > 0) {
          return {
            ok: false,
            status: 400,
            error: `Diese Führung hat noch ${zukuenftig.length} zukünftige${zukuenftig.length === 1 ? 'n' : ''} Termin${zukuenftig.length === 1 ? '' : 'e'} — bitte diese zuerst löschen, bevor die Führung gelöscht wird.`,
          };
        }

        // Nur noch vergangene (oder gar keine) Termine übrig — diese werden inklusive
        // ihrer Buchungen mitgelöscht (kaskadierend), das Frontend weist den Admin vorher
        // klar darauf hin, wie viele Termine/Buchungen das betrifft.
        const terminIdsDieserFuehrung = termineDieserFuehrung.map((t) => t.id);
        state.termine = state.termine.filter((t) => t.fuehrungId !== fuehrungId);
        state.buchungen = state.buchungen.filter((b) => !terminIdsDieserFuehrung.includes(b.terminId));
        state.fuehrungen = state.fuehrungen.filter((f) => f.id !== fuehrungId);

        bilderZumLoeschen = [fuehrung.bildUebersichtId, fuehrung.bildDetailId, fuehrung.bildBeschreibungId].filter(Boolean);

        return { ok: true };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);

      for (const bildId of bilderZumLoeschen) {
        await bildLoeschenBestEffort(bildId);
      }

      return json(200, result);
    }

    // ---------------- Termine ----------------

    if (action === 'create-termin') {
      const fuehrungId = typeof body.fuehrungId === 'string' ? body.fuehrungId.trim() : '';
      const datumIso = typeof body.datumIso === 'string' ? body.datumIso.trim() : '';
      const uhrzeit = typeof body.uhrzeit === 'string' ? body.uhrzeit.trim() : '';
      const maxPersonen = Number(body.maxPersonen);

      if (!fuehrungId) return errorResponse(400, 'Keine Führung angegeben.');
      if (!DATUM_RE.test(datumIso)) return errorResponse(400, 'Ungültiges Datum.');
      if (!UHRZEIT_RE.test(uhrzeit)) return errorResponse(400, 'Ungültige Uhrzeit.');
      if (!istGanzzahlInBereich(maxPersonen, 1, 500)) {
        return errorResponse(400, 'Maximale Personenzahl muss eine ganze Zahl zwischen 1 und 500 sein.');
      }
      if (Number.isNaN(new Date(`${datumIso}T${uhrzeit}:00`).getTime())) {
        return errorResponse(400, 'Datum/Uhrzeit konnte nicht interpretiert werden.');
      }

      const result = await withState((state) => {
        const fuehrung = state.fuehrungen.find((f) => f.id === fuehrungId);
        if (!fuehrung) return { ok: false, status: 404, error: 'Führung nicht gefunden.' };

        const termin = {
          id: neueId(),
          fuehrungId,
          datumIso,
          uhrzeit,
          maxPersonen,
          erstelltAm: new Date().toISOString(),
        };
        const vorabFehler = vorabSetzen(termin, body.fuerAlleAb);
        if (vorabFehler) return { ok: false, status: 400, error: vorabFehler };
        state.termine.push(termin);
        return { ok: true, termin };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    // Plätze freischalten (04.12.2026): Wie viele der maxPersonen Gäste buchen können.
    // Nie unter die schon belegten Plätze, nie über maxPersonen.
    if (action === 'freischalten') {
      const terminId = typeof body.terminId === 'string' ? body.terminId.trim() : '';
      const anzahl = Number(body.freigeschaltet);
      if (!terminId) return errorResponse(400, 'Kein Termin angegeben.');
      if (!Number.isInteger(anzahl) || anzahl < 0) return errorResponse(400, 'Bitte eine ganze Zahl ab 0 angeben.');
      const result = await withState((state) => {
        const termin = state.termine.find((t) => t.id === terminId);
        if (!termin) return { ok: false, status: 404, error: 'Termin nicht gefunden.' };
        if (terminDatumZeit(termin).getTime() < Date.now()) {
          return { ok: false, status: 400, error: 'Vergangene Termine können nicht mehr bearbeitet werden.' };
        }
        const belegt = belegtePersonen(state, terminId);
        if (anzahl > termin.maxPersonen) {
          return { ok: false, status: 400, error: `Höchstens ${termin.maxPersonen} Plätze (Höchstzahl des Termins). Mehr geht über „Bearbeiten“ → Max. Personen.` };
        }
        if (anzahl < belegt) {
          return { ok: false, status: 400, error: `Es sind schon ${belegt} Plätze belegt. Weniger lassen sich nicht freischalten.` };
        }
        const vorher = buchbarePlaetze(termin);
        termin.freigeschaltet = anzahl;
        protokoll(state, { art: 'plaetze-freigeschaltet', terminId, text: vorher + ' → ' + anzahl + ' von ' + termin.maxPersonen });
        return { ok: true, termin: terminAdminFeld(termin, state) };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    if (action === 'edit-termin') {
      const terminId = typeof body.terminId === 'string' ? body.terminId.trim() : '';
      const maxPersonen = Number(body.maxPersonen);

      if (!terminId) return errorResponse(400, 'Kein Termin angegeben.');
      if (!istGanzzahlInBereich(maxPersonen, 1, 500)) {
        return errorResponse(400, 'Maximale Personenzahl muss eine ganze Zahl zwischen 1 und 500 sein.');
      }

      const result = await withState((state) => {
        const termin = state.termine.find((t) => t.id === terminId);
        if (!termin) return { ok: false, status: 404, error: 'Termin nicht gefunden.' };
        if (terminDatumZeit(termin).getTime() < Date.now()) {
          return { ok: false, status: 400, error: 'Vergangene Termine können nicht mehr bearbeitet werden.' };
        }
        const belegt = belegtePersonen(state, terminId);
        if (maxPersonen < belegt) {
          return {
            ok: false,
            status: 400,
            error: `Es sind bereits ${belegt} Plätze gebucht — die maximale Personenzahl kann nicht darunter gesetzt werden.`,
          };
        }
        if ('fuerAlleAb' in body) {
          const vorabFehler = vorabSetzen(termin, body.fuerAlleAb);
          if (vorabFehler) return { ok: false, status: 400, error: vorabFehler };
        }
        // Wer die Höchstzahl senkt, senkt die freigeschalteten Plätze mit.
        if (Number.isInteger(termin.freigeschaltet) && termin.freigeschaltet > maxPersonen) termin.freigeschaltet = maxPersonen;
        termin.maxPersonen = maxPersonen;
        return { ok: true, termin };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    if (action === 'cancel-termin') {
      const terminId = typeof body.terminId === 'string' ? body.terminId.trim() : '';
      if (!terminId) return errorResponse(400, 'Kein Termin angegeben.');
      const result = await terminAbsagen(terminId, { grund: typeof body.grund === 'string' ? body.grund.trim().slice(0, 300) : '' });
      if (!result.ok) return json(result.status === 207 ? 207 : result.status || 400, result);
      return json(200, result);
    }

    if (action === 'delete-termin') {
      const terminId = typeof body.terminId === 'string' ? body.terminId.trim() : '';
      if (!terminId) return errorResponse(400, 'Kein Termin angegeben.');

      const result = await withState((state) => {
        const idx = state.termine.findIndex((t) => t.id === terminId);
        if (idx === -1) return { ok: false, status: 404, error: 'Termin nicht gefunden.' };
        // Seit E5: Löschen nur, wenn keine Buchung mehr aktiv ist (Geld könnte im Spiel sein).
        // Sonst zuerst "Termin absagen" (storniert + erstattet alle Buchungen).
        if (state.buchungen.some((b) => b.terminId === terminId && buchungAktiv(b))) {
          return { ok: false, status: 400, error: 'Dieser Termin hat noch aktive Buchungen. Bitte zuerst den Termin absagen (Erstattung an alle), danach kann er gelöscht werden.' };
        }
        state.termine.splice(idx, 1);
        // Buchungen bleiben als Datensätze erhalten (Rechnungen, Protokoll).
        return { ok: true };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    // ---------------- Buchungen ----------------

    if (action === 'test-ueberweisung-eingang') {
      // Nur Stripe-Testmodus (E7-Probelauf): Geldeingang einer Banküberweisung simulieren.
      const buchungId = typeof body.buchungId === 'string' ? body.buchungId.trim() : '';
      if (!buchungId) return errorResponse(400, 'Keine Buchung angegeben.');
      const state = await readState();
      const b = state.buchungen.find((x) => x.id === buchungId);
      if (!b) return errorResponse(404, 'Buchung nicht gefunden.');
      if (b.status !== 'wartet-ueberweisung') return errorResponse(400, 'Buchung wartet nicht auf eine Überweisung (' + b.status + ').');
      try {
        const r = await testUeberweisungEingang({ buchung: b });
        await withState((st) => { const x = st.buchungen.find((y) => y.id === buchungId); if (x) protokoll(st, { art: 'test-ueberweisung-eingang', buchungId: x.id, nummer: x.nummer, text: r.transaktion }); return { ok: true }; });
        return json(200, { ok: true, ...r });
      } catch (err) {
        return errorResponse(400, String(err && err.message));
      }
    }
    if (action === 'guthaben-verbuchen') {
      // 14.12.2026: Überweisung kam nach Fristablauf, Geld liegt als Guthaben beim Stripe-Kunden.
      // Ablauf: Platz prüfen → Stripe zieht den Betrag aus dem Guthaben (neue Zahlung) →
      // Buchung "bezahlt" → Rechnung + Bestätigungsmail wie nach jeder Zahlung.
      const buchungId = typeof body.buchungId === 'string' ? body.buchungId.trim() : '';
      if (!buchungId) return errorResponse(400, 'Keine Buchung angegeben.');
      const state = await readState();
      const b = state.buchungen.find((x) => x.id === buchungId);
      if (!b) return errorResponse(404, 'Buchung nicht gefunden.');
      if (!guthabenVerbuchbar(b)) return errorResponse(400, 'Nur bei verfallenen Buchungen mit Banküberweisung möglich (Status ' + (b.status || 'bezahlt') + ').');
      const termin = state.termine.find((t) => t.id === b.terminId);
      if (!termin) return errorResponse(400, 'Der Termin zur Buchung fehlt.');
      if (terminDatumZeit(termin).getTime() < Date.now()) return errorResponse(400, 'Der Termin ist schon vorbei. Bitte in Stripe erstatten.');
      const frei = buchbarePlaetze(termin) - belegtePersonen(state, termin.id);
      if (b.personen > frei) return errorResponse(409, 'Auf dem Termin sind nur noch ' + Math.max(0, frei) + ' Plätze frei, die Buchung braucht ' + b.personen + '. Erst Plätze freischalten oder in Stripe erstatten.');
      const fuehrung = findFuehrung(state, b.fuehrungId);

      let z;
      try {
        z = await guthabenVerbuchen({ buchung: b, beschreibung: fuehrung ? fuehrung.titel : 'Führung' });
      } catch (err) {
        await withState((st) => { const x = st.buchungen.find((y) => y.id === buchungId); if (x) protokoll(st, { art: 'guthaben-verbuchen-fehlgeschlagen', buchungId: x.id, nummer: x.nummer, text: String(err && err.message).slice(0, 200) }); return { ok: true }; });
        return errorResponse(400, String(err && err.message));
      }

      const jetzt = new Date().toISOString();
      const result = await withState((st) => {
        const x = st.buchungen.find((y) => y.id === buchungId);
        if (!x) return { ok: false, status: 404, error: 'Buchung nicht gefunden.' };
        const vorher = x.status;
        x.status = 'bezahlt';
        x.bezahltAm = jetzt;
        x.stripePaymentIntent = z.paymentIntent;
        x.guthabenZahlung = { paymentIntent: z.paymentIntent, betragCent: z.betragCent, am: jetzt, statusVorher: vorher };
        x.zahlart = { typ: 'customer_balance', text: 'Banküberweisung' };
        protokoll(st, { art: 'guthaben-verbucht', buchungId: x.id, nummer: x.nummer, text: (z.betragCent / 100).toFixed(2).replace('.', ',') + ' € aus Guthaben (' + z.paymentIntent + '), vorher ' + vorher });
        return { ok: true };
      }, { bestaetigen: (st) => st.buchungen.some((y) => y.id === buchungId && y.guthabenZahlung && y.guthabenZahlung.paymentIntent === z.paymentIntent) });
      if (!result.ok) {
        // Geld ist bei Stripe schon verbucht, der Speicher aber nicht: laut melden.
        return errorResponse(500, 'Stripe hat ' + z.paymentIntent + ' verbucht, das Speichern der Buchung ist aber fehlgeschlagen. Bitte melden.');
      }
      let nach;
      try { nach = await nachZahlung(buchungId); } catch (err) { nach = { ok: false, error: String(err && err.message) }; }
      return json(200, { ok: true, paymentIntent: z.paymentIntent, rechnungsnummer: nach && nach.rechnungsnummer || null, mail: nach && nach.ok ? 'gesendet' : ('nicht gesendet: ' + (nach && nach.error || '')) });
    }
    if (action === 'mail-erneut') {
      const buchungId = typeof body.buchungId === 'string' ? body.buchungId.trim() : '';
      if (!buchungId) return errorResponse(400, 'Keine Buchung angegeben.');
      const r = await nachZahlung(buchungId, { erneut: true });
      if (!r.ok) return errorResponse(r.status || 400, r.error);
      return json(200, { ok: true, hinweis: r.hinweis, rechnungsnummer: r.rechnungsnummer });
    }
    // Verfallene Buchung ohne Geld aus der Liste nehmen (14.12.2026). Nicht gelöscht: Der Datensatz
    // bleibt für Protokoll und Stripe-Abgleich erhalten, wird nur nicht mehr angezeigt.
    if (action === 'buchung-ausblenden') {
      const buchungId = typeof body.buchungId === 'string' ? body.buchungId.trim() : '';
      if (!buchungId) return errorResponse(400, 'Keine Buchung angegeben.');
      const r = await withState((state) => {
        const b = state.buchungen.find((x) => x.id === buchungId);
        if (!b) return { ok: false, status: 404, error: 'Buchung nicht gefunden.' };
        if (b.ausgeblendetAm) return { ok: true, nummer: b.nummer };
        if (b.status !== 'abgelaufen' || b.bezahltAm) return { ok: false, status: 400, error: 'Nur verfallene Buchungen ohne Zahlung können aus der Liste genommen werden.' };
        if (b.zahlungOffen === true) return { ok: false, status: 400, error: 'Die Zahlung bei Stripe ist noch offen, es kann noch Geld kommen.' };
        if (state.ereignisse.some((e) => e.art === 'guthaben-ohne-buchung' && e.buchungId === b.id) && !b.guthabenZahlung) return { ok: false, status: 400, error: 'Stripe hat zu dieser Buchung Geld gemeldet. Erst verbuchen oder erstatten.' };
        b.ausgeblendetAm = new Date().toISOString();
        protokoll(state, { art: 'buchung-ausgeblendet', buchungId: b.id, nummer: b.nummer, text: 'aus der Verwaltungsliste genommen' });
        return { ok: true, nummer: b.nummer };
      });
      if (!r.ok) return errorResponse(r.status || 400, r.error);
      return json(200, r);
    }
    if (action === 'cancel-buchung') {
      const buchungId = typeof body.buchungId === 'string' ? body.buchungId.trim() : '';
      if (!buchungId) return errorResponse(400, 'Keine Buchung angegeben.');

      // Seit E5: Storno über storno.js — mit Erstattung (Vorgabe) oder ohne (body.erstatten === false),
      // Datensatz bleibt erhalten, Gast bekommt eine Mail.
      const result = await buchungStornieren(buchungId, { erstatten: body.erstatten !== false, grund: typeof body.grund === 'string' ? body.grund.trim().slice(0, 300) : '' });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    // ---------------- Heftlager (04.12.2026) ----------------

    if (action === 'heftlager') {
      const state = await readState();
      const lager = lagerErgaenzen(state);
      const bewegungen = lager.bewegungen.slice().sort((a, b) => (b.datum + b.erstelltAm).localeCompare(a.datum + a.erstelltAm));
      return json(200, { ok: true, bestand: bestandBerechnen(state), bewegungen });
    }
    if (action === 'heftlager-buchen') {
      const result = await withState((state) => {
        const lager = lagerErgaenzen(state);
        const r = bewegungAusBody(body, state);
        if (r.fehler) return { ok: false, status: 400, error: r.fehler };
        const bewegung = { id: neueId(), ...r.bewegung, erstelltAm: new Date().toISOString() };
        lager.bewegungen.push(bewegung);
        protokoll(state, { art: 'heftlager-' + bewegung.art, terminId: bewegung.terminId || undefined, text: bewegung.menge + (bewegung.menge === 1 ? ' Heft' : ' Hefte') + (bewegung.notiz ? ' · ' + bewegung.notiz : '') });
        return { ok: true, bewegung };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }
    if (action === 'heftlager-loeschen') {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return errorResponse(400, 'Kein Eintrag angegeben.');
      const result = await withState((state) => {
        const lager = lagerErgaenzen(state);
        const idx = lager.bewegungen.findIndex((b) => b.id === id);
        if (idx === -1) return { ok: false, status: 404, error: 'Eintrag nicht gefunden.' };
        const [weg] = lager.bewegungen.splice(idx, 1);
        protokoll(state, { art: 'heftlager-geloescht', text: weg.art + ' vom ' + weg.datum + ': ' + weg.menge });
        return { ok: true };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }
    if (action === 'heftlager-warngrenze') {
      const roh = body.warnGrenze;
      const wert = roh === null || roh === '' || roh === undefined ? null : Number(roh);
      if (wert !== null && !(Number.isInteger(wert) && wert >= 0 && wert <= 10000)) return errorResponse(400, 'Bitte eine ganze Zahl ab 0 angeben (leer = keine Warnung).');
      const result = await withState((state) => {
        lagerErgaenzen(state).warnGrenze = wert;
        return { ok: true };
      });
      if (!result.ok) return errorResponse(result.status || 400, result.error);
      return json(200, result);
    }

    return errorResponse(400, 'Unbekannte Aktion.');
  } catch (err) {
    console.error('admin-api Fehler:', action, err);
    return errorResponse(500, 'Es ist ein Serverfehler aufgetreten.');
  }
};
