#!/usr/bin/env sh
set -eu

repo="growsight/tap"
version="${TAP_VERSION:-latest}"
install_dir="${TAP_INSTALL_DIR:-$HOME/.local/bin}"

usage() {
  cat <<'EOF'
Usage: install.sh [--version <tag>] [--dir <path>]

Installs or upgrades tap from public GitHub Releases by overwriting the target
file. tap ships as one Bun bundle (`#!/usr/bin/env bun`), so it runs on any
OS/arch that has Bun.

Environment:
  TAP_VERSION       Release tag to install, for example v0.11.0. Defaults to latest.
  TAP_INSTALL_DIR   Install directory. Defaults to ~/.local/bin.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      if [ $# -lt 2 ]; then
        echo "install.sh: --version requires a value" >&2
        exit 2
      fi
      version="$2"
      shift 2
      ;;
    --dir)
      if [ $# -lt 2 ]; then
        echo "install.sh: --dir requires a value" >&2
        exit 2
      fi
      install_dir="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "install.sh: missing required command: $1${2:+ ($2)}" >&2
    exit 1
  }
}

need curl
need bun "tap runs on Bun: https://bun.sh"
need mktemp

if [ "$version" = "latest" ]; then
  base_url="https://github.com/${repo}/releases/latest/download"
else
  case "$version" in
    v*) ;;
    *) version="v${version}" ;;
  esac
  base_url="https://github.com/${repo}/releases/download/${version}"
fi

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT INT TERM

echo "Downloading tap (${version}) from ${repo}" >&2
curl -fsSL "${base_url}/tap" -o "${tmp_dir}/tap"
curl -fsSL "${base_url}/tap.sha256" -o "${tmp_dir}/tap.sha256"

expected="$(awk '{ print $1; exit }' "${tmp_dir}/tap.sha256")"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmp_dir}/tap" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmp_dir}/tap" | awk '{print $1}')"
else
  echo "install.sh: sha256sum or shasum is required for checksum verification" >&2
  exit 1
fi
if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
  echo "install.sh: checksum mismatch for tap (${version})" >&2
  echo "  expected ${expected:-<missing>}" >&2
  echo "  actual   ${actual}" >&2
  exit 1
fi

mkdir -p "$install_dir"
cp "${tmp_dir}/tap" "${install_dir}/tap"
chmod 755 "${install_dir}/tap"

echo "tap $("${install_dir}/tap" --version) installed to ${install_dir}/tap"
case ":$PATH:" in
  *":$install_dir:"*) ;;
  *) echo "Add ${install_dir} to PATH if tap is not found." >&2 ;;
esac
