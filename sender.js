const pino = require('pino');
const { useMongoAuthState, clearAuth } = require('./mongoAuthState');

const connection = { connected: false, qr: null, pairingCode: null, pairingAt: 0 };
let currentSock = null;
let pairingBusy = false;

const pairingNumber = () => String(process.env.WA_PAIRING_NUMBER || '').replace(/\D/g, '');

// Demande un code de liaison à 8 caractères (alternative au QR code)
async function requestPairing() {
  const num = pairingNumber();
  if (!num || !currentSock || connection.connected || pairingBusy) return;
  if (currentSock.authState.creds.registered) return;
  pairingBusy = true;
  try {
    connection.pairingCode = await currentSock.requestPairingCode(num);
    connection.pairingAt = Date.now();
    console.log('Code de liaison généré, ouvre /qr pour le voir');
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
        // Mode "code par numéro" : code généré au 1er QR, renouvelé s'il a plus de 2 min
        if (pairingNumber() && (!connection.pairingCode || Date.now() - connection.pairingAt > 120000)) {
          requestPairing();
        }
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
