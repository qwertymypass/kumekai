#!/bin/sh
# Installs or updates Kumekai on this server. Source: https://github.com/qwertymypass/kumekai
#   curl -fsSL https://raw.githubusercontent.com/qwertymypass/kumekai/main/install.sh | sudo sh
#   ./install.sh            the same from a cloned repository, builds from its files
set -eu

REPO=https://github.com/qwertymypass/kumekai
RAW=${KUMEKAI_RAW:-https://raw.githubusercontent.com/qwertymypass/kumekai/main}
RU=
DOMAIN_ARG=
MODE=
DIR=
YES=

# t "English" "Русский"
t() { if [ -n "$RU" ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say() { t "$1" "$2"; echo; }
die() { say "$1" "$2" >&2; exit 1; }

usage() {
  say "Usage: install.sh [options]
  --domain NAME     address of the service, HTTPS is set up automatically
  --behind-proxy    with --domain: HTTPS is handled by your own Nginx, Traefik or Caddy
  --local           no domain, open only from this computer
  --dir PATH        where to keep settings, /opt/kumekai or ~/kumekai by default
  --yes             install Docker without asking
  --ru              messages in Russian
Run it again to update. The database and the password are kept." \
"Запуск: install.sh [параметры]
  --domain ИМЯ      адрес сервиса, HTTPS настроится сам
  --behind-proxy    вместе с --domain: HTTPS уже даёт ваш Nginx, Traefik или Caddy
  --local           без домена, открывается только с этого компьютера
  --dir ПУТЬ        где хранить настройки, по умолчанию /opt/kumekai или ~/kumekai
  --yes             поставить Docker без вопроса
  --ru              сообщения на русском
Чтобы обновить, запустите ещё раз. База и пароль сохранятся."
}

has_tty() { (: </dev/tty) 2>/dev/null; }
# при запуске через curl | sh ввод занят самим скриптом, поэтому ответ читается с терминала
ask() { printf '%s ' "$(t "$1" "$2")" >/dev/tty; IFS= read -r answer </dev/tty || answer=; }

saved() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -n 1 || true; }
free_port() { ! { ss -ltnH "sport = :$1" 2>/dev/null || true; } | grep -q .; }

need_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    [ "$(uname -s)" = Linux ] || die "Install Docker first: https://docs.docker.com/get-docker/" "Сначала установите Docker: https://docs.docker.com/get-docker/"
    [ "$(id -u)" = 0 ] || die "Docker is not installed. Run this command with sudo." "Docker не установлен. Запустите команду через sudo."
    if [ -z "$YES" ]; then
      has_tty || die "Docker is not installed. Add --yes to install it." "Docker не установлен. Добавьте --yes, чтобы установить его."
      ask "Docker is not installed. Install it with the official script get.docker.com? [Y/n]" "Docker не установлен. Поставить официальным скриптом get.docker.com? [Y/n]"
      case $answer in [NnНн]*) exit 1 ;; esac
    fi
    curl -fsSL https://get.docker.com | sh
  fi
  docker info >/dev/null 2>&1 || die "Docker is not running, or you have no access to it. Start it or run this command with sudo." "Docker не запущен или к нему нет доступа. Запустите его или выполните команду через sudo."
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing: https://docs.docker.com/compose/install/" "Нет модуля Docker Compose: https://docs.docker.com/compose/install/"
}

pick_address() {
  DOMAIN=$DOMAIN_ARG
  if [ -z "$MODE" ] && [ -z "$DOMAIN" ] && [ -n "$(saved PUBLIC_URL)" ]; then
    # повторный запуск: адрес уже выбран
    PUBLIC_URL=$(saved PUBLIC_URL)
    DOMAIN=$(saved DOMAIN)
    PROFILES=$(saved COMPOSE_PROFILES)
    TRUST=$(saved TRUST_PROXY)
    return
  fi
  if [ -z "$DOMAIN" ] && [ "$MODE" != local ]; then
    has_tty || die "Add --domain NAME or --local." "Добавьте --domain ИМЯ или --local."
    say "Point a domain at this server first, for example analytics.example.com." "Сначала направьте на этот сервер домен, например analytics.example.com."
    ask "Domain (empty: only from this computer):" "Домен (пусто: только с этого компьютера):"
    DOMAIN=$answer
  fi
  DOMAIN=$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed 's#^https*://##; s#/.*$##; s/[[:space:]]//g')
  PROFILES=
  if [ -z "$DOMAIN" ]; then
    PUBLIC_URL=http://localhost:$PORT
    TRUST=false
    return
  fi
  printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' || die "This does not look like a domain: $DOMAIN" "Это не похоже на домен: $DOMAIN"
  PUBLIC_URL=https://$DOMAIN
  TRUST=true
  if [ "$MODE" = proxy ]; then return; fi
  if [ -z "$(docker compose ps -q caddy 2>/dev/null || true)" ] && { ! free_port 80 || ! free_port 443; }; then
    say "Ports 80 and 443 are taken by another web server, so HTTPS stays with it." "Порты 80 и 443 занимает другой веб-сервер, поэтому HTTPS остаётся за ним."
    MODE=proxy
    return
  fi
  PROFILES=https
}

write_env() {
  PASSWORD=$(saved OWNER_PASSWORD)
  NEW_PASSWORD=
  if [ -z "$PASSWORD" ]; then
    PASSWORD=$(head -c 2000 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c 1-24)
    NEW_PASSWORD=1
  fi
  # свои строки пользователя остаются
  { [ ! -f .env ] || grep -Ev '^(PUBLIC_URL|DOMAIN|OWNER_PASSWORD|TRUST_PROXY|COMPOSE_PROFILES|KUMEKAI_SOURCE|KUMEKAI_PORT)=' .env || true
    echo "PUBLIC_URL=$PUBLIC_URL"
    echo "DOMAIN=$DOMAIN"
    echo "OWNER_PASSWORD=$PASSWORD"
    echo "TRUST_PROXY=$TRUST"
    echo "COMPOSE_PROFILES=$PROFILES"
    echo "KUMEKAI_SOURCE=$SOURCE"
    echo "KUMEKAI_PORT=$PORT"
  } >.env.new
  mv .env.new .env
}

wait_for() {
  tries=0
  until curl -fsS -m 5 "$1/api/health" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt "$2" ] || return 1
    sleep 2
  done
}

main() {
  while [ $# -gt 0 ]; do
    case $1 in
      --domain) [ $# -gt 1 ] || die "--domain needs a value" "После --domain нужно имя"; DOMAIN_ARG=$2; shift ;;
      --dir) [ $# -gt 1 ] || die "--dir needs a value" "После --dir нужен путь"; DIR=$2; shift ;;
      --behind-proxy) MODE=proxy ;;
      --local) MODE=local ;;
      --yes) YES=1 ;;
      --ru) RU=1 ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; exit 1 ;;
    esac
    shift
  done
  umask 077
  need_docker

  here=$(dirname "$0")
  if [ -z "$DIR" ] && [ -f "$here/install.sh" ] && [ -f "$here/Dockerfile" ]; then
    cd "$here"
    SOURCE=.
  else
    if [ -z "$DIR" ]; then
      if [ "$(id -u)" = 0 ]; then DIR=/opt/kumekai; else DIR=$HOME/kumekai; fi
    fi
    mkdir -p "$DIR"
    cd "$DIR"
    SOURCE=$REPO.git#main
    curl -fsSL "$RAW/compose.yaml" -o compose.yaml.new
    mv compose.yaml.new compose.yaml
  fi
  PORT=$(saved KUMEKAI_PORT)
  PORT=${PORT:-4400}
  pick_address
  write_env

  if [ "$SOURCE" = . ]; then
    docker compose build
  elif ! docker compose pull; then
    say "No ready image for this server, building from source. This takes a few minutes." "Готового образа для этого сервера нет, собираю из исходного кода. Это займёт несколько минут."
    docker compose build
  fi
  docker compose up -d --remove-orphans
  wait_for "http://127.0.0.1:$PORT" 45 || {
    docker compose logs --tail 20 app >&2
    die "The service did not start, its last messages are above." "Сервис не запустился, его последние сообщения выше."
  }

  echo
  if [ "$PROFILES" = https ] && ! wait_for "$PUBLIC_URL" 30; then
    say "The service is running, but $PUBLIC_URL does not open yet. Check that the domain points to this server and that ports 80 and 443 are open. The certificate will then be issued automatically." "Сервис запущен, но $PUBLIC_URL пока не открывается. Проверьте, что домен направлен на этот сервер, а порты 80 и 443 открыты. Сертификат тогда выпустится сам."
  else
    say "Kumekai is running." "Kumekai работает."
  fi
  if [ "$PROFILES" != https ] && [ -n "$DOMAIN" ]; then
    say "Point your web server at http://127.0.0.1:$PORT for $DOMAIN." "Настройте в своём веб-сервере для $DOMAIN передачу запросов на http://127.0.0.1:$PORT."
  fi
  echo
  say "  Address:   $PUBLIC_URL" "  Адрес:     $PUBLIC_URL"
  if [ -n "$NEW_PASSWORD" ]; then
    say "  Password:  $PASSWORD" "  Пароль:    $PASSWORD"
  else
    say "  Password:  the same, OWNER_PASSWORD in the settings file" "  Пароль:    прежний, OWNER_PASSWORD в файле настроек"
  fi
  say "  Settings:  $(pwd)/.env" "  Настройки: $(pwd)/.env"
  echo
  say "Next: sign in, open Settings («Настройки») and connect your agents and site." "Дальше: войдите, откройте «Настройки» и подключите агентов и сайт."
  say "To update, run the same command again." "Чтобы обновить, запустите ту же команду ещё раз."
}

# функция целиком: оборванная загрузка ничего не выполнит
main "$@"
