const crypto = require('crypto');
const { getSock, waitConnected, connection } = require('./sender');
const Contact = require('./Contact');
const pacing = require('./pacing');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 3600 * 1000;
const RECHECK_MS = 30 * DAY; // un numéro vérifié n'est pas revérifié avant 30 jours

const job = {
  id: 0, running: false, cancelled: false, state: 'idle', message: '',
  total: 0, done: 0, sent: 0, failed: 0, invalid: 0, skipped: 0,
  lastError: '', startedAt: null, updatedAt: null, resumeAt: null,
};

function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`Timeout après ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

const mark = (c, patch) =>
  Contact.updateOne({ _id: c._id }, patch).catch((e) => console.error('Mise à jour contact impossible :', e.message));

// Messages réellement envoyés sur la dernière heure / la fenêtre de plafond (18 h) (sert aux plafonds, survit aux redémarrages)
async function counts() {
  const now = Date.now();
  const windowMs = pacing.config().windowHours * 3600 * 1000;
  const [hour, day] = await Promise.all([
    Contact.countDocuments({ lastSentAt: { $gte: new Date(now - 3600 * 1000) } }),
    Contact.countDocuments({ lastSentAt: { $gte: new Date(now - windowMs) } }), // « day » = fenêtre glissante (18 h par défaut)
  ]);
  return { hour, day };
}

// Empreinte du message : permet de ne pas renvoyer deux fois le même message au même contact
const campaignId = (text, media) =>
  crypto.createHash('sha1').update(text + '|' + (media ? media.mimetype + media.size : '')).digest('hex').slice(0, 16);

// Attend que les plafonds autorisent l'envoi. false = il faut s'arrêter.
async function waitForQuota(id) {
  for (;;) {
    if (job.id !== id) return false;
    const q = pacing.quota(await counts());
    if (q.ok) { job.state = 'running'; job.message = ''; job.resumeAt = null; return true; }
    job.message = q.reason;
    if (q.stop) return false;
    job.state = 'waiting';
    job.resumeAt = new Date(Date.now() + 30000);
    await sleep(30000);
  }
}

// Le numéro a-t-il WhatsApp ? Évite d'envoyer dans le vide (signal très négatif pour WhatsApp)
async function ensureOnWhatsApp(sock, c) {
  const fresh = c.waCheckedAt && Date.now() - new Date(c.waCheckedAt).getTime() < RECHECK_MS;
  if (fresh && c.waExists !== null && c.waExists !== undefined) return c.waExists;
  const res = await sock.onWhatsApp(`${c.phone}@s.whatsapp.net`);
  const exists = !!(res && res[0] && res[0].exists);
  await mark(c, { waExists: exists, waCheckedAt: new Date() });
  return exists;
}

async function run(id, contacts, text, media, campaign) {
  const cfg = pacing.config();
  const timeoutMs = 45000 + (media ? Math.ceil(media.size / 1048576) * 20000 : 0);
  let inBatch = 0;
  let batchMax = pacing.batchSize();
  let fails = 0;

  for (const c of contacts) {
    if (job.id !== id) return;
    if (!(await waitForQuota(id))) { job.state = job.id === id ? 'stopped' : job.state; return; }

    const caption = pacing.personalize(text, c.name);
    let content = { text: caption };
    if (media) {
      content = media.mimetype.startsWith('video')
        ? { video: media.buffer, caption, mimetype: media.mimetype }
        : { image: media.buffer, caption };
    }

    let sentOk = false;
    try {
      if (!connection.connected) await waitConnected(90000);
      const sock = getSock(); // socket courante (elle change à chaque reconnexion)
      const jid = `${c.phone}@s.whatsapp.net`;

      if (!(await ensureOnWhatsApp(sock, c))) {
        job.invalid++;
        await mark(c, { lastStatus: 'invalid' });
        job.done++;
        job.updatedAt = new Date();
        await sleep(1000 + Math.random() * 2000);
        continue; // pas de pause longue : rien n'a été envoyé
      }

      // Comme sur un vrai téléphone : « en train d'écrire… » avant le message
      try {
        await sock.presenceSubscribe(jid);
        await sock.sendPresenceUpdate('composing', jid);
        await sleep(pacing.typingMs(caption));
        await sock.sendPresenceUpdate('paused', jid);
      } catch { /* la présence est un confort, jamais bloquante */ }

      await withTimeout(sock.sendMessage(jid, content), timeoutMs);
      job.sent++;
      fails = 0;
      sentOk = true;
      await mark(c, { lastStatus: 'sent', lastSentAt: new Date(), lastCampaign: campaign });
    } catch (e) {
      console.error(`Échec envoi ...${c.phone.slice(-4)} :`, e.message);
      job.failed++;
      fails++;
      job.lastError = e.message;
      await mark(c, { lastStatus: 'failed' });
      // Plusieurs échecs d'affilée = problème de session ou de compte : on s'arrête au lieu d'insister
      if (fails >= cfg.maxConsecutiveFails) {
        job.message = `Envoi stoppé après ${fails} échecs consécutifs (${e.message}). Vérifiez la connexion WhatsApp.`;
        job.state = 'stopped';
        job.done++;
        job.updatedAt = new Date();
        return;
      }
    }
    job.done++;
    job.updatedAt = new Date();

    if (job.id !== id) return;
    if (!sentOk) { await sleep(pacing.betweenMessages(cfg)); continue; }

    inBatch++;
    if (job.done < job.total) {
      if (inBatch >= batchMax) {
        const pause = pacing.batchPauseMs();
        job.state = 'waiting';
        job.message = `Pause de ${Math.round(pause / 1000)} s (envoi progressif)`;
        job.resumeAt = new Date(Date.now() + pause);
        await sleep(pause);
        job.state = 'running'; job.message = ''; job.resumeAt = null;
        inBatch = 0;
        batchMax = pacing.batchSize();
      } else {
        await sleep(pacing.betweenMessages(cfg));
      }
    }
  }
  if (job.id === id) job.state = 'done';
}

async function startSend({ contacts, text, media, force = false }) {
  if (job.running) {
    throw Object.assign(new Error(`Un envoi est déjà en cours (${job.done}/${job.total})`), { status: 409 });
  }
  getSock(); // échoue tout de suite si WhatsApp n'est pas connecté

  const campaign = campaignId(text, media);
  const eligible = contacts.filter((c) => c.waExists !== false || (c.waCheckedAt && Date.now() - new Date(c.waCheckedAt).getTime() > RECHECK_MS));
  const todo = force ? eligible : eligible.filter((c) => !(c.lastStatus === 'sent' && c.lastCampaign === campaign));
  const skipped = contacts.length - todo.length;
  if (!todo.length) {
    throw Object.assign(new Error('Rien à envoyer : ces contacts ont déjà reçu ce message (ou n\'ont pas WhatsApp).'), { status: 400 });
  }

  const id = ++job.id;
  Object.assign(job, {
    running: true, cancelled: false, state: 'running', message: '',
    total: todo.length, done: 0, sent: 0, failed: 0, invalid: 0, skipped,
    lastError: '', startedAt: new Date(), updatedAt: new Date(), resumeAt: null,
  });

  run(id, todo, text, media, campaign)
    .catch((e) => {
      console.error('Erreur fatale du job :', e);
      job.lastError = e.message;
      job.state = 'stopped';
    })
    .finally(() => {
      if (job.id === id) job.running = false;
    });
  return { total: todo.length, skipped };
}

function cancelSend() {
  const was = job.running;
  job.id++;
  job.running = false;
  job.cancelled = was;
  if (was) { job.state = 'stopped'; job.message = 'Envoi annulé'; }
  return was;
}

module.exports = { startSend, cancelSend, job, counts };
