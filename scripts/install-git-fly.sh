#!/usr/bin/env bash
set -euo pipefail

# End-to-end installer for `git fly` (@yneves/fbw) + generic agent rules.
# Zero external runtime dependencies beyond Node.js >= 22.18 and Git.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
GIT_FLY_SRC="${REPO_ROOT}/bin/git-fly.ts"
FBW_SRC="${REPO_ROOT}/bin/fbw.ts"
RULE_SRC="${REPO_ROOT}/rules/git-fly.md"

TARGET_HOME="${HOME}"
GEMINI_DIR=""
BIN_DIR=""
INSTALL_AGY=0
INSTALL_CLAUDE=0
INSTALL_CODEX=0
REPO_RULES_TARGET=""
INIT_TARGET=""
TOWER_REMOTE=""
UNINSTALL=0
FORCE=0

usage() {
  cat <<'EOF'
install-git-fly.sh — Install `git fly` CLI shims and generic agent rules end-to-end

Usage:
  ./scripts/install-git-fly.sh [options]

Options:
  --home <dir>          Override target HOME (e.g. for secondary AGY instances)
  --gemini-dir <dir>    Override Antigravity .gemini dir (default: <home>/.gemini)
  --bin-dir <dir>       Target directory for `git-fly` & `fbw` shims (default: <home>/.local/bin)
  --agy                 Install Antigravity global rule (~/.gemini/config/rules/git-fly.md)
  --claude              Install marker-delimited rule block in ~/.claude/CLAUDE.md
  --codex               Install marker-delimited rule block in ~/.codex/AGENTS.md
  --all-rules           Install global rules for Antigravity, Claude Code, and Codex
  --repo-rules <repo>   Install shared rule into <repo>/.agents/rules/git-fly.md
  --init <repo>         Bootstrap <repo> with `git fly init --hooks --gitattributes`
  --remote <origin|auto> Configure global `fbw.towerRemote` for multi-machine Tower sync
  --force               Overwrite existing unmanaged shims or rule files
  --uninstall           Remove installed shims and managed rule blocks/files
  -h, --help            Show this help message

Examples:
  ./scripts/install-git-fly.sh --agy
  ./scripts/install-git-fly.sh --all-rules --init /path/to/my-repo
  ./scripts/install-git-fly.sh --uninstall --all-rules
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || { echo "Error: --home requires a path" >&2; exit 2; }
      TARGET_HOME="$2"
      shift 2
      ;;
    --gemini-dir)
      [[ $# -ge 2 ]] || { echo "Error: --gemini-dir requires a path" >&2; exit 2; }
      GEMINI_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || { echo "Error: --bin-dir requires a path" >&2; exit 2; }
      BIN_DIR="$2"
      shift 2
      ;;
    --agy|--with-agy-rules)
      INSTALL_AGY=1
      shift
      ;;
    --claude|--with-claude-rules)
      INSTALL_CLAUDE=1
      shift
      ;;
    --codex|--with-codex-rules)
      INSTALL_CODEX=1
      shift
      ;;
    --all-rules)
      INSTALL_AGY=1
      INSTALL_CLAUDE=1
      INSTALL_CODEX=1
      shift
      ;;
    --repo-rules)
      [[ $# -ge 2 ]] || { echo "Error: --repo-rules requires a repo path" >&2; exit 2; }
      REPO_RULES_TARGET="$2"
      shift 2
      ;;
    --init)
      [[ $# -ge 2 ]] || { echo "Error: --init requires a repo path" >&2; exit 2; }
      INIT_TARGET="$2"
      shift 2
      ;;
    --remote)
      [[ $# -ge 2 ]] || { echo "Error: --remote requires a remote name or 'auto'/'off'" >&2; exit 2; }
      TOWER_REMOTE="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

command -v node >/dev/null 2>&1 || { echo "Error: node (>= 22.18.0) is required on PATH" >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "Error: git is required on PATH" >&2; exit 1; }
[[ -f "${GIT_FLY_SRC}" ]] || { echo "Error: missing ${GIT_FLY_SRC}" >&2; exit 1; }
[[ -f "${RULE_SRC}" ]] || { echo "Error: missing ${RULE_SRC}" >&2; exit 1; }

BIN_DIR="${BIN_DIR:-${TARGET_HOME}/.local/bin}"
GEMINI_DIR="${GEMINI_DIR:-${TARGET_HOME}/.gemini}"

upsert_marker_block() {
  local target_file="$1"
  node - "$target_file" "${RULE_SRC}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const target = process.argv[2];
const src = process.argv[3];
const START = '<!-- fbw:git-fly:start -->';
const END = '<!-- fbw:git-fly:end -->';

let body = fs.readFileSync(src, 'utf8');
// Strip YAML frontmatter for standalone CLAUDE.md / AGENTS.md targets
body = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
const block = `${START}\n${body}\n${END}\n`;

fs.mkdirSync(path.dirname(target), { recursive: true });
let existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';

const startIdx = existing.indexOf(START);
const endIdx = existing.indexOf(END);
if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
  const before = existing.slice(0, startIdx);
  const after = existing.slice(endIdx + END.length).replace(/^\r?\n/, '');
  const updated = `${before}${block}${after}`;
  fs.writeFileSync(target, updated, 'utf8');
} else {
  const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : existing.length > 0 ? '\n' : '';
  fs.writeFileSync(target, `${existing}${sep}${block}`, 'utf8');
}
NODE
}

remove_marker_block() {
  local target_file="$1"
  [[ -f "${target_file}" ]] || return 0
  node - "$target_file" <<'NODE'
const fs = require('node:fs');

const target = process.argv[2];
const START = '<!-- fbw:git-fly:start -->';
const END = '<!-- fbw:git-fly:end -->';

const existing = fs.readFileSync(target, 'utf8');
const startIdx = existing.indexOf(START);
const endIdx = existing.indexOf(END);
if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) process.exit(0);

const before = existing.slice(0, startIdx).replace(/\r?\n+$/, '');
const after = existing.slice(endIdx + END.length).replace(/^\r?\n+/, '');
const next = before && after ? `${before}\n\n${after}\n` : before ? `${before}\n` : after ? `${after}\n` : '';
if (next.trim().length === 0) {
  fs.unlinkSync(target);
} else {
  fs.writeFileSync(target, next, 'utf8');
}
NODE
}

install_symlink() {
  local src="$1"
  local dst="$2"
  chmod +x "${src}"
  mkdir -p "$(dirname "${dst}")"
  if [[ -L "${dst}" ]]; then
    local cur
    cur="$(readlink "${dst}")"
    if [[ "${cur}" == "${src}" || "${FORCE}" -eq 1 ]]; then
      ln -sf "${src}" "${dst}"
    else
      echo "Skipped ${dst} (points to ${cur}; pass --force to overwrite)"
      return 0
    fi
  elif [[ -e "${dst}" ]]; then
    if [[ "${FORCE}" -eq 1 ]]; then
      rm -f "${dst}"
      ln -s "${src}" "${dst}"
    else
      echo "Skipped ${dst} (existing non-symlink file; pass --force to overwrite)"
      return 0
    fi
  else
    ln -s "${src}" "${dst}"
  fi
  echo "Installed shim: ${dst} -> ${src}"
}

remove_symlink() {
  local src="$1"
  local dst="$2"
  if [[ -L "${dst}" ]]; then
    local cur
    cur="$(readlink "${dst}")"
    if [[ "${cur}" == "${src}" || "${FORCE}" -eq 1 ]]; then
      rm -f "${dst}"
      echo "Removed shim: ${dst}"
    else
      echo "Kept ${dst} (points to ${cur}; pass --force to remove)"
    fi
  fi
}

install_rule_file() {
  local dst="$1"
  mkdir -p "$(dirname "${dst}")"
  local src_bytes
  src_bytes="$(wc -c < "${RULE_SRC}" | tr -d ' ')"
  if [[ "${src_bytes}" -gt 4000 ]]; then
    echo "Error: source rule file ${RULE_SRC} exceeds 4000-byte budget (${src_bytes} bytes)" >&2
    exit 1
  fi
  if [[ -f "${dst}" && "${FORCE}" -ne 1 ]]; then
    if cmp -s "${RULE_SRC}" "${dst}"; then
      echo "Up to date: ${dst}"
      return 0
    fi
    if ! grep -q '^# Global `git fly` Protocol$' "${dst}"; then
      echo "Skipped ${dst} (existing unmanaged file; pass --force to overwrite)"
      return 0
    fi
  fi
  # Preserve any user-managed local overrides block delimited by <!-- fbw:local:start --> ... <!-- fbw:local:end -->
  node - "${RULE_SRC}" "${dst}" <<'NODE'
const fs = require('node:fs');
const srcPath = process.argv[2];
const dstPath = process.argv[3];
const LOCAL_START = '<!-- fbw:local:start -->';
const LOCAL_END = '<!-- fbw:local:end -->';

const managed = fs.readFileSync(srcPath, 'utf8').replace(/\s+$/, '\n');
let localBlock = '';
if (fs.existsSync(dstPath)) {
  const existing = fs.readFileSync(dstPath, 'utf8');
  const s = existing.indexOf(LOCAL_START);
  const e = existing.indexOf(LOCAL_END);
  if (s !== -1 && e !== -1 && e > s) {
    localBlock = existing.slice(s, e + LOCAL_END.length).trim();
  }
}
const finalBody = localBlock ? `${managed}\n${localBlock}\n` : managed;
fs.writeFileSync(dstPath, finalBody, 'utf8');
NODE
  local bytes
  bytes="$(wc -c < "${dst}" | tr -d ' ')"
  echo "Installed rule: ${dst} (${bytes} bytes; managed template ${src_bytes} bytes)"
}

if [[ "${UNINSTALL}" -eq 1 ]]; then
  remove_symlink "${GIT_FLY_SRC}" "${BIN_DIR}/git-fly"
  remove_symlink "${FBW_SRC}" "${BIN_DIR}/fbw"
  if [[ "${INSTALL_AGY}" -eq 1 ]]; then
    AGY_RULE="${GEMINI_DIR}/config/rules/git-fly.md"
    if [[ -f "${AGY_RULE}" ]]; then
      rm -f "${AGY_RULE}"
      echo "Removed Antigravity global rule: ${AGY_RULE}"
    fi
  fi
  if [[ "${INSTALL_CLAUDE}" -eq 1 ]]; then
    remove_marker_block "${TARGET_HOME}/.claude/CLAUDE.md"
    echo "Cleaned Claude Code rule block: ${TARGET_HOME}/.claude/CLAUDE.md"
  fi
  if [[ "${INSTALL_CODEX}" -eq 1 ]]; then
    remove_marker_block "${TARGET_HOME}/.codex/AGENTS.md"
    echo "Cleaned Codex rule block: ${TARGET_HOME}/.codex/AGENTS.md"
  fi
  if [[ -n "${REPO_RULES_TARGET}" ]]; then
    REPO_RULE_FILE="${REPO_RULES_TARGET}/.agents/rules/git-fly.md"
    if [[ -f "${REPO_RULE_FILE}" ]]; then
      rm -f "${REPO_RULE_FILE}"
      echo "Removed repo rule: ${REPO_RULE_FILE}"
    fi
  fi
  exit 0
fi

install_symlink "${GIT_FLY_SRC}" "${BIN_DIR}/git-fly"
install_symlink "${FBW_SRC}" "${BIN_DIR}/fbw"

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo "Note: add ${BIN_DIR} to your PATH so 'git fly' dispatches natively (e.g. export PATH=\"${BIN_DIR}:\$PATH\")."
fi

if [[ "${INSTALL_AGY}" -eq 1 ]]; then
  install_rule_file "${GEMINI_DIR}/config/rules/git-fly.md"
fi

if [[ "${INSTALL_CLAUDE}" -eq 1 ]]; then
  upsert_marker_block "${TARGET_HOME}/.claude/CLAUDE.md"
  echo "Installed Claude Code rule block: ${TARGET_HOME}/.claude/CLAUDE.md"
fi

if [[ "${INSTALL_CODEX}" -eq 1 ]]; then
  upsert_marker_block "${TARGET_HOME}/.codex/AGENTS.md"
  echo "Installed Codex rule block: ${TARGET_HOME}/.codex/AGENTS.md"
fi

if [[ -n "${REPO_RULES_TARGET}" ]]; then
  install_rule_file "${REPO_RULES_TARGET}/.agents/rules/git-fly.md"
fi

if [[ -n "${INIT_TARGET}" ]]; then
  echo "Bootstrapping repository: ${INIT_TARGET}"
  PATH="${BIN_DIR}:${PATH}" git fly init --repo "${INIT_TARGET}" --hooks --gitattributes
fi

if [[ -n "${TOWER_REMOTE}" ]]; then
  HOME="${TARGET_HOME}" PATH="${BIN_DIR}:${PATH}" git fly tower remote "${TOWER_REMOTE}" --global
fi

VERSION_OUT="$(PATH="${BIN_DIR}:${PATH}" git fly --version)"
echo "Verified: ${VERSION_OUT}"
