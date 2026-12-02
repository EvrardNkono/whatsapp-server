const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const Contact = require('./Contact');
const { startSend, cancelSend, job, counts } = require('./service');
const { connection, reconnect } = require('./sender');
const pacing = require('./pacing');

const router = express.Router();
const MAX_MB = 16;
const MAX_TEXT = 4000;
const MAX_CONTACTS_PER_REQUEST = 500;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 } });

const uploadMedia = (req, res, next) =>
  upload.single('media')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `Fichier trop lourd (max ${MAX_MB} Mo)` });
    res.status(400).json({ error: err.message });
  });

// Le type annoncé par le navigateur ne suffit pas : on regarde les premiers octets du fichier
function sniffMedia(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.subarray(4, 8).toString() === 'ftyp') return 'video/mp4';
  return null;
}

const cleanPhone = (p) => String(p || '').replace(/\D/g, '').replace(/^00/, '');
const validId = (id) => typeof id === 'string' && mongoose.isValidObjectId(id);

router.get('/contacts', async (req, res) => {
  res.json(await Contact.find().sort({ createdAt: -1 }).limit(5000));
});

// Ajout (un ou plusieurs) : { contacts: [{ phone, name? }] }
router.post('/contacts', async (req, res) => {
  const raw = Array.isArray(req.body.contacts) ? req.body.contacts : null;
  if (!raw) return res.status(400).json({ error: 'Format invalide : "contacts" doit être une liste' });
  if (raw.length > MAX_CONTACTS_PER_REQUEST) {
    return res.status(413).json({ error: `Maximum ${MAX_CONTACTS_PER_REQUEST} contacts par envoi` });
  }
  const list = raw
    .map((c) => ({ phone: cleanPhone(c && c.phone), name: String((c && c.name) || '').trim().slice(0, 60) }))
    .filter((c) => c.phone.length >= 8 && c.phone.length <= 15);
  const ops = list.map((c) => ({ updateOne: { filter: { phone: c.phone }, update: { $setOnInsert: c }, upsert: true } }));
  const r = ops.length ? await Contact.bulkWrite(ops, { ordered: false }) : { upsertedCount: 0 };
  res.json({ added: r.upsertedCount, ignored: raw.length - r.upsertedCount });
});

// Désabonner / réabonner à la main : { optOut: true|false }
router.patch('/contacts/:id', async (req, res) => {
  if (!validId(req.params.id) || typeof req.body.optOut !== 'boolean') return res.status(400).json({ error: 'Requête invalide' });
  await Contact.updateOne({ _id: req.params.id }, { optOut: req.body.optOut, optOutAt: req.body.optOut ? new Date() : null });
  res.json({ ok: true });
});

router.delete('/contacts/:id', async (req, res) => {
  if (!validId(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide' });
  await Contact.deleteOne({ _id: req.params.id });
  res.json({ ok: true });
});

// Envoi : multipart (text, ids, all, force?, media?)
router.post('/send', uploadMedia, async (req, res) => {
  try {
    const text = String(req.body.text || '').trim();
    if (!text && !req.file) return res.status(400).json({ error: 'Message vide' });
    if (text.length > MAX_TEXT) return res.status(400).json({ error: `Message trop long (max ${MAX_TEXT} caractères)` });

    let media = req.file;
    if (media) {
      const real = sniffMedia(media.buffer);
      if (!real) return res.status(400).json({ error: 'Seuls les images (JPEG, PNG, WebP) et vidéos MP4 sont acceptées' });
      media = { ...media, mimetype: real }; // on utilise le vrai type, pas celui déclaré
    }

    const filter = { optOut: false };
    if (req.body.all !== 'true') {
      let ids;
      try { ids = JSON.parse(req.body.ids || '[]'); } catch { ids = null; }
      if (!Array.isArray(ids) || ids.length > 5000 || !ids.every(validId)) {
        return res.status(400).json({ error: 'Sélection invalide' });
      }
      filter._id = { $in: ids };
    }
    const contacts = await Contact.find(filter);
    if (!contacts.length) return res.status(400).json({ error: 'Aucun contact sélectionné (ou tous désabonnés)' });

    const r = await startSend({ contacts, text, media, force: req.body.force === 'true' });
    res.json({ started: true, total: r.total, skipped: r.skipped });
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Progression + état de la connexion (utile pour comprendre une déconnexion)
router.get('/status', async (req, res) => {
  res.json({
    ...job,
    whatsapp: connection.connected,
    blocked: connection.blocked,
    lastClose: connection.lastClose,
    hasLock: connection.hasLock,
  });
});

// Plafonds et consommation actuelle
router.get('/limits', async (req, res) => {
  const c = pacing.config();
  const used = await counts();
  res.json({ hourCap: c.hourCap, windowCap: c.dayCap, windowHours: c.windowHours, usedLastHour: used.hour, usedInWindow: used.day });
});

router.post('/cancel', (req, res) => res.json({ ok: true, wasRunning: cancelSend() }));

// Relancer la connexion après un blocage « session remplacée » (une fois l'autre session arrêtée)
router.post('/reconnect', async (req, res) => {
  try { await reconnect(); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
