#!/usr/bin/env bash
# Prints `state=<hash>` for $GITHUB_OUTPUT: the state of the Debian bookworm archives the images' `apt-get upgrade`
# installs from, as a hash of each archive's Release date. The Dockerfiles take it as DEBIAN_ARCHIVE, so the upgrade
# layer is rebuilt when Debian publishes (a security fix, a point release) and reused from the build cache otherwise.
# Without it a cached layer keeps the packages of its first build, and Trivy fails on fixes the archive already has.
set -euo pipefail
for dist in debian/dists/bookworm debian/dists/bookworm-updates debian-security/dists/bookworm-security; do
  # sed reads the whole file: a reader that quits early would fail curl on SIGPIPE under pipefail.
  date=$(curl -fsSL --retry 3 "https://deb.debian.org/${dist}/InRelease" | sed -n 's/^Date: //p')
  [ -n "$date" ] || { echo "no Date in ${dist}/InRelease" >&2; exit 1; }
  echo "${dist} ${date}"
done | sha256sum | cut -c1-16 | sed 's/^/state=/'
