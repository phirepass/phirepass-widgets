#!/usr/bin/env bash
# Puts the release commit (HEAD) on master, with its tag, in one push.
#   push-release.sh [tag]
# If something was merged while the release ran, the release commit is merged
# into the new master. The tag stays on the code that was released.
set -euo pipefail
release=$(git rev-parse HEAD)
tag=${1:-}
[ -z "$tag" ] || git tag -f "$tag" "$release"
for _ in 1 2 3; do
    git fetch -q origin master
    git checkout -q -B master origin/master
    git merge -q --no-edit "$release"
    git push -q --atomic origin master ${tag:+"refs/tags/$tag"} && exit 0
    sleep 3
done
echo "::error::Could not push the release commit${tag:+ and tag $tag}"
exit 1
