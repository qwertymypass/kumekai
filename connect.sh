#!/bin/sh
# Connects the AI agents on this computer to your Kumekai server: MCP and skills.
# Подключает агентов на этом компьютере к вашему Kumekai: MCP и скилы.
#   curl -fsSL https://raw.githubusercontent.com/qwertymypass/kumekai/main/connect.sh | sh
set -eu
main() {
  if ! command -v node >/dev/null 2>&1; then
    echo 'Нужен Node.js 20 или новее / Node.js 20 or newer is required: https://nodejs.org' >&2
    exit 1
  fi
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  curl -fsSL "${KUMEKAI_ARCHIVE:-https://codeload.github.com/qwertymypass/kumekai/tar.gz/refs/heads/main}" | tar -xzf - -C "$dir"
  # при запуске через curl | sh ввод занят скриптом, поэтому ответы читаются с терминала
  if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
    node "$dir"/*/plugin/setup.mjs "$@" </dev/tty
  else
    node "$dir"/*/plugin/setup.mjs "$@"
  fi
}
# функция целиком: оборванная загрузка ничего не выполнит
main "$@"
