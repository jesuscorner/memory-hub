#!/usr/bin/env bash
# release-check.sh — sanity checks for publishing/cloning Memory Hub elsewhere.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FAIL=0

pass() { echo "[PASS] $1"; }
fail() { echo "[FAIL] $1" >&2; FAIL=1; }

require() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required command: $1" >&2
    exit 2
  }
}

require git
require docker

worktree_grep() {
  local pattern="$1"
  shift || true
  grep -RInE --binary-files=without-match "$pattern" \
    . \
    --exclude-dir=.git \
    --exclude-dir=node_modules \
    --exclude-dir=data \
    --exclude-dir=.work \
    --exclude-dir=results \
    --exclude='.env' \
    --exclude='.env.*' \
    --exclude='release-check.sh' \
    "$@" || true
}

tracked_present() {
  local path="$1"
  git ls-files --error-unmatch "$path" >/dev/null 2>&1 && [[ -e "$path" ]]
}

tracked_present_under() {
  local root="$1"
  local found=1
  while IFS= read -r path; do
    if [[ -e "$path" ]]; then
      echo "$path"
      found=0
    fi
  done < <(git ls-files "$root")
  return "$found"
}

echo "== tracked-file hygiene =="

if git ls-files --error-unmatch .env >/dev/null 2>&1; then
  fail ".env must not be tracked"
else
  pass ".env not tracked"
fi

if git ls-files | grep -qE '(^|/)__pycache__/|\.py[co]$'; then
  fail "compiled Python files must not be tracked"
else
  pass "no compiled Python files tracked"
fi

if git ls-files | grep -Eq '(^|/)data/'; then
  fail "data/ must not be tracked"
else
  pass "data/ not tracked"
fi

if git ls-files | grep -Eq '(^|/)node_modules/'; then
  fail "node_modules/ must not be tracked"
else
  pass "node_modules/ not tracked"
fi

for path in docker-compose.override.yml; do
  if tracked_present "$path"; then
    fail "$path should not be tracked in the public repo"
  else
    pass "$path not tracked"
  fi
done

if git ls-files | grep -E '(^|/)\.env(\.|$)' | grep -vE '\.env\.example$' | grep -q .; then
  fail "only .env.example files may be tracked"
else
  pass "no .env files with values tracked"
fi

for path in docs/internal docs/plan; do
  if hits="$(tracked_present_under "$path")"; then
    echo "$hits"
    fail "$path should not contain tracked internal planning artifacts"
  else
    pass "$path has no tracked internal artifacts"
  fi
done

echo
echo "== instance-specific strings =="

declare -A checks=(
  [local_paths]='/home/[a-z][a-z0-9_-]*/|/opt/[a-z][a-z0-9_-]*/'
  [private_ips]='\b(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3})\b'
  [secret_like]='mh_[0-9a-f]{32,}|sk-[A-Za-z0-9_-]{20,}|BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{30,}'
)

for name in "${!checks[@]}"; do
  hits="$(worktree_grep "${checks[$name]}")"
  if [[ -n "$hits" ]]; then
    echo "$hits"
    fail "$name detected in tracked files"
  else
    pass "$name clean"
  fi
done

echo
echo "== compose sanity =="
for profiles in "" "--profile qdrant --profile observability"; do
  # shellcheck disable=SC2086
  if docker compose --env-file .env.example $profiles config -q; then
    pass "docker compose ${profiles:-(default)} config"
  else
    fail "docker compose ${profiles:-(default)} config"
  fi
done

echo
echo "== result =="
if [[ "$FAIL" -eq 0 ]]; then
  echo "release-check: OK"
else
  echo "release-check: FAILED" >&2
fi

exit "$FAIL"