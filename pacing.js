// Rythme d'envoi « humain » et plafonds. Fonctions pures, faciles à tester.
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;

const config = () => ({
  minDelayMs: num(process.env.WA_MIN_DELAY_S, 8) * 1000,
  maxDelayMs: num(process.env.WA_MAX_DELAY_S, 25) * 1000,
  hourCap: num(process.env.WA_HOURLY_CAP, 30),
  dayCap: num(process.env.WA_DAILY_CAP, 120),           // messages max par « fenêtre » (voir ci-dessous)
  windowHours: num(process.env.WA_CAP_WINDOW_H, 18),     // durée de la fenêtre glissante : 120 messages / 18 h par défaut
  maxConsecutiveFails: num(process.env.WA_MAX_FAILS, 3),
});

// Délai entre deux messages : moyenne de deux tirages = courbe en cloche, pas un rythme régulier
function betweenMessages(cfg = config()) {
  const a = rand(cfg.minDelayMs, cfg.maxDelayMs);
  const b = rand(cfg.minDelayMs, cfg.maxDelayMs);
  return Math.round((a + b) / 2);
}

// Taille d'un « lot » avant une vraie pause (comme quelqu'un qui repose son téléphone)
const batchSize = () => rand(8, 14);
const batchPauseMs = () => rand(90, 240) * 1000;

// Temps de « saisie » affiché au destinataire, proportionnel à la longueur du texte
function typingMs(text) {
  const len = String(text || '').length;
  return Math.min(6000, Math.max(1500, len * 35)) + rand(300, 900);
}

// Plafonds : jour = arrêt, heure = attente
function quota({ hour, day }, cfg = config()) {
  if (day >= cfg.dayCap) return { ok: false, stop: true, reason: `Plafond atteint (${cfg.dayCap} messages sur ${cfg.windowHours} h). Relancez plus tard avec la même sélection : les contacts déjà servis sont ignorés.` };
  if (hour >= cfg.hourCap) return { ok: false, stop: false, reason: `Plafond horaire atteint (${cfg.hourCap}/h). Reprise automatique.` };
  return { ok: true };
}

// {prenom} remplacé partout ; sans prénom on nettoie « Bonjour , » -> « Bonjour, »
function personalize(text, name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  let out = String(text).replace(/\{prenom\}/gi, first);
  if (!first) out = out.replace(/[ \t]+([,.])/g, '$1').replace(/[ \t]{2,}/g, ' ');
  return out.trim();
}

module.exports = { config, betweenMessages, batchSize, batchPauseMs, typingMs, quota, personalize };
