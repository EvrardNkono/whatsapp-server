require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const { connect, releaseLock, connection } = require('./sender');

process.on('unhandledRejection', (e) => console.error('unhandledRejection :', e));
const { clearAuth, importAuth } = require('./mongoAuthState');
const { login, requireAuth, setupAllowed } = require('./auth');

for (const v of ['MONGODB_URI', 'WA_PASSWORD', 'WA_JWT_SECRET']) {
  if (!process.env[v]) throw new Error(`Variable manquante : ${v}`);
}

const app = express();
app.set('trust proxy', 1); // Render est derrière un proxy
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', // la clé de liaison ne doit jamais fuiter dans un en-tête Referer
  });
  next();
});

const origins = (process.env.ALLOWED_ORIGINS ||
  'https://restaurantsignature.fr,https://www.restaurantsignature.fr,http://localhost:5173,http://localhost:5174,http://localhost:3000'
).split(',');

app.use(cors({ origin: origins }));

// Import d'une session créée en local : actif seulement tant que WA_SETUP_KEY existe
app.post('/import-session', express.json({ limit: '10mb' }), async (req, res) => {
  const key = process.env.WA_SETUP_KEY;
  if (!setupAllowed(req)) return res.status(404).send('Not found');
  const files = req.body && req.body.files;
  if (!files || !files['creds.json']) return res.status(400).json({ error: 'creds.json manquant' });
  try {
    await importAuth(files);
    res.json({ ok: true, files: Object.keys(files).length });
    console.log('Session importée, redémarrage du service');
    setTimeout(() => process.exit(0), 300); // Render relance le service avec la nouvelle session
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Page d'import (à ouvrir dans le navigateur avec VPN) : active seulement tant que WA_SETUP_KEY existe
app.get('/import', (req, res) => {
  const key = process.env.WA_SETUP_KEY;
  if (!setupAllowed(req)) return res.status(404).send('Not found');
  res.set('Cache-Control', 'no-store');
  res.send(`<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;max-width:480px;margin:2em auto;padding:0 1em">
<h2>Importer la session</h2>
<p>Choisis le dossier <b>auth_local</b> de ton PC, puis clique sur Envoyer.</p>
<input id="f" type="file" webkitdirectory multiple>
<p><button id="go">Envoyer</button></p>
<pre id="out" style="white-space:pre-wrap"></pre>
<script>
document.getElementById('go').onclick = async () => {
  const out = document.getElementById('out');
  const list = [...document.getElementById('f').files].filter(f => f.name.endsWith('.json'));
  if (!list.length) { out.textContent = 'Aucun fichier choisi'; return; }
  out.textContent = 'Lecture de ' + list.length + ' fichiers...';
  const files = {};
  for (const f of list) files[f.name] = await f.text();
  out.textContent = 'Envoi...';
  try {
    const r = await fetch('/import-session' + location.search, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files })
    });
    out.textContent = 'Reponse : ' + r.status + ' ' + (await r.text());
  } catch (e) { out.textContent = 'Erreur : ' + e.message; }
};
</script></body>`);
});

app.use(express.json({ limit: '200kb' }));

app.get('/health', (req, res) => res.json({ ok: true })); // volontairement minimal (public)

// Page de liaison : active seulement tant que WA_SETUP_KEY existe
app.get('/qr', async (req, res) => {
  const key = process.env.WA_SETUP_KEY;
  if (!setupAllowed(req)) return res.status(404).send('Not found');
  res.set('Cache-Control', 'no-store');
  if (connection.connected) {
    return res.send('<h2 style="font-family:sans-serif">WhatsApp connecté ✅</h2>');
  }
  if (!connection.qr && !(process.env.WA_PAIRING_NUMBER && req.query.mode !== 'qr')) {
    return res.send('<meta http-equiv="refresh" content="3"><p style="font-family:sans-serif">QR en préparation…</p>');
  }
  const pairing = process.env.WA_PAIRING_NUMBER && req.query.mode !== 'qr';
  if (pairing) {
    const c = connection.pairingCode;
    const code = c ? c.replace(/(.{4})(?=.)/g, '$1-') : null;
    return res.send(`<meta http-equiv="refresh" content="5">
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;text-align:center;max-width:480px;margin:2em auto;padding:0 1em">
<h2>Liaison par numéro</h2>
<p><small>Numéro utilisé : ${connection.number} (doit être celui du téléphone qui saisit le code)</small></p>
${code
  ? `<p style="font-size:2.4em;letter-spacing:.1em;font-weight:bold">${code}</p>
<p>Sur le téléphone : WhatsApp &gt; Appareils connectés &gt; Connecter un appareil &gt; <b>Connecter avec le numéro de téléphone</b>, puis saisis ce code.</p>
<p><small>Le code change toutes les 2 minutes. <a href="?key=${encodeURIComponent(key)}&mode=qr">Utiliser le QR code à la place</a></small></p>`
  : '<p>Génération du code…</p>'}
</body>`);
  }
  const img = await QRCode.toDataURL(connection.qr, { width: 360, margin: 2 });
  res.send(`<meta http-equiv="refresh" content="15">
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;text-align:center">
<h2>Scanne avec WhatsApp</h2>
<img src="${img}" width="320" alt="QR code">
<p>Appareils connectés, puis Connecter un appareil</p></body>`);
});

app.post('/api/whatsapp/login', login);
app.use('/api/whatsapp', requireAuth, require('./routes'));

// Erreur inattendue : réponse propre, sans détails internes
app.use((err, req, res, next) => {
  console.error('Erreur :', err.message);
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : 'Erreur serveur' });
});

// À l'arrêt (déploiement), on libère le verrou tout de suite pour que la nouvelle version prenne le relais
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => { await releaseLock(); process.exit(0); });
}

const PORT = process.env.PORT || 4000;

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log('MongoDB connecté');
  if (process.env.WA_RESET === '1') {
    await clearAuth();
    console.log('Session WhatsApp réinitialisée');
  }
  app.listen(PORT, () => console.log(`API sur le port ${PORT}`));
  connect().catch((e) => console.error('Erreur WhatsApp :', e));
})();