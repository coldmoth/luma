#!/usr/bin/env sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

[ "$(uname -s)" = Darwin ] || fail 'Установщик LUMA предназначен для macOS.'
arch=$(uname -m)
if [ "$arch" = x86_64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
fi
case "$arch" in
    arm64|x86_64) ;;
    *) fail "Неподдерживаемая архитектура Mac: $arch." ;;
esac

repo=${LUMA_REPO:-coldmoth/luma}
version=${LUMA_VERSION:-latest}
asset="LUMA-macos-$arch.dmg"
api="https://api.github.com/repos/$repo/releases"
install_dir=${LUMA_INSTALL_DIR:-}
if [ -z "$install_dir" ]; then
    install_dir=/Applications
    if [ ! -w "$install_dir" ]; then
        install_dir="$HOME/Applications"
    fi
fi
# Make even a relative destination safe to pass to macOS utilities.
case "$install_dir" in
    /*) ;;
    *) install_dir="$PWD/$install_dir" ;;
esac
target_app="$install_dir/LUMA.app"
tmp=$(mktemp -d)
mount_dir="$tmp/mount"
mounted=
staging=
cleanup() {
    if [ -n "$mounted" ]; then
        hdiutil detach "$mount_dir" >/dev/null 2>&1 ||
            hdiutil detach -force "$mount_dir" >/dev/null 2>&1 || true
    fi
    if [ -n "$staging" ]; then
        if { [ -e "$staging/previous.app" ] || [ -L "$staging/previous.app" ]; } &&
            [ ! -e "$target_app" ] && [ ! -L "$target_app" ]; then
            if ! mv "$staging/previous.app" "$target_app"; then
                printf 'Предыдущая версия сохранена в %s.\n' "$staging/previous.app" >&2
                rm -rf "$tmp"
                return
            fi
        fi
        rm -rf "$staging"
    fi
    rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

download() {
    curl -fsSL --proto '=https' --proto-redir '=https' -o "$1" "$2"
}

case "$version" in
    latest|beta)
        page=1
        release_url="$api?per_page=100&page=$page"
        ;;
    *)
        tag=$(perl -e '$_ = $ARGV[0]; s/([^A-Za-z0-9._~-])/sprintf("%%%02X", ord($1))/ge; print' "$version")
        release_url="$api/tags/$tag"
        ;;
esac

while :; do
    download "$tmp/releases.json" "$release_url" ||
        fail "Не удалось получить релиз LUMA ($version)."
    # JSON::PP входит в системный Perl macOS.
    urls=$(perl -MJSON::PP -e '
        my ($version, $name) = @ARGV;
        my $data = decode_json(do { local $/; <STDIN> });
        my @releases = ref($data) eq "ARRAY" ? @$data : ($data);
        for my $release (@releases) {
            next if $release->{draft};
            next if $version eq "latest" && $release->{prerelease};
            next if $version eq "beta" && !$release->{prerelease};
            my %assets = map { $_->{name} => $_->{browser_download_url} } @{$release->{assets}};
            if ($assets{$name} && $assets{"$name.sha256"}) {
                print "$assets{$name}\n$assets{\"$name.sha256\"}\n";
                exit;
            }
        }
        print "next" if ref($data) eq "ARRAY" && @releases == 100;
    ' "$version" "$asset" < "$tmp/releases.json")
    [ "$urls" = next ] || break
    page=$((page + 1))
    release_url="$api?per_page=100&page=$page"
done
[ -n "$urls" ] || fail "В релизах LUMA ($version) не найден $asset с файлом SHA256."

dmg_path="$tmp/$asset"
download "$dmg_path" "$(printf '%s\n' "$urls" | sed -n '1p')" ||
    fail "Не удалось скачать $asset."
download "$dmg_path.sha256" "$(printf '%s\n' "$urls" | sed -n '2p')" ||
    fail "Не удалось скачать SHA256 для $asset."
expected=$(awk 'NR == 1 {print tolower($1)}' "$dmg_path.sha256")
actual=$(shasum -a 256 "$dmg_path")
[ "$expected" = "${actual%% *}" ] || fail "SHA256 не совпадает для $asset."

mkdir "$mount_dir"
mounted=1
hdiutil attach -nobrowse -readonly -mountpoint "$mount_dir" "$dmg_path" >/dev/null ||
    fail "Не удалось смонтировать $asset."
[ -d "$mount_dir/LUMA.app" ] || fail 'Образ не содержит LUMA.app.'

mkdir -p "$install_dir"
lock_dir="$install_dir/.luma-install"
mkdir "$lock_dir" 2>/dev/null ||
    fail "Не удалось создать временную папку $lock_dir. Проверьте права и завершите другую установку LUMA."
staging="$lock_dir"
ditto "$mount_dir/LUMA.app" "$staging/LUMA.app" || fail 'Не удалось скопировать LUMA.app.'

# AppKit завершает приложение штатно, без разрешения на отправку Apple Events.
osascript -l JavaScript >/dev/null <<'JXA' || fail 'Закройте LUMA и запустите установщик снова.'
ObjC.import('AppKit');
const bundleId = 'io.github.coldmoth.luma';
function runningLuma() {
    return $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
}
const running = runningLuma();
for (let index = 0; index < running.count; index++) {
    running.objectAtIndex(index).terminate;
}
for (let seconds = 0; runningLuma().count > 0 && seconds < 15; seconds++) {
    delay(1);
}
if (runningLuma().count > 0) throw new Error('LUMA is still running');
JXA

# Match only the bundled bridge script, including translocated app paths.
bridge_pids() {
    ps -axo pid=,command= | awk '$1 > 1 && $0 ~ /\/LUMA\.app\/Contents\/Resources\/program\/bridge\.py([[:space:]]|$)/ { print $1 }'
}
for pid in $(bridge_pids); do
    case " $(bridge_pids | tr '\n' ' ') " in *" $pid "*) kill -TERM "$pid" 2>/dev/null || true ;; esac
done
for seconds in 1 2 3 4 5; do
    [ -n "$(bridge_pids)" ] || break
    sleep 1
done
for pid in $(bridge_pids); do
    case " $(bridge_pids | tr '\n' ' ') " in *" $pid "*) kill -KILL "$pid" 2>/dev/null || true ;; esac
done
for seconds in 1 2; do
    [ -n "$(bridge_pids)" ] || break
    sleep 1
done
[ -z "$(bridge_pids)" ] || fail 'Не удалось завершить предыдущий сервер LUMA.'

if [ -e "$target_app" ] || [ -L "$target_app" ]; then
    mv "$target_app" "$staging/previous.app"
fi
mv "$staging/LUMA.app" "$target_app"
xattr -dr com.apple.quarantine "$target_app" 2>/dev/null || true
hdiutil detach "$mount_dir" >/dev/null || fail "Не удалось размонтировать $asset."
mounted=

printf 'LUMA установлена в %s.\nШоу и настройки хранятся в ~/Library/Application Support/LUMA.\n' "$target_app"
if [ "${LUMA_NO_OPEN:-0}" != 1 ]; then
    open -a "$target_app"
fi
