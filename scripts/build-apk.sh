#!/usr/bin/env bash
# Single entrypoint for building the Android preview APK on EAS.
#
#   npm run build:apk            (or: bash scripts/build-apk.sh)
#
# Env:
#   EXPO_TOKEN          required (never printed). Create at expo.dev -> Access tokens.
#   EXPO_PUBLIC_DOMAIN  API host the app talks to, no scheme/port.
#                       Default: edenmux-api.onrender.com
#   EAS_PROFILE         EAS build profile (default: preview -> APK)
#   EAS_WAIT=1          wait for the build to finish (default: queue and return)
#
# EXPO_PUBLIC_DOMAIN is stored as a plaintext EAS environment variable for the
# profile's environment (eas.json: "environment"), so it is not hard-coded in
# the repo. The built APK is then served by GET /api/dl/apk (server/apkDownload.ts).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${EXPO_TOKEN:?EXPO_TOKEN is not set}"
PROFILE="${EAS_PROFILE:-preview}"
DOMAIN="${EXPO_PUBLIC_DOMAIN:-edenmux-api.onrender.com}"

DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"
if [[ ! "$DOMAIN" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "Refusing odd EXPO_PUBLIC_DOMAIN value." >&2; exit 1
fi

# Pin to eas-cli v25 (eas.json cli.version is ">= 25.0.0 < 26.0.0").
# Always use npx so a newer global install cannot slip in.
EAS=(npx --yes eas-cli@25)

echo "Building Android '$PROFILE' APK for API host: $DOMAIN"
"${EAS[@]}" env:create "$PROFILE" --name EXPO_PUBLIC_DOMAIN --value "$DOMAIN" \
  --visibility plaintext --scope project --force --non-interactive

WAIT=(--no-wait)
[ "${EAS_WAIT:-}" = "1" ] && WAIT=(--wait)
"${EAS[@]}" build --platform android --profile "$PROFILE" --non-interactive "${WAIT[@]}"
