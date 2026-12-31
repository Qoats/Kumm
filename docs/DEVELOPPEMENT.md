# Kumm : notes de développement et d'exploitation

> Ce document regroupe les notes internes du projet (serveur, déploiement, données, règles d'interface). Le [README](../README.md) présente le projet au grand public.

Application web et Android pour le réseau de transports de Strasbourg : horaires théoriques CTS, carte, parkings relais, Vélhop, trajets avec correspondances et guidage à pied.

> **Projet indépendant, non officiel.** Kumm n'est ni édité, ni approuvé, ni affilié à la CTS ni à l'Eurométropole de Strasbourg. Le logo et le nom sont propres au projet.

## Mettre en ligne pour le grand public
Le déploiement public utilise [GitHub Pages](GITHUB-PAGES.md) pour la vitrine (`kumm.fr`) et l'application web (`app.kumm.fr`), et le **Worker Cloudflare** du dossier `worker/` pour le relais (`api.kumm.fr`, voir `worker/README.md`). Le workflow GitHub Actions « Relais Cloudflare » déploie le worker (lancement manuel depuis `main`, secrets `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID`) ; la CI vérifie le worker (job `relais`). Le relais expose `/health` pour la supervision. Le modèle de politique de confidentialité est dans **`POLITIQUE-CONFIDENTIALITE.md`**.

## Horaires CTS et autorisation SIRI Lite

L'application utilise par défaut le GTFS officiel publié par la CTS sous la responsabilité de l'Eurométropole de Strasbourg, sous [Licence Ouverte 2.0](https://transport.data.gouv.fr/datasets/donnees-theoriques-gtfs-et-temps-reel-siri-lite-du-reseau-cts). Elle télécharge les mises à jour quotidiennes, garde la dernière copie valide si le téléchargement échoue et respecte le calendrier GTFS et le fuseau Europe/Paris.

Le temps réel est désactivé par défaut dans le relais (`CTS_MODE=scheduled`). Après autorisation, définir `CTS_MODE=live` dans `worker/wrangler.jsonc` et poser le **nouveau jeton** CTS en secret (`wrangler secret put CTS_TOKEN` depuis `worker/`). `CTS_TRAFFIC=1` réactive aussi les perturbations CTS. Le GTFS reste utilisé pour les horaires planifiés. Le relais ne demande aucun jeton CTS en mode théorique.

### Passages CTS sur Android et GitHub Pages

Le client interroge le relais Kumm pour les prochains départs de tram et de bus. Le relais réutilise le flux SIRI Estimated Timetable du réseau (toutes les 30 secondes par défaut) et appelle Stop Monitoring si nécessaire, avec les codes de quai du GTFS. La CTS reçoit le jeton comme identifiant HTTP Basic, avec un mot de passe vide. Le client affiche une icône pour les estimations en direct et recalcule les départs et les positions des véhicules depuis le GTFS local en l’absence de réponse exploitable. Les prochains trains TER, les itinéraires, les horaires à une autre date et les widgets Android continuent d’utiliser les données locales.

Le même relais sert les messages SIRI General Message, les disponibilités des parkings relais (CTS, avec l’Eurométropole en secours), les vélos Vélhop (GBFS) et la ponctualité mesurée par Kumm. Les places libres sont actualisées chaque minute au premier plan. La ponctualité compare les passages observés au GTFS et s'affiche par ligne à partir de 20 relevés. L'historique de ponctualité, les relevés de prévision et les quais appris vivent dans SQLite, dans le Durable Object `RelayState` du Worker.

Le relais est le **Worker Cloudflare** du dossier `worker/` (voir `worker/README.md`). Pour le déployer : `cd worker && npm ci && npm test`, puis `wrangler login`, `wrangler secret put CTS_TOKEN`, `wrangler secret put PLAY_INTEGRITY_SERVICE_ACCOUNT` (optionnel), `wrangler secret put FCM_SERVICE_ACCOUNT` (optionnel, alertes push) et `npm run deploy` — ou le workflow GitHub Actions « Relais Cloudflare » (lancement manuel sur `main`, secrets `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID`). Les tests et le typecheck du worker tournent dans la CI (`relais`).

1. Dans `worker/wrangler.jsonc`, régler `CTS_MODE=live`, `CTS_TRAFFIC=1` et `CORS_ORIGINS=https://app.kumm.fr,https://localhost,http://localhost,capacitor://localhost`, puis poser le secret `CTS_TOKEN`. Le relais est servi en HTTPS (`api.kumm.fr`).
2. Dans le workflow Android et celui de Kumm App (GitHub Pages), définir la variable Actions `VITE_CTS_RELAY_URL` avec l’origine HTTPS du relais, puis reconstruire. Cette URL publique est la seule configuration CTS embarquée dans le client.

Le Durable Object `RelayState` du Worker relève les passages et les infos trafic toutes les 30 secondes (alarme), et les P+R et Vélhop toutes les 60 secondes, conformément aux durées de cache annoncées par les fournisseurs. Les clients lisent ces relevés. Si le relevé des départs n’est plus valide, Android et GitHub Pages repassent à leur GTFS local.

Pour un essai local de la version autonome, lancer le relais avec `cd worker && npm run dev` (http://127.0.0.1:8787), construire avec `VITE_CTS_RELAY_URL=http://127.0.0.1:8787 npm run build:pages`, puis servir la version statique avec `node scripts/serve-static.mjs dist/pages 5173` et ouvrir `http://localhost:5173`.

## Publier ou contribuer sans rien divulguer
- Ne mettez **jamais** de jeton dans le code, un fichier d'exemple, une capture d'écran ou un message de commit. Le jeton vit dans les secrets du Worker (`wrangler secret put CTS_TOKEN`) ou dans `worker/.dev.vars` en local (ignoré par Git).
- Avant chaque publication : `npm run check:secrets` (cherche jetons, clés privées et fichiers sensibles ; code de sortie 1 si quelque chose est trouvé).
- Si un jeton a été publié, même quelques minutes : **supprimez-le sur le portail CTS et générez-en un nouveau**. Effacer le fichier ou le commit ne suffit pas, l'historique reste lisible.

- Le relais public est protégé par une **limite de requêtes par adresse** (`RATE_LIMIT_PER_MIN`, 600 par défaut), ne relaie qu'une liste fixe de services et plafonne les appels CTS (`CTS_BUDGET_PER_MIN`, 1500 par défaut, disjoncteur de 2 minutes). Play Integrity (optionnel) peut exiger une session pour les routes relayées (`INTEGRITY_REQUIRED=1`).
- Android ne contient plus d’adresse de serveur Kumm ni de jeton CTS : les horaires sont lus dans les GTFS officiels enregistrés sur le téléphone.

## Licences et données
Le code est sous licence MIT (fichier `LICENSE`). Les données gardent leurs conditions : horaires et arrêts CTS / Eurométropole de Strasbourg (Licence Ouverte 2.0), parkings et Vélhop (Licence Ouverte), cartes et marche à pied © contributeurs OpenStreetMap (ODbL, attribution obligatoire), trajets Transitous. Les tuiles du serveur public d'OpenStreetMap sont réservées à un usage modéré : pour une large diffusion, utilisez un fournisseur de tuiles dédié.

## Structure

```
web/             application et ressources Vite
worker/          relais Cloudflare (Worker + Durable Object), Play Integrity, alertes push
shared/          types et données communs au client, au relais et aux scripts
android-src/     classes Java et manifeste complémentaire
android-res/     ressources Android
android/         projet Capacitor généré localement
data/            géométrie versionnée (tracés, voies)
scripts/android/ préparation, vérification et publication Android
scripts/         génération des données et contrôles manuels
tests/           tests Android et modèles de données
vitrine/         site public indépendant de l'application
docs/            procédures de maintenance et de diffusion
```

## Installer et lancer (une seule fois, puis à chaque session)
Node 22.12 ou plus récent. Dans PowerShell, utilisez `npm.cmd` si `npm` est bloqué.

1. `npm.cmd install`
2. **Mode développement** : `npm.cmd run dev` puis ouvrez http://localhost:5173 (la page se recharge à chaque modification)
3. **Relais en local** : `cd worker && npm ci && npm run dev` (http://localhost:8787 ; secrets dans `worker/.dev.vars`)

## Application Android autonome

L’application conserve l’interface Capacitor, ses thèmes, son identifiant `fr.kumm.app` et ses données utilisateur. Elle télécharge directement les GTFS officiels CTS / SNCF et conserve les horaires théoriques sur le téléphone. Les prochains départs sont actualisés toutes les 30 secondes au premier plan, avec les estimations de la CTS quand le relais est configuré et joignable.

Les horaires CTS sont embarqués à la compilation. Android vérifie les mises à jour en arrière-plan quand le réseau est disponible, avec un intervalle de 20 minutes entre les contrôles réussis. Les dernières données valides restent accessibles hors connexion. L’Eurométropole dispose d’un fond de carte, d’un index d’adresses et d’un graphe de cheminements embarqués. Le calcul local des correspondances utilise des cheminements à pied estimés ; la garantie d’accessibilité hors ligne reste à compléter.

Avec Node 22.12+, JDK 21 et SDK Android 36 :

```sh
npm ci
npx cap add android
node scripts/android/prepare-android.mjs play VERSION_CODE
npm run build:android
(cd android && ./gradlew testDebugUnitTest assembleDebug bundleRelease)
```

`VERSION_CODE` doit être supérieur à celui de l’installation existante. Les fichiers debug servent aux tests ; ils ne remplacent pas une version de diffusion signée avec une autre clé. Pour une compilation sideload, choisir `sideload` et définir `VITE_SIDELOAD_UPDATES=1` pendant `npm run build:android`.

[GitHub Actions](https://github.com/Qoats/Kumm/actions) produit les fichiers de revue et prépare les releases sideload signées. La publication d’un APK autonome passe par une release GitHub en brouillon, à publier manuellement. Les installations Play se mettent à jour via Google Play.

Architecture, sources, tests et recette avant diffusion : [Android autonome](ANDROID-AUTONOME.md). Préparation Play : [Google Play](GOOGLE-PLAY.md).

## Widgets de l’écran d’accueil Android

Les sept widgets et leurs ressources restent présents : arrêt favori, trajet grand/petit, arrêt proche, trafic, Vélhop / P+R et raccourcis. Les horaires sont lus dans une base SQLite locale, même application fermée. Les fonctions nécessitant du temps réel indiquent « Bientôt disponible ». Les couleurs, réglages et choix d’arrêt sont conservés. Android actualise les widgets selon ses contraintes ; le bouton ↻ recalcule les passages localement.

## Logo et installation sur téléphone
Le logo est un « K » dessiné comme une ligne de plan de transport (barre blanche, branches jaune et bleue), avec un rond d'arrêt à chaque extrémité (« Kumm » = « viens » en alsacien). Fichiers dans `web/public/` : `favicon.svg` (logo vectoriel, modifiable), `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`, `manifest.webmanifest`. Une variante rouge / bleu / violet est fournie à part. Dans l'en-tête, le logo est l'icône `kumm` de `web/src/icons.ts` (il prend la couleur du thème).
Pour installer l'app sur un téléphone : ouvrez-la dans le navigateur, puis « Ajouter à l'écran d'accueil » (l'icône Kumm apparaît).

## Personnalisation
Réglages (bouton à curseurs en haut de l'accueil, ou la roue de la carte) : 4 thèmes (Automatique, Menthe clair, Forêt sombre, Contraste élevé), 5 couleurs principales (vert par défaut, turquoise, bleu, violet, rouge) et la carte sombre avec les thèmes sombres. Le choix est gardé sur l'appareil.
Pour ajouter une couleur ou un thème : tout est dans `web/src/style.css` (variables en haut du fichier) et `web/src/themes.ts` (listes proposées dans les réglages).

## Comment un arrêt est classé tram / bus / TER
Par son **nom**, d'après des listes trouvées sur internet (fichier `web/src/network.ts`) :
- stations de tram : index des stations du plan du tramway de Strasbourg (version du 19 janvier 2026) + les stations de la ligne F prolongée vers Wolfisheim citées par la CTS.
Un arrêt CTS absent de la liste est un arrêt de bus.
Les **gares TER** sont les 13 gares SNCF de l'Eurométropole (`shared/ter.ts`, code UIC et position) : elles ont leur propre
repère et leur tableau des départs. Strasbourg-Ville est rattachée à « Gare Centrale » (onglets Tous / Tram / Bus / Train). L'écriture n'a pas d'importance (accents, majuscules, tirets, « / » sont ignorés).
Si une station de tram s'affiche comme un bus, ajoutez son nom dans `TRAM_STATIONS`. Pour trouver les oublis, dans la console du navigateur (F12) :

    __kumm.STOPS.filter(s => __kumm.kindOfStop(s)==="bus" && s.lines.some(l => /^[A-F]$/.test(l))).map(s => s.name)

## La carte « À proximité »
Avec les vraies données, c'est une vraie carte OpenStreetMap (zoom et déplacement au doigt ou à la souris) : chaque arrêt est placé à ses coordonnées réelles. Seuls les repères visibles à l'écran sont dessinés (300 arrêts au plus). Le bouton cible recentre sur votre position.
Si la zone reste grise avec un message « Fond de carte indisponible », votre réseau n'atteint pas `tile.openstreetmap.org` : les arrêts restent affichés mais sans fond.
Les fonds de carte viennent des serveurs publics d'OpenStreetMap, faits pour un usage modéré : pour une vraie mise en ligne, il faudra un fournisseur de tuiles dédié.

## Sources des données (tout est référencé ici)
| Donnée | Source |
|---|---|
| Arrêts, lignes et horaires théoriques | GTFS officiel CTS / Eurométropole de Strasbourg, Licence Ouverte 2.0 |
| Temps réel CTS, si autorisé et activé | API CTS SIRI Lite |
| Parkings relais (12) : positions, capacités | Eurométropole de Strasbourg, open data (data.strasbourg.eu : « parkings » et « occupation en temps réel des parkings », Licence Ouverte) ; liste des 12 sites confirmée par la page « Park-and-Ride » de cts-strasbourg.eu |
| Places libres des P+R | jeu « occupation-parkings-temps-reel » (mise à jour toutes les 3 minutes) |
| Stations Vélhop + vélos disponibles | flux GBFS `gbfs.nextbike.net/maps/gbfs/v2/nextbike_ae/fr/` (jeu « VLS Vélhop Strasbourg » sur transport.data.gouv.fr, Licence Ouverte 2.0) |
| Véloparks | page « Véloparcs CTS (P+V) » de cts-strasbourg.eu (sites, placés sur les arrêts du même nom) ; VéloParcs Gare et Sainte-Aurélie : strasbourg.eu « Où garer son vélo à Strasbourg ? » |
| Stations de tram | index du plan du tramway de Strasbourg v2.12 (cartometro.com) + avis CTS (ligne F prolongée) |
| Gares TER, horaires et temps réel des trains | SNCF, données ouvertes (transport.data.gouv.fr) : horaires GTFS `Export_OpenData_SNCF_GTFS_NewTripId.zip` et temps réel GTFS-RT `sncf-gtfs-rt-trip-updates` ; intégrés à l'application (moteur autonome local) |
| Voies ferrées (trains sur la carte) | © contributeurs OpenStreetMap (ODbL) : voies principales autour de Strasbourg extraites par `node scripts/build-rail.mjs` dans `data/rail.json` (relancé chaque nuit avec les tracés) |
| Fonds de carte, marche à pied | © contributeurs OpenStreetMap (tuiles relayées par le serveur ; routage `routing.openstreetmap.de`) |
| Adresses | Base Adresse Nationale, via la Géoplateforme de l'IGN (`data.geopf.fr/geocodage`) |
| Trajets avec correspondances | Transitous / MOTIS (`api.transitous.org`) |
| Tracés des lignes (véhicules sur la carte) | © contributeurs OpenStreetMap (ODbL) : itinéraires CTS extraits par `npm run build:shapes` dans `data/shapes.json` (à relancer quand le réseau change) |
| Contrôle des tracés | plan détaillé officiel de la CTS (non inclus dans le dépôt) : `python3 scripts/check-shapes-plan.py Plan-Detaille-reseau-CTS.pdf http://localhost:3000` écrit `data/shape-cuts.json`, les morceaux de tracé OpenStreetMap absents du plan, que le serveur retire (le bus y suit la route) ; à relancer à chaque nouveau plan |
| Carte 3D du guidage | OpenFreeMap (`tiles.openfreemap.org`, tuiles vectorielles OpenMapTiles, © contributeurs OpenStreetMap), affichée avec MapLibre GL ; repli sur la carte 2D si le téléphone ne sait pas l'afficher |
Pas encore branchés : Flex'hop (zones de transport à la demande) ; les TGV et Intercités (seuls les TER sont affichés).

## Trains TER
- Seuls les trains qui desservent une gare de l'Eurométropole sont gardés en mémoire (environ 1 000 par semaine).
- Un train absent du temps réel SNCF roule à l'heure ; un retard annoncé à une gare est reporté sur les gares suivantes.
- Sur la carte, la position d'un train est estimée d'après ses horaires (comme les trams et bus), le long des voies de `data/rail.json`
  (en ligne droite si ce fichier manque). Son code de trajet est `terelsass` + numéro du train (« Elsàss » : l'Alsace en alsacien).
- `/health` → `trains_ter` : nombre de trains, âge du temps réel, dernière erreur. `TER_POLL_S=0` désactive les trains.

## Carte : catégories de points
Chaque catégorie a sa couleur, sa forme et son symbole : Tram (cercle bleu), Bus (carré turquoise), Vélhop (cercle vert), Vélopark (losange vert foncé, « P »), P+R (hexagone bleu) et Gare TER (octogone violet). Les boutons en haut de la carte affichent ou masquent chaque catégorie.

Sources de données réelles :
- **Tram / bus** : liste d'arrêts de la CTS. **Gares TER** : gares SNCF de l'Eurométropole (`shared/ter.ts`).
- **P+R et Vélopark** : endpoints `park-and-ride` et `veloparc` de l'API CTS.
- **Vélhop** : pas encore branché (le bouton est grisé et l'indique).
Si une catégorie reste vide, ouvrez `http://localhost:3000/api/veloparc` (ou `park-and-ride`) et regardez ce que renvoie la CTS.

## Itinéraires avec correspondances
Il n'y a pas d'onglet Itinéraires : on cherche un arrêt, une adresse ou un lieu dans **Recherche**, puis **Naviguer** (sur la fiche de l'arrêt ou au bout de la ligne de résultat) ouvre l'écran de choix (transports, à pied, vélo) ; son bouton retour ramène à l'écran d'origine.
L'écran Itinéraires calcule de vrais trajets en transports (avec correspondances) grâce à **Transitous**, un service public et gratuit basé sur MOTIS (`api.transitous.org`), qui utilise les horaires ouverts du réseau. Chaque trajet montre les étapes, les horaires et les arrêts ; « Guider à pied jusqu'à l'arrêt » lance la navigation, puis propose la marche finale jusqu'à la destination.
- Si le service est injoignable, l'app se replie sur les lignes directes et affiche la cause.
- Usage raisonnable seulement (service communautaire). Les réponses sont gardées 60 secondes par le relais (`/geo/transit`).

## Itinéraires et guidage à pied
- Le départ peut être « Ma position », une adresse de Strasbourg ou un arrêt.
- Le guidage affiche une vraie carte (OpenStreetMap), les virages, votre position, et recalcule si vous sortez du tracé. Le bouton « Simuler » fait avancer un point sur le trajet pour tester sans marcher.
- Services utilisés (gratuits, usage raisonnable) : la Base Adresse Nationale (adresses), `routing.openstreetmap.de` (marche à pied) et les tuiles OpenStreetMap (fond de carte). Pour une vraie mise en ligne avec beaucoup d'utilisateurs, il faudra un fournisseur dédié (variables `GEO_ADDRESS_BASE`, `GEO_WALK_BASE` et `GEO_BIKE_BASE` dans `worker/wrangler.jsonc`).

## Si la CTS est injoignable (« fetch failed », ECONNRESET)
Le relais ne réessaie pas une connexion coupée et fait une pause de 2 minutes avant de rappeler la CTS (disjoncteur, pour ne pas aggraver un blocage éventuel). Le message d'erreur dans « Détails techniques » donne la cause réseau.
Test en une ligne : `curl.exe -sS -o NUL -w "code=%{http_code}" https://api.cts-strasbourg.eu` — un code 401 ou 404 est bon signe (le site répond) ; « Connection was reset » veut dire que la connexion est coupée avant d'arriver à l'API.

## Si un arrêt affiche une erreur ou « aucun passage »
Ouvrez la fiche de l'arrêt et le bouton « Détails techniques » : il montre les codes essayés (code de l'arrêt, puis codes des quais) et la réponse exacte de la CTS.
Pour voir les données brutes depuis PowerShell (relais lancé : `cd worker && npm run dev`, port 8787) :

    (Invoke-WebRequest http://127.0.0.1:8787/api/lines-discovery).Content.Substring(0,1500)
    (Invoke-WebRequest http://127.0.0.1:8787/api/stoppoints-discovery).Content.Substring(0,1500)

Dans la console du navigateur (F12), `__kumm.STOPS` et `__kumm.LINE_MODES` montrent ce que l'app a compris.

## Vérifier l'API
Ouvrez http://127.0.0.1:8787/health ou http://127.0.0.1:8787/api/stoppoints-discovery : vous devez voir du JSON.
Si un arrêt reste vide, ouvrez sa fiche et le bouton « Détails techniques » : copiez ce qu'il affiche.

## Vérifier le code
`npm.cmd run typecheck` contrôle les types de tout le projet.

## Règle d'interface : un menu ne doit jamais revenir en haut tout seul
L'interface est redessinée en entier à chaque changement (`render()` → `draw()` remplace le contenu de la page). Sans précaution,
chaque liste revient en haut dès qu'on touche un bouton : c'est arrivé plusieurs fois (réglages, catégories de la carte,
choix de la direction dans « À proximité »…). Désormais :
- **`web/src/scroll.ts` garde la position de toutes les zones qui défilent**, automatiquement, à chaque redessin : rien à faire
  pour un nouveau menu qui utilise une zone défilante normale (`overflow: auto` ou `scroll`).
- Une zone est reconnue par son **`id`**, son attribut **`data-scroll="nom"`**, ou à défaut par sa place dans la page. Si un menu
  change de structure d'un redessin à l'autre (un bloc qui apparaît au-dessus de la liste, par exemple), donnez à sa zone
  défilante un `id` ou un `data-scroll` stable.
- Les positions sont gardées **par écran** : un onglet retrouve sa position quand on y revient ; une fiche (arrêt, ligne,
  réglages…) repart du haut à chaque nouvelle ouverture.
- Ne remettez jamais `scrollTop = 0` à la main dans `draw()`, et n'ajoutez pas de liste de zones « à surveiller » : c'est ce qui
  faisait oublier les nouveaux menus.
- **Après toute modification de l'interface**, lancez `node scripts/check-scroll.mjs` (serveur démarré) : il passe dans chaque
  menu, fait défiler toutes ses zones, redessine l'écran et signale toute zone qui a bougé. Ajoutez-y chaque nouveau menu.

## Règle de carte : un véhicule reste toujours sur sa voie, sans cacher les stations
- La position d'un tram ou d'un bus vient de son tracé réel (`web/src/vehicles.ts`). **Tout déplacement d'affichage se fait le
  long de ce tracé** (`vehiclePosAlong`), jamais en ligne droite ni sur le côté : sinon le véhicule sort de sa voie dans les virages.
- Près d'une station, le véhicule attend juste avant l'icône (ou se place juste après en repartant), sur sa voie (`besideStops`
  dans `web/src/livemap.ts`). Un véhicule qui ne touche pas de station n'est jamais déplacé.
- **Après toute modification de la carte**, lancez `node scripts/check-map.mjs` (serveur démarré) : pendant 30 s, à plusieurs
  endroits du réseau, il vérifie que chaque véhicule est à moins de 3 px de son tracé et qu'aucun ne recouvre une station.

## Sécurité
- Le jeton CTS reste un secret du Worker (`wrangler secret put CTS_TOKEN`) ou dans `worker/.dev.vars` en local. Ne le publiez jamais.
- Les textes venant de l'API sont échappés avant affichage.

### Play Integrity (relais Android)
Le client Android sait prouver qu'il est l'application officielle sur un appareil sain (`web/src/integrity.ts`,
désactivé par défaut ; l'option `play_integrity` du lancement manuel du workflow « APK Android » l'active avec la
variable Actions `VITE_PLAY_INTEGRITY_PROJECT_NUMBER`). Le relais Cloudflare fournit le pendant (`worker/src/integrity.ts`) :

- `POST /api/integrity/challenge` : défi aléatoire à usage unique, valable 5 minutes ;
- `POST /api/integrity/session` : le jeton Play Integrity est vérifié auprès de Google Play Integrity avec un jeton
  d'accès OAuth2 du compte de service (scope `playintegrity` ; Google refuse les clés d'API sur `decodeIntegrityToken`),
  l'empreinte SHA-256 du défi doit correspondre, le paquet et le certificat de signature sont contrôlés, puis une
  session est remise.

Réglages : secret `PLAY_INTEGRITY_SERVICE_ACCOUNT` (JSON d'une clé de compte de service Google, console Cloud, API
« Google Play Integrity » activée et compte autorisé dans Play Console ; sans lui les endpoints répondent 503 et le
relais reste ouvert), `PLAY_INTEGRITY_PACKAGE` (défaut `fr.kumm.app`), `PLAY_INTEGRITY_CERT_SHA256` (empreinte SHA-256
du certificat de signature de l'APK distribué, déjà renseignée dans `worker/wrangler.jsonc`), `INTEGRITY_SESSION_S`
(durée des sessions, défaut 1 h). `INTEGRITY_REQUIRED=1` exige une session (`Authorization: Bearer …`) sur toutes les
routes relayées : à réserver à un relais Android dédié, car la version web statique ne présente pas de session — elle
retombe alors sur son GTFS local. Défis et sessions vivent en SQLite, dans le Durable Object du Worker.

### Alertes push (optionnel)
Les abonnements aux perturbations (`POST /api/alerts`) et les alertes avant un passage (`POST /api/arrival`) sont
traités par le Worker (`worker/src/alerts.ts`, `worker/src/arrivals.ts`) et notifiés via Firebase Cloud Messaging
(secret `FCM_SERVICE_ACCOUNT`, clé de compte de service Firebase). Sans ce secret, les deux routes répondent 503.
