const pino = require('pino');
const { useMongoAuthState, clearAuth } = require('./mongoAuthState');

const connection = { connected: false, qr: null, pairingCode: null, pairingAt: 0, number: '' };
let currentSock = null;
let pairingBusy = false;

// Chiffres uniquement, sans + ni 00 ni 0 initial : ex. Cameroun 237 + 9 chiffres = 237698011521
const pairingNumber = () => String(process.env.WA_PAIRING_NUMBER || '').replace(/\D/g, '').replace(/^00/, '');
const mask = (n) => (n.length > 6 ? n.slice(0, 3) + '*'.repeat(n.length - 7) + n.slice(-4) : n);

// Demande un code de liaison à 8 caractères (alternative au QR code)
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

async function connect() {
  const baileys = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.default;
  const { DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys;

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {}

  const start = async () => {
    const { state, saveCreds } = await useMongoAuthState();
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers ? Browsers.macOS('Chrome') : undefined,
      markOnlineOnConnect: false,
    });
    currentSock = sock;
    connection.pairingCode = null;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection: status, lastDisconnect, qr }) => {
      if (sock !== currentSock) return; // événement d'une ancienne socket
      if (status) console.log('Statut WhatsApp :', status);

      if (qr) {
        connection.qr = qr;
        // Mode "code par numéro" : un seul code par socket. On ne le renouvelle PAS pendant la saisie
        // (un nouveau code invalide l'ancien) ; quand la socket expire, la suivante en génère un autre.
        if (pairingNumber() && !connection.pairingCode) requestPairing();
        console.log('Liaison prête : ouvre la page /qr de ton service');
      }

      if (status === 'open') {
        connection.connected = true;
        connection.qr = null;
        connection.pairingCode = null;
        console.log('WhatsApp connecté');
      }

      if (status === 'close') {
        connection.connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log('Connexion fermée. Code :', code, '|', lastDisconnect?.error?.message);
        if (code === DisconnectReason.loggedOut) {
          console.log('Appareil déconnecté : nouvelle liaison nécessaire');
          await clearAuth();
          setTimeout(start, 1000);
        } else {
          setTimeout(start, code === DisconnectReason.restartRequired ? 500 : 3000);
        }
      }
    });
  };

  await start();
}

function getSock() {
  if (!connection.connected || !currentSock) throw new Error('WhatsApp non connecté');
  return currentSock;
}

// Attend que WhatsApp soit (re)connecté, au maximum `ms` millisecondes
async function waitConnected(ms) {
  const end = Date.now() + ms;
  while (!connection.connected) {
    if (Date.now() > end) throw new Error('WhatsApp non reconnecté après ' + ms / 1000 + 's');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

module.exports = { connect, getSock, waitConnected, requestPairing, connection };