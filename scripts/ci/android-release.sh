#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY manquant}"
# Première migration seulement : référence de signature et de version historique.
legacy="https://github.com/Qoats/Kumm/releases/download/android-0.53.0-155"

get_previous_release() {
  if gh api "repos/$repo/releases/latest" > "$tmp/release.json" 2> "$tmp/gh.err"; then
    previous_tag=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).tag_name)' "$tmp/release.json")
    [[ "$previous_tag" =~ ^android-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]]
    previous_url="https://github.com/$repo/releases/download/$previous_tag"
  elif grep -q "HTTP 404" "$tmp/gh.err"; then
    previous_tag=""
    previous_url="$legacy"
  else
    cat "$tmp/gh.err" >&2
    echo "GitHub Releases n'a pas pu être lu." >&2
    exit 1
  fi
}

download_previous() {
  if [[ "$previous_url" == "$legacy" ]]; then
    curl -fsSL --retry 3 "$previous_url/$1" -o "$tmp/$1"
  else
    gh release download "$previous_tag" --repo "$repo" --pattern "$1" --dir "$tmp" --clobber
  fi
}

case "${1:-}" in
  prepare)
    get_previous_release
    download_previous latest.json
    cp "$tmp/latest.json" release-base.json
    download_previous kumm.apk
    tools="$ANDROID_HOME/build-tools/36.0.0"
    "$tools/apksigner" verify "$tmp/kumm.apk"
    "$tools/apksigner" verify kumm.apk
    python3 scripts/android/apk-cert.py "$tmp/kumm.apk" > "$tmp/previous.cert"
    python3 scripts/android/apk-cert.py kumm.apk > "$tmp/candidate.cert"
    "$tools/aapt" dump badging kumm.apk > "$tmp/candidate.badging"
    code=$(( KUMM_ANDROID_VERSION_BASE + GITHUB_RUN_NUMBER ))
    if [[ "${KUMM_ALLOW_CERT_CHANGE:-false}" == true ]]; then export KUMM_ALLOW_CERT_CHANGE=1; else unset KUMM_ALLOW_CERT_CHANGE; fi
    node scripts/android/release.mjs kumm.apk "$code" "$tmp/latest.json" "$tmp/candidate.badging" \
      "$tmp/previous.cert" "$tmp/candidate.cert" latest.json
    ;;
  publish)
    tag=$(node -p '"android-" + require("./latest.json").version + "-" + require("./latest.json").code')
    [[ "$tag" =~ ^android-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]]
    if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
      echo "La release $tag existe déjà."
      exit 0
    fi
    get_previous_release
    download_previous latest.json
    if ! cmp -s release-base.json "$tmp/latest.json"; then
      echo "Une autre release a été publiée. Préparer de nouveau le candidat Android." >&2
      exit 1
    fi
    version=$(node -p 'require("./latest.json").version')
    gh release create "$tag" kumm.apk latest.json --repo "$repo" \
      --target "$GITHUB_SHA" --draft --title "Kumm Android $version" --notes-file docs/ANDROID-RELEASE-NOTES.md
    echo "Release $tag créée en brouillon sur GitHub. La publier depuis GitHub Releases."
    ;;
  *) exit 2 ;;
esac

# François SIROUX
