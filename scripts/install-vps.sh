#!/usr/bin/env bash
# Hardened headless Linux VPS systemd installer for @qooqi/cli (MIT License).
#
# Usage:
#   sudo bash scripts/install-vps.sh [options]
#   printf '%s\n' "$QOOQI_AUTH_TOKEN" | sudo bash scripts/install-vps.sh --claim-token-stdin
#   bash scripts/install-vps.sh --dry-run
#
# Security defaults:
# - Binds loopback 127.0.0.1:3773 unless overridden with explicit authentication.
# - Auth/claim tokens are accepted ONLY via stdin (--claim-token-stdin), never CLI args.
# - Dedicated unprivileged system user `qooqi`, state dir 0700, env file 0600,
#   and strict systemd sandboxing (NoNewPrivileges, ProtectSystem=strict, ProtectHome=yes).

set -euo pipefail
umask 077

ACTION="install"
DRY_RUN=0
PURGE=0
SERVICE_USER="qooqi"
SERVICE_NAME="qooqi"
HOME_DIR="/var/lib/qooqi"
PORT="3773"
HOST="127.0.0.1"
VERSION="latest"
PUBLIC_URL=""
ALLOW_INSECURE_REMOTE=0
REMOTE_CONNECTIONS=0
ENV_FILE="/etc/qooqi/env"
UNIT_FILE=""
READ_CLAIM_TOKEN_STDIN=0
CLAIM_TOKEN=""
HAS_CLAIM_TOKEN=0

usage() {
  cat <<'EOF'
Usage: install-vps.sh [OPTIONS]

Install, inspect, or remove a hardened headless Qooqi systemd service on Linux.

Modes:
  (default)                   Install or update @qooqi/cli and configure qooqi.service
  --status                    Show systemd status and probe http://127.0.0.1:<port>/health
  --uninstall                 Stop, disable, and remove the systemd unit (keeps data dir)
  --purge                     With --uninstall, also remove home dir and env file

Options:
  --dry-run                   Print planned actions, env metadata, and rendered unit without changes
  --home-dir <path>           Qooqi data directory (default: /var/lib/qooqi, mode 0700)
  --port <1-65535>            HTTP/WebSocket server port (default: 3773)
  --host <address>            Bind host/interface (default: 127.0.0.1)
  --public-url <https://...>  HTTPS root origin behind a TLS reverse proxy or Cloudflare Tunnel
  --allow-insecure-remote     Explicitly allow plaintext non-loopback binds on a trusted LAN
  --remote-connections        Enable QOOQI_REMOTE_CONNECTIONS=1 for managed mobile/desktop pairing
  --version <semver|latest>   @qooqi/cli npm version to install (default: latest)
  --claim-token-stdin         Read QOOQI_AUTH_TOKEN from stdin (never pass tokens as CLI args)
  --service-user <name>       Dedicated system user/group name (default: qooqi)
  --service-name <name>       systemd service unit base name (default: qooqi)
  --env-file <path>           EnvironmentFile path (default: /etc/qooqi/env, mode 0600)
  --unit-file <path>          systemd unit path (default: /etc/systemd/system/<service>.service)
  -h, --help                  Show this help message
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf 'error: %s\n' "$*" >&2
  exit 2
}

validate_safe_path() {
  local label="$1"
  local value="$2"
  if [[ -z "${value}" ]]; then
    die_usage "${label} must not be empty."
  fi
  if [[ "${value}" != /* ]]; then
    die_usage "${label} must be an absolute path: ${value}"
  fi
  if [[ "${value}" == "/" ]]; then
    die_usage "${label} must not be '/'."
  fi
  if [[ "${value}" =~ [[:cntrl:][:space:]] ]]; then
    die_usage "${label} must not contain whitespace or control characters."
  fi
}

validate_port() {
  local value="$1"
  if [[ ! "${value}" =~ ^[0-9]+$ ]]; then
    die_usage "Invalid --port '${value}': expected an integer between 1 and 65535."
  fi
  if ((10#${value} < 1 || 10#${value} > 65535)); then
    die_usage "Invalid --port '${value}': expected an integer between 1 and 65535."
  fi
}

validate_version() {
  local value="$1"
  if [[ ! "${value}" =~ ^(latest|[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?)$ ]]; then
    die_usage "Invalid --version '${value}': expected 'latest' or a semantic version (e.g. 2.1.0)."
  fi
}

validate_identifier() {
  local label="$1"
  local value="$2"
  local pattern="$3"
  if [[ ! "${value}" =~ ${pattern} ]]; then
    die_usage "Invalid ${label} '${value}'."
  fi
}

validate_host() {
  local value="$1"
  if [[ -z "${value}" || "${value}" =~ [[:cntrl:][:space:]] ]]; then
    die_usage "Invalid --host value."
  fi
}

validate_public_url() {
  local value="$1"
  if [[ -z "${value}" ]]; then
    return 0
  fi
  if [[ ! "${value}" =~ ^https://[^/?#@[:space:][:cntrl:]]+$ ]]; then
    die_usage "Invalid --public-url '${value}': expected an HTTPS root origin such as https://qooqi.example.com."
  fi
}

is_loopback_host() {
  case "$1" in
    127.0.0.1 | localhost | ::1 | "[::1]") return 0 ;;
    *) return 1 ;;
  esac
}

read_claim_token_from_stdin() {
  local line=""
  local extra=""
  if ! IFS= read -r line; then
    if [[ -z "${line}" ]]; then
      die_usage "No token received on stdin for --claim-token-stdin."
    fi
  fi
  if IFS= read -r extra || [[ -n "${extra}" ]]; then
    die_usage "Token supplied via --claim-token-stdin must be a single line."
  fi
  line="${line%$'\r'}"
  if [[ -z "${line}" ]]; then
    die_usage "Token supplied via --claim-token-stdin must not be empty."
  fi
  if [[ "${#line}" -gt 4096 ]]; then
    die_usage "Token supplied via --claim-token-stdin exceeds maximum length (4096 bytes)."
  fi
  if [[ "${line}" =~ [[:cntrl:]] ]]; then
    die_usage "Token supplied via --claim-token-stdin contains invalid control characters."
  fi
  CLAIM_TOKEN="${line}"
  HAS_CLAIM_TOKEN=1
}

require_value() {
  local flag="$1"
  local remaining="$2"
  if [[ "${remaining}" -lt 2 ]]; then
    die_usage "Option ${flag} requires a value."
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --uninstall)
        ACTION="uninstall"
        shift
        ;;
      --purge)
        PURGE=1
        shift
        ;;
      --status)
        ACTION="status"
        shift
        ;;
      --home-dir)
        require_value "$1" "$#"
        HOME_DIR="$2"
        shift 2
        ;;
      --home-dir=*)
        HOME_DIR="${1#*=}"
        shift
        ;;
      --port)
        require_value "$1" "$#"
        PORT="$2"
        shift 2
        ;;
      --port=*)
        PORT="${1#*=}"
        shift
        ;;
      --host)
        require_value "$1" "$#"
        HOST="$2"
        shift 2
        ;;
      --host=*)
        HOST="${1#*=}"
        shift
        ;;
      --public-url)
        require_value "$1" "$#"
        PUBLIC_URL="$2"
        shift 2
        ;;
      --public-url=*)
        PUBLIC_URL="${1#*=}"
        shift
        ;;
      --allow-insecure-remote)
        ALLOW_INSECURE_REMOTE=1
        shift
        ;;
      --remote-connections)
        REMOTE_CONNECTIONS=1
        shift
        ;;
      --version)
        require_value "$1" "$#"
        VERSION="$2"
        shift 2
        ;;
      --version=*)
        VERSION="${1#*=}"
        shift
        ;;
      --claim-token-stdin)
        READ_CLAIM_TOKEN_STDIN=1
        shift
        ;;
      --auth-token | --auth-token=* | --claim-token | --claim-token=* | --token | --token=*)
        die_usage "Refusing to accept a token on the command line (CLI arguments leak in ps and shell history). Pipe the token on stdin with --claim-token-stdin."
        ;;
      --service-user)
        require_value "$1" "$#"
        SERVICE_USER="$2"
        shift 2
        ;;
      --service-user=*)
        SERVICE_USER="${1#*=}"
        shift
        ;;
      --service-name)
        require_value "$1" "$#"
        SERVICE_NAME="$2"
        shift 2
        ;;
      --service-name=*)
        SERVICE_NAME="${1#*=}"
        shift
        ;;
      --env-file)
        require_value "$1" "$#"
        ENV_FILE="$2"
        shift 2
        ;;
      --env-file=*)
        ENV_FILE="${1#*=}"
        shift
        ;;
      --unit-file)
        require_value "$1" "$#"
        UNIT_FILE="$2"
        shift 2
        ;;
      --unit-file=*)
        UNIT_FILE="${1#*=}"
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        die_usage "Unknown option: $1 (run with --help for usage)"
        ;;
    esac
  done

  if [[ -z "${UNIT_FILE}" ]]; then
    UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
  fi

  validate_safe_path "--home-dir" "${HOME_DIR}"
  validate_safe_path "--env-file" "${ENV_FILE}"
  validate_safe_path "--unit-file" "${UNIT_FILE}"
  validate_port "${PORT}"
  validate_version "${VERSION}"
  validate_host "${HOST}"
  validate_public_url "${PUBLIC_URL}"
  validate_identifier "--service-user" "${SERVICE_USER}" '^[a-z_][a-z0-9_-]{0,31}$'
  validate_identifier "--service-name" "${SERVICE_NAME}" '^[a-z0-9][a-z0-9._-]{0,63}$'

  if [[ "${PURGE}" -eq 1 && "${ACTION}" != "uninstall" ]]; then
    die_usage "--purge may only be used together with --uninstall."
  fi

  if [[ "${READ_CLAIM_TOKEN_STDIN}" -eq 1 ]]; then
    if [[ "${ACTION}" != "install" ]]; then
      die_usage "--claim-token-stdin is only valid during install."
    fi
    read_claim_token_from_stdin
  fi

  if [[ "${ACTION}" == "install" ]]; then
    if ! is_loopback_host "${HOST}" || [[ -n "${PUBLIC_URL}" ]]; then
      if [[ "${HAS_CLAIM_TOKEN}" -ne 1 ]]; then
        die_usage "Non-loopback --host or --public-url requires an auth token supplied via --claim-token-stdin."
      fi
    fi
    if ! is_loopback_host "${HOST}" && [[ -z "${PUBLIC_URL}" ]] && [[ "${ALLOW_INSECURE_REMOTE}" -ne 1 ]]; then
      die_usage "Refusing plaintext non-loopback bind '${HOST}'. Pass --public-url https://... behind TLS, or explicitly opt in with --allow-insecure-remote on a trusted LAN."
    fi
  fi
}

require_linux_systemd_root() {
  if [[ "$(uname -s)" != "Linux" ]]; then
    die "Headless systemd installation is supported on Linux only (use --dry-run to preview)."
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    die "Run as root (e.g. with sudo), or pass --dry-run to inspect the configuration."
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    die "systemctl not found. This installer requires systemd."
  fi
}

check_node_24() {
  if ! command -v node >/dev/null 2>&1; then
    die "Node.js 24 (>= 24.10) is required but 'node' was not found on PATH."
  fi
  if ! command -v npm >/dev/null 2>&1; then
    die "npm is required to install @qooqi/cli but was not found on PATH."
  fi
  local raw_version major minor
  raw_version="$(node --version)"
  raw_version="${raw_version#v}"
  major="${raw_version%%.*}"
  minor="${raw_version#*.}"
  minor="${minor%%.*}"
  if [[ ! "${major}" =~ ^[0-9]+$ || ! "${minor}" =~ ^[0-9]+$ ]]; then
    die "Could not parse Node.js version: v${raw_version}"
  fi
  if ((10#${major} != 24 || 10#${minor} < 10)); then
    die "Node.js 24.10+ is required (found v${raw_version}). Qooqi remote connections require Node.js 24."
  fi
}

resolve_qooqi_bin() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '/usr/local/bin/qooqi'
    return 0
  fi
  local resolved=""
  resolved="$(command -v qooqi || true)"
  if [[ -z "${resolved}" ]]; then
    die "Installed @qooqi/cli@${VERSION}, but 'qooqi' was not found on PATH."
  fi
  printf '%s' "${resolved}"
}

render_env_file() {
  local redact="$1"
  cat <<EOF
NODE_ENV=production
HOME=${HOME_DIR}
QOOQI_HOME=${HOME_DIR}
QOOQI_HOST=${HOST}
QOOQI_PORT=${PORT}
QOOQI_NO_BROWSER=true
QOOQI_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=false
EOF
  if [[ "${REMOTE_CONNECTIONS}" -eq 1 ]]; then
    printf 'QOOQI_REMOTE_CONNECTIONS=1\n'
  fi
  if [[ -n "${PUBLIC_URL}" ]]; then
    printf 'QOOQI_PUBLIC_URL=%s\n' "${PUBLIC_URL}"
  fi
  if [[ "${ALLOW_INSECURE_REMOTE}" -eq 1 ]]; then
    printf 'QOOQI_ALLOW_INSECURE_REMOTE=true\n'
  fi
  if [[ "${HAS_CLAIM_TOKEN}" -eq 1 ]]; then
    if [[ "${redact}" -eq 1 ]]; then
      printf 'QOOQI_AUTH_TOKEN=<redacted: received via stdin>\n'
    else
      printf 'QOOQI_AUTH_TOKEN=%s\n' "${CLAIM_TOKEN}"
    fi
  fi
}

render_systemd_unit() {
  local qooqi_bin="$1"
  local bin_dir=""
  bin_dir="$(dirname "${qooqi_bin}")"
  local service_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  case ":${service_path}:" in
    *":${bin_dir}:"*) ;;
    *) service_path="${bin_dir}:${service_path}" ;;
  esac

  cat <<EOF
[Unit]
Description=Qooqi Server
Documentation=https://github.com/smolboon/qooqi/blob/main/docs/self-hosting.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${HOME_DIR}
Environment=PATH=${service_path}
EnvironmentFile=${ENV_FILE}
ExecStart=${qooqi_bin} --no-browser
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

# Hardening
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
ReadWritePaths=${HOME_DIR}
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
}

write_private_env_file() {
  local env_dir=""
  env_dir="$(dirname "${ENV_FILE}")"
  install -d -m 0700 -o root -g root "${env_dir}"

  local tmp_file=""
  tmp_file="$(mktemp "${env_dir}/.qooqi-env.XXXXXX")"
  chmod 0600 "${tmp_file}"
  chown root:root "${tmp_file}"
  render_env_file 0 >"${tmp_file}"
  mv -f "${tmp_file}" "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
  chown root:root "${ENV_FILE}"
}

ensure_service_user_and_home() {
  local nologin="/usr/sbin/nologin"
  if [[ ! -x "${nologin}" ]]; then
    nologin="/sbin/nologin"
  fi
  if [[ ! -x "${nologin}" ]]; then
    nologin="/bin/false"
  fi

  if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    useradd \
      --system \
      --user-group \
      --home-dir "${HOME_DIR}" \
      --no-create-home \
      --shell "${nologin}" \
      "${SERVICE_USER}"
  fi

  install -d -m 0700 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${HOME_DIR}"
}

run_install() {
  local qooqi_bin=""
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    qooqi_bin="$(resolve_qooqi_bin)"
    cat <<EOF
[dry-run] Qooqi headless Linux VPS install plan
  action:       install
  package:      @qooqi/cli@${VERSION}
  service:      ${SERVICE_NAME}.service
  user/group:   ${SERVICE_USER}:${SERVICE_USER}
  home dir:     ${HOME_DIR} (mode 0700)
  env file:     ${ENV_FILE} (mode 0600, owner root:root)
  unit file:    ${UNIT_FILE} (mode 0644, owner root:root)
  bind:         http://${HOST}:${PORT}
  health check: http://127.0.0.1:${PORT}/health
  auth token:   $([[ "${HAS_CLAIM_TOKEN}" -eq 1 ]] && printf 'provided via stdin (redacted)' || printf 'not set (loopback-only)')

--- ${ENV_FILE} (mode 0600, redacted preview) ---
EOF
    render_env_file 1
    cat <<EOF

--- ${UNIT_FILE} (mode 0644) ---
EOF
    render_systemd_unit "${qooqi_bin}"
    return 0
  fi

  require_linux_systemd_root
  check_node_24

  printf 'Installing @qooqi/cli@%s...\n' "${VERSION}"
  npm install --global --no-audit --no-fund "@qooqi/cli@${VERSION}"
  qooqi_bin="$(resolve_qooqi_bin)"

  ensure_service_user_and_home
  write_private_env_file

  local unit_dir=""
  unit_dir="$(dirname "${UNIT_FILE}")"
  install -d -m 0755 -o root -g root "${unit_dir}"
  local tmp_unit=""
  tmp_unit="$(mktemp "${unit_dir}/.qooqi-unit.XXXXXX")"
  chmod 0644 "${tmp_unit}"
  chown root:root "${tmp_unit}"
  render_systemd_unit "${qooqi_bin}" >"${tmp_unit}"
  mv -f "${tmp_unit}" "${UNIT_FILE}"

  systemctl daemon-reload
  systemctl enable --now "${SERVICE_NAME}.service"

  if command -v curl >/dev/null 2>&1; then
    local ready=0
    local attempt=0
    for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      if curl --fail --silent --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
        ready=1
        break
      fi
      sleep 2
    done
    if [[ "${ready}" -ne 1 ]]; then
      printf 'warning: %s.service started, but http://127.0.0.1:%s/health did not become ready within 30s.\n' \
        "${SERVICE_NAME}" "${PORT}" >&2
      printf 'Inspect logs with: journalctl -u %s.service -n 50 --no-pager\n' "${SERVICE_NAME}" >&2
    fi
  fi

  cat <<EOF
Qooqi server installed and running (${SERVICE_NAME}.service).
  Home directory: ${HOME_DIR} (0700, ${SERVICE_USER}:${SERVICE_USER})
  Environment:    ${ENV_FILE} (0600, root:root)
  Unit file:      ${UNIT_FILE}
  Health probe:   http://127.0.0.1:${PORT}/health
  Logs:           journalctl -u ${SERVICE_NAME}.service -f
EOF
}

run_status() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    cat <<EOF
[dry-run] Qooqi service status check
  service:      ${SERVICE_NAME}.service
  unit file:    ${UNIT_FILE}
  health check: http://127.0.0.1:${PORT}/health
EOF
    return 0
  fi

  local exit_code=0
  if command -v systemctl >/dev/null 2>&1; then
    systemctl status --no-pager "${SERVICE_NAME}.service" || exit_code=$?
  else
    printf 'systemctl not found on this host.\n' >&2
    exit_code=1
  fi

  if command -v curl >/dev/null 2>&1; then
    printf '\nHealth endpoint (http://127.0.0.1:%s/health):\n' "${PORT}"
    if ! curl --fail --silent --show-error --max-time 4 "http://127.0.0.1:${PORT}/health"; then
      printf '\n' >&2
      exit_code=1
    else
      printf '\n'
    fi
  fi

  return "${exit_code}"
}

run_uninstall() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    cat <<EOF
[dry-run] Qooqi headless Linux VPS uninstall plan
  action:       uninstall
  service:      ${SERVICE_NAME}.service
  remove unit:  ${UNIT_FILE}
  purge data:   $([[ "${PURGE}" -eq 1 ]] && printf 'yes (%s, %s)' "${HOME_DIR}" "${ENV_FILE}" || printf 'no (preserving %s and %s)' "${HOME_DIR}" "${ENV_FILE}")
EOF
    return 0
  fi

  require_linux_systemd_root

  if systemctl list-unit-files "${SERVICE_NAME}.service" >/dev/null 2>&1; then
    systemctl disable --now "${SERVICE_NAME}.service" || true
  fi
  rm -f "${UNIT_FILE}"
  systemctl daemon-reload
  systemctl reset-failed "${SERVICE_NAME}.service" >/dev/null 2>&1 || true

  if [[ "${PURGE}" -eq 1 ]]; then
    rm -f "${ENV_FILE}"
    rm -rf "${HOME_DIR}"
    printf 'Removed %s.service, %s, and %s.\n' "${SERVICE_NAME}" "${ENV_FILE}" "${HOME_DIR}"
  else
    printf 'Removed %s.service. Preserved data in %s and environment file %s.\n' \
      "${SERVICE_NAME}" "${HOME_DIR}" "${ENV_FILE}"
  fi
}

main() {
  parse_args "$@"
  case "${ACTION}" in
    install) run_install ;;
    status) run_status ;;
    uninstall) run_uninstall ;;
    *) die "Unsupported action: ${ACTION}" ;;
  esac
}

main "$@"
