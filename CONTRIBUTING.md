# Contribuer à Kumm

Merci de votre intérêt ! Kumm est un projet indépendant pour les transports de Strasbourg (CTS et TER). Le code est en
TypeScript sous licence MIT ; les données gardent les licences de leurs producteurs (voir le [README](README.md)).

## Signaler ou proposer

- Les bugs et les idées passent par les [tickets du projet](https://github.com/Qoats/Kumm/issues).
- **Ne publiez jamais** de jeton, de mot de passe ou de clé dans un ticket, une discussion ou une capture d'écran
  (voir [SECURITY.md](SECURITY.md) pour les vulnérabilités).
- Les captures d'écran ou une description précise (arrêt, ligne, heure) aident beaucoup pour les problèmes d'horaires.

## Développer

Node 22.12 ou plus récent :

```sh
npm ci
npm run dev        # interface web sur http://localhost:5173
npm test           # tests
npm run typecheck  # vérification des types
```

Les conventions du dépôt :

- commentaires et messages en français, à l'image du code existant ;
- chaque fichier de code garde la signature `// François SIROUX` en dernière ligne ;
- les règles d'interface et de carte sont décrites dans [docs/DEVELOPPEMENT.md](docs/DEVELOPPEMENT.md) (position des
  menus, véhicules sur leur tracé) et vérifiées par `node scripts/check-scroll.mjs` et `node scripts/check-map.mjs` ;
- avant toute proposition : `npm run check:secrets`, `npm run typecheck` et `npm test`.

Les données de carte versionnées (`data/`, `web/public/offline/`) sont régénérées par les scripts documentés dans
`docs/` : ne les modifiez pas à la main.

## Proposer un changement

1. Ouvrez une *pull request* depuis votre branche vers `main`.
2. Expliquez le problème résolu et comment le vérifier.
3. Les workflows GitHub Actions exécutent les vérifications automatiques ; tout doit rester vert.

L'auteur du projet garde le dernier mot sur le périmètre et la direction ; les changements sont relus en français.
