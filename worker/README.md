# kumm-relay — relais Cloudflare Workers de Kumm

Relais de l'application Kumm (web statique et Android autonome) : garde le jeton CTS côté serveur et sert les
passages en direct, les infos trafic, les P+R, les Vélhop, les prévisions, les véhicules estimés, la ponctualité et
les widgets. La collecte et l'état vivent dans le Durable Object `RelayState` (SQLite), collecte toutes les 30 s.

Ce relais est destiné à remplacer le serveur Node de `Qoats/Kumm` (`server/`).

## Commandes

```sh
npm ci
npm test           # tests unitaires (node:test via tsx)
npm run typecheck
npm run dev        # http://localhost:8787
npm run deploy     # wrangler deploy (après `wrangler login`)
```

## Configuration

Variables non secrètes dans `wrangler.jsonc` (`vars`) : `CTS_MODE`, `CTS_BASE`, `CORS_ORIGINS`,
`RATE_LIMIT_PER_MIN`, `CTS_BUDGET_PER_MIN`, `PLAY_INTEGRITY_PACKAGE`, `INTEGRITY_SESSION_S`, `INTEGRITY_REQUIRED`,
`PLAY_INTEGRITY_ACCEPT_BASIC`, etc. (voir `src/config.ts`).

Secrets (jamais dans le dépôt) :

```sh
wrangler secret put CTS_TOKEN                        # jeton SIRI de la CTS
wrangler secret put PLAY_INTEGRITY_SERVICE_ACCOUNT   # JSON du compte de service Google (une ligne)
```

En local, copier `.dev.vars.example` en `.dev.vars` (ignoré par Git).

## Routes servies

| Route | Rôle |
|---|---|
| `GET /api/cts/departures`, `/api/stop-monitoring`, `/api/messages`, `/api/cts/vehicles`, `/api/quay-lines`, `/api/quay-modes` | passages, infos trafic, véhicules, quais (depuis la photo du réseau collectée toutes les 30 s) |
| `GET /api/stats`, `/poi/velhop`, `/poi/pr`, `/poi/velhop-forecast`, `/poi/pr-forecast`, `/api/widget/*` | ponctualité, P+R, Vélhop, prévisions, widgets Android |
| `GET /api/trip?id=…` ou `?stop=…&line=…&dest=…` | détail d'une course pour un trajet suivi (port de `server/trips.ts`) |
| `POST /api/report`, `GET /api/reports?stop=…` | signalements des voyageurs, en SQLite (port de `server/reports.ts`, clés héritées refusées) |
| `GET /geo/address`, `/geo/walk`, `/geo/bike`, `/geo/transit`, `/geo/weather` | relais Géoplateforme (BAN), OSRM, Transitous, Open-Meteo, avec cache d'edge (port de `server/geo.ts`) |
| `POST /api/integrity/challenge`, `/api/integrity/session` | Play Integrity (voir ci-dessous) |
| `GET /api/kumm-mode`, `/health` | mode du relais et supervision (sans secret ni donnée de visiteur) |
| `GET /api/stop-monitoring`, `stoppoints-discovery`, `lines-discovery`, `veloparc`, `retail-outlet` | services CTS relayés par l'edge (cache) |

Les paramètres sont validés avant tout appel sortant (aucune URL fournie par le client n'est relayée). Les écritures
possibles sont `POST /api/report` et le protocole Play Integrity.

## Play Integrity (optionnel)

Le client Android (`web/src/integrity.ts` de `Qoats/Kumm`) sait prouver qu'il est l'application officielle sur un
appareil sain. Le relais fournit le pendant :

- `POST /api/integrity/challenge` → `{ challenge }` : défi aléatoire à usage unique, valable 5 minutes ;
- `POST /api/integrity/session` `{ challenge, integrityToken }` → `{ token, expiresAt }` : le jeton est vérifié
  auprès de Google Play Integrity, l'empreinte SHA-256 du défi, le paquet, le certificat de signature et le verdict de
  l'appareil sont contrôlés, puis une session `Authorization: Bearer <token>` est remise (1 h par défaut) ;
- `INTEGRITY_REQUIRED=1` : toutes les routes relayées (`/api/*` hors `/api/kumm-mode` et `/api/integrity/*`,
  `/poi/*`, `/geo/*`) exigent une session valide. **À réserver à un relais Android dédié** : le site statique ne
  présente pas de session et retombe sur ses horaires GTFS locaux.

Google refuse les clés d'API sur `decodeIntegrityToken` : il faut un **compte de service** (console Google Cloud,
API « Google Play Integrity » activée, compte autorisé dans Play Console) dont le JSON complet est le secret
`PLAY_INTEGRITY_SERVICE_ACCOUNT`. `PLAY_INTEGRITY_CERT_SHA256` (variables) liste les empreintes SHA-256 (hex) des
certificats de signature acceptés, séparées par des virgules ; vide = accepte le certificat annoncé par le jeton.

Sans `PLAY_INTEGRITY_SERVICE_ACCOUNT`, les endpoints répondent 503 et le relais reste ouvert comme avant. Défis et
sessions sont stockés dans SQLite (seul le SHA-256 des jetons de session est conservé) et survivent à un redémarrage
de l'isolat. `/health` expose l'état `play_integrity` (`active`, `defis_en_attente`, `sessions`, `exige_relais`).

`PLAY_INTEGRITY_ACCEPT_BASIC=1` accepte aussi `MEETS_BASIC_INTEGRITY` (appareils non certifiés) : essai seulement.
