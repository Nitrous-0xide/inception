#!/bin/sh
# INCEPTION installer for Linux (x86_64 / aarch64).
# Installs a standalone `inception` binary system-wide so `inception` works from any shell.
# Usage:  curl -fsSL https://github.com/Nitrous-0xide/inception/releases/latest/download/install.sh | sudo sh
# Env overrides:
#   INCEPTION_VERSION=v0.1.0        specific release tag (default: latest)
#   INCEPTION_RELEASE_URL=<url>     custom release download base URL
#   INCEPTION_INSTALL_DIR=<dir>     custom install directory (default: /usr/local/bin)
set -eu

REPO="${INCEPTION_REPO:-Nitrous-0xide/inception}"
VERSION="${INCEPTION_VERSION:-latest}"
BASE_URL="${INCEPTION_RELEASE_URL:-}"
if [ -z "$BASE_URL" ]; then
	case "$VERSION" in
		latest|"") BASE_URL="https://github.com/$REPO/releases/latest/download" ;;
		v*) BASE_URL="https://github.com/$REPO/releases/download/$VERSION" ;;
		*) BASE_URL="https://github.com/$REPO/releases/download/v$VERSION" ;;
	esac
fi

OS="$(uname -s 2>/dev/null || echo unknown)"
case "$OS" in
	Linux) ;;
	*)
		echo "inception installer: this script is for Linux (found '$OS')." >&2
		echo "On Windows run install.ps1 in PowerShell instead." >&2
		exit 1
		;;
esac

ARCH="$(uname -m 2>/dev/null || echo unknown)"
case "$ARCH" in
	x86_64|amd64) ASSET="inception-linux-x64" ;;
	aarch64|arm64) ASSET="inception-linux-arm64" ;;
	*)
		echo "inception installer: unsupported CPU architecture '$ARCH' (supported: x86_64, aarch64)." >&2
		exit 1
		;;
esac

INSTALL_DIR="${INCEPTION_INSTALL_DIR:-/usr/local/bin}"
TARGET="$INSTALL_DIR/inception"

# Decide whether we need sudo.
if [ "$(id -u)" -eq 0 ]; then
	SUDO=""
elif [ -d "$INSTALL_DIR" ] && [ -w "$INSTALL_DIR" ]; then
	SUDO=""
elif [ ! -e "$INSTALL_DIR" ] && [ -w "$(dirname "$INSTALL_DIR")" ]; then
	SUDO=""
elif command -v sudo >/dev/null 2>&1; then
	SUDO="sudo"
else
	echo "inception installer: need root privileges to write to $INSTALL_DIR (run with sudo or as root)." >&2
	exit 1
fi

TMPDIR="$(mktemp -d "${TMPDIR:-/tmp}/inception-install.XXXXXX")"
cleanup() { rm -rf "$TMPDIR"; }
trap cleanup EXIT INT TERM

download() {
	url="$1"
	out="$2"
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL --retry 3 --connect-timeout 20 "$url" -o "$out"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -T 20 -O "$out" "$url"
	else
		echo "inception installer: curl or wget is required to download the release." >&2
		exit 1
	fi
}

echo "Downloading INCEPTION ($ASSET) from $BASE_URL ..."
download "$BASE_URL/$ASSET" "$TMPDIR/inception"

# Verify SHA-256 when the release publishes SHA256SUMS and a tool is available.
if download "$BASE_URL/SHA256SUMS" "$TMPDIR/SHA256SUMS" 2>/dev/null; then
	EXPECTED="$(awk -v a="$ASSET" '$2==a || $2=="*"a {print $1; exit}' "$TMPDIR/SHA256SUMS" 2>/dev/null || true)"
	if [ -n "$EXPECTED" ]; then
		if command -v sha256sum >/dev/null 2>&1; then
			ACTUAL="$(sha256sum "$TMPDIR/inception" | awk '{print $1}')"
		elif command -v shasum >/dev/null 2>&1; then
			ACTUAL="$(shasum -a 256 "$TMPDIR/inception" | awk '{print $1}')"
		else
			ACTUAL=""
		fi
		if [ -n "$ACTUAL" ] && [ "$ACTUAL" != "$EXPECTED" ]; then
			echo "inception installer: SHA-256 mismatch for $ASSET (expected $EXPECTED, got $ACTUAL). Aborting." >&2
			exit 1
		fi
		[ -n "$ACTUAL" ] && echo "Checksum verified."
	fi
fi

echo "Installing to $TARGET ..."
$SUDO mkdir -p "$INSTALL_DIR"
if command -v install >/dev/null 2>&1; then
	$SUDO install -m 0755 "$TMPDIR/inception" "$TARGET"
else
	$SUDO cp "$TMPDIR/inception" "$TARGET"
	$SUDO chmod 0755 "$TARGET"
fi

# Make `inception` reachable from every shell, including minimal PATHs (/usr/bin:/bin).
# When installing to the default /usr/local/bin, also expose a /usr/bin symlink.
if [ "$INSTALL_DIR" = "/usr/local/bin" ] && [ -d /usr/bin ]; then
	$SUDO ln -sf "$TARGET" /usr/bin/inception 2>/dev/null || true
fi

# If a non-default install dir is used, tell the user how to put it on PATH.
case ":$PATH:" in
	*":$INSTALL_DIR:"*) ;;
	*)
		if [ "$INSTALL_DIR" != "/usr/local/bin" ]; then
			echo "Note: $INSTALL_DIR is not in your current PATH. Add it, e.g.:"
			echo "  export PATH=\"$INSTALL_DIR:\$PATH\""
		fi
		;;
esac

echo "Installed: $("$TARGET" --version)"
echo "Run 'inception' from any new shell (bash, zsh, sh, fish, etc.)."
