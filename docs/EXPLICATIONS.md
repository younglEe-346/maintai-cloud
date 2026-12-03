# MaintAI Cloud — Explications du projet

Ce document explique chaque partie du projet : **à quoi elle sert**, **comment elle
fonctionne**, **les fichiers concernés** et **pourquoi ce choix**. Il est écrit pour
pouvoir préparer la soutenance.

## 0. Vue d'ensemble

MaintAI Cloud est un logiciel en ligne (SaaS) de maintenance prédictive. Des usines
(les *organisations*) y connectent leurs machines-outils. Chaque machine envoie ses
mesures ; la plateforme estime le risque de panne, ouvre des alertes et explique
chaque décision au technicien.

```
 Machine / simulateur ──POST /api/v1/mesures (clé d'API)──►  API FastAPI ──► PostgreSQL
                                                              │  (mesures)
                                                              ▼
                                                      Redis (file de tâches)
                                                              │
                                                              ▼
                                         Worker Celery : modèle IA → prédictions,
                                         modes de panne, contributions, alertes
                                                              │
 Tableau de bord Streamlit ◄──── API (JWT) ◄──────────────────┘
```

| Service Docker | Rôle |
|---|---|
| `postgres` | base de données (organisations, machines, mesures, prédictions, alertes) |
| `redis` | file d'attente des tâches Celery |
| `migrate` | applique les migrations Alembic puis s'arrête |
| `api` | API REST FastAPI (documentation interactive : http://localhost:8000/docs) |
| `mailpit` | faux serveur mail de développement (e-mails visibles sur http://localhost:8025) |
| `worker` | worker Celery : calcule le risque, gère les alertes, réentraîne les modèles Pro |
| `dashboard` | tableau de bord Streamlit : http://localhost:8501 |
| `trainer` | (à la demande) entraîne le modèle commun : `docker compose run --rm trainer` |

**Pourquoi un worker séparé ?** Calculer le risque prend du temps (modèle + explications).
L'API répond tout de suite à la machine (« mesures reçues ») et le calcul se fait en
arrière-plan. Si beaucoup de machines envoient en même temps, on peut lancer plusieurs
workers.

---

## 1. Intelligence artificielle

### 1.1 À quoi ça sert
Pour chaque mesure, le modèle calcule :
1. la **probabilité de panne** (`Machine failure`) ;
2. la **décision** : alerte ou non, avec un seuil qui minimise le coût ;
3. le **mode de panne probable** (TWF, HDF, PWF, OSF) ;
4. les **contributions** : quelles mesures ont fait monter le risque.

### 1.2 Les données (AI4I 2020)
- Fichier `data/ai4i2020.csv` (UCI, DOI 10.24432/C5HS5C, licence CC BY 4.0). Il n'est
  pas dans Git (`.gitignore`) : chaque membre le télécharge.
- Mesuré sur le fichier : 10 000 lignes, **339 pannes (3,39 %)**, modes TWF 46,
  HDF 115, PWF 95, OSF 98, RNF 19.

**Écart avec la page UCI** (affiché par `ml/train.py`) : le sujet indique que la page
UCI annonce 120 TWF et 5 RNF, alors que le fichier en contient 46 et 19. Ce qu'on
constate dans le fichier :
- les 46 TWF sont toutes marquées `Machine failure = 1` ;
- **18 des 19 RNF ont `Machine failure = 0`** : le mode est noté mais la machine
  n'est pas déclarée en panne ;
- 9 pannes n'ont aucun mode renseigné ;
- 24 lignes ont plusieurs modes à la fois.

Ce que dit la page UCI (vérifié le 8 novembre 2026 sur
https://archive.ics.uci.edu/dataset/601/ai4i+2020+predictive+maintenance+dataset) :
- **TWF** : « the tool will be replaced of fail at a randomly selected tool wear time
  between 200 – 240 mins (120 times in our dataset). At this point in time, the tool
  is replaced 69 times, and fails 51 times ». Le « 120 » compte donc les **fins de
  vie de l'outil** (69 remplacements + 51 casses), pas les pannes. Seules les casses
  sont des pannes : la page en annonce 51, le fichier en marque 46 (5 de moins, écart
  que la page n'explique pas).
- **RNF** : « each process has a chance of 0,1 % to fail regardless of its process
  parameters. This is the case for only 5 datapoints ». Le fichier publié marque
  pourtant 19 lignes RNF, dont une seule avec `Machine failure = 1` : les étiquettes
  RNF du fichier ne correspondent pas à la description (ni 5, ni 19 pannes).
- **Machine failure** : « If at least one of the above failure modes is true, the
  process fails and the 'machine failure' label is set to 1. » Le fichier ne respecte
  pas toujours cette règle (18 RNF sans panne, 9 pannes sans mode).
- Les autres modes concordent : HDF 115, PWF 95, OSF 98 sur la page comme dans le fichier.

**Conséquence pour nous** : on prend la colonne `Machine failure` comme vérité pour le
risque, et on garde les modes tels qu'ils sont dans le fichier.

### 1.3 Comment ça fonctionne

**Variables d'entrée.** Les 5 mesures envoyées par la machine (températures air et
process, vitesse, couple, usure) + 3 variables physiques calculées :
- écart de température (process − air) → pannes de dissipation de chaleur (HDF) ;
- puissance = couple × vitesse angulaire → pannes de puissance (PWF) ;
- usure × couple → pannes de surcharge (OSF).

Ce calcul est **dans le pipeline scikit-learn** : l'entraînement et le worker
utilisent exactement le même code. La colonne `Type` (L/M/H) n'est pas utilisée car
les machines ne l'envoient pas.

**Modèle de risque.** On compare 3 modèles en validation croisée (5 blocs) sur 80 %
des données, puis on teste une seule fois sur les 20 % restants jamais vus.

| Modèle | PR-AUC (validation) | Coût (validation) |
|---|---|---|
| Régression logistique | 0,447 | 3 033 |
| **Random Forest (retenu)** | **0,869** | **1 378** |
| Gradient Boosting | 0,872 | 1 473 |

Test sur 20 % jamais vus : **PR-AUC 0,857** (le hasard ferait 0,034), **64 pannes
détectées sur 68**, 159 fausses alertes, coût 359 (contre 3 400 si on n'alerte jamais).

**Classes déséquilibrées.** `class_weight="balanced"` : pendant l'apprentissage, une
panne compte environ 30 fois plus qu'une ligne normale. On n'a **pas** créé de fausses
pannes (pas de SMOTE) : on ne fabrique pas de données.

**Pourquoi la PR-AUC et pas l'exactitude ?** Un modèle qui dit toujours « pas de
panne » a 96,6 % d'exactitude et ne sert à rien. La PR-AUC mesure si le modèle met les
vraies pannes en haut de la liste.

**Seuil de décision par le coût.** Coût = 50 × (pannes manquées) + 1 × (fausses
alertes). On teste tous les seuils possibles et on garde le moins cher. Le calcul est
fait sur des **probabilités hors-échantillon** : chaque ligne est notée par un modèle
qui ne l'a jamais vue (validation croisée). Sinon le modèle « connaît les réponses »,
ses probabilités sont trop sûres d'elles et le seuil serait faux.
Seuil obtenu : **0,022** (rappel 93 %). Il est bas parce qu'une panne manquée coûte
50 fois plus qu'une fausse alerte.

Ces probabilités hors-échantillon sont **sauvegardées avec le modèle** : si une usine
change son ratio de coût, on recalcule le seuil instantanément, sans réentraîner.

| Ratio | 10 | 20 | 50 | 100 |
|---|---|---|---|---|
| Seuil | 0,227 | 0,122 | 0,022 | 0,005 |
| Rappel | 85 % | 87 % | 93 % | 97 % |

**Modes de panne (multi-étiquette).** Un classifieur oui/non par mode, car une panne
peut avoir plusieurs modes. Un mode est gardé s'il est prévisible (PR-AUC > 5 × le
hasard) : PWF 1,00 ; HDF 0,99 ; OSF 0,89 ; TWF 0,10 (faible : la casse d'outil est en
partie aléatoire) ; **RNF exclu** (0,004, niveau du hasard : ce sont des pannes
aléatoires). Sur les vraies pannes du test, le mode le plus probable est le bon
**98 % du temps**. Le seuil de chaque mode maximise le F1 (le sujet ne donne pas de
coût pour un mauvais diagnostic).

**Contributions (explications).** Valeurs de Shapley exactes : on part d'une machine
« normale » (médiane des cycles sans panne) et on regarde de combien chaque mesure
réelle fait monter le risque, en moyenne sur tous les ordres possibles. Avec 5
mesures il n'y a que 32 combinaisons, donc le calcul est **exact** et ne demande pas
de librairie en plus. Propriété vérifiée : risque de référence + somme des
contributions = risque affiché. Exemple réel : « Couple 4.6 N·m (normal 39.9) :
+71 pts ; Vitesse 2861 tr/min (normal 1507) : +27 pts » pour une panne de puissance.

**Versions.** Chaque entraînement crée `models/risk_model_vN.joblib` (jamais écrasé)
et un rapport lisible `risk_model_vN.json`. Chaque prédiction en base garde le nom de
la version qui l'a produite. L'entraînement se fait **dans l'image Docker** pour avoir
exactement les mêmes versions de librairies que le worker (scikit-learn figé à 1.9.1).

### 1.4 Fichiers
| Fichier | Rôle |
|---|---|
| `ml/train.py` | script d'entraînement et rapport (données, comparaison, test, modes, contributions) |
| `app/ml/features.py` | les 5 mesures + 3 variables physiques |
| `app/ml/cost.py` | coût, seuil optimal, seuil F1 des modes |
| `app/ml/explain.py` | contributions (Shapley exact) et phrase pour le technicien |
| `app/ml/registry.py` | sauvegarde / chargement des versions |
| `app/ml/predictor.py` | utilisation du modèle par le worker |
| `models/` | modèles versionnés + rapports JSON |

### 1.5 Limites honnêtes
- Les chiffres du test reposent sur 68 pannes : un écart de quelques points n'est pas
  significatif.
- TWF est mal prévu ; RNF n'est pas prévisible du tout (c'est voulu par le jeu de données).
- Les contributions expliquent **le modèle**, pas la physique : sur une ligne isolée,
  la mesure mise en avant peut surprendre.

---

## 2. Réception des mesures (validation, déduplication, quarantaine)

### 2.1 À quoi ça sert
Les machines envoient leurs mesures par lots : `POST /api/v1/mesures` avec leur clé
d'API dans l'en-tête `x-api-key`. Le sujet demande de **valider** chaque mesure,
d'**ignorer les doublons** (même `message_id`) et de **rejeter avec une raison** les
valeurs physiquement impossibles.

### 2.2 Format d'un lot
```json
[
  {"message_id": "cnc1-000123", "timestamp": "2026-11-07T10:15:00Z",
   "air_temp": 298.1, "process_temp": 308.6, "rotational_speed": 1551,
   "torque": 42.8, "tool_wear": 0,
   "label": {"failure": false, "modes": []}}
]
```
- `message_id` (obligatoire) : identifiant unique donné par la machine.
- `timestamp` (optionnel) : heure de la mesure ; sinon l'heure de réception.
- `label` (optionnel) : **retour terrain** (la machine est-elle vraiment tombée en panne,
  et de quel mode ?). Il ne sert pas à la prédiction, seulement au réentraînement Pro.

### 2.3 Comment ça fonctionne
1. **Validation**, mesure par mesure (`app/services/validation.py`) :
   - format : champs présents, nombres, pas de NaN ni d'infini, date valide ;
   - **bornes physiques** : air 200–400 K, process 200–500 K, vitesse 0–10 000 tr/min,
     couple 0–500 N·m, usure 0–1 000 min.
2. Une mesure invalide va en **quarantaine** (table `quarantined_measures`) avec la
   mesure telle que reçue et la liste des raisons en français. Le reste du lot est
   quand même accepté. Consultation : `GET /api/v1/quarantaine`.
3. **Déduplication** : contrainte unique `(machine_id, message_id)` en base et
   insertion `ON CONFLICT DO NOTHING`. Si une machine renvoie un lot (coupure réseau,
   nouvel essai), les mesures déjà reçues sont ignorées et signalées dans `duplicates`.
4. L'API enregistre les mesures acceptées, puis confie au worker le calcul du risque
   (il reçoit seulement les identifiants des mesures, dans l'ordre d'arrivée).

Réponse (code **202 Accepted** = « reçu, traitement en cours ») :
```json
{"accepted": 1, "duplicates": ["cnc1-000122"],
 "rejected": [{"index": 2, "message_id": "cnc1-000124",
               "reasons": ["torque = -3 N·m : physiquement impossible (plage acceptée [0 ; 500] N·m)"]}]}
```

### 2.4 Pourquoi ces choix
- **Bornes larges** : on ne rejette que l'**impossible**. Une valeur **inhabituelle**
  (couple de 95 N·m) est acceptée : c'est justement au modèle de la juger dangereuse.
  Des bornes trop serrées feraient disparaître les mesures les plus intéressantes.
- **Quarantaine plutôt que suppression** : on garde la preuve de ce qui a été reçu et
  pourquoi c'est refusé ; le client peut corriger son capteur.
- **Doublons gérés par la base** (contrainte unique) et pas seulement par le code :
  même si deux lots identiques arrivent en même temps, la base n'en garde qu'un.
- **Mesures enregistrées par l'API** (et non plus par le worker) : une mesure reçue
  est en base même si le worker est arrêté ; elle sera traitée à son redémarrage.
- **Le même `message_id` sur deux machines différentes** est accepté : l'unicité est
  par machine.

### 2.5 Fichiers
| Fichier | Rôle |
|---|---|
| `app/services/validation.py` | format + bornes physiques, raisons en français |
| `app/api/v1/telemetry.py` | `POST /mesures`, `GET /quarantaine` |
| `app/api/v1/machines.py` | `GET /machines/{id}/mesures` : mesures + risque + explication |
| `migrations/versions/0003_…` | colonnes `message_id`, `label_*`, table de quarantaine |
| `tests/test_validation.py`, `tests/test_mesures.py` | 17 tests |

---

## 3. Alertes

### 3.1 Hystérésis : à quoi ça sert
Sans hystérésis, une alerte s'ouvrirait à chaque mesure à risque et se fermerait à la
mesure suivante : le technicien recevrait des dizaines d'alertes pour un seul problème.
Le sujet demande : **ouverture après K mesures au-dessus du seuil, fermeture sous un
seuil plus bas, une seule alerte ouverte par machine**.

### 3.2 Comment ça fonctionne
- **Seuil haut** = le seuil de coût du modèle (calculé pour le ratio de coût de l'usine).
- **Seuil bas** = `alert_close_factor` × seuil haut (0,5 par défaut).
- Deux compteurs par machine (`consecutive_high`, `consecutive_low`), gardés **en base**
  sur la machine : ils continuent d'un lot à l'autre et survivent à un redémarrage.

| Risque de la mesure | Effet |
|---|---|
| ≥ seuil haut | compteur haut + 1, compteur bas remis à 0 |
| < seuil bas | compteur bas + 1, compteur haut remis à 0 |
| entre les deux (zone morte) | les deux compteurs repartent à 0 |

- Pas d'alerte active et compteur haut ≥ K (`alert_open_k`, **1 par défaut**, voir 3.3) → **ouverture**.
- Alerte active et compteur bas ≥ K' (`alert_close_k`, 3 par défaut) → **fermeture**.
- Pendant l'alerte, on garde le **diagnostic du moment le plus grave** (risque maximal,
  mode probable, explication).

**Une seule alerte active par machine** est garantie par la base elle-même : un index
unique partiel `uq_alerts_one_active_per_machine` sur les alertes non fermées. Même si
deux workers se trompaient, la base refuserait la deuxième alerte. En plus, le worker
**verrouille la ligne de la machine** (`SELECT … FOR UPDATE`) pendant le traitement
d'un lot : deux lots de la même machine passent l'un après l'autre.

**Choix à justifier** : le sujet dit « fermeture sous un seuil plus bas ». Nous fermons
après K' mesures basses d'affilée (et pas une seule), pour qu'une mesure isolée ne
ferme pas une vraie alerte. Mettre `alert_close_k = 1` suit le sujet à la lettre.

**Test de bout en bout réalisé** (7 lots de vraies lignes AI4I, avec K = 3) : 2 hautes → rien ;
3ᵉ haute (dans un autre lot) → ouverture ; encore des hautes → toujours une seule
alerte ; 3 basses → fermeture ; « H L H H » → rien (le L remet à 0) ; 3ᵉ haute →
nouvelle alerte.

### 3.3 Pourquoi K = 1 par défaut (et pas 3)
Nous avons rejoué AI4I dans l'ordre du fichier avec les **vraies prédictions
hors-échantillon** du modèle, puis compté les pannes qui arrivent pendant qu'une alerte
est active :

| K (ouverture) | Alertes ouvertes | Pannes couvertes par une alerte |
|---|---|---|
| **1** | 434 | **327 / 339 (96 %)** |
| 2 | 128 | 150 / 339 (44 %) |
| 3 | 67 | 85 / 339 (25 %) |

Raison : AI4I contient des **cycles d'usinage indépendants**, pas une série temporelle
d'une même machine. Une panne est presque toujours **une seule** mesure à risque,
entourée de mesures normales. Exiger 3 mesures hautes d'affilée ferait rater 3 pannes
sur 4. Avec K = 1, l'hystérésis reste utile : une seule alerte par machine, fermeture
après 3 mesures basses, et 434 alertes au lieu de 1 097 (une par mesure à risque).
Sur de vraies machines, où une dégradation dure plusieurs mesures, une usine peut
monter K à 2 ou 3 : c'est un réglage par usine.

### 3.4 Acquittement
**À quoi ça sert.** Le technicien indique « j'ai vu l'alerte, je m'en occupe », avec son
nom et un commentaire. Les collègues savent que l'alerte est prise en charge.

**Comment ça fonctionne.** `POST /api/v1/alerts/{id}/acknowledge` avec
`{"comment": "outil changé"}` (le commentaire est facultatif, 2000 caractères au plus) :
- l'alerte passe de `OPEN` à `ACKNOWLEDGED` (« acquittée ») ; on enregistre le nom, le
  commentaire et l'heure. **Le nom vient du compte connecté**, pas de la requête :
  personne ne peut acquitter au nom d'un collègue ;
- une alerte acquittée **reste active** : le risque est toujours là. Elle ne crée pas
  de deuxième alerte et **se ferme seule** quand le risque redescend (hystérésis) ;
- acquitter une alerte déjà acquittée ou fermée → erreur **409** (conflit) ;
- l'alerte d'une autre usine → **404** (on ne révèle pas qu'elle existe).

`GET /api/v1/alerts?status=active` liste les alertes ouvertes ou acquittées ;
`status=OPEN|ACKNOWLEDGED|CLOSED` filtre un statut précis.

**Pourquoi acquitter ne ferme pas l'alerte ?** Fermer, c'est dire « le risque a
disparu » : seul le modèle peut le constater avec les nouvelles mesures. Acquitter,
c'est dire « un humain s'en occupe ». Mélanger les deux ferait disparaître des alertes
alors que la machine est toujours en danger.

### 3.5 Fichiers
| Fichier | Rôle |
|---|---|
| `app/services/hysteresis.py` | la règle, écrite comme une fonction pure (facile à tester) |
| `app/worker/tasks.py` | applique la règle mesure par mesure, crée / met à jour / ferme l'alerte |
| `app/api/v1/alerts.py` | liste, détail, acquittement |
| `migrations/versions/0004_…` | colonnes d'acquittement, K = 1 par défaut |
| `tests/test_hysteresis.py`, `tests/test_alertes.py` | 16 tests (règle + bout en bout par l'API) |

---

## 4. Utilisateurs, rôles et invitations

### 4.1 À quoi ça sert
Le sujet distingue plusieurs personnes dans une usine : le **responsable maintenance**
(configure machines, coûts, seuils) et le **technicien** (consulte le risque, acquitte
les alertes). Il demande des **rôles** (propriétaire, administrateur, membre) et
l'**invitation de collègues par e-mail**.

Avant, le compte *était* l'usine (e-mail et mot de passe sur l'organisation) : une seule
personne par usine. Maintenant il y a une table `users` : chaque personne a son compte,
appartient à une usine et a un rôle.

### 4.2 Qui peut faire quoi

| Action | Propriétaire | Administrateur | Membre (technicien) |
|---|---|---|---|
| Consulter machines, mesures, alertes, quarantaine | ✅ | ✅ | ✅ |
| Acquitter une alerte | ✅ | ✅ | ✅ |
| Déclarer une machine, gérer ses clés | ✅ | ✅ | ❌ |
| Inviter un membre | ✅ | ✅ | ❌ |
| Inviter un administrateur | ✅ | ❌ | ❌ |
| Retirer un membre | ✅ | ✅ | ❌ |
| Retirer un administrateur, changer un rôle | ✅ | ❌ | ❌ |
| Changer de plan d'abonnement | ✅ | ❌ | ❌ |

(Le propriétaire = la personne qui a inscrit l'usine. Son rôle ne peut pas être changé
ni retiré : une usine a toujours un propriétaire.)

### 4.3 Comment ça fonctionne
- **Inscription** `POST /auth/register` : crée l'usine (plan Gratuit) + son propriétaire.
- **Connexion** `POST /auth/login` : renvoie un **jeton JWT** signé qui contient
  l'identifiant de l'utilisateur. Chaque requête l'envoie dans
  `Authorization: Bearer …`. Le serveur vérifie la signature et retrouve l'utilisateur.
- **Contrôle des droits** dans `app/core/deps.py` : chaque route déclare ce qu'elle
  exige, par exemple `Depends(require_roles("owner", "admin"))`. Un rôle insuffisant
  → **403**. Pas de jeton ou jeton invalide → **401**.
- **Isolation des usines** : toutes les requêtes filtrent sur l'usine de l'utilisateur
  connecté. Une ressource d'une autre usine répond **404** (on ne révèle même pas
  qu'elle existe).
- **Mots de passe** hachés avec **bcrypt** (lent exprès : difficile à casser), 8
  caractères minimum.
- **Limite de tentatives de connexion** : les échecs sont comptés **par e-mail** dans
  Redis (clé `login_fail:<e-mail>`). Après **5 échecs en 15 minutes**, la connexion répond
  **429** (« Trop de tentatives, réessayez dans X minutes », en-tête `Retry-After`), même
  avec le bon mot de passe. Le compteur est vérifié **avant** bcrypt : un compte bloqué ne
  coûte aucun calcul. Un succès remet le compteur à zéro ; il s'efface seul après 15
  minutes. Les valeurs sont dans `LOGIN_MAX_FAILURES` et `LOGIN_WINDOW_MINUTES`.

**Invitation, étape par étape :**
1. `POST /org/invitations {"email", "role"}` : on crée un **jeton aléatoire** de 256 bits.
   En base on ne stocke que son **empreinte SHA-256** : quelqu'un qui lirait la base ne
   pourrait pas utiliser les invitations.
2. Un e-mail part avec le lien `http://localhost:5173/?invitation=<jeton>` (valable 7 jours) :
   il ouvre le front-end React (variable `FRONTEND_URL` ; le tableau de bord Streamlit sait
   aussi accepter ce lien si on remet `FRONTEND_URL=http://localhost:8501`).
   En développement, **Mailpit** reçoit l'e-mail : on le lit sur http://localhost:8025.
3. Le collègue ouvre le lien ; `GET /auth/invitations/{jeton}` affiche l'usine et le rôle.
4. `POST /auth/accept-invitation {"token", "full_name", "password"}` crée son compte.
   Le lien ne sert qu'**une fois** (409 ensuite), expire (410) et peut être annulé (404).

**Retirer un membre** : son compte est **désactivé** (pas supprimé), pour garder
l'historique (par exemple « alerte acquittée par Miloud »). Son jeton ne marche plus (401).

**Acquittement** : le nom enregistré vient maintenant **du compte connecté**, pas d'un
champ tapé à la main : on ne peut pas acquitter au nom de quelqu'un d'autre.

### 4.4 Pourquoi ces choix
- **JWT** : l'API n'a pas besoin de garder les sessions en mémoire ; plusieurs
  instances de l'API peuvent vérifier le même jeton.
- **SHA-256 pour le jeton d'invitation, bcrypt pour le mot de passe** : un mot de passe
  humain est court et devinable, il faut un hachage lent (bcrypt). Un jeton aléatoire
  de 256 bits est impossible à deviner : un hachage rapide suffit et permet de le
  retrouver directement en base.
- **Mailpit** : de vrais e-mails SMTP, visibles dans un navigateur, sans risque d'en
  envoyer à de vraies personnes. En production, il suffit de changer `SMTP_HOST`.
- **Migration sans perte** (0005) : chaque usine existante garde son compte, transformé
  en utilisateur propriétaire.

### 4.5 Fichiers
| Fichier | Rôle |
|---|---|
| `app/core/deps.py` | utilisateur connecté, usine, contrôle des rôles |
| `app/api/v1/auth.py` | inscription, connexion, `/me`, acceptation d'invitation |
| `app/api/v1/organization.py` | membres, rôles, invitations |
| `app/services/email.py` | envoi SMTP (Mailpit en développement) |
| `migrations/versions/0005_…` | tables `users` et `invitations`, reprise des comptes existants |
| `tests/test_roles.py` | 12 tests (droits, invitation, expiration, isolation) |

---

## 5. Plans d'abonnement et limites

### 5.1 À quoi ça sert
Le produit est vendu par abonnement. Le sujet fixe deux plans :

| Plan | Machines | Mesures par jour | Modèle | Export |
|---|---|---|---|---|
| Gratuit (`FREE`) | 2 | 10 000 | commun | ❌ |
| Pro (`PRO`) | 50 | 1 000 000 | réentraîné sur les données de l'usine | ✅ |

### 5.2 Comment ça fonctionne
- Les limites sont écrites **à un seul endroit** : `app/core/plans.py`.
- **Machines** : à la création, on compte les machines actives. Au-delà de la limite →
  **402** (« paiement requis ») avec un message clair. Archiver une machine
  (`DELETE /machines/{id}`) libère une place : elle n'envoie plus de mesures (401) mais
  son historique est gardé.
- **Mesures par jour** : un compteur **Redis** par usine et par jour UTC
  (`usage:measures:<usine>:<date>`).
  1. Avant d'enregistrer un lot, on **réserve** ses mesures valides (`INCRBY`).
  2. Si on dépasse la limite, on annule la réservation et on refuse **tout le lot** :
     **429** (« trop de requêtes ») avec l'en-tête `Retry-After` (secondes jusqu'à minuit UTC).
  3. Après l'enregistrement, on **rend** les doublons : ils ne consomment pas de quota.
  La clé expire seule après 2 jours.
- **Changer de plan** : `PUT /org/plan {"plan": "PRO"}`, réservé au **propriétaire**.
  Le paiement est **simulé** (pas de vrai paiement dans ce projet). Repasser en Gratuit
  est refusé (409) s'il y a plus de 2 machines actives.
- **Voir sa consommation** : `GET /org` renvoie le plan, les limites, le nombre de
  machines et de mesures du jour ; chaque réponse de `POST /mesures` contient aussi le quota.

### 5.3 Pourquoi ces choix
- **Redis pour le compteur** : `INCRBY` est **atomique**. Si deux lots arrivent en même
  temps, le compteur reste juste, sans verrou. Compter les lignes en base à chaque lot
  deviendrait lent à 1 million de mesures par jour.
- **Refuser tout le lot** plutôt qu'en accepter une partie : la machine sait qu'elle
  doit renvoyer le lot entier plus tard ; pas de lot « à moitié » à reconstituer.
- **402 pour les machines, 429 pour les mesures** : 402 dit « il faut un plan
  supérieur », 429 dit « trop pour aujourd'hui, réessayez plus tard ».

### 5.4 Fichiers
| Fichier | Rôle |
|---|---|
| `app/core/plans.py` | les deux plans et leurs limites |
| `app/services/usage.py` | compteur Redis du jour |
| `app/api/v1/telemetry.py` | contrôle du quota à la réception |
| `app/api/v1/machines.py` | limite de machines, archivage |
| `app/api/v1/organization.py` | `GET /org`, `PUT /org/plan` |
| `migrations/versions/0006_…` | anciennes valeurs de plan → `FREE` |
| `tests/test_plans.py` | 8 tests |

---

## 6. Clés d'API des machines (hachées, montrées une fois, révocables)

### 6.1 À quoi ça sert
Une machine n'a pas d'utilisateur ni de mot de passe : elle s'authentifie avec une
**clé d'API** envoyée dans l'en-tête `x-api-key`. Le sujet demande une clé par machine,
**affichée une seule fois** et **révocable**.

### 6.2 Comment ça fonctionne
- **Création** (`POST /machines`) : on génère une clé aléatoire de 192 bits
  (`maint_…`). La réponse la contient **une seule fois**, avec l'avertissement
  « Copiez cette clé maintenant ». En base, on ne garde que :
  - son **empreinte SHA-256** (`api_key_hash`) ;
  - ses 12 premiers caractères (`api_key_prefix`), pour reconnaître la clé dans la liste.
- **Réception des mesures** : on calcule l'empreinte de la clé reçue et on cherche la
  machine qui a cette empreinte. Clé inconnue, révoquée ou machine archivée → **401**.
- **Révoquer** (`POST /machines/{id}/api-key/revoke`) : par exemple si le boîtier de la
  machine est volé. Les mesures envoyées avec cette clé sont refusées.
- **Remplacer** (`POST /machines/{id}/api-key/rotate`) : nouvelle clé montrée une fois,
  l'ancienne cesse immédiatement de fonctionner.
- Seuls le propriétaire et l'administrateur gèrent les clés (le technicien : 403).

### 6.3 Pourquoi ces choix
- **Ne jamais stocker la clé en clair** : si la base fuit (sauvegarde perdue, injection
  SQL…), l'attaquant ne peut pas se faire passer pour les machines. C'est le même
  principe que pour les mots de passe.
- **SHA-256 et pas bcrypt** : bcrypt est lent exprès, utile pour des mots de passe
  humains faciles à deviner. Une clé aléatoire de 192 bits est impossible à deviner :
  SHA-256 suffit, et comme il donne toujours la même empreinte pour la même clé, on
  retrouve la machine **directement par index** (bcrypt obligerait à tester chaque machine).
- **Montrée une fois** : c'est la conséquence logique : on ne peut pas réafficher une
  clé qu'on ne connaît plus. On en génère une nouvelle si elle est perdue.
- **Migration 0007** : les clés existantes sont hachées **dans PostgreSQL**
  (`sha256()`), puis la colonne en clair est supprimée. Nous avons vérifié que
  PostgreSQL et Python donnent la même empreinte, et qu'une machine existante continue
  d'envoyer ses mesures après la migration. Cette migration est **irréversible** :
  on ne peut pas retrouver une clé à partir de son empreinte.

### 6.4 Fichiers
| Fichier | Rôle |
|---|---|
| `app/api/v1/machines.py` | création, liste, révocation, remplacement |
| `app/api/v1/telemetry.py` | authentification de la machine par empreinte |
| `app/core/security.py` | `hash_token` (SHA-256) |
| `migrations/versions/0007_…` | hachage des clés existantes |
| `tests/test_cles_api.py` | 7 tests |

---

## 7. Coûts et seuils réglables

### 7.1 À quoi ça sert
Le sujet : « le coût d'une panne manquée change le seuil optimal recalculé ». Une usine
où une panne coûte très cher (chaîne entière arrêtée) préfère beaucoup de fausses
alertes ; une petite usine préfère être dérangée moins souvent. Chaque usine règle :

| Réglage | Défaut | Sens |
|---|---|---|
| `cost_ratio` | 50 | une panne manquée coûte N fois une fausse alerte |
| `alert_open_k` | 1 | mesures hautes d'affilée pour ouvrir une alerte |
| `alert_close_k` | 3 | mesures basses d'affilée pour fermer |
| `alert_close_factor` | 0,5 | seuil bas = facteur × seuil haut |

### 7.2 Comment ça fonctionne
- `GET /org/settings` : les réglages, le **seuil haut** et le **seuil bas** calculés, et
  ce que ce seuil aurait donné sur les 10 000 probabilités hors-échantillon du modèle
  (pannes détectées, pannes manquées, fausses alertes).
- `PUT /org/settings` (propriétaire, administrateur) : enregistre et renvoie le
  **nouveau seuil, recalculé immédiatement**.
- `GET /org/settings/preview?cost_ratio=10` : aperçu sans enregistrer (pour un curseur
  dans le tableau de bord).
- Le recalcul ne réentraîne **rien** : le modèle est sauvegardé avec ses probabilités
  hors-échantillon (partie 1), on cherche simplement le seuil le moins cher pour le
  nouveau ratio. Le résultat est mis en cache.
- Le worker applique le seuil de l'usine à chaque lot, avec le modèle choisi par
  `app/ml/selection.py`.

| Ratio | 1 | 10 | 50 | 100 | 1 000 |
|---|---|---|---|---|---|
| Seuil | 0,375 | 0,227 | 0,022 | 0,005 | 0,002 |
| Pannes détectées | 82 % | 85 % | 93 % | 97 % | 98 % |
| Fausses alertes (sur 10 000) | 35 | 74 | 783 | 1 735 | 2 681 |

### 7.3 Pourquoi ces choix
- **Valeurs contrôlées** (422 sinon) : ratio > 0, K ≥ 1, facteur strictement entre 0 et 1
  (sinon le seuil bas dépasserait le seuil haut et l'hystérésis n'aurait plus de sens).
- **Cas limite trouvé et corrigé pendant les tests** : avec un ratio énorme (≥ 5 000),
  le seuil optimal devient 0 (« alerter sur tout »). La règle d'hystérésis refusait un
  seuil nul et le worker aurait planté. Elle accepte maintenant ce cas (l'alerte
  s'ouvre et ne se ferme jamais, ce qui est logique). Un test le vérifie.

### 7.4 Fichiers
| Fichier | Rôle |
|---|---|
| `app/api/v1/organization.py` | `GET/PUT /org/settings`, `/org/settings/preview` |
| `app/ml/predictor.py` | `threshold_info` : seuil + effets attendus, mis en cache |
| `app/ml/selection.py` | quel modèle utilise l'usine |
| `tests/test_reglages.py` | 11 tests |

---

## 8. Réentraînement du modèle de l'usine (plan Pro)

### 8.1 À quoi ça sert
Le modèle commun a appris sur AI4I. Les machines d'une usine peuvent se comporter
autrement. Le plan Pro permet de **réentraîner un modèle sur les données de l'usine**.
Le sujet : « tâche longue ; nouveau modèle candidat, promu s'il est meilleur ».

### 8.2 D'où viennent les étiquettes ?
Une mesure seule ne dit pas si la machine est tombée en panne. Les machines (ou la GMAO
de l'usine) peuvent envoyer avec leurs mesures un **retour terrain** optionnel :
`"label": {"failure": true, "modes": ["PWF"]}` (partie 2). Seules ces mesures
étiquetées servent au réentraînement. Le simulateur envoie les vraies étiquettes d'AI4I.

### 8.3 Comment ça fonctionne
1. `POST /org/models/retrain` (propriétaire ou administrateur, plan Pro sinon **402**) :
   crée une ligne `org_models` au statut `training` et lance une **tâche Celery**.
   L'API répond tout de suite (**202**) ; un deuxième réentraînement en même temps → 409.
2. Le worker (`app/ml/retraining.py`) :
   - récupère les mesures étiquetées de l'usine ; il en faut **au moins 500 dont 10
     pannes**, sinon statut `failed` avec un message qui explique quoi envoyer ;
   - met **25 % de côté** (jamais vus) et entraîne un **candidat** sur les 75 % restants,
     avec exactement la même méthode que le modèle commun (`app/ml/training.py`) ;
   - compare le candidat et le **modèle actuel** sur ces 25 %, avec le **ratio de coût
     de l'usine** ;
   - si le candidat **coûte moins cher** : il est réentraîné sur 100 % des données,
     sauvegardé dans `org_models/<id de l'usine>/risk_model_vN.joblib` et devient
     `active` (l'ancien passe `retired`) ; sinon il est `rejected`. Le message et toutes
     les métriques sont enregistrés.
3. `GET /org/models` : le modèle utilisé et l'historique des réentraînements.
4. `app/ml/selection.py` choisit le modèle : **Pro avec un modèle actif → le sien**,
   sinon le modèle commun. Le worker l'utilise pour les prédictions (son nom est
   enregistré avec chaque prédiction) et l'API pour calculer les seuils.

### 8.4 Pourquoi ces choix
- **Promu seulement s'il est meilleur, mesuré par le coût** : un réentraînement sur peu
  de données peut donner un modèle pire. On ne remplace jamais un modèle sans preuve.
- **Comparaison sur des données que le candidat n'a pas vues** : sinon le candidat
  gagnerait toujours (il « connaît les réponses »).
- **Tâche Celery** : l'entraînement prend ~30 s (bien plus avec beaucoup de données) ;
  une requête HTTP ne doit pas attendre aussi longtemps.
- **Isolation** : chaque usine a son dossier ; le modèle n'est jamais envoyé par l'API
  ni utilisé pour une autre usine (testé). Le worker écrit dans le volume Docker
  `org_models`, l'API le monte en **lecture seule**.
- **Un seul modèle actif par usine**, garanti par un index unique en base.

### 8.5 Résultat réel et limite honnête
Test de bout en bout sur la vraie plateforme : usine Pro, 1 500 vraies lignes AI4I
étiquetées (42 pannes), réentraînement en 27 s → **candidat rejeté** (coût 59 contre 14
pour le modèle commun).

C'est **attendu avec nos données de démonstration** : le modèle commun a été entraîné
sur tout AI4I, donc il a **déjà vu** ces 375 lignes de comparaison (sa PR-AUC dessus
vaut 1,0). La comparaison l'avantage. Avec de vraies données d'usine, jamais vues par
le modèle commun, la comparaison serait équitable. Le cas « promu » est vérifié par un
test automatique qui simule un modèle actuel mauvais.

### 8.6 Fichiers
| Fichier | Rôle |
|---|---|
| `app/ml/training.py` | méthode d'entraînement commune (modèle commun et modèles d'usine) |
| `app/ml/retraining.py` | données étiquetées, candidat, comparaison, promotion |
| `app/ml/selection.py` | quel modèle pour quelle usine |
| `app/worker/tasks.py` | tâche `retrain_org_model` |
| `app/api/v1/models_api.py` | `GET /org/models`, `POST /org/models/retrain` |
| `migrations/versions/0008_…` | table `org_models` |
| `tests/test_reentrainement.py` | 6 tests |

---

## 9. Export (plan Pro)

### 9.1 À quoi ça sert
Le plan Pro inclut l'**export** : l'usine récupère ses données pour les analyser
ailleurs (Excel, rapport qualité, GMAO).

### 9.2 Comment ça fonctionne
- `GET /api/v1/export/mesures.csv` : chaque mesure avec sa prédiction (risque, décision,
  seuil, version du modèle, mode probable, explication) et son retour terrain.
  Filtres optionnels : `machine_id`, `start`, `end` (dates ISO 8601).
- `GET /api/v1/export/alertes.csv` : toutes les alertes avec leur acquittement.
- Réservé au plan Pro (**402** sinon) et au propriétaire / administrateur (**403** pour
  un technicien).
- Toujours filtré sur l'usine connectée : demander la machine d'une autre usine renvoie
  un fichier vide.

### 9.3 Pourquoi ces choix
- **CSV** : le format que tout le monde sait ouvrir.
- **Séparateur `;` et BOM UTF-8** : Excel en français ouvre le fichier directement, avec
  les accents corrects (avec `,` il mettrait tout dans une seule colonne).
- **Envoi en flux** (`StreamingResponse` + `yield_per(1000)`) : les lignes sont lues et
  envoyées par paquets de 1 000. On peut exporter des centaines de milliers de mesures
  sans remplir la mémoire du serveur.

### 9.4 Fichiers
| Fichier | Rôle |
|---|---|
| `app/api/v1/export.py` | les deux exports CSV |
| `tests/test_export.py` | 6 tests |

---

## 10. Super-administrateur (équipe MaintAI)

### 10.1 À quoi ça sert
Le sujet : « Super-administrateur : équipe MaintAI ; suit les usines et les workers ».
C'est l'exploitant de la plateforme, pas un client.

### 10.2 Comment ça fonctionne
- **Création en ligne de commande, sur le serveur** (aucune route d'inscription) :
  ```
  docker compose exec api python -m app.cli create-superadmin --email admin@maintai.local --name "Équipe MaintAI"
  ```
  (le mot de passe est demandé au clavier). Il se connecte ensuite normalement
  (`POST /auth/login`). Son compte n'appartient à **aucune usine** (`is_superadmin = true`).
- `GET /api/v1/admin/organizations` : pour chaque usine, le plan, le nombre de membres,
  de machines (et la limite), les mesures du jour (et la limite), les alertes actives,
  l'heure de la dernière mesure, le modèle utilisé.
- `PUT /api/v1/admin/organizations/{id}/plan` : change le plan d'une usine (même règle
  que pour le propriétaire).
- `GET /api/v1/admin/workers` : les workers Celery qui répondent (`inspect().ping()`),
  leurs tâches en cours, leur nombre de processus, et le nombre de tâches en attente
  dans la file Redis.

### 10.3 Pourquoi ces choix
- **Pas de route pour devenir super-admin** : un tel compte peut tout voir ; il ne doit
  pouvoir être créé que par quelqu'un qui a déjà accès au serveur.
- **Des chiffres, pas les données** : le super-admin voit des compteurs, jamais les
  mesures ni les clés d'une usine. Les routes des usines lui répondent 403 (il n'a pas
  d'usine). Cela respecte la règle du sujet : une usine ne voit jamais les données d'une
  autre, et l'exploitant non plus sans raison.
- **Ce suivi a trouvé un vrai problème** : le worker lançait **20 processus** (un par
  cœur du processeur), chacun avec son propre exemplaire du modèle en mémoire (environ
  1 Go au total). Nous l'avons limité à 2 (`--concurrency=2`) : environ 460 Mo. Pour plus
  de charge, on lance plusieurs conteneurs worker plutôt que des dizaines de processus.

### 10.4 Fichiers
| Fichier | Rôle |
|---|---|
| `app/cli.py` | commande `create-superadmin` |
| `app/api/v1/admin.py` | usines, plan, workers |
| `app/core/deps.py` | `require_superadmin` |
| `tests/test_superadmin.py` | 6 tests |

---

## 11. Simulateur multi-usines

### 11.1 À quoi ça sert
Le sujet : « simulateur fourni par l'équipe qui rejoue AI4I sur les machines de
plusieurs usines en même temps ». Il sert à faire la démonstration et à vérifier que
la plateforme tient la charge et isole bien les usines.

### 11.2 Comment ça fonctionne
```
python -m simulator.stream_simulator setup      # crée les usines de démo
python -m simulator.stream_simulator run --labels --errors 0.02
python -m simulator.stream_simulator demo       # les deux d'un coup
```
- **`setup`** crée 3 usines par l'API, comme un vrai client :
  Casablanca (**Pro**, 3 machines), Rabat et Tanger (**Gratuit**, 2 machines chacune).
  Les comptes (e-mail, mot de passe) et les clés des machines (montrées une seule fois)
  sont enregistrés dans `simulator/config.json` (exclu de Git).
- **`run`** découpe les 10 000 lignes d'AI4I en tranches consécutives, une par machine,
  et lance **un thread par machine** : les 7 machines des 3 usines envoient **en même
  temps**, par lots (`--batch`, défaut 25) espacés de `--delay` secondes.
- Chaque mesure a un `message_id` unique (`nom de la machine-UDI`).
- `--labels` ajoute le **retour terrain** (vraies étiquettes AI4I) : il alimente le
  réentraînement Pro.
- `--errors 0.02` injecte **volontairement** 2 % de mesures impossibles (couple négatif,
  900 K…) et quelques doublons, pour montrer la quarantaine et la déduplication.
- Une machine dont la clé est révoquée (401) ou dont l'usine dépasse son quota (429)
  s'arrête et l'affiche.

### 11.3 Résultat réel
Démo sur la plateforme (1 400 lignes, 7 machines en parallèle, retour terrain, 2 %
d'erreurs) : **1 400 mesures acceptées, 27 doublons détectés, 32 mesures en
quarantaine**, 40 alertes ouvertes puis fermées (modes PWF, OSF, TWF), chaque usine ne
voit que ses machines.

### 11.4 Pourquoi ces choix
- **Passer par l'API publique** (inscription, plan, machines, mesures) : le simulateur
  teste la plateforme exactement comme un vrai client.
- **Threads** : l'envoi attend surtout le réseau ; des threads suffisent pour simuler
  plusieurs machines en même temps, sans complexité.
- **Aucune donnée inventée** : les mesures sont les vraies lignes AI4I ; seules les
  erreurs injectées sont fausses, et elles sont faites pour être rejetées.

### 11.5 Fichiers
| Fichier | Rôle |
|---|---|
| `simulator/stream_simulator.py` | `setup`, `run`, `demo` |
| `simulator/config.json` | comptes et clés de la démo (créé par `setup`, pas dans Git) |
| `tests/test_simulateur.py` | 4 tests (découpage, erreurs, rejeu de bout en bout) |

---

## 12. Tableau de bord (Streamlit)

### 12.1 À quoi ça sert
L'interface des utilisateurs : http://localhost:8501 (service Docker `dashboard`).

### 12.2 Ce qu'on y trouve
| Écran | Pour qui | Contenu |
|---|---|---|
| Connexion / inscription | tout le monde | se connecter, inscrire son usine ; le lien d'invitation (`?invitation=…`) ouvre le formulaire d'acceptation |
| 🚨 Alertes | tous | alertes actives **rafraîchies toutes les 5 s**, risque max, mode probable, explication, bouton **Acquitter** ; historique |
| 🏭 Machines | tous (gestion : responsables) | liste, courbe du **risque et du seuil**, courbes des mesures, mesures à risque avec leur explication ; déclarer une machine (clé montrée une fois), remplacer / révoquer la clé, archiver |
| 🎚️ Coûts et seuils | tous (modification : responsables) | curseur du ratio de coût avec **aperçu immédiat** du seuil, des pannes détectées et des fausses alertes ; réglages d'hystérésis |
| 👥 Équipe | tous (gestion : responsables) | membres, invitations, changement de rôle, retrait |
| 💳 Abonnement, IA, export | tous | consommation du plan, changement de plan (propriétaire), modèle utilisé, **réentraînement** (Pro), **export CSV** (Pro), quarantaine |
| Super-administrateur | équipe MaintAI | tableau des usines, changement de plan, état des workers |

### 12.3 Pourquoi ces choix
- **Le tableau de bord ne parle qu'à l'API**, comme n'importe quel client : il n'a aucun
  accès direct à la base. Toutes les règles (rôles, plans, isolation) sont appliquées
  par l'API ; un bouton caché dans l'interface n'est jamais la seule protection.
- **Streamlit** : une interface complète en Python, sans HTML ni JavaScript, adaptée à
  un projet de data science.
- **`st.fragment(run_every=5)`** : seule la zone des alertes se rafraîchit, pas toute la page.
- **Export généré à la demande** : sinon chaque affichage de la page téléchargerait toutes
  les données.

### 12.4 Vérification
- Test automatique `tests/test_dashboard.py` : la page se charge sans erreur (outil
  officiel `streamlit.testing.v1.AppTest`, sans navigateur).
- Vérifié contre la vraie API avec le même outil : connexion d'un propriétaire Pro (5
  onglets, seuil 2,2 %, 3/50 machines, aucune erreur), du super-administrateur (usines,
  workers) et message clair pour un mauvais mot de passe.

### 12.5 Fichiers
| Fichier | Rôle |
|---|---|
| `app_frontend.py` | tout le tableau de bord |
| `tests/test_dashboard.py` | test de chargement |

---

## 12 bis. Front-end React (interface JavaScript)

### 12 bis.1 À quoi ça sert
Une deuxième interface, demandée en JavaScript : une **application web React** qui
s'ouvre dans le navigateur (http://localhost:5173). Elle utilise **la même API** que le
tableau de bord Streamlit : elle n'a aucun accès direct à la base, toutes les règles
(rôles, plans, isolation des usines) restent appliquées par l'API.

Elle a été construite **un écran à la fois** (un commit par écran) :

| Étape | Écran | État |
|---|---|---|
| 1 | Inscription et connexion | ✅ fait |
| 2 | Liste des machines, ajout, clé d'API montrée une seule fois | ✅ fait |
| 3 | Alertes avec acquittement (nom + commentaire) | ✅ fait |
| 4 | Détail d'une machine : risque, mode de panne, contributions | ✅ fait |
| 5 | Réglages : coût d'une panne manquée, seuil, plan et usage | ✅ fait |
| 6 | Équipe : invitations et rôles | ✅ fait |
| + | Acceptation d'une invitation (lien reçu par e-mail) | ✅ fait |
| + | Gestion d'une machine : remplacer / révoquer la clé, archiver | ✅ fait |
| + | Écran du super-administrateur : usines et workers | ✅ fait |
| + | Mode sombre (bouton lune / soleil) | ✅ fait |

### 12 bis.2 Les outils, expliqués simplement
| Outil | Rôle, en une phrase |
|---|---|
| **React** | découpe l'écran en *composants* (un formulaire, un bouton…) qui se redessinent tout seuls quand leurs données changent |
| **TypeScript** | du JavaScript avec des *types* : l'éditeur signale une faute (champ mal nommé, texte non traduit) avant de lancer l'application |
| **Vite** | lance l'application en développement (rechargement instantané) et fabrique la version finale (`npm run build`) |
| **Tailwind CSS** | la mise en forme s'écrit directement dans les classes (`bg-surface`, `rounded-md`…) au lieu d'un gros fichier CSS |

**Aucune autre dépendance** : pas de bibliothèque de traduction, pas de routeur, pas de
client HTTP. `fetch` (intégré au navigateur) suffit pour appeler l'API, et un simple
dictionnaire suffit pour deux langues. Moins de dépendances = moins de choses à
comprendre, à mettre à jour et à sécuriser.

### 12 bis.3 Lancer le front-end
Prérequis : Node.js 20 ou plus, et l'API lancée (`docker compose up -d`).
```
cd frontend
npm install        # une seule fois : télécharge React, Vite, Tailwind dans node_modules/
npm run dev        # ouvre http://localhost:5173
```
Si une mise en forme manque après l'ajout d'un nouveau fichier (le projet est sur
OneDrive, qui peut gêner la surveillance des fichiers), arrêter `npm run dev` (Ctrl+C)
et le relancer.

L'adresse de l'API est `http://localhost:8000/api/v1` par défaut ; pour la changer,
copier `frontend/.env.example` en `frontend/.env` et modifier `VITE_API_URL`.

### 12 bis.4 Comment ça fonctionne
**Connexion (étape 1).**
1. L'utilisateur remplit le formulaire. Le navigateur vérifie d'abord les règles simples
   (e-mail valide, mot de passe de 8 caractères, nom d'usine de 2 à 100 caractères) :
   ce sont **les mêmes règles que l'API** (`RegisterIn` dans `app/api/v1/auth.py`), on
   prévient donc l'utilisateur sans attendre le serveur.
2. Le front-end appelle `POST /auth/register` (JSON) ou `POST /auth/login` (formulaire
   OAuth2 : `username` = e-mail). L'API répond avec un **jeton JWT**.
3. Le jeton est gardé dans le navigateur (`localStorage`) : l'utilisateur reste connecté
   s'il recharge la page. Il est ensuite envoyé à chaque requête dans l'en-tête
   `Authorization: Bearer <jeton>`.
4. Le front-end appelle `GET /auth/me` pour savoir qui est connecté (nom, rôle, usine, plan).
5. Si l'API répond un jour **401** (jeton expiré au bout de 24 h), l'utilisateur est
   déconnecté automatiquement et voit « Votre session a expiré : reconnectez-vous ».

**Machines (étape 2).** Adresse : `#/machines` (écran ouvert après la connexion).
1. La page charge **en même temps** la liste (`GET /machines`) et la consommation du plan
   (`GET /org`), puis affiche par exemple « 1 / 2 machines actives (plan Gratuit) ».
2. Le formulaire d'ajout n'est montré qu'au **propriétaire et aux administrateurs** ; un
   membre voit à la place une phrase qui explique pourquoi. Ce n'est qu'un confort :
   l'API refuse de toute façon (403) une création par un membre. Si la limite du plan
   est atteinte, le formulaire est remplacé par un message qui dit quoi faire.
3. `POST /machines` renvoie la machine **avec sa clé complète** : c'est la seule fois
   (l'API n'en garde que l'empreinte SHA-256). Une fenêtre s'ouvre avec la clé, un bouton
   **Copier**, et une case « J'ai copié la clé… » : le bouton Fermer (et la touche Échap)
   ne marche qu'une fois la case cochée, pour qu'on ne perde pas la clé par un clic distrait.
4. Dans la liste, seul le **début de la clé** est affiché (`maint_CpROeg…`), avec son état
   (en service / révoquée) : assez pour reconnaître une clé, inutile pour l'utiliser.
5. Liste vide : un cadre explique ce qu'est une machine et ce qu'on fera de la clé.

**Alertes (étape 3).** Adresse : `#/alerts`.
1. La page charge en parallèle les alertes actives (`GET /alerts?status=active`), les 20
   dernières alertes fermées (`status=CLOSED`) et la liste des machines (pour écrire
   « Tour CN 1 » au lieu d'un identifiant).
2. Elle **se recharge toute seule toutes les 10 secondes** (et avec le bouton
   « Actualiser ») : une nouvelle alerte apparaît sans rien toucher. L'heure de la
   dernière mise à jour est affichée. En quittant la page, le minuteur est arrêté.
3. Chaque alerte active montre la machine, l'état (ouverte en rouge, acquittée en
   orange), le risque à l'ouverture, le risque maximal, le dernier risque, le **mode de
   panne probable** en clair (ex. « surcharge mécanique (OSF) ») et l'explication du modèle.
4. **Acquitter** ouvre un petit formulaire : « Au nom de » affiche le nom du compte
   (non modifiable, car c'est l'API qui le prend dans le jeton) et un commentaire
   facultatif. Tout le monde peut acquitter, y compris un simple membre (technicien).
5. Si quelqu'un d'autre a acquitté entre-temps, l'API répond **409** : l'écran affiche
   « Alerte déjà acquittée par … » puis recharge la liste après 3 secondes.
6. Aucune alerte : un cadre explique que tout va bien et que la page se met à jour seule.

**Détail d'une machine (étape 4).** Adresse : `#/machines/<identifiant>` (clic sur le
nom d'une machine dans la liste).
1. La page charge les 200 dernières mesures avec leur prédiction
   (`GET /machines/{id}/mesures`) et se recharge toute seule toutes les 10 secondes.
2. **Graphique du risque** : un point par mesure, de la plus ancienne (à gauche) à la
   plus récente (à droite), de 0 à 100 %. La ligne pointillée rouge est le **seuil** ;
   les points au-dessus sont rouges (le modèle alerte). Le graphique est dessiné en SVG
   à la main (`RiskChart.tsx`, environ 80 lignes) : une bibliothèque de graphiques
   pèserait plus lourd que tout le reste de l'application pour une seule courbe.
3. On choisit une mesure en **cliquant sur le graphique** ou avec les boutons
   Précédente / Suivante / Dernière (utilisables au clavier). Par défaut, c'est la plus
   récente. La mesure choisie est retenue par son identifiant : quand de nouvelles
   mesures arrivent, la sélection ne saute pas sur une autre.
4. Pour cette mesure : le **risque** (vert sous le seuil, rouge au-dessus) ; le **mode de
   panne probable** et la probabilité de chacun des 4 modes prédictibles (barres ; en gras
   ceux qui dépassent leur propre seuil) ; les **contributions** de chaque mesure.
5. **Lire les contributions.** Une machine « normale » (valeurs de référence) a un risque
   de base. Chaque mesure ajoute des points (barre rouge, à droite) ou en retire (barre
   verte, à gauche) ; base + somme des points = risque affiché. Exemple réel (ligne AI4I
   161, panne OSF) : usure de l'outil 218 min au lieu de 107 → +38,8 pts ; couple 52,3 N·m
   au lieu de 39,9 → +32,4 pts ; … total 87,0 %. Ce sont les valeurs de Shapley de la
   section 1.
6. Machine sans mesure : un cadre explique comment en envoyer. Identifiant inconnu (ou
   machine d'une autre usine) : « Machine introuvable ».

**Gérer une machine (complément de l'étape 4).** En bas du détail d'une machine, le
propriétaire et les administrateurs ont trois actions, qui existaient dans l'API mais
pas dans l'interface :
- **Remplacer la clé** (`POST /machines/{id}/api-key/rotate`) : la nouvelle clé s'affiche
  une seule fois, dans la même fenêtre que lors de l'ajout ; l'ancienne ne marche plus.
- **Révoquer la clé** (`POST …/api-key/revoke`) : la clé est bloquée tout de suite (boîtier
  volé) ; un bandeau rouge le rappelle ensuite sur la page.
- **Archiver la machine** (`DELETE /machines/{id}`) : plus de mesures, une place du plan
  libérée, historique gardé.
Chaque action se fait **en deux clics** (`ConfirmAction.tsx`) : le premier explique ce
qui va se passer, le second confirme. Pas de fenêtre surgissante du navigateur.

**Réglages (étape 5).** Adresse : `#/settings`. Cinq blocs :
1. **Coût d'une panne manquée.** L'utilisateur tape le ratio « panne manquée ÷ fausse
   alerte » (la virgule française est acceptée : `0,5`) ou clique une valeur courante
   (1, 10, 50, 100, 1 000). **400 ms après la dernière frappe**, le front-end demande un
   aperçu à l'API (`GET /org/settings/preview?cost_ratio=…`), sans rien enregistrer, et
   affiche un tableau « réglage actuel / avec ce ratio » : seuil d'alerte, pannes
   détectées, pannes manquées, fausses alertes, alertes justifiées (sur les 10 000
   mesures de test du modèle). Une réponse arrivée trop tard (l'utilisateur a déjà tapé
   autre chose) est ignorée.
2. **Ouverture et fermeture des alertes** : mesures d'affilée pour ouvrir (1 à 50), pour
   fermer (1 à 50), facteur du seuil bas (entre 0 et 1, exclus), avec le seuil bas
   calculé en direct. Mêmes contrôles que l'API (`SettingsIn`).
3. **Enregistrer** (`PUT /org/settings`) : l'API renvoie le nouveau seuil, affiché dans
   un message vert ; le worker l'applique aux mesures suivantes.
4. **Plan et consommation** (`GET /org`) : machines actives et mesures du jour, avec une
   barre (bleue, orange à 80 %, rouge à 100 %), et les fonctions incluses. Le
   **propriétaire** peut changer de plan (`PUT /org/plan`, paiement simulé). Repasser en
   Gratuit avec plus de 2 machines actives est refusé (409) : le message du serveur
   explique quoi faire. Après un changement, le profil est relu (`refreshMe`).
5. **Export CSV** (Pro, propriétaire et administrateurs) et **modèle d'IA** (modèle
   utilisé, réentraînement en Pro, derniers résultats relus toutes les 10 s).
Un membre voit tout en lecture seule (champs grisés, une phrase explique pourquoi).

**Télécharger un fichier protégé.** Un simple lien `<a href=".../export/mesures.csv">`
n'enverrait pas le jeton. `downloadFile` (dans `api.ts`) récupère donc le fichier avec
`fetch` (avec l'en-tête `Authorization`), puis le « clique » depuis la mémoire du
navigateur (`URL.createObjectURL`).

**Équipe (étape 6).** Adresse : `#/team`.
1. Un rappel « Qui peut faire quoi ? » (propriétaire, administrateur, membre).
2. **Inviter un collègue** (propriétaire et administrateurs) : e-mail + rôle. Le rôle
   « administrateur » est grisé pour un administrateur (seul le propriétaire peut en
   inviter, comme dans l'API). Si le serveur d'e-mails ne répond pas, l'API le dit
   (`email_sent: false`) et l'écran l'explique.
3. **Membres** (`GET /org/members`) : nom, e-mail, « (vous) », date d'arrivée. Le
   **propriétaire** change un rôle avec une liste déroulante (`PATCH /org/members/{id}`,
   enregistré tout de suite) ; un membre est retiré en deux clics (`DELETE`).
   Les boutons suivent les règles de l'API : jamais sur le propriétaire ni sur
   soi-même, et un administrateur ne retire que des membres.
4. **Invitations envoyées** (`GET /org/invitations`) : état calculé à partir des dates
   (en attente, acceptée, annulée, expirée) et bouton « Annuler l'invitation ».
5. Un membre voit seulement la liste de l'équipe.

**Accepter une invitation.** Le lien de l'e-mail est maintenant
`http://localhost:5173/?invitation=<jeton>` (variable `FRONTEND_URL`).
1. Au chargement, `App.tsx` voit `?invitation=` dans l'adresse et affiche la page
   d'acceptation avant tout le reste.
2. `GET /auth/invitations/{jeton}` donne l'usine, l'e-mail (non modifiable) et le rôle.
   Lien inconnu ou annulé (404), expiré (410) ou déjà utilisé (409) : une phrase claire
   dit quoi faire, avec un bouton vers la connexion.
3. Le collègue choisit son nom et son mot de passe (mêmes règles que l'inscription) ;
   `POST /auth/accept-invitation` renvoie un jeton : il est connecté directement.
4. Le jeton d'invitation est **retiré de l'adresse** (`history.replaceState`) pour ne pas
   rester dans l'historique du navigateur.
5. Déjà connecté avec un autre compte : la page propose de se déconnecter d'abord.

**Super-administrateur.** Son compte n'a pas d'usine : au lieu des 6 écrans, il voit
« Suivi de la plateforme » (`AdminPage.tsx`) : les workers Celery qui répondent
(`GET /admin/workers`, avec un bandeau rouge si aucun ne répond), puis un tableau des
usines (`GET /admin/organizations`) : plan (changeable en deux clics), membres,
machines et mesures du jour avec leurs barres, alertes actives, dernière mesure.
Comme dans l'API, il ne voit que des compteurs, jamais les mesures d'une usine.

**Mode sombre.** Bouton lune / soleil en haut à droite (aussi sur l'écran de connexion).
1. Les écrans n'utilisent pas de couleur « brute » (`slate-200`, `red-50`) mais des
   couleurs **qui ont un sens** : `bg-surface` (carte), `text-ink-muted` (texte discret),
   `border-line`, `bg-danger-soft`… Elles sont définies dans `src/index.css` comme
   **variables CSS**, une fois pour le clair (`:root`) et une fois pour le sombre (`.dark`).
2. Changer de thème = ajouter ou retirer la classe `dark` sur `<html>` (`theme.tsx`) :
   aucun écran n'a besoin de le savoir, même le graphique SVG suit.
3. Au premier passage, le thème suit le **réglage du système** ; dès que l'utilisateur
   clique, son choix est retenu (`localStorage`, clé `maintai.theme`).
4. Un petit script dans `index.html` applique le thème **avant** l'affichage : sinon la
   page apparaîtrait blanche une fraction de seconde en mode sombre.
5. Contrastes vérifiés dans les deux thèmes (texte au moins 4,5 fois plus clair ou plus
   foncé que son fond, règle d'accessibilité WCAG AA).

**Rafraîchissement automatique.** Les écrans Alertes, Détail d'une machine, modèle d'IA
et super-administrateur se rechargent seuls grâce à `usePolling` (`src/hooks.ts`) : pas
d'appel quand l'onglet est caché, rechargement immédiat quand on y revient, et jamais
deux chargements en même temps si l'API est lente.

**API éteinte au chargement.** Si l'API ne répond pas quand on rouvre la page,
l'utilisateur **n'est pas déconnecté** (son jeton est peut-être encore bon) : un écran
explique le problème avec un bouton « Réessayer ». Seule une vraie réponse 401 efface
le jeton.

**Ajout à l'API pour cet écran.** `GET /machines/{id}/mesures` renvoyait déjà le risque,
le seuil, le mode probable et les contributions. Il renvoie maintenant aussi ce que le
worker avait déjà calculé et gardé en base : `mode_probabilities` (probabilité de chaque
mode), `flagged_modes`, `base_risk` (risque d'une machine normale) et `reference`
(valeurs normales). Rien n'est retiré : le tableau de bord Streamlit marche toujours.

**Navigation sans bibliothèque.** L'écran affiché est écrit après le `#` de l'adresse
(`#/machines`). `src/router.ts` (30 lignes) lit ce `#` et écoute ses changements : le
bouton « Précédent » marche et recharger la page garde l'écran. Un routeur complet
(React Router) n'apporterait rien de plus pour 6 écrans.

**Dates.** L'API renvoie des dates UTC sans fuseau (`2026-11-10T23:49:00`). Lue telle
quelle, JavaScript la prendrait pour une heure *locale* : `parseApiDate` ajoute le `Z`
(UTC), puis la date est affichée à l'heure et dans la langue de l'utilisateur.

**Erreurs lisibles.** Toute erreur de l'API devient une `ApiError` avec un *type*
(réseau, non connecté, rôle insuffisant, limite du plan, champ invalide…). L'écran
affiche une phrase claire pour ce type, puis le message exact du serveur. Si l'API est
éteinte, le message dit quoi faire (`docker compose up -d`).

**Deux langues.** `src/locales/fr.ts` et `src/locales/en.ts` contiennent un dictionnaire
français et un anglais avec **les mêmes clés** ; TypeScript refuse de compiler si une
traduction manque. `src/i18n.tsx` fournit `t()` et les formats de date et de nombre. Le bouton
en haut à droite change de langue, le choix est retenu. L'API répond en français : les
messages connus (mauvais mot de passe, e-mail déjà utilisé…) sont traduits en anglais,
les autres sont affichés tels quels.

**CORS.** Un navigateur refuse qu'une page de `localhost:5173` lise les réponses de
`localhost:8000` (autre port = autre *origine*), sauf si l'API l'autorise. L'API autorise
**seulement** les adresses listées dans `ALLOWED_ORIGINS` (par défaut
`http://localhost:8501,http://localhost:5173`), jamais `*`. Elle n'accepte aussi que
les méthodes utilisées (GET, POST, PUT, PATCH, DELETE) et deux en-têtes
(`Authorization`, `Content-Type`), et **pas de cookies** : le jeton voyage dans
l'en-tête. Vite est réglé sur ce port précis (`strictPort`) : s'il est déjà pris, Vite
s'arrête au lieu de prendre un autre port que l'API refuserait.

### 12 bis.5 Pourquoi ces choix
- **Le jeton dans `localStorage`** : simple, et la session survit au rechargement. Le
  risque connu : un script malveillant injecté dans la page pourrait le lire (attaque
  *XSS*). React échappe tout le texte affiché et on n'insère jamais de HTML brut, ce
  qui limite ce risque ; l'alternative (cookie `HttpOnly`) demanderait de changer
  l'authentification de l'API.
- **Fenêtre native `<dialog>`** pour la clé : le navigateur gère seul le fond grisé,
  le focus et la touche Échap, sans bibliothèque.
- **Copie de la clé** : `navigator.clipboard` d'abord ; s'il est refusé (certains
  navigateurs intégrés), l'ancienne méthode `execCommand("copy")` ; sinon la clé reste
  sélectionnée et le message dit de faire Ctrl+C.
- **Le front-end appelle l'API directement** (et non via un proxy de Vite) : c'est ce
  qui se passera en production, et cela vérifie vraiment le réglage CORS.
- **Couleurs par variables CSS** plutôt que `dark:` sur chaque classe : un seul endroit
  à modifier pour changer une couleur, et un nouvel écran est sombre « gratuitement ».
- **Actions en deux clics** (`ConfirmAction`) plutôt que `window.confirm` : le texte
  d'explication est traduit, stylé, et l'erreur de l'API s'affiche au même endroit.
- **Liens d'invitation vers le front-end React** (`FRONTEND_URL=http://localhost:5173`) :
  le tableau de bord Streamlit sait toujours accepter le même lien si on remet 8501.
- **Les boutons cachés ne sont qu'un confort** : un membre ne voit pas « Inviter », mais
  c'est l'API qui refuse vraiment (403). Le front-end n'est jamais la sécurité.

### 12 bis.6 Vérification
- `npm run build` : TypeScript vérifie tout le code, puis Vite fabrique la version finale.
- Test de l'API `tests/test_securite.py::test_cors_autorise_le_front_end_react` : le
  front-end est autorisé, un en-tête inconnu est refusé, pas de cookies.
- Test de l'API `tests/test_cles_api.py::test_nom_de_machine_obligatoire` : un nom de
  machine vide, fait d'espaces ou trop long est refusé (avant, l'API acceptait un nom vide).
- Essai réel dans le navigateur contre l'API Docker : inscription, déconnexion,
  reconnexion, mauvais mot de passe, passage en anglais, session expirée ; machines :
  liste vide, nom vide, ajout, copie de la clé, fermeture bloquée avant la case, limite
  du plan Gratuit (2/2), deux ajouts d'affilée, largeur de téléphone ; alertes : vraies
  alertes créées par le worker à partir de lignes AI4I en panne (PWF, OSF), apparition
  automatique d'une nouvelle alerte, acquittement avec commentaire, conflit 409 (alerte
  acquittée par quelqu'un d'autre juste avant), historique, anglais, téléphone ; détail
  d'une machine : courbe de 61 vraies mesures AI4I (3 pannes visibles), clic sur un pic
  (OSF, contributions dont la somme redonne le risque), sélection gardée quand de
  nouvelles mesures arrivent, machine sans mesure, identifiant inconnu, anglais, téléphone.
- Test de l'API `tests/test_mesures.py::test_lot_valide_accepte_et_risque_calcule` : probabilités
  des modes (PWF en tête pour une panne PWF), et base + contributions = risque.
- Essai réel des compléments : remplacer / révoquer la clé et archiver une machine ;
  réglages (aperçu du ratio 10 = seuil 22,7 %, 85,3 % de pannes détectées, 74 fausses
  alertes, comme le tableau de la section 7 ; valeur invalide refusée ; enregistrement) ;
  refus du plan Gratuit avec 5 machines ; export CSV (réponse 200 `text/csv` depuis
  5173) ; réentraînement sans données étiquetées (échec expliqué) ; invitation envoyée,
  lien lu dans Mailpit, page d'acceptation, connexion du nouveau membre, vues en lecture
  seule du membre, changement de rôle, retrait, annulation d'une invitation, lien déjà
  utilisé ; écran du super-administrateur (workers, usines, changement de plan) ; mode
  sombre et mode clair sur tous les écrans.
  
**Tests automatisés du front-end.**

Les tests de l'interface React sont regroupés dans `frontend/src/__tests__/`. Ils utilisent Vitest et React Testing Library pour vérifier le comportement des composants et des pages.

Depuis le dossier `frontend/`, après l'installation des dépendances (`npm install`), trois commandes permettent de vérifier le front-end :

```bash
npm test              # exécute les tests automatisés avec Vitest
npm run typecheck     # vérifie les types TypeScript
npm run build         # vérifie TypeScript puis génère la version de production
```

Avant de proposer une modification, il est recommandé d'exécuter ces trois commandes. Les tests Python du back-end restent indépendants et se lancent séparément avec `pytest`.

### 12 bis.7 Fichiers
| Fichier | Rôle |
|---|---|
| `frontend/package.json` | dépendances et commandes (`dev`, `build`) |
| `frontend/vite.config.ts` | Vite + React + Tailwind, port 5173 fixe |
| `frontend/src/api.ts` | **tous** les appels à l'API, jeton, erreurs |
| `frontend/src/auth.tsx` | session : connexion, inscription, déconnexion, expiration |
| `frontend/src/i18n.tsx` | fonction `t()`, formats de date et de nombre, messages d'erreur |
| `frontend/src/locales/fr.ts`, `en.ts` | textes français et anglais (mêmes clés) |
| `frontend/src/theme.tsx`, `src/index.css` | thème clair / sombre et couleurs par variables CSS |
| `frontend/src/hooks.ts` | `usePolling` (rafraîchissement) et `useTimeout` |
| `frontend/src/components/ui.tsx` | boutons, champs, cartes, pastilles, barres, messages, chargement |
| `frontend/src/components/ConfirmAction.tsx` | action importante en deux clics |
| `frontend/src/components/ThemeToggle.tsx` | bouton lune / soleil |
| `frontend/src/pages/SettingsPage.tsx` | écran 5 : réglages, plan, export, modèle |
| `frontend/src/pages/TeamPage.tsx` | écran 6 : membres, rôles, invitations |
| `frontend/src/pages/AcceptInvitationPage.tsx` | page ouverte par le lien d'invitation |
| `frontend/src/pages/AdminPage.tsx` | écran du super-administrateur |
| `frontend/src/pages/AuthPage.tsx` | écran 1 : connexion et inscription |
| `frontend/src/pages/MachinesPage.tsx` | écran 2 : liste et ajout des machines |
| `frontend/src/components/NewKeyDialog.tsx` | fenêtre qui montre la clé une seule fois |
| `frontend/src/pages/AlertsPage.tsx` | écran 3 : alertes actives, acquittement, historique |
| `frontend/src/pages/MachineDetailPage.tsx` | écran 4 : détail d'une machine |
| `frontend/src/components/RiskChart.tsx` | graphique du risque en SVG |
| `frontend/src/router.ts` | navigation par l'adresse (`#/machines`, `#/machines/<id>`, `#/alerts`, `#/settings`, `#/team`) |
| `frontend/src/App.tsx` | en-tête (menu, langue, déconnexion) et choix de l'écran |

---

## 13. Tests et sécurité

### 13.1 Comment lancer les tests
```
bash scripts/verifier.sh               # démarre tout + tests dans Docker (comme l'équipe)
TESTS=local bash scripts/verifier.sh   # pareil, tests avec le venv local (moins de mémoire)
docker compose --profile tools run --rm --build tests   # seulement les tests
```
**104 tests** (pytest). Les tests d'intégration utilisent une **vraie base PostgreSQL**
séparée (`maintai_test`, recréée à chaque lancement ; refus de démarrer si le nom ne
finit pas par `_test`), Redis (base 15) et le **vrai modèle** ; les tâches Celery
s'exécutent directement dans le processus de test. Les mesures envoyées sont de
**vraies lignes AI4I**.

### 13.2 Chaque exigence du sujet est testée

| Exigence du sujet | Tests |
|---|---|
| Déclarer une machine, clé affichée une seule fois, révocable | `test_cles_api.py` (7) |
| Lots de mesures : validation, déduplication par `message_id`, rejet motivé | `test_validation.py` (9), `test_mesures.py` (8) |
| Risque calculé par le worker, enregistré avec la version du modèle | `test_mesures.py`, `test_reentrainement.py` |
| Seuil qui minimise le coût (ratio 50 modifiable) | `test_cost.py` (3), `test_reglages.py` (11) |
| Hystérésis, une seule alerte ouverte par machine | `test_hysteresis.py` (13), `test_alertes.py` (3) |
| Acquittement par un technicien | `test_alertes.py`, `test_roles.py` |
| Rôles propriétaire / administrateur / membre, invitation par e-mail | `test_roles.py` (12) |
| Plans Gratuit / Pro et leurs limites | `test_plans.py` (8) |
| Réentraînement Pro, candidat promu s'il est meilleur | `test_reentrainement.py` (6) |
| Export (Pro) | `test_export.py` (6) |
| Super-administrateur : usines et workers | `test_superadmin.py` (6) |
| Simulateur multi-usines | `test_simulateur.py` (4) |
| Une usine ne voit jamais les données d'une autre | `test_securite.py` (5) + un test d'isolation dans presque chaque fichier |
| Tableau de bord | `test_dashboard.py` (1) |

### 13.3 Sécurité : ce qui est en place
| Risque | Protection |
|---|---|
| Lire les données d'une autre usine | filtre systématique sur l'usine de l'utilisateur ; 404 sur les identifiants d'une autre usine (testé route par route) |
| Deviner un mot de passe en boucle | **5 échecs en 15 minutes** par e-mail, puis **429** avec `Retry-After` (compteur Redis, testé dans `tests/test_limite_connexion.py`) |
| Vol de la base | mots de passe **bcrypt** ; clés d'API et jetons d'invitation stockés en **SHA-256** uniquement |
| Jeton falsifié ou expiré | JWT signé avec `SECRET_KEY`, durée limitée (24 h) ; 401 (testé) |
| Action non autorisée | rôle vérifié par l'API sur chaque route (403), pas seulement caché dans l'interface |
| Clé secrète dans le code | `SECRET_KEY` lue dans l'environnement (fichier `.env`, jamais commité) ; avertissement si la clé de développement est utilisée |
| Site web malveillant qui appelle l'API | **CORS** limité à `ALLOWED_ORIGINS` (tableau de bord et front-end React, adresses précises) au lieu de `*`, méthodes et en-têtes listés, pas de cookies (testé) |
| Données absurdes ou attaque par gros lots | validation, bornes physiques, 1 000 mesures maximum par lot, quotas par plan |

### 13.4 Fichiers
`tests/` (15 fichiers), `tests/conftest.py` (base de test), `tests/helpers.py`
(inscription, invitation, envoi de vraies lignes AI4I), `scripts/verifier.sh`,
`.env.example`.

---

## Annexe A. Base de données et migrations (Alembic)

**À quoi ça sert.** Au début, les tables étaient créées par `Base.metadata.create_all`,
qui sait créer une table mais **ne modifie jamais une table existante**. Dès qu'on
ajoute une colonne, les bases déjà créées (la tienne, celles de l'équipe) seraient
cassées. Alembic enregistre chaque modification du schéma dans un fichier numéroté
(une *migration*) et sait mettre n'importe quelle base à jour.

**Comment ça fonctionne.**
- `migrations/versions/0001_schema_initial.py` : le schéma de départ (vérifié identique
  à la base existante avec `alembic check`).
- Chaque étape suivante ajoute une migration (`0002_…`, `0003_…`).
- Le service Docker `migrate` lance `python -m app.db.migrate` à chaque `docker compose up`,
  **avant** l'API et le worker (`depends_on: service_completed_successfully`).
- Une base créée avant Alembic est reconnue (tables présentes mais pas de table
  `alembic_version`) : elle est marquée en version 0001 puis mise à jour.
- Ajouter une migration après avoir modifié `app/models/models.py` :
  `alembic revision --autogenerate -m "description"`, puis relire le fichier généré.

**Pourquoi.** C'est l'outil standard avec SQLAlchemy, et chaque changement de schéma
devient traçable dans Git.

## Annexe B. Vérification avant chaque commit

`bash scripts/verifier.sh` :
1. `docker compose up -d --build` (toute la plateforme) ;
2. lance les tests dans l'image Docker (`docker compose --profile tools run --rm --build tests`),
   sur une base séparée `maintai_test` pour ne jamais toucher aux vraies données
   (`TESTS=local bash scripts/verifier.sh` : tests avec le venv local, moins de mémoire) ;
3. vérifie que `migrate` s'est terminé sans erreur et que `api`, `worker`, `postgres`,
   `redis` tournent ;
4. vérifie que l'API répond.

---

## Questions probables à la soutenance (et réponses)

### Intelligence artificielle

**1. Pourquoi ne pas utiliser l'exactitude (accuracy) ?**
Avec 3,39 % de pannes, un modèle qui répond toujours « pas de panne » a 96,6 %
d'exactitude et ne détecte rien. On utilise la **PR-AUC** (le hasard fait 0,034, nous
0,857 sur des données jamais vues) et le **coût** (50 × pannes manquées + fausses alertes).

**2. Comment gérez-vous le déséquilibre des classes ?**
`class_weight="balanced"` (une panne pèse ~30 fois plus pendant l'apprentissage), une
validation croisée **stratifiée** (chaque bloc garde 3,4 % de pannes), et surtout un
**seuil choisi par le coût** au lieu de 0,5. Pas de SMOTE : nous ne fabriquons pas de données.

**3. Pourquoi le seuil vaut 0,022 et pas 0,5 ?**
Parce qu'une panne manquée coûte 50 fois une fausse alerte : il est rationnel d'alerter
dès un risque faible. On teste tous les seuils et on garde le moins cher. Résultat :
93 % des pannes détectées, environ 2,5 fausses alertes par vraie panne.

**4. Pourquoi calculer le seuil sur des probabilités hors-échantillon ?**
Un modèle prédit trop bien les lignes qu'il a apprises (probabilités proches de 0 ou 1).
Un seuil choisi dessus serait faux en conditions réelles. Avec la validation croisée,
chaque probabilité vient d'un modèle qui n'a jamais vu la ligne.

**5. Pourquoi un Random Forest ?**
Nous avons comparé 3 modèles avec le même protocole : régression logistique (coût 3 033),
Random Forest (1 378), Gradient Boosting (1 473). Le Random Forest a le coût le plus bas.
La régression logistique échoue car les pannes ont des formes non linéaires (puissance
trop basse **ou** trop haute ; chaleur = écart faible **et** vitesse basse).

**6. Comment expliquez-vous une décision ?**
Valeurs de Shapley **exactes** : à partir d'une machine « normale », on mesure de combien
chaque mesure réelle fait monter le risque, en moyenne sur tous les ordres possibles
(32 combinaisons pour 5 mesures). Les contributions s'additionnent exactement au risque
affiché (vérifié à 10⁻¹⁶ près) et retrouvent la physique : couple et vitesse pour les
pannes de puissance, usure et couple pour la surcharge.

**7. Pourquoi RNF n'est pas prédit ? Et pourquoi TWF est faible ?**
RNF = pannes aléatoires, indépendantes des paramètres : sa PR-AUC est au niveau du
hasard, afficher une probabilité serait mensonger. TWF : l'outil casse à un moment en
partie aléatoire en fin de vie ; le modèle reconnaît la zone à risque (usure élevée) mais
pas l'instant exact.

**8. Expliquez l'écart avec la page UCI (120 TWF et 5 RNF annoncés ; 46 et 19 mesurés).**
Faits mesurés : les 46 TWF sont des pannes ; 18 des 19 RNF ont `Machine failure = 0` ;
9 pannes n'ont aucun mode. La page UCI le dit elle-même : les 120 TWF sont les fins de
vie de l'outil, « replaced 69 times, and fails 51 times » ; seules les 51 casses sont des
pannes (46 dans le fichier). Pour RNF, la page annonce 5 pannes aléatoires, alors que le
fichier publié marque 19 lignes RNF dont une seule en panne : les étiquettes du fichier
ne sont pas cohérentes avec la description. Nous prenons `Machine failure` comme vérité
pour le risque.

**9. Comment est versionné le modèle ?**
Chaque entraînement crée `risk_model_vN.joblib` (jamais écrasé) et un rapport JSON
(métriques, empreinte SHA-256 du fichier de données). Chaque prédiction en base garde le
nom du modèle qui l'a produite : on sait toujours pourquoi une alerte a été levée.

**10. Comment marche le réentraînement Pro ? Pourquoi votre candidat est rejeté ?**
Candidat entraîné sur 75 % des mesures étiquetées de l'usine, comparé au modèle actuel
sur les 25 % restants avec le coût de l'usine, promu seulement s'il coûte moins cher.
Dans notre démo, l'usine rejoue AI4I, que le modèle commun a **déjà appris** : il est
avantagé (PR-AUC 1,0 sur ces lignes), donc le candidat est rejeté. Avec de vraies données
d'usine, la comparaison serait équitable. La promotion est testée automatiquement.

### Architecture et données

**11. Pourquoi un worker Celery au lieu de calculer dans l'API ?**
Le calcul (modèle + 32 combinaisons d'explication) prend du temps. L'API répond tout de
suite (202) et le worker travaille en arrière-plan ; on peut lancer plusieurs workers si
la charge augmente. Les mesures sont enregistrées par l'API : rien n'est perdu si le
worker est arrêté.

**12. Comment garantissez-vous une seule alerte ouverte par machine ?**
Deux protections : le worker **verrouille la machine** (`SELECT … FOR UPDATE`) pendant un
lot, et la base a un **index unique partiel** sur les alertes non fermées. Même en cas de
bug, la base refuserait une deuxième alerte (testé).

**13. Pourquoi K = 1 pour l'ouverture des alertes ?**
Mesuré : en rejouant AI4I, K = 3 ne couvre que 25 % des pannes, K = 1 en couvre 96 %, car
AI4I contient des cycles indépendants (une panne = une mesure isolée). L'hystérésis reste
utile pour la fermeture (3 mesures basses) et l'unicité. K est réglable par usine.

**14. Comment fonctionne la déduplication ?**
Contrainte unique `(machine, message_id)` en base et `INSERT … ON CONFLICT DO NOTHING` :
une mesure renvoyée (coupure réseau) est ignorée et signalée, même si deux lots
identiques arrivent en même temps. Les doublons ne consomment pas de quota.

**15. Pourquoi Alembic ?**
`create_all` ne modifie jamais une table existante. Alembic enregistre chaque changement
de schéma (8 migrations) et met n'importe quelle base à jour au démarrage, y compris les
bases créées avant son arrivée (reprises sans perte : comptes, clés hachées).

### SaaS et sécurité

**16. Comment une usine est-elle isolée des autres ?**
Chaque requête est authentifiée (JWT) ; toutes les requêtes en base filtrent sur l'usine
de l'utilisateur ; un identifiant d'une autre usine répond 404 ; les modèles d'usine sont
dans des dossiers séparés. Un test vérifie route par route qu'une usine B n'obtient rien
de l'usine A.

**17. Pourquoi hacher les clés d'API en SHA-256 et les mots de passe en bcrypt ?**
Un mot de passe humain est devinable : il faut un hachage **lent** (bcrypt). Une clé
aléatoire de 192 bits est impossible à deviner : SHA-256 suffit et permet de retrouver la
machine directement par index. Dans les deux cas, une fuite de la base ne donne rien
d'utilisable. Conséquence : la clé n'est montrée qu'une seule fois.

**18. Comment sont appliquées les limites des plans ?**
Machines : comptage à la création (402). Mesures par jour : compteur Redis atomique
(`INCRBY`) réservé avant l'enregistrement ; dépassement → tout le lot est refusé (429
avec `Retry-After`). Réentraînement et export : réservés au Pro (402).

**19. Que voit le super-administrateur ?**
Des **indicateurs** par usine (plan, machines, mesures du jour, alertes, modèle) et l'état
des workers, pas les mesures ni les clés. Il est créé en ligne de commande sur le
serveur, jamais par l'API.

**20. Comment avez-vous testé ?**
104 tests pytest sur une vraie base PostgreSQL de test, avec le vrai modèle et de vraies
lignes AI4I ; chaque exigence du sujet a ses tests (tableau 13.2). En plus, des
vérifications de bout en bout sur la plateforme réelle : hystérésis sur 7 lots,
réentraînement réel (27 s), simulateur sur 3 usines en parallèle, tableau de bord avec
`AppTest`.

**21. Quelles sont les limites de votre projet ?**
Voir le bilan ci-dessous : paiement simulé, modèle sans la colonne `Type`, comparaison
du réentraînement biaisée par AI4I, pas de test de charge à 1 million de mesures par jour.

---

## Bilan

### Ce qui marche (vérifié sur la plateforme réelle)
- Démarrage complet avec `docker compose up` : API, worker, base, Redis, Mailpit,
  tableau de bord, migrations automatiques.
- IA : risque, seuil de coût réglable, modes de panne, explications, versions.
- Réception des mesures : validation, quarantaine, déduplication, quotas.
- Alertes : hystérésis, unicité, acquittement.
- Usines, rôles, invitations par e-mail (reçues dans Mailpit), plans, clés d'API.
- Réentraînement Pro (tâche de fond réelle), export CSV, super-administrateur.
- Simulateur : 3 usines, 7 machines en parallèle ; tableau de bord pour tous les rôles.

### Ce qui est testé
104 tests automatiques, tous verts (dans Docker et en local), couvrant chaque exigence
du sujet (tableau 13.2), dont l'isolation entre usines route par route.

### Ce qui reste à faire ou à améliorer
- **Paiement** : le changement de plan est simulé (pas de prestataire de paiement).
- **Colonne `Type` (L/M/H)** non utilisée, car les machines ne l'envoient pas ; l'ajouter
  pourrait améliorer les pannes de surcharge (OSF).
- **Réentraînement** : comparaison biaisée en démo (le modèle commun a vu AI4I) ; à
  évaluer avec de vraies données d'usine.
- **Charge** : pas de test à 1 million de mesures par jour ; les explications coûtent
  32 prédictions par mesure (à surveiller, plusieurs workers si besoin).
- **Comptes** : pas de réinitialisation de mot de passe ni de vérification de l'e-mail à
  l'inscription ; pas de HTTPS (à mettre derrière un proxy en production).
- **Git** : tout le travail est fusionné dans `main` et poussé sur GitHub. Les premiers
  commits portent l'auteur par défaut « Your Name » : à réattribuer aux membres de
  l'équipe.
