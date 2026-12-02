const mongoose = require('mongoose');

const ContactSchema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true }, // avec indicatif, sans +
  name: { type: String, default: '', maxlength: 60 },    // facultatif
  optOut: { type: Boolean, default: false },             // a répondu STOP ou a été désactivé à la main
  optOutAt: Date,
  lastStatus: { type: String, default: '' },             // sent / failed / invalid
  lastSentAt: Date,
  lastCampaign: { type: String, default: '' },           // empreinte du dernier message envoyé (anti-doublon)
  waExists: { type: Boolean, default: null },            // le numéro a-t-il WhatsApp ? (null = pas vérifié)
  waCheckedAt: Date,
}, { timestamps: true });

module.exports = mongoose.models.WaContact || mongoose.model('WaContact', ContactSchema);
