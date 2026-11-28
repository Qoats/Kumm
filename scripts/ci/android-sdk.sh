#!/usr/bin/env bash
set -euo pipefail

apt-get update -qq
apt-get install -y --no-install-recommends openjdk-21-jdk-headless python3 unzip
sdk_zip="$(mktemp)"
trap 'rm -f "$sdk_zip"' EXIT
curl --fail --silent --show-error --location --retry 3 \
  https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip \
  --output "$sdk_zip"
echo "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583  $sdk_zip" | sha256sum -c
mkdir -p "$ANDROID_HOME/cmdline-tools"
unzip -q "$sdk_zip" -d "$ANDROID_HOME/cmdline-tools"
mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
sdkmanager="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
# sdkmanager peut fermer le tube avant yes après la dernière licence.
( set +o pipefail; yes | "$sdkmanager" --licenses >/dev/null )
"$sdkmanager" 'platforms;android-36' 'build-tools;36.0.0'

# François SIROUX
