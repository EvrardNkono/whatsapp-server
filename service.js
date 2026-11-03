const { getSock, waitConnected, connection } = require('./sender');
const Contact = require('./Contact');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;

const job = {
  id: 0, running: false, cancelled: false,
  total: 0, done: 0, sent: 0, failed: 0,
  lastError: '', startedAt: null, updatedAt: null,
};

// Sans timeout, un envoi bloqué (upload média, socket morte) gardait job.running à true pour toujours
function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`Timeout après ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

const mark = (c, status) =>
  Contact.updateOne(
    { _id: c._id },
    status === 'sent' ? { lastStatus: 'sent', lastSentAt: new Date() } : { lastStatus: status }
  ).catch((e) => console.error('Mise à jour contact impossible :', e.message));

async function run(id, contacts, text, media) {
  // 45 s + 20 s par Mo : large pour un upload lent sur Render, mais jamais infini
  const timeoutMs = 45000 + (media ? Math.ceil(media.size / 1048576) * 20000 : 0);

  for (const c of contacts) {
    if (job.id !== id) return; // annulé

    const caption = text.replace('{prenom}', c.name || '').trim();
    let content = { text: caption };
    if (media) {
      content = media.mimetype.startsWith('video')
        ? { video: media.buffer, caption, mimetype: media.mimetype }
        : { image: media.buffer, caption };
    }

    try {
      if (!connection.connected) await waitConnected(90000);
      const sock = getSock(); // socket courante (elle change à chaque reconnexion)
      await withTimeout(sock.sendMessage(c.phone + '@s.whatsapp.net', content), timeoutMs);
      job.sent++;
      await mark(c, 'sent');
    } catch (e) {
      console.error(`Échec envoi ...${c.phone.slice(-4)} :`, e.message);
      job.failed++;
      job.lastError = e.message;
      await mark(c, 'failed');
    }
    job.done++;
    job.updatedAt = new Date();

    if (job.id !== id) return;
    await sleep(rand(5000, 15000)); // délai aléatoire anti-ban
  }
}

async function startSend({ contacts, text, media }) {
  if (job.running) {
    throw Object.assign(new Error(`Un envoi est déjà en cours (${job.done}/${job.total})`), { status: 409 });
  }
  getSock(); // échoue tout de suite si WhatsApp n'est pas connecté

  const id = ++job.id;
  Object.assign(job, {
    running: true, cancelled: false, total: contacts.length,
    done: 0, sent: 0, failed: 0, lastError: '',
    startedAt: new Date(), updatedAt: new Date(),
  });

  run(id, contacts, text, media)
    .catch((e) => {
      console.error('Erreur fatale du job :', e);
      job.lastError = e.message;
    })
    .finally(() => {
      if (job.id === id) job.running = false; // toujours libéré, quoi qu'il arrive
    });
}

// Annule / débloque l'envoi en cours (le job s'arrête après le message en cours)
function cancelSend() {
  const was = job.running;
  job.id++;
  job.running = false;
  job.cancelled = was;
  return was;
}

module.exports = { startSend, cancelSend, job };
