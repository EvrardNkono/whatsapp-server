const crypto = require('crypto');
const mongoose = require('mongoose');

// Chiffrement de la session au repos (AES-256-GCM) si WA_DATA_KEY est défini.
// Les anciennes données non chiffrées restent lisibles ; toute nouvelle écriture est chiffrée.
const KEY = process.env.WA_DATA_KEY ? crypto.createHash('sha256').update(process.env.WA_DATA_KEY).digest() : null;
const enc = (s) => {
  if (!KEY) return s;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
const dec = (s) => {
  if (!s.startsWith('enc:')) return s;
  if (!KEY) throw new Error('WA_DATA_KEY manquant : la session est chiffrée');
  const b = Buffer.from(s.slice(4), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
};

const AuthSchema = new mongoose.Schema({ _id: String, data: String });
const Auth = mongoose.models.WaAuth || mongoose.model('WaAuth', AuthSchema);

async function useMongoAuthState() {
  const { BufferJSON, initAuthCreds, proto } = await import('@whiskeysockets/baileys');

  const write = (id, value) =>
    Auth.updateOne({ _id: id }, { data: enc(JSON.stringify(value, BufferJSON.replacer)) }, { upsert: true });
  const read = async (id) => {
    const doc = await Auth.findById(id);
    return doc ? JSON.parse(dec(doc.data), BufferJSON.reviver) : null;
  };
  const remove = (id) => Auth.deleteOne({ _id: id });

  const creds = (await read('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? write(key, value) : remove(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    // On n'enregistre les creds qu'une fois l'appareil réellement lié (creds.account existe).
    // Avant, requestPairingCode() y écrit un faux "me" : au redémarrage suivant, Baileys tentait
    // alors une CONNEXION (login) au lieu d'une LIAISON, et le code affiché devenait invalide.
    saveCreds: () => (creds.account ? write('creds', creds) : Promise.resolve()),
  };
}

const clearAuth = () => Auth.deleteMany({});

// Importe une session créée en local (fichiers de useMultiFileAuthState).
// Tout est validé AVANT d'effacer la session actuelle.
const NAME_RE = /^[A-Za-z0-9_.@-]{1,200}\.json$/;
async function importAuth(files) {
  const entries = Object.entries(files || {});
  if (!entries.length || entries.length > 5000) throw new Error('Nombre de fichiers invalide');
  for (const [name, content] of entries) {
    if (!NAME_RE.test(name)) throw new Error('Nom de fichier refusé : ' + name.slice(0, 50));
    if (typeof content !== 'string' || content.length > 1000000) throw new Error('Contenu invalide : ' + name);
    JSON.parse(content); // doit être du JSON valide
  }
  if (!files['creds.json']) throw new Error('creds.json manquant');
  await Auth.deleteMany({});
  for (const [name, content] of entries) {
    const id = name.replace(/\.json$/, '').replace(/__/g, '/');
    await Auth.updateOne({ _id: id }, { data: enc(content) }, { upsert: true });
  }
}

module.exports = { useMongoAuthState, clearAuth, importAuth, _enc: enc, _dec: dec };
