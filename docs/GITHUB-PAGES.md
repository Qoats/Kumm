# Déploiement GitHub Pages (kumm.fr et app.kumm.fr)

Le site n'a pas besoin de serveur : l'application web fait ses calculs dans le navigateur, comme l'application Android, et lit des horaires ouverts publiés avec elle.

GitHub Pages n'accepte **qu'un seul domaine par dépôt**. Il y a donc deux dépôts, un par adresse :

| Adresse | Contenu | Dépôt | Workflow |
|---|---|---|---|
| `kumm.fr` | le site de présentation (`vitrine/`) | `Qoats/Kumm` (ce dépôt, public) | `Site de présentation (GitHub Pages)` |
| `app.kumm.fr` | l'application web | Kumm App (dépôt privé `evergreen-stack/kumm-app`) | `Application web (GitHub Pages)` |

Kumm App ne contient pas de code : son workflow récupère le code public de `Qoats/Kumm`, construit l'application (`npm run build:pages`), y ajoute les horaires et publie le tout. Il n'a besoin d'**aucun secret ni jeton**. La variable Actions facultative `VITE_CTS_RELAY_URL` permet de configurer le relais CTS.

## D'où viennent les données

Uniquement des **données ouvertes** du portail officiel [transport.data.gouv.fr](https://transport.data.gouv.fr) :

- réseau urbain CTS (trams et bus) : horaires théoriques GTFS, [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/) ;
- TER : horaires théoriques GTFS de la SNCF, ODbL.

Aucune API de la CTS n'est utilisée (ni SIRI Lite, ni jeton), aucun temps réel. Le script `scripts/fetch-open-data.mjs` interroge l'API du portail, télécharge la copie archivée la plus récente de chaque jeu, vérifie que l'archive est un GTFS valide, puis écrit `data/cts.zip`, `data/ter.zip` et `data/manifest.json` à côté de l'application.

## Publier la vitrine

Un push sur `main` qui modifie `vitrine/` (ou le workflow) lance `Site de présentation (GitHub Pages)`. Suivre les déploiements dans les [Actions de Kumm](https://github.com/Qoats/Kumm/actions). Le workflow peut aussi être lancé à la main. La politique de confidentialité et les mentions légales sont dans `vitrine/`.

## Publier l'application web

Le workflow de Kumm App se relance **chaque jour à 05 h 37 UTC** (nouveaux horaires et dernier code de `Qoats/Kumm`) et à la demande : *Actions → Application web (GitHub Pages) → Run workflow*, le champ `ref` choisit une branche, une étiquette ou un commit de `Qoats/Kumm`. Si une archive est absente ou invalide, la construction échoue et la version en ligne reste inchangée. L'application relit le manifeste une fois par heure et ne retélécharge une archive que si sa révision a changé.

> Le code fusionné dans `Qoats/Kumm` n'arrive donc sur `app.kumm.fr` qu'au prochain passage du workflow (au plus 24 h), ou tout de suite en le lançant à la main.

L'attribution exigée par les licences figure dans l'application (Réglages → À propos) et dans les mentions légales.

## Domaines et contrôle

Cloudflare gère les DNS :

| Nom | Type | Valeur |
|---|---|---|
| `app.kumm.fr` | CNAME | `evergreen-stack.github.io` |
| `kumm.fr` (racine) | A | `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153` |
| `kumm.fr` (racine) | AAAA (facultatif) | `2606:50c0:8000::153`, `2606:50c0:8001::153`, `2606:50c0:8002::153`, `2606:50c0:8003::153` |
| `www.kumm.fr` | CNAME | `qoats.github.io` |

À **ne pas toucher** : `api.kumm.fr`, `relais.kumm.fr` et les enregistrements de messagerie (MX, SPF, DKIM) éventuels.

Les deux domaines sont configurés dans **Settings → Pages → Custom domain** de chaque dépôt, avec **Enforce HTTPS**. Le fichier `vitrine/CNAME` contient `kumm.fr`. GitHub recommande de [vérifier le domaine](https://docs.github.com/fr/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages) dans les paramètres du compte ou de l'organisation pour éviter qu'un tiers le réclame.

Après un déploiement, ouvrir les deux sites en HTTPS et vérifier le [manifeste des horaires](https://app.kumm.fr/data/manifest.json). Pour revenir à un code antérieur de l'application web, relancer Kumm App avec le SHA souhaité dans `ref`.

## Relais et retour arrière

Le relais (`api.kumm.fr`) est le Worker Cloudflare du dossier `worker/` (voir [`worker/README.md`](../worker/README.md)) : l'enregistrement DNS `api.kumm.fr` de la zone `kumm.fr` est proxifié et la route `api.kumm.fr/*` envoie tout au Worker. Pour revenir à un ancien serveur auto-hébergé, il suffirait de repasser l'enregistrement DNS en DNS seul vers son adresse ; le serveur Node a été retiré du dépôt.

## Essayer en local

```sh
npm run build:pages                       # application + horaires dans dist/pages
node scripts/serve-static.mjs dist/pages  # http://127.0.0.1:4173
node scripts/check-static-site.mjs        # parcours de l'interface dans un navigateur
```
