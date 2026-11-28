#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
api="$CI_API_V4_URL/projects/$CI_PROJECT_ID"
package="$api/packages/generic/kumm-android"
legacy="https://github.com/Qoats/Kumm/releases/download/android-0.53.0-155"
job_header="JOB-TOKEN: $CI_JOB_TOKEN"

get_previous_release() {
  status=$(curl -sS --retry 3 --header "$job_header" \
    --output "$tmp/release.json" --write-out '%{http_code}' "$api/releases/permalink/latest")
  case "$status" in
    404) previous_url="$legacy" ;;
    200)
      previous_tag=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).tag_name)' "$tmp/release.json")
      [[ "$previous_tag" =~ ^android-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]]
      previous_url="$package/$previous_tag"
      ;;
    *) echo "GitLab Releases a renvoyé HTTP $status." >&2; exit 1 ;;
  esac
}

download_previous() {
  if [[ "$previous_url" == "$legacy" ]]; then
    curl -fsSL --retry 3 "$previous_url/$1" -o "$tmp/$1"
  else
    curl -fsSL --retry 3 --user "gitlab-ci-token:$CI_JOB_TOKEN" "$previous_url/$1" -o "$tmp/$1"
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
    code=$(( KUMM_ANDROID_VERSION_BASE + CI_PIPELINE_IID ))
    if [[ "$KUMM_ALLOW_CERT_CHANGE" == true ]]; then export KUMM_ALLOW_CERT_CHANGE=1; fi
    node scripts/android/release.mjs kumm.apk "$code" "$tmp/latest.json" "$tmp/candidate.badging" \
      "$tmp/previous.cert" "$tmp/candidate.cert" latest.json
    ;;
  publish)
    tag=$(node -p '"android-" + require("./latest.json").version + "-" + require("./latest.json").code')
    [[ "$tag" =~ ^android-[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$ ]]
    get_previous_release
    if [[ "$previous_url" == "$package/$tag" ]]; then
      echo "La release $tag est déjà publiée."
      exit 0
    fi
    download_previous latest.json
    if ! cmp -s release-base.json "$tmp/latest.json"; then
      echo "Une autre release a été publiée. Préparer de nouveau le candidat Android." >&2
      exit 1
    fi
    for asset in kumm.apk latest.json; do
      url="$package/$tag/$asset"
      status=$(curl -sSL --retry 3 --user "gitlab-ci-token:$CI_JOB_TOKEN" --output "$tmp/existing" --write-out '%{http_code}' "$url")
      case "$status" in
        200) cmp -s "$asset" "$tmp/existing" ;;
        404) curl -fsSL --user "gitlab-ci-token:$CI_JOB_TOKEN" --upload-file "$asset" "$url" ;;
        *) echo "Paquet $asset : HTTP $status." >&2; exit 1 ;;
      esac
    done
    node --input-type=commonjs - "$tag" "$package" "$CI_COMMIT_SHA" > "$tmp/request.json" <<'NODE'
const fs = require("node:fs");
const [tag, packageUrl, ref] = process.argv.slice(2);
const { version } = require("./latest.json");
const links = ["kumm.apk", "latest.json"].map(name => ({
  name, url: `${packageUrl}/${tag}/${name}`, direct_asset_path: `/${name}`, link_type: "package"
}));
console.log(JSON.stringify({
  tag_name: tag, ref, name: `Kumm Android ${version}`,
  description: fs.readFileSync("docs/ANDROID-RELEASE-NOTES.md", "utf8"),
  assets: { links }
}));
NODE
    curl -fsS --header "$job_header" --header 'Content-Type: application/json' \
      --data-binary "@$tmp/request.json" "$api/releases" --output "$tmp/result.json"
    echo "Release $tag publiée sur GitLab."
    ;;
  *) exit 2 ;;
esac

# François SIROUX
