#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)" || exit 1
cd "$SCRIPT_DIR" || exit 1

if [[ -n ${LUMA_PYTHON:-} ]]; then
    PY="$LUMA_PYTHON"
elif [[ -x "$SCRIPT_DIR/.venv/bin/python" ]]; then
    PY="$SCRIPT_DIR/.venv/bin/python"
elif ! PY="$(command -v python3)"; then
    echo "Python не найден. Установите Python 3.12 и выполните uv sync в папке LUMA." >&2
    exit 1
fi

SETTINGS_PATH="$SCRIPT_DIR/settings.json"
SHOW_MENU=1
HOST_EXPLICIT=0
OPEN_PAGE=(--open-browser)
FIRST_RUN_ARGS=()
BRIDGE_ARGS=()
while (( $# )); do
    case "$1" in
        --settings|--mode|--driver)
            if (( $# < 2 )) || [[ -z "$2" || "$2" == --* ]]; then
                echo "Для $1 требуется значение." >&2
                exit 2
            fi
            if [[ "$1" == --settings ]]; then
                SETTINGS_PATH="$2"
            else
                FIRST_RUN_ARGS+=("$1" "$2")
                SHOW_MENU=0
            fi
            shift
            ;;
        --mock)
            FIRST_RUN_ARGS+=("$1")
            SHOW_MENU=0
            ;;
        --no-menu) SHOW_MENU=0 ;;
        --no-browser) OPEN_PAGE=() ;;
        --host|--host=*)
            HOST_EXPLICIT=1
            BRIDGE_ARGS+=("$1")
            ;;
        *) BRIDGE_ARGS+=("$1") ;;
    esac
    shift
done

if [[ "$SHOW_MENU" == 1 && -t 0 ]]; then
    SAVED_MODE=$("$PY" -m ma2panel.artnet_settings --settings "$SETTINGS_PATH" --get-mode) || SAVED_MODE=artnet
    case "$SAVED_MODE" in
        artnet|ma2|mock) ;;
        *) SAVED_MODE=artnet ;;
    esac
    HALL_TRIAL="$SCRIPT_DIR/ma2panel/HALL_TRIAL"
    if [[ -e "$HALL_TRIAL" && "$SAVED_MODE" == mock ]]; then
        SAVED_MODE=artnet
    fi
    while true; do
        echo 'LUMA — выбор режима'
        echo '  [1] Art-Net / sACN'
        echo '  [2] grandMA2'
        if [[ ! -e "$HALL_TRIAL" ]]; then
            echo '  [3] Демо (Mock)'
        fi
        IFS= read -r -p "Enter = прошлый режим ($SAVED_MODE): " CHOICE || exit 1
        case "$CHOICE" in
            '') CHOSEN_MODE="$SAVED_MODE"; break ;;
            1) CHOSEN_MODE=artnet; break ;;
            2) CHOSEN_MODE=ma2; break ;;
            3)
                if [[ ! -e "$HALL_TRIAL" ]]; then
                    CHOSEN_MODE=mock
                    break
                fi
                ;;
        esac
        echo 'Выберите один из доступных режимов.'
    done
    "$PY" -m ma2panel.artnet_settings --settings "$SETTINGS_PATH" --set-mode "$CHOSEN_MODE" --ensure-lan-bind || exit 1
elif [[ ! -e "$SETTINGS_PATH" && "$HOST_EXPLICIT" == 0 ]]; then
    "$PY" -m ma2panel.artnet_settings --settings "$SETTINGS_PATH" --set-mode artnet --ensure-lan-bind || exit 1
fi

TARGET_PORT=$("$PY" -m ma2panel.artnet_settings --settings "$SETTINGS_PATH" --get-port) || TARGET_PORT=8080
TARGET_PORT=${TARGET_PORT:-8080}
ONDEMAND_LABEL=com.coldmoth.luma.ondemand
RESTORE_ONDEMAND=0
BRIDGE_PID=

cleanup() {
    if [[ "$RESTORE_ONDEMAND" == 1 ]]; then
        launchctl bootstrap "$GUI_DOMAIN" "$PLIST" || launchctl load "$PLIST" ||
            echo "Не удалось восстановить on-demand агент. Загрузите $PLIST вручную." >&2
    fi
}

stop_bridge() {
    if [[ -n "$BRIDGE_PID" ]]; then
        kill -TERM "$BRIDGE_PID" 2>/dev/null
        wait "$BRIDGE_PID"
    fi
    exit "$1"
}

trap cleanup EXIT
trap 'stop_bridge 130' INT
trap 'stop_bridge 143' TERM
if [[ "$TARGET_PORT" == 8080 && "$(uname -s)" == Darwin ]] &&
    launchctl list "$ONDEMAND_LABEL" >/dev/null 2>&1; then
    GUI_DOMAIN="gui/$(id -u)"
    PLIST="$HOME/Library/LaunchAgents/$ONDEMAND_LABEL.plist"
    echo "Порт 8080 занят dev-агентом $ONDEMAND_LABEL (luma_ondemand.py)." >&2
    if [[ -t 0 ]] &&
        IFS= read -r -p 'Временно остановить on-demand агент на время работы LUMA? [Y/n]: ' ANSWER &&
        [[ -z "$ANSWER" || "$ANSWER" == [Yy] || "$ANSWER" == [Yy][Ee][Ss] ]] &&
        { launchctl bootout "$GUI_DOMAIN" "$PLIST" || launchctl unload "$PLIST"; }; then
        RESTORE_ONDEMAND=1
    else
        printf 'Чтобы освободить порт 8080, выполните: launchctl bootout %q %q\n' "$GUI_DOMAIN" "$PLIST" >&2
    fi
fi

while true; do
    # macOS Bash 3.2 needs guarded expansion of empty arrays with set -u.
    "$PY" "$SCRIPT_DIR/bridge.py" ${OPEN_PAGE[@]+"${OPEN_PAGE[@]}"} --settings "$SETTINGS_PATH" \
        ${FIRST_RUN_ARGS[@]+"${FIRST_RUN_ARGS[@]}"} ${BRIDGE_ARGS[@]+"${BRIDGE_ARGS[@]}"} <&0 &
    BRIDGE_PID=$!
    wait "$BRIDGE_PID"
    rc=$?
    BRIDGE_PID=
    if [[ "$rc" != 3 ]]; then
        exit "$rc"
    fi
    OPEN_PAGE=()
    FIRST_RUN_ARGS=()
    sleep 1
    echo 'Перезапуск LUMA с новыми настройками...'
done
