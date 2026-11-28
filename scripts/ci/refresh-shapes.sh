#!/usr/bin/env bash
set -euo pipefail

# Repartir de main après l'attente du resource_group.
git fetch --quiet origin "$CI_DEFAULT_BRANCH"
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
git -c user.name='Kumm CI' -c user.email='kumm-ci@users.noreply.gitlab.com' \
  commit -m 'Tracés des lignes mis à jour depuis OpenStreetMap'
git push origin "HEAD:refs/heads/$CI_DEFAULT_BRANCH"

# François SIROUX
