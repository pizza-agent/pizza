#!/bin/bash
# Install the iOS distribution identity only for this build. Upload uses
# a separate App Store Connect credential in a later workflow step.
set -euo pipefail
umask 077
: "${IOS_DISTRIBUTION_P12_BASE64:?}" "${IOS_DISTRIBUTION_P12_PASSWORD:?}" "${IOS_APP_STORE_PROFILE_BASE64:?}"
: "${PIZZA_IOS_VERSION:?}"
work=$(mktemp -d "${RUNNER_TEMP:?}/pizza-ios.XXXXXX")
keychain="$work/signing.keychain-db"
password=$(openssl rand -hex 32)
profiles="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
installed=""
original=()
while IFS= read -r file; do
	original+=("$file")
done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"|"$//g')
cleanup() {
	if [[ -f "$keychain" ]]; then
		security list-keychains -d user -s "${original[@]}" || true
		security delete-keychain "$keychain" || true
	fi
	if [[ -n "$installed" ]]; then rm -f "$installed"; fi
	rm -f "$work/identity.p12" "$work/app.mobileprovision" "$work/profile.plist"
	rmdir "$work" 2>/dev/null || true
}
trap cleanup EXIT

printf '%s' "$IOS_DISTRIBUTION_P12_BASE64" | base64 --decode > "$work/identity.p12"
printf '%s' "$IOS_APP_STORE_PROFILE_BASE64" | base64 --decode > "$work/app.mobileprovision"
unset IOS_DISTRIBUTION_P12_BASE64 IOS_APP_STORE_PROFILE_BASE64
security cms -D -i "$work/app.mobileprovision" -o "$work/profile.plist"
profile_value() { plutil -extract "$1" raw -o - "$work/profile.plist"; }
if [[ $(profile_value Entitlements.application-identifier) != 7A9LHDMTV5.ai.pizza.ios ||
	$(profile_value Entitlements.aps-environment) != production ||
	$(profile_value Entitlements.beta-reports-active) != true ||
	$(profile_value Entitlements.get-task-allow) != false ]]; then
	echo "Expected an App Store profile for ai.pizza.ios with production push." >&2
	exit 1
fi
PIZZA_IOS_PROFILE_UUID=$(profile_value UUID)
[[ $PIZZA_IOS_PROFILE_UUID =~ ^[0-9A-Fa-f-]{36}$ ]]
mkdir -p "$profiles"
profile="$profiles/$PIZZA_IOS_PROFILE_UUID.mobileprovision"
if [[ -e "$profile" ]]; then
	cmp "$profile" "$work/app.mobileprovision"
else
	cp "$work/app.mobileprovision" "$profile"
	installed="$profile"
fi

security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$work/identity.p12" -k "$keychain" -P "$IOS_DISTRIBUTION_P12_PASSWORD" -T /usr/bin/codesign
unset IOS_DISTRIBUTION_P12_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain" "${original[@]}"
PIZZA_IOS_CERT_SHA1=$(security find-identity -v -p codesigning "$keychain" |
	awk '/"Apple Distribution: .*\(7A9LHDMTV5\)"/ {print $2}')
if [[ ! $PIZZA_IOS_CERT_SHA1 =~ ^[0-9A-Fa-f]{40}$ ]]; then
	echo "Expected one valid Apple Distribution identity for the Pizza team." >&2
	exit 1
fi
export PIZZA_IOS_PROFILE_UUID PIZZA_IOS_CERT_SHA1
bash "$(dirname "$0")/testflight.sh" "${1:?Missing build number}"
