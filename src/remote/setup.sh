#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${HOME}/.config/quota-dashboard"
ENV_FILE="${CONFIG_DIR}/remote.env"
BIN_DIR="${HOME}/.local/bin"
LAUNCHER="${BIN_DIR}/quota-dashboard-remote"

if ! command -v node >/dev/null 2>&1; then
  printf 'Node.js 22 or newer is required.\n' >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  printf 'Node.js 22 or newer is required; found %s.\n' "$(node --version)" >&2
  exit 1
fi

if ! command -v ccusage >/dev/null 2>&1; then
  printf 'ccusage is required. Install it before running setup.\n' >&2
  exit 1
fi

REMOTE_ENTRY="${SCRIPT_DIR}/index.js"
if [ ! -f "${REMOTE_ENTRY}" ]; then
  PACKAGE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
  if [ ! -f "${PACKAGE_DIR}/package.json" ]; then
    printf 'Built remote agent not found at %s.\n' "${REMOTE_ENTRY}" >&2
    exit 1
  fi
  printf 'Building quota-dashboard remote agent...\n'
  npm install --prefix "${PACKAGE_DIR}"
  npm run build --prefix "${PACKAGE_DIR}"
  REMOTE_ENTRY="${PACKAGE_DIR}/dist/remote/index.js"
fi

# Read one value from an existing remote.env without executing it. Values were written single-quoted by this script.
existing_value() {
  [ -f "${ENV_FILE}" ] || return 0
  node -e '
    const fs = require("node:fs");
    const [file, key] = process.argv.slice(1);
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (!match || match[1] !== key) continue;
      const raw = match[2];
      const value = raw.startsWith("\x27") && raw.endsWith("\x27") && raw.length >= 2 ? raw.slice(1, -1).split("\x27\\\x27\x27").join("\x27") : raw;
      process.stdout.write(value);
      break;
    }
  ' "${ENV_FILE}" "$1"
}

# Print the numbers of existing REMOTE_HEADER_KEY_<n> lines, one per line.
existing_header_numbers() {
  [ -f "${ENV_FILE}" ] || return 0
  sed -n 's/^REMOTE_HEADER_KEY_\([1-9][0-9]*\)=.*/\1/p' "${ENV_FILE}"
}

quote_env() {
  local value="${1//\'/\'\\\'\'}"
  printf "'%s'" "${value}"
}

xml_escape() {
  node -e 'process.stdout.write(process.argv[1].replace(/[&<>"\x27]/g, character => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","\x27":"&apos;"})[character]))' "$1"
}

yes_no() {
  local prompt="$1" default="$2" answer
  printf '%s ' "${prompt}"
  read -r answer || answer=""
  answer="${answer:-${default}}"
  case "${answer}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

DEFAULT_HOST_ID="$(existing_value HOST_ID)"
# Hosts set up for MQTT keep their identity, so their stored usage stays under the same host ID.
[ -n "${DEFAULT_HOST_ID}" ] || DEFAULT_HOST_ID="$(existing_value MQTT_HOST_ID)"
[ -n "${DEFAULT_HOST_ID}" ] || DEFAULT_HOST_ID="$(node -e 'const os=require("node:os"); console.log(os.hostname().trim().replace(/[^A-Za-z0-9._~-]+/g,"-").replace(/^[.-]+|[.-]+$/g,"") || "host")')"
DEFAULT_TIMEZONE="$(existing_value CCUSAGE_TIMEZONE)"
[ -n "${DEFAULT_TIMEZONE}" ] || DEFAULT_TIMEZONE="$(node -e 'console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)')"
EXISTING_URL="$(existing_value QUOTA_DASHBOARD_URL)"
EXISTING_TOKEN="$(existing_value REMOTE_API_TOKEN)"

# Check a URL the way the agent will at startup, so a mistake is caught here instead of in a restart loop.
# usage: url_problem dashboard|trigger <url>; prints the problem, or nothing when the URL is fine.
url_problem() {
  node -e '
    const [kind, value] = process.argv.slice(1);
    let url;
    try { url = new URL(value); } catch { console.log("is not a URL; include the scheme, such as https://"); process.exit(0); }
    if (url.protocol !== "http:" && url.protocol !== "https:") console.log("must start with http:// or https://");
    else if (url.username || url.password) console.log("must not contain a user name or password");
    else if (kind === "trigger" && (url.search || url.hash || !url.pathname.endsWith("/trigger"))) console.log("must end in /trigger, without a query or fragment");
  ' "$1" "$2"
}

QUOTA_DASHBOARD_URL=""
while [ -z "${QUOTA_DASHBOARD_URL}" ]; do
  if [ -n "${EXISTING_URL}" ]; then
    printf 'Dashboard URL [%s]: ' "${EXISTING_URL}"
  else
    printf 'Dashboard URL (for example https://quota.example.com): '
  fi
  read -r QUOTA_DASHBOARD_URL || QUOTA_DASHBOARD_URL=""
  QUOTA_DASHBOARD_URL="${QUOTA_DASHBOARD_URL:-${EXISTING_URL}}"
  if [ -z "${QUOTA_DASHBOARD_URL}" ] && [ ! -t 0 ]; then
    printf '\nA dashboard URL is required.\n' >&2
    exit 1
  fi
  if [ -n "${QUOTA_DASHBOARD_URL}" ]; then
    PROBLEM="$(url_problem dashboard "${QUOTA_DASHBOARD_URL}")"
    if [ -n "${PROBLEM}" ]; then
      printf 'The dashboard URL %s.\n' "${PROBLEM}" >&2
      [ -t 0 ] || exit 1
      QUOTA_DASHBOARD_URL=""
      EXISTING_URL=""
    fi
  fi
done

REMOTE_API_TOKEN=""
while [ -z "${REMOTE_API_TOKEN}" ]; do
  if [ -n "${EXISTING_TOKEN}" ]; then
    printf 'Remote API token (leave empty to keep the current one): '
  else
    printf 'Remote API token (REMOTE_API_TOKEN on the dashboard): '
  fi
  read -rs REMOTE_API_TOKEN || REMOTE_API_TOKEN=""
  printf '\n'
  REMOTE_API_TOKEN="${REMOTE_API_TOKEN:-${EXISTING_TOKEN}}"
  if [ -z "${REMOTE_API_TOKEN}" ] && [ ! -t 0 ]; then
    printf 'A remote API token is required.\n' >&2
    exit 1
  fi
done

# Custom headers, such as a Cloudflare Access service token: CF-Access-Client-Id and CF-Access-Client-Secret.
HEADER_NAMES=()
HEADER_VALUES=()
EXISTING_HEADERS="$(existing_header_numbers)"
if [ -n "${EXISTING_HEADERS}" ]; then
  HEADER_COUNT="$(printf '%s\n' "${EXISTING_HEADERS}" | wc -l | tr -d ' ')"
  if yes_no "Keep the ${HEADER_COUNT} existing custom header(s)? [Y/n]" "y"; then
    while IFS= read -r number; do
      HEADER_NAMES+=("$(existing_value "REMOTE_HEADER_KEY_${number}")")
      HEADER_VALUES+=("$(existing_value "REMOTE_HEADER_VALUE_${number}")")
    done <<< "${EXISTING_HEADERS}"
  fi
fi
while yes_no "Add a custom header? [y/N]" "n"; do
  printf 'Header name: '
  read -r HEADER_NAME || HEADER_NAME=""
  printf 'Header value: '
  read -rs HEADER_VALUE || HEADER_VALUE=""
  printf '\n'
  if [ -z "${HEADER_NAME}" ] || [ -z "${HEADER_VALUE}" ]; then
    printf 'Skipped: a header needs a name and a value.\n' >&2
    continue
  fi
  HEADER_NAMES+=("${HEADER_NAME}")
  HEADER_VALUES+=("${HEADER_VALUE}")
done

printf 'Host ID [%s]: ' "${DEFAULT_HOST_ID}"
read -r HOST_ID || HOST_ID=""
HOST_ID="${HOST_ID:-${DEFAULT_HOST_ID}}"
printf 'Canonical timezone [%s]: ' "${DEFAULT_TIMEZONE}"
read -r CCUSAGE_TIMEZONE || CCUSAGE_TIMEZONE=""
CCUSAGE_TIMEZONE="${CCUSAGE_TIMEZONE:-${DEFAULT_TIMEZONE}}"

# The trigger listener is opt-in. On a laptop it lets a refresh in the dashboard on the same machine reach the agent at
# once. On an always-on server, with a trigger URL, the dashboard calls it whenever it queues a command.
EXISTING_BIND="$(existing_value REMOTE_TRIGGER_BIND)"
EXISTING_TRIGGER_URL="$(existing_value REMOTE_TRIGGER_URL)"
REMOTE_TRIGGER_BIND=""
REMOTE_TRIGGER_URL=""
TRIGGER_DEFAULT="n"
TRIGGER_PROMPT="[y/N]"
if [ -n "${EXISTING_BIND}" ]; then TRIGGER_DEFAULT="y"; TRIGGER_PROMPT="[Y/n]"; fi
if yes_no "Listen for instant refresh triggers? ${TRIGGER_PROMPT}" "${TRIGGER_DEFAULT}"; then
  DEFAULT_BIND="${EXISTING_BIND:-127.0.0.1:4174}"
  printf 'Trigger listener address [%s]: ' "${DEFAULT_BIND}"
  read -r REMOTE_TRIGGER_BIND || REMOTE_TRIGGER_BIND=""
  REMOTE_TRIGGER_BIND="${REMOTE_TRIGGER_BIND:-${DEFAULT_BIND}}"
  if [ -n "${EXISTING_TRIGGER_URL}" ]; then
    printf 'Trigger URL the dashboard can call [%s] (enter - to clear): ' "${EXISTING_TRIGGER_URL}"
  else
    printf 'Trigger URL the dashboard can call (leave empty on a laptop): '
  fi
  read -r REMOTE_TRIGGER_URL || REMOTE_TRIGGER_URL=""
  REMOTE_TRIGGER_URL="${REMOTE_TRIGGER_URL:-${EXISTING_TRIGGER_URL}}"
  [ "${REMOTE_TRIGGER_URL}" != "-" ] || REMOTE_TRIGGER_URL=""
  while [ -n "${REMOTE_TRIGGER_URL}" ]; do
    PROBLEM="$(url_problem trigger "${REMOTE_TRIGGER_URL}")"
    [ -n "${PROBLEM}" ] || break
    printf 'The trigger URL %s.\n' "${PROBLEM}" >&2
    [ -t 0 ] || exit 1
    printf 'Trigger URL the dashboard can call (leave empty on a laptop): '
    read -r REMOTE_TRIGGER_URL || REMOTE_TRIGGER_URL=""
  done
fi

mkdir -p "${CONFIG_DIR}" "${BIN_DIR}"
umask 077
LOG_DIR_SETTING=""
# Optional settings setup does not ask about. A rerun keeps them as they are.
KEPT_SETTINGS=()
if [ "${QUOTA_LOG_DIR+x}" = x ]; then
  if [ -n "${QUOTA_LOG_DIR}" ]; then
    LOG_DIR_SETTING="QUOTA_LOG_DIR=$(quote_env "${QUOTA_LOG_DIR}")"
  fi
elif [ -f "${ENV_FILE}" ]; then
  # Preserve a prior override without executing the existing environment file.
  while IFS= read -r line; do
    case "${line}" in QUOTA_LOG_DIR=*) LOG_DIR_SETTING="${line}" ;; esac
  done < "${ENV_FILE}"
fi
if [ -f "${ENV_FILE}" ]; then
  while IFS= read -r line; do
    case "${line}" in
      REMOTE_COMMAND_POLL_INTERVAL_MS=*|REMOTE_TRIGGER_ALLOWED_ORIGINS=*|REMOTE_REQUEST_TIMEOUT_MS=*|CCUSAGE_HOT_ONLINE_TIMEOUT_MS=*) KEPT_SETTINGS+=("${line}") ;;
    esac
  done < "${ENV_FILE}"
fi
TEMP_ENV="$(mktemp "${CONFIG_DIR}/remote.env.XXXXXX")"
{
  printf 'QUOTA_DASHBOARD_URL=%s\n' "$(quote_env "${QUOTA_DASHBOARD_URL}")"
  printf 'REMOTE_API_TOKEN=%s\n' "$(quote_env "${REMOTE_API_TOKEN}")"
  for index in "${!HEADER_NAMES[@]}"; do
    number=$((index + 1))
    printf 'REMOTE_HEADER_KEY_%s=%s\n' "${number}" "$(quote_env "${HEADER_NAMES[${index}]}")"
    printf 'REMOTE_HEADER_VALUE_%s=%s\n' "${number}" "$(quote_env "${HEADER_VALUES[${index}]}")"
  done
  printf 'HOST_ID=%s\n' "$(quote_env "${HOST_ID}")"
  printf 'CCUSAGE_TIMEZONE=%s\n' "$(quote_env "${CCUSAGE_TIMEZONE}")"
  printf 'CCUSAGE_DAYS=%s\n' "$(quote_env "370")"
  printf 'REMOTE_HOT_INTERVAL_MS=%s\n' "$(quote_env "600000")"
  printf 'CCUSAGE_HOT_TIMEOUT_MS=%s\n' "$(quote_env "600000")"
  printf 'CCUSAGE_COLD_TIMEOUT_MS=%s\n' "$(quote_env "1800000")"
  printf 'CCUSAGE_COLD_INTERVAL_MS=%s\n' "$(quote_env "86400000")"
  printf 'CCUSAGE_COLD_MODE=%s\n' "$(quote_env "offline")"
  printf 'CCUSAGE_BIN=%s\n' "$(quote_env "$(command -v ccusage)")"
  printf 'CCUSAGE_VERSION=%s\n' "$(quote_env "$(ccusage --version 2>/dev/null || true)")"
  if [ -n "${REMOTE_TRIGGER_BIND}" ]; then
    printf 'REMOTE_TRIGGER_BIND=%s\n' "$(quote_env "${REMOTE_TRIGGER_BIND}")"
  fi
  if [ -n "${REMOTE_TRIGGER_URL}" ]; then
    printf 'REMOTE_TRIGGER_URL=%s\n' "$(quote_env "${REMOTE_TRIGGER_URL}")"
  fi
  # Bash 3.2 (macOS) treats an empty "${array[@]}" as unset under set -u; the index form is safe.
  for index in "${!KEPT_SETTINGS[@]}"; do
    printf '%s\n' "${KEPT_SETTINGS[${index}]}"
  done
  if [ -n "${LOG_DIR_SETTING}" ]; then
    printf '%s\n' "${LOG_DIR_SETTING}"
  fi
} > "${TEMP_ENV}"
chmod 600 "${TEMP_ENV}"
# Check the new settings with the agent's own startup checks, so a mistake (a listener address, a header name, a
# character fetch cannot send) is reported here instead of in a restart loop. The old file stays in place on failure.
# The check starts from an empty environment, as the launcher's service does, so variables exported in this shell
# cannot change the result.
NODE_BIN_FOR_CHECK="$(command -v node)"
if ! CONFIG_PROBLEM="$(
  env -i HOME="${HOME}" PATH="${PATH}" bash -c '
    set -a
    # shellcheck disable=SC1090
    . "$1"
    set +a
    exec "$2" --input-type=module -e "
      import { pathToFileURL } from \"node:url\";
      try {
        const { readRemotePublisherConfig } = await import(pathToFileURL(process.argv[1]).href);
        readRemotePublisherConfig(process.env);
      } catch (error) {
        console.log(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    " "$3"
  ' check "${TEMP_ENV}" "${NODE_BIN_FOR_CHECK}" "$(dirname "${REMOTE_ENTRY}")/publisher.js" 2>&1
)"; then
  rm -f "${TEMP_ENV}"
  printf 'These settings would stop the agent at startup: %s\nNothing was changed. Run setup again to correct it.\n' "${CONFIG_PROBLEM}" >&2
  exit 1
fi
mv "${TEMP_ENV}" "${ENV_FILE}"

NODE_BIN="$(command -v node)"
{
  printf '#!/usr/bin/env bash\n'
  printf 'set -a\n'
  printf 'source %q\n' "${ENV_FILE}"
  printf 'set +a\n'
  printf 'exec %q %q\n' "${NODE_BIN}" "${REMOTE_ENTRY}"
} > "${LAUNCHER}"
chmod 700 "${LAUNCHER}"

case "$(uname -s)" in
  Linux)
    if ! command -v systemctl >/dev/null 2>&1; then
      printf 'systemd is required for automatic Debian startup. Run %s manually instead.\n' "${LAUNCHER}" >&2
      exit 1
    fi
    UNIT_DIR="${HOME}/.config/systemd/user"
    UNIT_FILE="${UNIT_DIR}/quota-dashboard-remote.service"
    mkdir -p "${UNIT_DIR}"
    cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=Quota Dashboard remote usage agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="%h/.local/bin/quota-dashboard-remote"
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable quota-dashboard-remote.service
    systemctl --user restart quota-dashboard-remote.service
    printf 'Installed and started quota-dashboard-remote.service.\n'
    printf 'Inspect it with: systemctl --user status quota-dashboard-remote.service\n'
    ;;
  Darwin)
    PLIST_DIR="${HOME}/Library/LaunchAgents"
    PLIST_FILE="${PLIST_DIR}/local.quota-dashboard.remote.plist"
    LOG_DIR="${HOME}/Library/Logs/quota-dashboard"
    mkdir -p "${PLIST_DIR}" "${LOG_DIR}"
    cat > "${PLIST_FILE}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.quota-dashboard.remote</string>
  <key>ProgramArguments</key><array><string>$(xml_escape "${LAUNCHER}")</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$(xml_escape "${LOG_DIR}/remote.log")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "${LOG_DIR}/remote-error.log")</string>
</dict>
</plist>
EOF
    launchctl bootout "gui/${UID}/local.quota-dashboard.remote" >/dev/null 2>&1 || true
    if ! launchctl bootstrap "gui/${UID}" "${PLIST_FILE}"; then
      launchctl load "${PLIST_FILE}"
    fi
    printf 'Installed and started local.quota-dashboard.remote.\n'
    printf 'Logs: %s\n' "${LOG_DIR}"
    ;;
  *)
    printf 'Unsupported operating system. Run %s manually.\n' "${LAUNCHER}" >&2
    exit 1
    ;;
esac

printf 'Configuration: %s\n' "${ENV_FILE}"
