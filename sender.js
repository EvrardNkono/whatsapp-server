const crypto = require('crypto');
const mongoose = require('mongoose');
const pino = require('pino');
const { useMongoAuthState, clearAuth } = require('./mongoAuthState');
const Contact = require('./Contact');

const connection = {
  connected: false, qr: null, pairingCode: null, pairingAt: 0, number: '',
  hasLock: false,          // cette instance est-elle la seule autorisée à tenir la session ?
  blocked: null,           // { code, reason, at } : reconnexion volontairement stoppée (ex. session remplacée)
  lastClose: null,         // { code, reason, at } : dernière fermeture, pour comprendre les déconnexions
  retries: 0,
};
let currentSock = null;
let pairingBusy = false;
let starting = false;
let reconnectTimer = null;

// ---------- Verrou « une seule instance » ----------
// Deux processus avec la même session (ex. déploiement Render qui chevauche l'ancienne et la nouvelle
// version, ou PC + serveur) se déconnectent mutuellement. Le verrou vit dans MongoDB, bail de 60 s renouvelé toutes les 20 s.
const INSTANCE = crypto.randomUUID();
const LEASE_MS = 60000;
const Lock = mongoose.models.WaLock || mongoose.model('WaLock', new mongoose.Schema({ _id: String, holder: String, expiresAt: Date }));

async function acquireOrRenew() {
  const now = new Date();
  try {
    const doc = await Lock.findOneAndUpdate(
      { _id: 'wa-session', $or: [{ holder: INSTANCE }, { expiresAt: { $lt: now } }] },
      { holder: INSTANCE, expiresAt: new Date(now.getTime() + LEASE_MS) },
      { upsert: true, returnDocument: 'after' }
    );
    return !!doc && doc.holder === INSTANCE;
  } catch (e) {
    if (e.code === 11000) return false; // quelqu'un d'autre tient le verrou
    console.error('Verrou : erreur MongoDB', e.message);
    return connection.hasLock; // en cas de panne passagère, on garde l'état actuel
  }
}

async function releaseLock() {
  try { await Lock.deleteOne({ _id: 'wa-session', holder: INSTANCE }); } catch {}
}

function stopSocket() {
  clearTimeout(reconnectTimer);
  const s = currentSock;
  currentSock = null;
  connection.connected = false;
  if (s) { try { s.end(undefined); } catch {} }
}

async function supervise() {
  const had = connection.hasLock;
  const has = await acquireOrRenew();
  connection.hasLock = has;
  if (has && !had) {
    console.log('Verrou obtenu : cette instance gère WhatsApp');
    if (!connection.blocked) start().catch((e) => console.error('Démarrage WhatsApp :', e.message));
  } else if (!has && had) {
    console.log('Verrou perdu : cette instance se déconnecte de WhatsApp');
    stopSocket();
  }
}

// ---------- Liaison par numéro ----------
const pairingNumber = () => String(process.env.WA_PAIRING_NUMBER || '').replace(/\D/g, '').replace(/^00/, '');
const mask = (n) => (n.length > 6 ? n.slice(0, 3) + '*'.repeat(n.length - 7) + n.slice(-4) : n);

async function requestPairing() {
  const num = pairingNumber();
  if (!num || !currentSock || connection.connected || pairingBusy) return;
  if (currentSock.authState.creds.account) return; // déjà lié
  pairingBusy = true;
  try {
    connection.number = mask(num) + ' (' + num.length + ' chiffres)';
    connection.pairingCode = await currentSock.requestPairingCode(num);
    connection.pairingAt = Date.now();
    console.log('Code de liaison généré pour', connection.number, '- ouvre /qr pour le voir');
  } catch (e) {
    console.error('Erreur code de liaison :', e.message);
  } finally {
    pairingBusy = false;
  }
}

// ---------- Désabonnement : un contact qui répond STOP n'est plus jamais contacté ----------
const STOP_RE = /^\s*(stop|arr[eê]t(er)?|d[ée]sabonn(er|e|ez)|unsubscribe)\s*[.!]*\s*$/i;

async function handleIncoming(sock, m) {
  try {
    if (!m.message || m.key.fromMe) return;
    const jid = m.key.remoteJid || '';
    if (jid.endsWith('@g.us') || jid === 'status@broadcast') return;
    const text = m.message.conversation || m.message.extendedTextMessage?.text || '';
    if (!STOP_RE.test(text)) return;

    let pn = m.key.remoteJidAlt && m.key.remoteJidAlt.endsWith('@s.whatsapp.net') ? m.key.remoteJidAlt : jid;
    if (!pn.endsWith('@s.whatsapp.net')) {
      try { pn = (await sock.signalRepository?.lidMapping?.getPNForLID?.(jid)) || pn; } catch {}
    }
    const phone = pn.endsWith('@s.whatsapp.net') ? pn.split('@')[0].split(':')[0] : null;
    if (!phone) { console.log('STOP reçu mais numéro introuvable (identifiant masqué)'); return; }

    const r = await Contact.updateOne({ phone }, { optOut: true, optOutAt: new Date() });
    if (r.matchedCount) {
      console.log(`Désabonnement enregistré ...${phone.slice(-4)}`);
      await sock.sendMessage(jid, { text: "C'est noté, vous ne recevrez plus nos messages. Merci !" });
    }
  } catch (e) {
    console.error('Traitement message entrant :', e.message);
  }
}

// ---------- Connexion ----------
async function start() {
  if (starting || !connection.hasLock || connection.blocked) return;
  starting = true;
  try {
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default;
    const { DisconnectReason, Browsers, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = baileys;

    let version;
    try { ({ version } = await fetchLatestBaileysVersion()); } catch {}

    const logger = pino({ level: 'silent' });
    const { state, saveCreds } = await useMongoAuthState();
    // Cache mémoire des clés de chiffrement : moins de lectures Mongo à chaque envoi, moins d'erreurs de session
    const auth = makeCacheableSignalKeyStore
      ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
      : state;

    stopSocket();
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth,
      logger,
      browser: Browsers ? Browsers.macOS('Chrome') : undefined,
      markOnlineOnConnect: false,   // ne passe pas « en ligne » à chaque connexion : le téléphone garde ses notifications
      syncFullHistory: false,
    });
    currentSock = sock;
    connection.pairingCode = null;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', ({ messages }) => {
      if (sock !== currentSock) return;
      for (const m of messages) handleIncoming(sock, m);
    });

    sock.ev.on('connection.update', async ({ connection: status, lastDisconnect, qr }) => {
      if (sock !== currentSock) return; // événement d'une ancienne socket
      if (status) console.log('Statut WhatsApp :', status);

      if (qr) {
        connection.qr = qr;
        if (pairingNumber() && !connection.pairingCode) requestPairing();
        console.log('Liaison prête : ouvre la page /qr de ton service');
      }

      if (status === 'open') {
        connection.connected = true;
        connection.qr = null;
        connection.pairingCode = null;
        connection.retries = 0;
        connection.lastClose = null;
        console.log('WhatsApp connecté');
      }

      if (status === 'close') {
        connection.connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || '';
        connection.lastClose = { code, reason, at: new Date().toISOString() };
        console.log('Connexion fermée. Code :', code, '|', reason);

        if (!connection.hasLock) return; // une autre instance a pris le relais

        if (code === DisconnectReason.loggedOut) {
          // L'appareil a été retiré côté téléphone : la session est définitivement invalide, nouvelle liaison nécessaire
          console.log('Appareil déconnecté depuis le téléphone : nouvelle liaison nécessaire');
          await clearAuth();
          return schedule(1000);
        }
        if (code === DisconnectReason.connectionReplaced || code === 403) {
          // Session ouverte ailleurs avec les mêmes identifiants (ou compte restreint) : se reconnecter en boucle
          // ferait « battre » les deux sessions. On s'arrête et on attend une action manuelle.
          connection.blocked = {
            code,
            reason: code === 403
              ? 'WhatsApp a refusé la connexion (compte restreint ?)'
              : 'Session ouverte ailleurs avec la même liaison (autre serveur, PC, ou lien-local.js encore actif)',
            at: new Date().toISOString(),
          };
          console.error('RECONNEXION STOPPÉE :', connection.blocked.reason);
          return;
        }
        if (code === DisconnectReason.restartRequired) return schedule(500);
        // Autres cas : attente croissante 3 s, 6 s, 12 s … plafonnée à 60 s
        connection.retries++;
        schedule(Math.min(60000, 3000 * 2 ** Math.min(connection.retries - 1, 5)));
      }
    });
  } finally {
    starting = false;
  }
}

function schedule(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => start().catch((e) => {
    console.error('Reconnexion échouée :', e.message);
    schedule(10000);
  }), ms);
}

// Relance manuelle (après un blocage « session remplacée » une fois l'autre session arrêtée)
async function reconnect() {
  connection.blocked = null;
  connection.retries = 0;
  if (!connection.hasLock) await supervise();
  if (connection.hasLock) { stopSocket(); await start(); }
}

function connect() {
  supervise().catch((e) => console.error('Verrou :', e.message));
  const t = setInterval(() => supervise().catch((e) => console.error('Verrou :', e.message)), 20000);
  t.unref();
  return Promise.resolve();
}

function getSock() {
  if (!connection.connected || !currentSock) throw new Error('WhatsApp non connecté');
  return currentSock;
}

async function waitConnected(ms) {
  const end = Date.now() + ms;
  while (!connection.connected) {
    if (connection.blocked) throw new Error('Reconnexion stoppée : ' + connection.blocked.reason);
    if (Date.now() > end) throw new Error('WhatsApp non reconnecté après ' + ms / 1000 + 's');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

module.exports = { connect, reconnect, releaseLock, getSock, waitConnected, requestPairing, connection };
