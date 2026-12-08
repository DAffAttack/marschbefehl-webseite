// Zeitgesteuert (netlify.toml: alle 10 Minuten): Ist ein Termin ausgebucht, steht sofort
// der nächste online (Kette in _lib/folgetermine.js, Auftrag 08.12.2026).
// Danach geht eine kurze Mail an MAIL_KOPIE_AN.
//
// Lokal von Hand auslösen: npx netlify functions:invoke termin-nachschub

const { withState, blobsVerbinden } = require('./_lib/store');
const { folgetermineAnlegen } = require('./_lib/folgetermine');
const { mailSenden, kopieAn } = require('./_lib/mail');

function datumDeutsch(iso) {
  const [j, m, t] = iso.split('-');
  return t + '.' + m + '.' + j;
}

exports.handler = async (event) => {
  blobsVerbinden(event);
  try {
    const result = await withState((state) => {
      const angelegt = folgetermineAnlegen(state);
      if (angelegt.length === 0) return { ok: false, status: 200, error: 'nichts zu tun' };
      return { ok: true, angelegt };
    });
    const angelegt = (result.ok && result.angelegt) || [];
    for (const a of angelegt) {
      console.log('termin-nachschub: ' + a.wennVoll + ' voll, ' + a.datumIso + ' ' + a.uhrzeit + ' angelegt (' + a.id + ')');
      try {
        const an = kopieAn();
        if (!an) continue;
        const zeile = 'Der Termin am ' + datumDeutsch(a.wennVoll) + ' ist ausgebucht. Der nächste Termin am ' + datumDeutsch(a.datumIso) + ' um ' + a.uhrzeit + ' Uhr (' + a.plaetze + ' Plätze) ist jetzt automatisch auf marschbefehl.com online und sofort für alle buchbar.';
        await mailSenden({ an, betreff: 'Ausgebucht – neuer Termin ' + datumDeutsch(a.datumIso) + ' ist online', text: zeile + '\n', html: '<p>' + zeile + '</p>' });
      } catch (err) {
        console.error('termin-nachschub: Mail fehlgeschlagen:', err.message);
      }
    }
    if (angelegt.length === 0) console.log('termin-nachschub: nichts zu tun');
    return { statusCode: 200 };
  } catch (err) {
    console.error('termin-nachschub Fehler:', err);
    return { statusCode: 500 };
  }
};
