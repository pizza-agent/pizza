#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
if [[ ! ${1:-} =~ ^[1-9][0-9]*$ || $# -gt 2 || ( $# -eq 2 && $2 != --upload ) ]]; then
	echo "Usage: bash testflight.sh BUILD_NUMBER [--upload]" >&2
	exit 2
fi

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
plutil -insert signingStyle -string automatic "$options"
plutil -insert testFlightInternalTestingOnly -bool YES "$options"
plutil -insert manageAppVersionAndBuildNumber -bool NO "$options"
plutil -insert uploadSymbols -bool YES "$options"

export_archive() {
	xcodebuild -exportArchive -archivePath "$archive" -allowProvisioningUpdates \
		-exportOptionsPlist "$options" -exportPath "$out/$1"
}
export_archive Export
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
echo "Verified $out/Export/Pizza.ipa"

if [[ ${2:-} == --upload ]]; then
	plutil -replace destination -string upload "$options"
	export_archive Upload
fi
