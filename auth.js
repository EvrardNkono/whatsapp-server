const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const WINDOW = 15 * 60 * 1000;
const attempts = new Map(); // ip -> { count, resetAt }

// Comparaison en temps constant, quelle que soit la longueur (on compare des empreintes)
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// Nettoyage régulier pour que la table ne grossisse pas indéfiniment
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of attempts) if (now > a.resetAt) attempts.delete(ip);
}, WINDOW).unref();

function tooMany(key, max) {
  const now = Date.now();
  const a = attempts.get(key) || { count: 0, resetAt: now + WINDOW };
  if (now > a.resetAt) { a.count = 0; a.resetAt = now + WINDOW; }
  attempts.set(key, a);
  return { blocked: a.count >= max, hit: () => { a.count++; }, clear: () => attempts.delete(key) };
}

function login(req, res) {
  const t = tooMany('login:' + req.ip, 5);
  if (t.blocked) return res.status(429).json({ error: 'Trop de tentatives, réessaie dans 15 minutes' });

  const given = (req.body && req.body.password) || '';
  const ok = !!process.env.WA_PASSWORD && safeEqual(given, process.env.WA_PASSWORD);
  if (!ok) {
    t.hit();
    return res.status(401).json({ error: 'Mot de passe incorrect' });
  }
  t.clear();
  const token = jwt.sign({ role: 'wa-admin' }, process.env.WA_JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });
  res.json({ token });
}

function requireAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  try {
    jwt.verify(token, process.env.WA_JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch {
    res.status(401).json({ error: 'Non autorisé' });
  }
}

// Pages de liaison/import : clé WA_SETUP_KEY (en-tête x-setup-key ou ?key=), comparée en temps constant,
// 10 essais ratés par IP et par 15 min. Toujours la même réponse 404 : on ne révèle pas que la page existe.
function setupAllowed(req) {
  const expected = process.env.WA_SETUP_KEY;
  if (!expected) return false;
  const t = tooMany('setup:' + req.ip, 10);
  if (t.blocked) return false;
  const given = req.headers['x-setup-key'] || req.query.key || '';
  if (safeEqual(given, expected)) return true;
  t.hit();
  return false;
}

module.exports = { login, requireAuth, setupAllowed, safeEqual };
