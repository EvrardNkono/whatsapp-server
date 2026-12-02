# Variables d'environnement (toutes facultatives)
WA_DATA_KEY=<longue phrase secrète>   # chiffre la session dans MongoDB (recommandé ; à ne JAMAIS perdre, sinon relier le téléphone)
WA_HOURLY_CAP=30                      # messages max par heure (attente automatique ensuite)
WA_DAILY_CAP=120                      # messages max par fenêtre (arrêt ensuite)
WA_CAP_WINDOW_H=18                    # durée de la fenêtre glissante, en heures (120 messages / 18 h)
WA_MIN_DELAY_S=8  WA_MAX_DELAY_S=25   # délai entre deux messages
WA_MAX_FAILS=3                        # échecs d'affilée avant arrêt

# Routes ajoutées (toutes protégées par la connexion admin)
GET  /api/whatsapp/limits       plafonds et consommation
POST /api/whatsapp/reconnect    relancer après un blocage « session remplacée »
PATCH /api/whatsapp/contacts/:id  { optOut: true|false }
POST /api/whatsapp/send         champ facultatif force=true pour renvoyer un message déjà envoyé

# Après déploiement : retirer les fichiers sensibles du suivi git
git rm -r --cached auth_local_backup 1791752546926_.env
git commit -m "Retire les fichiers sensibles du suivi"
