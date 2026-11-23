// Löscht unbestätigte Einträge der Spiel-Interessentenliste nach 7 Tagen (täglich, netlify.toml).
const { getStore } = require('@netlify/blobs');
const { blobsVerbinden, speicherName } = require('./_lib/store');

exports.handler = async (event) => {
  blobsVerbinden(event);
  const store = getStore({ name: speicherName('spiel-interessenten'), consistency: 'strong' });
  const { blobs } = await store.list({ prefix: 'm/' });
  const grenze = Date.now() - 7 * 864e5;
  let geloescht = 0;
  for (const b of blobs) {
    const d = await store.get(b.key, { type: 'json' });
    if (d && d.status !== 'bestaetigt' && new Date(d.angemeldet).getTime() < grenze) {
      await store.delete(b.key);
      if (d.token) await store.delete('t/' + d.token);
      geloescht++;
    }
  }
  return { statusCode: 200, body: JSON.stringify({ ok: true, geloescht }) };
};
