#!/usr/bin/env bash
set -euo pipefail

# Deux commandes, deux étapes du workflow :
#   build  construit et vérifie les artefacts (aucun secret : les PR peuvent l'exécuter) ;
#   sign   signe l'AAB Play ou l'APK sideload (secrets réservés aux lancements manuels sur main).
# La configuration Firebase (kumm-google-services.json) est préparée par une étape dédiée du workflow, puis recopiée
# dans android/app/ une fois le projet Android créé par `cap add android`.

command="${1:-build}"
case "$command" in
  build) ;;
  sign) ;;
  *) exit 2 ;;
esac

VERSION_CODE=$(( KUMM_ANDROID_VERSION_BASE + GITHUB_RUN_NUMBER ))
export VERSION_CODE
case "$PROFILE" in
  play)
    export VITE_PLAY_UPDATES=1
    if [[ "${KUMM_PLAY_INTEGRITY:-false}" == true ]]; then export VITE_PLAY_INTEGRITY_ENABLED=1; fi
    export VITE_CTS_RELAY_URL="${VITE_CTS_RELAY_URL:-https://api.kumm.fr}"
    ;;
  sideload) export VITE_SIDELOAD_UPDATES=1 ;;
  *) exit 2 ;;
esac

trusted_manual=false
if [[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_REF:-}" == refs/heads/main ]]; then
  trusted_manual=true
fi

analyzer="$ANDROID_HOME/cmdline-tools/latest/bin/apkanalyzer"
build_tools="$ANDROID_HOME/build-tools/36.0.0"

if [[ "$command" == build ]]; then
  npm ci
  npx cap add android

  # Configuration Firebase préparée par le workflow (lancement manuel sur main uniquement) : copiée seulement maintenant
  if [[ -f kumm-google-services.json ]]; then
    cp kumm-google-services.json android/app/google-services.json
    export VITE_PUSH=1
  fi

  node scripts/android/prepare-android.mjs "$PROFILE" "$VERSION_CODE"
  npm run build:android
  (cd android && ./gradlew --max-workers=2 testDebugUnitTest assembleDebug)
  cp android/app/build/outputs/apk/debug/app-debug.apk kumm-test.apk
  python3 scripts/android/check-android-package.py kumm-test.apk

  if [[ "$PROFILE" == play ]]; then
    (cd android && ./gradlew --max-workers=2 bundleRelease)
    cp android/app/build/outputs/mapping/release/mapping.txt mapping.txt
    test -s mapping.txt
    cp android/app/build/outputs/bundle/release/app-release.aab kumm-play-unsigned.aab
    python3 scripts/android/check-android-package.py kumm-play-unsigned.aab
    permissions="$("$analyzer" manifest permissions kumm-test.apk)"
    if grep -Eq 'REQUEST_INSTALL_PACKAGES|FOREGROUND_SERVICE|POST_NOTIFICATIONS' <<<"$permissions"; then
      echo 'Le profil Play contient une autorisation interdite.' >&2
      exit 1
    fi
    test "$("$analyzer" manifest target-sdk kumm-test.apk)" -ge 36
    manifest="$("$analyzer" manifest print kumm-test.apk)"
    if grep -Eq 'TripService|TrafficWidget|BikeWidget|foregroundServiceType' <<<"$manifest"; then
      echo 'Le profil Play contient un composant interdit.' >&2
      exit 1
    fi
  fi
  exit 0
fi

# --- sign : signature réservée aux lancements manuels sur main ---
if [[ "$trusted_manual" != true ]]; then
  echo 'Signature réservée aux lancements manuels sur main : aucun fichier signé.'
  exit 0
fi
if [[ "$PROFILE" == sideload && "${KUMM_PUBLISH:-false}" != true ]]; then
  echo 'Profil sideload sans option « publier » : aucun fichier signé.'
  exit 0
fi

: "${KUMM_KEYSTORE_B64:?Configurer le secret KUMM_KEYSTORE_B64 dans les secrets Actions.}"
: "${KUMM_KEYSTORE_PASSWORD:?Configurer le secret KUMM_KEYSTORE_PASSWORD dans les secrets Actions.}"
umask 077
signing_dir="$(mktemp -d)"
trap 'rm -rf "$signing_dir"' EXIT
printf '%s' "$KUMM_KEYSTORE_B64" | base64 -d > "$signing_dir/kumm.jks"
if [[ "$PROFILE" == play ]]; then
  cp kumm-play-unsigned.aab kumm-play.aab
  jarsigner -keystore "$signing_dir/kumm.jks" -storetype PKCS12 \
    -storepass:env KUMM_KEYSTORE_PASSWORD -sigalg SHA256withRSA -digestalg SHA-256 kumm-play.aab kumm
  jarsigner -verify kumm-play.aab
  python3 scripts/android/check-android-package.py kumm-play.aab
else
  (cd android && ./gradlew --max-workers=2 assembleRelease)
  "$build_tools/zipalign" -p -f 4 android/app/build/outputs/apk/release/app-release-unsigned.apk "$signing_dir/aligne.apk"
  "$build_tools/apksigner" sign --ks "$signing_dir/kumm.jks" --ks-type PKCS12 \
    --ks-pass env:KUMM_KEYSTORE_PASSWORD --ks-key-alias kumm --out kumm.apk "$signing_dir/aligne.apk"
  "$build_tools/apksigner" verify kumm.apk
  python3 scripts/android/check-android-package.py kumm.apk
fi

# François SIROUX
