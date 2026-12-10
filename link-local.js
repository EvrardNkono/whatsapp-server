// Liaison WhatsApp en local (sans MongoDB), puis envoi de la session vers Render.
// Usage : node link-local.js URL_RENDER WA_SETUP_KEY [NUMERO_INTERNATIONAL]
//   sans NUMERO : liaison par QR code
//   avec NUMERO (ex. 33664758027, sans +) : liaison par code à saisir sur le téléphone
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');

const [url, key, phoneArg] = process.argv.slice(2);
const phone = (phoneArg || '').replace(/\D/g, '');
if (!url || !key) {
  console.log('Usage : node link-local.js URL_RENDER WA_SETUP_KEY [NUMERO_INTERNATIONAL]');
  process.exit(1);
}

const DIR = path.join(__dirname, 'auth_local');
const MIN_FILES = 20; // une session complète contient bien plus de fichiers

async function main() {
  const baileys = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.default;
  const { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } = baileys;

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {}

  const link = () =>
    new Promise(async (resolve, reject) => {
      const { state, saveCreds } = await useMultiFileAuthState(DIR);
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Chrome'),
        markOnlineOnConnect: false,
      });
      let done = false;
      let asked = false;
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr && phone && !state.creds.registered) {
          // Mode numéro de téléphone : un code au lieu du QR
          if (!asked) {
            asked = true;
            try {
              const code = await sock.requestPairingCode(phone);
              console.log('\n=====================================');
              console.log('CODE DE LIAISON :', code.replace(/(.{4})(?=.)/, '$1-'), '(numéro', phone + ')');
              console.log('=====================================');
              console.log('Sur le téléphone : WhatsApp > Appareils connectés > Connecter un appareil');
              console.log('> "Associer avec un numéro de téléphone" > saisis ce code.\n');
            } catch (e) {
              console.error("Impossible d'obtenir le code :", e.message);
            }
          }
        } else if (qr && !phone) {
          console.log('\nScanne ce QR (WhatsApp > Appareils connectés > Connecter un appareil) :\n');
          console.log(await QRCode.toString(qr, { type: 'terminal', small: true }));
        }

        if (connection === 'open' && !done) {
          done = true;
          console.log('WhatsApp connecté. Enregistrement de la session…');
          setTimeout(() => {
            try { sock.end(undefined); } catch {}
            resolve();
          }, 8000);
        }

        if (connection === 'close' && !done) {
          const code = lastDisconnect?.error?.output?.statusCode;
          console.log('Connexion fermée. Code :', code);
          if (code === DisconnectReason.restartRequired) {
            console.log('Redémarrage demandé par WhatsApp (normal)…');
            resolve(link());
          } else {
            reject(new Error('Liaison échouée, code ' + code));
          }
        }
      });
    });

  // Session déjà liée ? "account" et "signalIdentities" n'existent qu'une fois la liaison
  // réellement terminée (le champ "me" est écrit dès la demande de code : il n'est pas fiable)
  let already = false;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DIR, 'creds.json'), 'utf8'));
    already = !!(c.account && c.signalIdentities);
  } catch {}

  if (already) {
    console.log('Session locale déjà liée : envoi direct vers Render (sans nouveau scan).');
  } else {
    await link();
  }

  const files = {};
  for (const f of fs.readdirSync(DIR)) {
    files[f] = fs.readFileSync(path.join(DIR, f), 'utf8');
  }
  if (!files['creds.json']) throw new Error('creds.json introuvable');

  const count = Object.keys(files).length;
  if (count < MIN_FILES) {
    throw new Error(
      `Session incomplète (${count} fichiers) : supprime le dossier auth_local et recommence la liaison.`
    );
  }

  const body = JSON.stringify({ files });
  console.log(`Envoi de ${count} fichiers (${(body.length / 1048576).toFixed(1)} Mo) vers Render…`);

  const r = await fetch(`${url.replace(/\/$/, '')}/import-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-setup-key': key }, // en-tête : la clé n'apparaît pas dans les logs d'URL
    body,
    signal: AbortSignal.timeout(180000),
  });
  console.log('Réponse de Render :', r.status, await r.text());
  console.log('\nIMPORTANT : ne relance PLUS ce script ni aucun autre programme utilisant le dossier auth_local tant que le serveur');
  console.log('est en ligne : deux programmes avec la même liaison se déconnectent mutuellement. Supprime auth_local de ton PC.');
  process.exit(0);
}

main().catch((e) => {
  console.error('Erreur :', e.message, e.cause ? '| ' + (e.cause.code || e.cause.message) : '');
  console.error("Si c'est une erreur réseau : la liaison est enregistrée dans auth_local. Ne la supprime pas :");
  console.error('envoie-la par la page /import dans le navigateur (VPN), ou relance la même commande sur un autre réseau.');
  process.exit(1);
});