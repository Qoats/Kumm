#!/usr/bin/env bash
set -euo pipefail

branch="${KUMM_DEFAULT_BRANCH:-main}"
# Repartir de main après l'attente du groupe de concurrence.
git fetch --quiet origin "$branch"
git checkout --quiet --detach FETCH_HEAD
node scripts/build-shapes.mjs
if ! node scripts/build-rail.mjs; then
  echo 'Voies ferrées inchangées après un échec de téléchargement.'
fi
node scripts/validate-geodata.mjs

if [ -z "$(git status --porcelain -- data/shapes.json data/rail.json)" ]; then
  echo 'Réseau inchangé.'
  exit 0
fi
git add data/shapes.json data/rail.json
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit -m 'Tracés des lignes mis à jour depuis OpenStreetMap'
git push origin "HEAD:refs/heads/$branch"

# François SIROUX
