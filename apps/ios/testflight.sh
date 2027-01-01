#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
if [[ ! ${1:-} =~ ^[1-9][0-9]*$ || $# -gt 2 || ( $# -eq 2 && $2 != --upload ) ]]; then
	echo "Usage: bash testflight.sh BUILD_NUMBER [--upload]" >&2
	exit 2
fi

case "${PIZZA_IOS_DISTRIBUTION:-internal}" in
	internal) internal=true ;;
	app-store) internal=false ;;
	*) echo "Invalid iOS distribution mode." >&2; exit 2 ;;
esac
mkdir -p build
out=$(mktemp -d "$PWD/build/TestFlight-$1.XXXXXX")
archive="$out/Pizza.xcarchive"
options="$out/ExportOptions.plist"
echo "Output: $out"

# A team without a registered iPhone cannot create a development profile.
# Preserve push entitlements on the intermediate archive so Xcode can
# substitute the production entitlement when it signs for distribution.
xcodebuild -project Pizza.xcodeproj -scheme Pizza -configuration Release \
	-destination 'generic/platform=iOS' -archivePath "$archive" \
	CURRENT_PROJECT_VERSION="$1" CODE_SIGNING_ALLOWED=NO archive
codesign --force --sign - --timestamp=none --generate-entitlement-der \
	--entitlements Pizza.entitlements "$archive/Products/Applications/Pizza.app"

plutil -create xml1 "$options"
plutil -insert method -string app-store-connect "$options"
plutil -insert destination -string export "$options"
plutil -insert teamID -string 7A9LHDMTV5 "$options"
provisioning=-allowProvisioningUpdates
if [[ -n ${PIZZA_IOS_PROFILE_UUID:-} ]]; then
	# CI signs offline with a matching distribution identity and profile.
	# Never ask Xcode to create or replace a profile on the runner.
	provisioning=""
	plutil -insert signingStyle -string manual "$options"
	plutil -insert signingCertificate -string "${PIZZA_IOS_CERT_SHA1:?}" "$options"
	plutil -insert provisioningProfiles -json "{\"ai.pizza.ios\":\"$PIZZA_IOS_PROFILE_UUID\"}" "$options"
else
	plutil -insert signingStyle -string automatic "$options"
fi
plutil -insert testFlightInternalTestingOnly -bool "$internal" "$options"
plutil -insert manageAppVersionAndBuildNumber -bool NO "$options"
plutil -insert uploadSymbols -bool YES "$options"

export_archive() {
	xcodebuild -exportArchive -archivePath "$archive" ${provisioning:+"$provisioning"} \
		-exportOptionsPlist "$options" -exportPath "$out/$1"
}
export_archive Export
test "$(plutil -extract testFlightInternalTestingOnly raw -o - "$out/Export/ExportOptions.plist")" = "$internal"
echo "Verified internal-only export flag is $internal"
unzip -q "$out/Export/Pizza.ipa" -d "$out/verify"
app="$out/verify/Payload/Pizza.app"
codesign --verify --strict "$app"
codesign -d --entitlements - --xml "$app" > "$out/signature.plist"
check_entitlement() {
	if [[ $(plutil -extract "$1" raw -o - "$out/signature.plist") != "$2" ]]; then
		echo "Distribution entitlement check failed: $1 (expected $2)" >&2
		exit 1
	fi
}
check_entitlement application-identifier 7A9LHDMTV5.ai.pizza.ios
check_entitlement aps-environment production
check_entitlement beta-reports-active true
check_entitlement get-task-allow false
test "$(plutil -extract CFBundleVersion raw -o - "$app/Info.plist")" = "$1"
sdk=$(plutil -extract DTSDKName raw -o - "$app/Info.plist")
minimum=$(plutil -extract MinimumOSVersion raw -o - "$app/Info.plist")
echo "Signed IPA built with $sdk, minimum iOS $minimum"
if [[ -n ${PIZZA_IOS_PROFILE_UUID:-} ]]; then
	if [[ ! $sdk =~ ^iphoneos([0-9]+)\. ]] || (( BASH_REMATCH[1] < 27 )); then
		echo "Expected the signed IPA to use iOS SDK 27 or later." >&2
		exit 1
	fi
	security cms -D -i "$app/embedded.mobileprovision" -o "$out/profile.plist"
	test "$(plutil -extract UUID raw -o - "$out/profile.plist")" = "$PIZZA_IOS_PROFILE_UUID"
	test "$(plutil -extract CFBundleShortVersionString raw -o - "$app/Info.plist")" = "${PIZZA_IOS_VERSION:?}"
fi
echo "Verified $out/Export/Pizza.ipa"
if [[ -n ${GITHUB_OUTPUT:-} ]]; then
	echo "ipa=$out/Export/Pizza.ipa" >> "$GITHUB_OUTPUT"
fi

if [[ ${2:-} == --upload ]]; then
	plutil -replace destination -string upload "$options"
	export_archive Upload
fi
