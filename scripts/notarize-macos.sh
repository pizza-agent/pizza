#!/bin/bash
# Submit the outer DMG once. Apple issues tickets for the nested app as well.
set -euo pipefail
app=${1:?Expected app path}
dmg=${2:?Expected dmg path}
key=${APPLE_API_KEY_PATH:?Set APPLE_API_KEY_PATH}
[[ -f "$key" && -f "$dmg" ]]
auth=(--key "$key" --key-id "${APPLE_API_KEY:?}" --issuer "${APPLE_API_ISSUER:?}")
bash scripts/sign-developer-id.sh verify "$app"
codesign --verify --strict -R '=anchor apple generic and certificate leaf[subject.OU] = "7A9LHDMTV5" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$dmg"
result=$(xcrun notarytool submit "$dmg" "${auth[@]}" --wait --timeout 45m --output-format json)
echo "$result"
if [[ "$(plutil -extract status raw - <<< "$result")" != Accepted ]]; then
	id=$(plutil -extract id raw - <<< "$result")
	xcrun notarytool log "$id" "${auth[@]}"
	exit 1
fi
for item in "$app" "$dmg"; do
	xcrun stapler staple "$item"
	xcrun stapler validate "$item"
done
spctl --assess --type execute --verbose=2 "$app"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
