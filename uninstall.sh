#!/usr/bin/env bash
set -euo pipefail

main() {
  codex_home=${CODEX_HOME:-~/.codex}
  runtime="$codex_home/codex-hud"
  manager="$runtime/scripts/manage.mjs"
  marker="$runtime/.codex-hud-managed"
  backup="$codex_home/codex-hud-statusline.json"
  shell_record="$codex_home/.codex-hud-shell.json"
  transaction="$codex_home/.codex-hud-transaction.json"
  pending=false
  manifest=''
  if [[ -e "$transaction" || -L "$transaction" ]]; then
    pending=true
  elif [[ ! -L "$runtime" && -f "$marker" && ! -L "$marker" ]]; then
    manifest=$(<"$marker")
  fi

  has_local_runtime() {
    [[ "$manifest" == codex-hud-runtime-v1$'\n'* && "$manifest"$'\n' == *$'\nscripts/manage.mjs\n'* &&
       ! -L "$runtime/scripts" && -f "$manager" && ! -L "$manager" ]] || return 1
    # The manager loads configuration modules even without a backup.
    [[ -d "$runtime/bin" && ! -L "$runtime/bin" && -d "$runtime/lib" && ! -L "$runtime/lib" ]] || return 1
    local file
    for file in bin/codex-hud.mjs package.json lib/app-server.mjs lib/installation.mjs; do
      [[ -f "$runtime/$file" && ! -L "$runtime/$file" ]] || return 1
    done
    for file in lib/shell.mjs lib/runtime-deps.mjs; do
      if [[ "$manifest"$'\n' == *$'\n'"$file"$'\n'* ]]; then
        [[ -f "$runtime/$file" && ! -L "$runtime/$file" ]] || return 1
      fi
    done
    if [[ -e "$shell_record" || -L "$shell_record" ]]; then
      [[ "$manifest"$'\n' == *$'\nlib/shell.mjs\n'* ]] || return 1
    fi
    return 0
  }

  if has_local_runtime; then
    if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(process.versions.node.split(".")[0] < 22 ? 1 : 0)'; then
      echo 'codex-hud: Node.js 22 or newer is required on PATH.' >&2
      exit 1
    fi
    # Older runtimes cannot read backups written by newer installers.
    if [[ ! -f "$backup" || -L "$backup" ]] || ! node -e '
      const { readFileSync } = require("node:fs");
      const read = path => {
        try { return JSON.parse(readFileSync(path, "utf8")); }
        catch { return null; }
      };
      const version = read(process.argv[1])?.version;
      const supportedVersion = read(process.argv[2])?.configBackupVersion;
      process.exitCode = [2, 3].includes(version) &&
        !(Number.isInteger(supportedVersion) && supportedVersion >= version) ? 0 : 1;
    ' -- "$backup" "$runtime/package.json"; then
      exec node "$manager" uninstall
    fi
  fi

  if [[ "$pending" == true || -e "$backup" || -e "$shell_record" || -L "$shell_record" || "$manifest" == codex-hud-runtime-v1$'\n'* ]]; then
    for tool in curl mktemp rm; do
      if ! command -v "$tool" >/dev/null 2>&1; then
        echo "codex-hud: $tool is required on PATH." >&2
        exit 1
      fi
    done
    bootstrap=$(mktemp "${TMPDIR:-/tmp}/codex-hud-uninstall.XXXXXXXX")
    trap 'rm -f -- "$bootstrap"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    curl -fsSL --proto-redir '=https' --retry 3 --retry-connrefused --retry-max-time 30 \
      --connect-timeout 10 --max-time 60 'https://raw.githubusercontent.com/yuwenlong/codex-hud/main/scripts/install.sh' -o "$bootstrap"
    if [[ ! $(<"$bootstrap") =~ [^[:space:]] ]]; then
      echo 'codex-hud: The downloaded installer is empty.' >&2
      exit 1
    fi
    bash "$bootstrap" uninstall
    exit
  fi

  echo 'codex-hud: No installation to remove.'
}

main "$@"
