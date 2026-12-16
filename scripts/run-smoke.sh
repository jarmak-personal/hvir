#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
source_checkout=$PWD

: "${HVIR_SMOKE_SCENARIO:?Select one Electron smoke scenario with HVIR_SMOKE_SCENARIO; use npm run smoke for the aggregate suite}"

# This closed qualification selector changes only the actual window backend.
smoke_ozone_args=()
if [[ -n "${HVIR_NATIVE_TERMINAL_OZONE:-}" ]]; then
  if [[ "$(uname -s)" != Linux ]] ||
     [[ "$HVIR_NATIVE_TERMINAL_OZONE" != x11 && "$HVIR_NATIVE_TERMINAL_OZONE" != wayland ]]; then
    echo 'HVIR_NATIVE_TERMINAL_OZONE requires Linux and x11|wayland' >&2
    exit 1
  fi
  smoke_ozone_args=("--ozone-platform=$HVIR_NATIVE_TERMINAL_OZONE")
fi

# Closed CPU workbench profiles; Darwin ignores the Linux-only pixels environment.
smoke_compatibility_args=()
if [[ "${HVIR_CAPACITY_OBSERVATION:-}" == compatibility-large-viewport || "${HVIR_CAPACITY_OBSERVATION:-}" == compatibility-canonical ]]; then
  if [[ "$(uname -s)" != Darwin || "$HVIR_SMOKE_SCENARIO" != capacity ]]; then
    echo 'compatibility presentation requires Darwin capacity' >&2
    exit 1
  fi
  for conflict in HVIR_CAPACITY_COMPARISON_RUN_ID HVIR_CAPACITY_COMPARISON_INDEX HVIR_CAPACITY_COMPARISON_RESULT HVIR_CAPACITY_COMPARISON_REFRESH_HZ HVIR_NATIVE_IMPORT_DIAGNOSTICS HVIR_NATIVE_IMPORT_DIAGNOSTIC_WINDOW HVIR_NATIVE_TERMINAL_TRACE_CONFIG HVIR_NATIVE_TERMINAL_PRESENTATION HVIR_CAPACITY_DIAGNOSTIC_OUTPUT; do
    if [[ "$conflict" == HVIR_CAPACITY_DIAGNOSTIC_OUTPUT && "$HVIR_CAPACITY_OBSERVATION" == compatibility-large-viewport ]]; then continue; fi
    if printenv "$conflict" >/dev/null; then
      echo 'compatibility presentation rejects comparison, tracing and alternate mode selectors' >&2
      exit 1
    fi
  done
  if [[ "$HVIR_CAPACITY_OBSERVATION" == compatibility-large-viewport ]] && printenv HVIR_CAPACITY_PERFORMANCE_GATE >/dev/null; then
    echo 'compatibility-large-viewport rejects performance gate selectors' >&2
    exit 1
  fi
  if [[ "$HVIR_CAPACITY_OBSERVATION" == compatibility-canonical ]] && printenv HVIR_CAPACITY_PERFORMANCE_GATE >/dev/null && [[ "$HVIR_CAPACITY_PERFORMANCE_GATE" != controlled ]]; then
    echo 'compatibility-canonical requires controlled or ordinary evidence mode' >&2
    exit 1
  fi
  smoke_compatibility_args=(--disable-gpu)
fi

# Diagnostic only: the ordinary macOS qualification runs without tracing first.
smoke_trace_args=()
if [[ -n "${HVIR_NATIVE_TERMINAL_TRACE_CONFIG:-}" ]]; then
  if [[ "$(uname -s)" != Darwin ]] || [[ "$HVIR_SMOKE_SCENARIO" != native-terminal-workbench ]] ||
     [[ -z "${RUNNER_TEMP:-}" ]] || [[ "$RUNNER_TEMP" != /* ]] ||
     [[ "$HVIR_NATIVE_TERMINAL_TRACE_CONFIG" != "$RUNNER_TEMP/hvir-native-trace/trace-config.json" ]] ||
     [[ ! -f "$HVIR_NATIVE_TERMINAL_TRACE_CONFIG" ]]; then
    echo 'Native tracing requires macOS native-terminal-workbench and the owned runner trace config' >&2
    exit 1
  fi
  smoke_trace_args=("--trace-config-file=$HVIR_NATIVE_TERMINAL_TRACE_CONFIG")
fi

# One lease covers this entire invocation, including child cleanup.
if [[ -z "${HVIR_SMOKE_LEASE:-}" ]]; then
  exec node "$source_checkout/scripts/smoke-run-lock.mts" bash "$source_checkout/scripts/run-smoke.sh" "$@"
fi
node "$source_checkout/scripts/smoke-run-lock.mts" --check-lease

# A smoke launched by a Git hook must not inherit the invoking repository as
# implicit authority. Every Git process below must discover the temp project.
while IFS= read -r variable; do
  if [[ -n "$variable" ]]; then unset "$variable"; fi
done < <(git -C "$source_checkout" rev-parse --local-env-vars)
# A built smoke must never attach to an unrelated renderer development server.
unset ELECTRON_RENDERER_URL

# Native package qualification supplies an explicit SDK. Ordinary local and CI
# launches resolve the same integrity-checked development receipt as npm run dev.
if [[ -z "${HVIR_NATIVE_TERMINAL_LIBRARY:-}" ]]; then
  HVIR_NATIVE_TERMINAL_LIBRARY=$(node --input-type=module <<'NODE'
import { repository } from './scripts/native-terminal/artifacts.mts'
import { readDevelopmentRuntime } from './scripts/native-terminal/development-runtime.mts'
process.stdout.write((await readDevelopmentRuntime(repository)).library)
NODE
  )
  export HVIR_NATIVE_TERMINAL_LIBRARY
fi

source_commit=$(git -C "$source_checkout" rev-parse HEAD)
source_dirty=0
if [[ -n "$(git -C "$source_checkout" status --porcelain --untracked-files=normal)" ]]; then
  source_dirty=1
fi
temporary_parent=$(cd "${TMPDIR:-/tmp}" && pwd -P)
invocation_root=$(mktemp -d "$temporary_parent/hvir-smoke.XXXXXX")
project_root="$invocation_root/repository"
user_data_root="$invocation_root/user-data"
ownership_marker="$invocation_root/.hvir-smoke-owner"
ownership_marker_value='hvir-smoke-owned-root-v1'
smoke_pid=''

if ! printf '%s\n' "$ownership_marker_value" > "$ownership_marker"; then
  rmdir -- "$invocation_root" 2>/dev/null || true
  exit 1
fi

if [[ -n "${HVIR_SMOKE_ISOLATION_RUN:-}" ]]; then
  if [[ ! "$HVIR_SMOKE_ISOLATION_RUN" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ ]]; then
    echo 'HVIR_SMOKE_ISOLATION_RUN must be a UUID' >&2
    exit 1
  fi
  printf '[smoke:isolation:owned-root]\t%s\t%s\n' \
    "$HVIR_SMOKE_ISOLATION_RUN" "$invocation_root"
fi

cleanup() {
  if [[ -z "${invocation_root:-}" ]]; then return; fi
  case "$invocation_root" in
  "$temporary_parent"/hvir-smoke.*)
    if [[ ! -f "$ownership_marker" ]] || \
      [[ "$(<"$ownership_marker")" != "$ownership_marker_value" ]]; then
      echo "Refusing to clean unowned smoke root: $invocation_root" >&2
      return 1
    fi
    local cleanup_status=0
    rm -rf -- "$project_root" || cleanup_status=$?
    rm -rf -- "$user_data_root" || cleanup_status=$?
    rm -f -- "$ownership_marker" || cleanup_status=$?
    rmdir -- "$invocation_root" 2>/dev/null || {
      if [[ -e "$invocation_root" ]]; then cleanup_status=1; fi
    }
    if [[ "$cleanup_status" -eq 0 ]]; then invocation_root=''; fi
    return "$cleanup_status"
    ;;
  *)
    echo "Refusing to clean unexpected smoke root: $invocation_root" >&2
    return 1
    ;;
  esac
}

terminate_smoke() {
  local status=$1
  trap - HUP INT TERM
  if [[ -n "$smoke_pid" ]] && kill -0 "$smoke_pid" 2>/dev/null; then
    # Electron reliably runs its graceful main-process teardown on TERM across
    # supported hosts. Preserve the wrapper's caller-visible signal status.
    kill -s TERM "$smoke_pid" 2>/dev/null || true
    wait "$smoke_pid" 2>/dev/null || true
  fi
  smoke_pid=''
  exit "$status"
}

trap cleanup EXIT
trap 'terminate_smoke 129' HUP
trap 'terminate_smoke 130' INT
trap 'terminate_smoke 143' TERM

mkdir -p "$user_data_root"
"$source_checkout/scripts/create-smoke-repository.sh" \
  "$source_checkout" \
  "$project_root"

cd "$project_root"
if [[ "${HVIR_SMOKE_SCENARIO}" == 'development-performance' ]]; then
  cd "$source_checkout"
  development_smoke_log="$user_data_root/development-performance.log"
  HVIR_SMOKE=1 \
    HVIR_SMOKE_SOURCE_COMMIT="$source_commit" \
    HVIR_SMOKE_SOURCE_DIRTY="$source_dirty" \
    HVIR_SMOKE_SCENARIO=development-performance \
    HVIR_PROJECT_ROOT="$project_root" \
    ELECTRON_ENTRY="$source_checkout" \
    ELECTRON_CLI_ARGS="[\"--user-data-dir=$user_data_root\"]" \
    "$source_checkout/node_modules/.bin/electron-vite" \
    "$source_checkout" \
    --mode smoke \
    --clearScreen false | tee "$development_smoke_log"
  if ! grep -qx 'HVIR_SMOKE_OK' "$development_smoke_log"; then
    echo 'Development Performance Timeline smoke ended without its success sentinel' >&2
    exit 1
  fi
else
  HVIR_SMOKE=1 \
    HVIR_SMOKE_SOURCE_COMMIT="$source_commit" \
    HVIR_SMOKE_SOURCE_DIRTY="$source_dirty" \
    HVIR_SMOKE_SCENARIO="${HVIR_SMOKE_SCENARIO}" \
    "$source_checkout/node_modules/.bin/electron" "$source_checkout" \
    --project-root="$project_root" \
    ${smoke_trace_args[@]+"${smoke_trace_args[@]}"} \
    ${smoke_ozone_args[@]+"${smoke_ozone_args[@]}"} \
    ${smoke_compatibility_args[@]+"${smoke_compatibility_args[@]}"} \
    --user-data-dir="$user_data_root" &
  smoke_pid=$!
  wait "$smoke_pid"
  smoke_pid=''
fi
