#!/usr/bin/env bash
# Beta.6 accepts only the literal "preview" prerelease. Its bridge must
# remain on the first Preview, which follows Latest for subsequent updates.
set -euo pipefail
base="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/releases"
latest="$base/latest/download/latest-v1.json"
[[ "$RELEASE_TAG" == v2.0.0-preview.3 ]]

read_feed() {
  curl -fsSL --max-time 30 --retry 3 "$1"
}

check_feed() {
  local url=$1 version=$2
  read_feed "$base/download/v$version/latest-v1.json" > "$version.json"
  jq -e --arg version "$version" '.version == $version' "$version.json" >/dev/null
  read_feed "$url" | cmp - "$version.json"
}

check_feed "$base/download/channel-v2-beta/latest-v1.json" 2.0.0-beta.6
check_feed "$base/download/channel-v2-preview/latest-v1.json" 2.0.0-preview
# Latest must still be the exact published predecessor, even on a retry.
check_feed "$latest" 2.0.0-preview.2
for tag in v1.0.13 v2.0.0-beta.6 v2.0.0-preview v2.0.0-preview.2; do
  read_feed "$base/download/$tag/minisign.pub" | cmp - release-assets/minisign.pub
done
if [[ "$1" == check ]]; then exit 0; fi
[[ "$1" == promote ]]
jq -e --arg version "${RELEASE_TAG#v}" '.version == $version' latest.published.json >/dev/null
cmp latest.published.json release-updater-assets/latest-v1.json
gh release edit "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --prerelease=false --latest=true
for attempt in {1..60}; do
  if read_feed "$latest" | cmp -s - latest.published.json; then exit 0; fi
  sleep 5
done
echo "Latest did not converge to $RELEASE_TAG" >&2
exit 1
