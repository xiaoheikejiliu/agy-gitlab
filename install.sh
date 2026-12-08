#!/usr/bin/env sh
set -eu

# agy-gitlab one-command installer for macOS / Linux
# Local usage:
#   sh ./install.sh
#   sh ./install.sh doctor
#   sh ./install.sh uninstall
# Remote usage:
#   curl -fsSL https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.sh | sh

DEFAULT_REPO="https://github.com/xiaoheikejiliu/agy-gitlab.git"
DEFAULT_TARGET="${HOME}/.gemini/config/plugins/gitlab-hub"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 20 is required. Install Node.js first: https://nodejs.org/" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found $(node -v))." >&2
  exit 1
fi

HAS_SUBCMD=0
case "${1:-}" in
  install|uninstall|doctor|status|-h|--help)
    HAS_SUBCMD=1
    ;;
esac

SCRIPT_DIR=""
case "$0" in
  */*|*.sh)
    if [ -f "$0" ]; then
      case "$0" in
        */*) script_parent=${0%/*} ;;
        *)   script_parent=. ;;
      esac
      SCRIPT_DIR="$(CDPATH='' cd -P -- "${script_parent:-/}" 2>/dev/null && pwd -P)" || SCRIPT_DIR=""
    fi
    ;;
esac

# Local checkout mode
if [ -n "${SCRIPT_DIR}" ] && [ -f "${SCRIPT_DIR}/plugin.json" ] && [ -f "${SCRIPT_DIR}/scripts/install.mjs" ]; then
  if [ ! -f "${SCRIPT_DIR}/dist/mcp-server.mjs" ] || [ ! -f "${SCRIPT_DIR}/dist/app.html" ]; then
    echo "Building gitlab-hub runtime bundle..."
    (cd "${SCRIPT_DIR}" && npm install --no-audit --no-fund && npm run build)
  fi
  if [ "${HAS_SUBCMD}" -eq 1 ]; then
    exec node "${SCRIPT_DIR}/scripts/install.mjs" "$@"
  else
    exec node "${SCRIPT_DIR}/scripts/install.mjs" install "$@"
  fi
fi

# Direct maintenance against existing installation
if [ "${HAS_SUBCMD}" -eq 1 ] && [ "${1:-}" != "install" ] && [ -f "${DEFAULT_TARGET}/scripts/install.mjs" ]; then
  exec node "${DEFAULT_TARGET}/scripts/install.mjs" "$@"
fi

# Remote clone mode (e.g. curl -fsSL ... | sh)
REPO_URL="${AGY_GITLAB_REPO:-${DEFAULT_REPO}}"
if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required for remote installation." >&2
  exit 1
fi

TMP_CLONE="$(mktemp -d "${TMPDIR:-/tmp}/agy-gitlab-install.XXXXXX")"
cleanup() {
  rm -rf "${TMP_CLONE}"
}
trap cleanup EXIT INT TERM

echo "Cloning agy-gitlab from ${REPO_URL}..."
git clone --depth 1 "${REPO_URL}" "${TMP_CLONE}"

if [ "${HAS_SUBCMD}" -eq 1 ]; then
  node "${TMP_CLONE}/scripts/install.mjs" "$@"
else
  node "${TMP_CLONE}/scripts/install.mjs" install "$@"
fi
