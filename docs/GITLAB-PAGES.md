# Déploiement GitLab Pages

| Site | Projet GitLab | Dossier publié |
|---|---|---|
| [kumm.fr](https://kumm.fr) | [Kumm](https://gitlab.com/qoats-groupe/kumm) | `vitrine/` |
| [app.kumm.fr](https://app.kumm.fr) | [Kumm App](https://gitlab.com/qoats-groupe/kumm-app) | `source/dist/pages/` dans le pipeline |

## Publier la vitrine

Un push sur `main` lance `publish_vitrine`. Suivre le déploiement dans les [pipelines Kumm](https://gitlab.com/qoats-groupe/kumm/-/pipelines). La politique de confidentialité et les mentions légales sont dans `vitrine/`.

## Publier l’application web

Kumm App lit le code Kumm avec un jeton de job autorisé en lecture. Le pipeline exécute `npm ci`, `npm run typecheck` et `npm run build:pages`, puis publie le site statique avec les horaires théoriques CTS et TER. La [planification quotidienne](https://gitlab.com/qoats-groupe/kumm-app/-/pipeline_schedules) rafraîchit ces données. Pour une publication manuelle sur `main`, sélectionner la branche, le tag ou le SHA Kumm avec `source_ref`.

## Domaines et contrôle

Cloudflare gère les DNS. `kumm.fr` pointe vers GitLab Pages et `app.kumm.fr` utilise le CNAME `qoats-groupe.gitlab.io`. Les deux domaines sont configurés dans **Déploiement → Pages**, avec vérification TXT et certificat automatique. Voir la [documentation GitLab](https://docs.gitlab.com/user/project/pages/custom_domains_ssl_tls_certification/).

Après un déploiement, ouvrir les deux sites en HTTPS et vérifier le [manifeste des horaires](https://app.kumm.fr/data/manifest.json). Pour revenir à un code antérieur de l’application web, relancer Kumm App avec le SHA souhaité dans `source_ref`.
