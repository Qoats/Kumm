<p align="center">
  <img src="web/public/icon-512.png" width="128" height="128" alt="Logo de Kumm">
</p>

# Kumm

**Les transports de Strasbourg : horaires, carte, lignes et itinéraires.**
Kumm (« viens » en alsacien) est une application Android indépendante pour le réseau CTS et les trains TER de l'Eurométropole de Strasbourg. Elle fonctionne sans compte. Les horaires officiels sont enregistrés sur le téléphone et restent consultables hors connexion.

[![Licence MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

<p align="center">
  <img src="docs/images/01-accueil.png" width="19%" alt="Accueil : arrêts favoris, lignes et raccourcis">
  <img src="docs/images/02-ligne.png" width="19%" alt="Une ligne de tram avec tous ses arrêts">
  <img src="docs/images/03-arret.png" width="19%" alt="Prochains passages à un arrêt">
  <img src="docs/images/04-carte.png" width="19%" alt="Carte avec les arrêts et les véhicules">
  <img src="docs/images/05-itineraire.png" width="19%" alt="Itinéraire avec correspondances">
</p>

> **Projet indépendant et non officiel.** Kumm n'est ni édité, ni approuvé, ni affilié à la CTS, à la SNCF ni à l'Eurométropole de Strasbourg.

## Fonctionnalités

- **Voir les prochains passages** de tous les trams, bus et TER, à chaque arrêt, avec les horaires officiels.
- **Suivre une ligne** : tous ses arrêts dans l'ordre, dans les deux sens, avec les terminus.
- **Explorer la carte** : arrêts de tram, de bus et gares, parkings relais, et les véhicules en circulation, qui avancent sur leur tracé.
- **Préparer un trajet** : adresse, arrêt ou lieu, puis itinéraire en transports avec correspondances, à pied ou à vélo.
- **Retrouver les arrêts favoris** et leurs prochains passages sur l’accueil, et enregistrer les adresses « Maison » et « Travail ».
- **Utiliser des widgets** sur l'écran d'accueil d'Android (arrêt favori, trajet, arrêt proche, raccourcis).
- **Personnaliser l'apparence** : quatre thèmes (dont un contraste élevé et un thème sombre) et cinq couleurs.

## Installer ou ouvrir Kumm

- [Application web](https://app.kumm.fr) dans un navigateur.
- [APK Android autonome signé](https://github.com/Qoats/Kumm/releases/latest) dans les releases GitHub.
- La compilation Android Play est décrite dans [la documentation Google Play](docs/GOOGLE-PLAY.md).

Les horaires théoriques CTS sont intégrés dès le premier lancement sur Android. La carte, la recherche d’adresses dans l’Eurométropole et les itinéraires locaux sont accessibles hors connexion.

## Comment ça marche

Kumm utilise les **données ouvertes officielles** de la CTS (trams et bus) et de la SNCF (TER). Les prochains départs sont recalculés toutes les 30 secondes au premier plan. Quand Internet est disponible, l’application vérifie en arrière-plan si les fichiers ont changé, avec un intervalle de 20 minutes entre les contrôles réussis. Android peut différer les tâches quand l’application est en arrière-plan.

Deux choses à savoir :

- **Les prochains passages CTS** affichent les estimations en direct quand le relais est configuré et que la CTS fournit des données exploitables. Les horaires théoriques restent disponibles hors connexion. Les horaires TER restent théoriques.
- **La position d'un véhicule sur la carte est estimée** à partir de ses horaires et de son parcours. Le relais peut fournir les estimations CTS les plus récentes pour les trams et bus.

Avec le relais configuré, Kumm affiche aussi les infos trafic CTS, les places libres des parkings relais, la disponibilité des vélos Vélhop et la ponctualité mesurée par le serveur.

## Vie privée

- L’éditeur ne collecte aucune donnée relative aux favoris, aux adresses enregistrées, aux réglages ou à l’historique de navigation. Les fonctions hors ligne traitent ces informations sur l’appareil.
- Les services en ligne, dont le relais Kumm (`api.kumm.fr`) lorsqu’il est configuré, reçoivent les informations nécessaires à leurs requêtes. Sur [app.kumm.fr](https://app.kumm.fr), l'hébergeur reçoit aussi les données techniques nécessaires pour servir les pages et les horaires.
- [Politique de confidentialité](https://kumm.fr/confidentialite.html).

## Données et licences

| Donnée | Source |
|---|---|
| Arrêts, lignes et horaires CTS | CTS / Eurométropole de Strasbourg, données ouvertes sur [transport.data.gouv.fr](https://transport.data.gouv.fr/datasets/donnees-theoriques-gtfs-et-temps-reel-siri-lite-du-reseau-cts), [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/) |
| Gares et horaires TER | SNCF, données ouvertes sur [transport.data.gouv.fr](https://transport.data.gouv.fr/datasets/horaires-sncf) (ODbL) |
| Fonds de carte, tracés des lignes, voies ferrées, cheminements | © contributeurs OpenStreetMap ([ODbL](https://www.openstreetmap.org/copyright)) |
| Adresses | [Référentiel adresse de l’Eurométropole de Strasbourg](https://data.strasbourg.eu/explore/dataset/referentiel_adresse_eurometrostras/information/) (Licence Ouverte 2.0) et Base Adresse Nationale, via la Géoplateforme de l’IGN |
| Parkings relais | Eurométropole de Strasbourg, open data |
| Stations Vélhop | nextbike (flux GBFS) |

Le code de Kumm est publié sous [licence MIT](LICENSE). Les données gardent les conditions de leurs producteurs.

## Contribuer et développer

Le projet est écrit en TypeScript (interface web empaquetée avec Capacitor pour Android). Le relais de production est le Worker Cloudflare du dossier [`worker/`](worker/README.md) (`api.kumm.fr`).

```sh
npm ci
npm run dev        # interface web sur http://localhost:5173
npm test           # tests
```

- Architecture Android autonome, tests et recette : [`docs/ANDROID-AUTONOME.md`](docs/ANDROID-AUTONOME.md)
- [Déploiement GitHub Pages](docs/GITHUB-PAGES.md) et [workflows Kumm](https://github.com/Qoats/Kumm/actions).
- Notes de développement, données et exploitation du serveur : [`docs/DEVELOPPEMENT.md`](docs/DEVELOPPEMENT.md)
- Politique de confidentialité : [`docs/POLITIQUE-CONFIDENTIALITE.md`](docs/POLITIQUE-CONFIDENTIALITE.md)

Les captures d'écran de ce README se régénèrent avec `node scripts/capture-screenshots.mjs`.

Les propositions d’amélioration et les signalements passent par les tickets du projet, où toute publication de jetons ou de secrets est à proscrire. Les vulnérabilités se signalent en privé, comme décrit dans [SECURITY.md](SECURITY.md).
