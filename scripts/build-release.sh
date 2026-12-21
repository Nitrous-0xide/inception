#!/usr/bin/env bash
# Build standalone INCEPTION binaries for Windows and Linux + checksums.
# Usage: bash scripts/build-release.sh [output-dir]   (default: ./dist)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$ROOT/dist}"
mkdir -p "$OUT"

echo "==> Building INCEPTION standalone binaries (Bun $(bun --version))"
bun build "$ROOT/src/cli.ts" --compile --target=bun-linux-x64    --outfile "$OUT/inception-linux-x64"
bun build "$ROOT/src/cli.ts" --compile --target=bun-linux-arm64  --outfile "$OUT/inception-linux-arm64"
bun build "$ROOT/src/cli.ts" --compile --target=bun-windows-x64  --outfile "$OUT/inception-windows-x64.exe"
bun build "$ROOT/src/cli.ts" --compile --target=bun-windows-arm64 --outfile "$OUT/inception-windows-arm64.exe"

# install.sh MUST be LF-only in the release. A CRLF shell script dies on Linux at
# the first `case ... in` ("syntax error near unexpected token `in\r'") before it
# downloads anything. `core.autocrlf=true` on Windows re-adds CRs to the working
# tree, so normalise here rather than trusting the checkout — see .gitattributes.
tr -d '\r' < "$ROOT/install.sh" > "$OUT/install.sh"
cp "$ROOT/install.ps1" "$OUT/install.ps1"
chmod +x "$OUT/inception-linux-x64" "$OUT/inception-linux-arm64" "$OUT/install.sh"

( cd "$OUT" && sha256sum \
    inception-linux-x64 \
    inception-linux-arm64 \
    inception-windows-x64.exe \
    inception-windows-arm64.exe > SHA256SUMS )

echo "==> Release assets in $OUT"
ls -lh "$OUT"
echo "==> SHA256SUMS"
cat "$OUT/SHA256SUMS"
