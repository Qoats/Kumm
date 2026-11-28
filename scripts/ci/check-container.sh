#!/bin/sh
set -eu

cp .env.production.example .env
docker compose config --quiet
docker build -t kumm-ci .
container=$(docker run -d --network none kumm-ci)
trap 'docker rm -f "$container" >/dev/null' EXIT
for i in $(seq 1 15); do
  if docker exec "$container" node -e 'Promise.all([fetch("http://127.0.0.1:3000/health"), fetch("http://127.0.0.1:3000/"), fetch("http://127.0.0.1:3000/api/kumm-mode").then(r => r.json())]).then(([health, web, mode]) => process.exit(health.ok && web.ok && mode.cts === "scheduled" && !mode.traffic ? 0 : 1)).catch(() => process.exit(1))'; then
    exit 0
  fi
  sleep 2
done
docker logs "$container"
exit 1

# François SIROUX
