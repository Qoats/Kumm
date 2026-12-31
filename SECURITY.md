# Signaler une vulnérabilité

Merci de ne pas publier de vulnérabilité dans les tickets ni dans les discussions du dépôt.

## Ce qui est dans le champ de cette politique

- Le code du relais (`worker/`), de l'application (`web/`, `shared/`, `android-src/`) et des scripts de construction ;
- les déploiements documentés dans `docs/` (GitHub Pages, relais Cloudflare).

## Comment signaler

1. Créez un signalement **privé** via GitHub : onglet *Security → Advisories → Report a vulnerability*.
   Décrivez l'effet, les conditions (configuration, version) et, si possible, un moyen de reproduire.
2. N'incluez **aucun secret** (jetons, mots de passe, clés) dans le signalement. Si un jeton CTS a fuité quelque part,
   indiquez seulement où, et faites-le révoquer sur le portail CTS.

## Ce qui se passe ensuite

Le mainteneur accuse réception, corrige (le code de Kumm est public, la correction sera poussée dans les meilleurs
délais) et publie l'avis de sécurité une fois la correction disponible. Les versions distribuées se mettent à jour via
leurs canaux habituels (GitHub Releases, Google Play, `app.kumm.fr`).

## Exclusions

- Les services tiers (CTS, SNCF, OpenStreetMap, Transitous, hébergeurs) : à signaler à leurs éditeurs.
- Les données ouvertes elles-mêmes (horaires, cartes) : le code ne peut pas corriger une donnée erronée en amont.
- L'ingénierie sociale ou les attaques physiques sur un appareil de l'utilisateur.
