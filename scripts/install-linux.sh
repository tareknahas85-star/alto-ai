#!/usr/bin/env bash
# Alto one-line installer for Ubuntu and Debian (x86_64):
#   curl -fsSL https://raw.githubusercontent.com/tareknahas85-star/alto-ai/master/scripts/install-linux.sh | bash
# The .deb is used because its post-install step sets up the sandbox profile Ubuntu 24.04 requires.
# Everything sits in main() so a partly downloaded script runs nothing.
set -euo pipefail

main() {
  command -v apt-get >/dev/null || { echo "This installer needs Ubuntu or Debian (apt)." >&2; exit 1; }
  command -v python3 >/dev/null || { echo "This installer needs python3." >&2; exit 1; }
  [ "$(uname -m)" = "x86_64" ] || { echo "Only x86_64 is built." >&2; exit 1; }

  local release asset url digest workdir
  release="$(curl -fsSL https://api.github.com/repos/tareknahas85-star/alto-ai/releases/latest)"
  asset="$(printf '%s' "$release" | python3 -c '
import json, sys
for a in json.load(sys.stdin)["assets"]:
    if a["name"].endswith(".deb") and str(a.get("digest", "")).startswith("sha256:"):
        print(a["browser_download_url"], a["digest"][7:])
        break
')"
  [ -n "$asset" ] || { echo "The latest release has no .deb with a published SHA-256." >&2; exit 1; }
  read -r url digest <<<"$asset"

  workdir="$(mktemp -d)"
  trap "rm -rf '$workdir'" EXIT
  # apt reads the package as its own unprivileged user.
  chmod 755 "$workdir"

  echo "Downloading ${url##*/}..."
  curl -fL --progress-bar -o "$workdir/alto.deb" "$url"
  echo "$digest  $workdir/alto.deb" | sha256sum --check --quiet

  echo "Installing (sudo may ask for your password)..."
  sudo apt-get install -y "$workdir/alto.deb"
  echo "Alto is installed. Open it from the app menu, or run: alto"
}

main
