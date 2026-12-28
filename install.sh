#!/bin/sh
# Installs or updates the Folio OS desktop app on an Apple silicon Mac.
#
#   curl -fsSL https://raw.githubusercontent.com/MohamedFuad16/folio-os-releases/main/install.sh | sh
#
# The app has no Apple Developer ID, so macOS blocks a copy that a browser
# downloaded until the owner allows it in System Settings. A file that curl
# downloads carries no quarantine flag, so this copy opens at once. The checksum
# below comes from the same release as the app.
#
# It changes the app only. Chats, settings and accounts live elsewhere and stay.
#
# Environment:
#   FOLIO_OS_VERSION           exact version to install (default: the latest release)
#   FOLIO_OS_APPLICATIONS_DIR  where the app goes (default: /Applications)
#   FOLIO_OS_RELEASE_BASE_URL  mirror for the releases page (default: GitHub)
#   FOLIO_OS_NO_OPEN           set to 1 to not open the app at the end
#   FOLIO_OS_LANGUAGE          en or ja (default: the first language of this Mac)
#   FOLIO_OS_QUIT_COMMAND      run with the app path to ask it to quit (for tests)
#   FOLIO_OS_QUIT_WAIT         seconds to wait for the app to quit (default: 60)
#   FOLIO_OS_LOG               log of an install handed over from a terminal inside the app
set -eu
# Without a UTF-8 locale `ps` mangles a path such as a Japanese user name, and a
# running app looks closed.
export LC_ALL=en_US.UTF-8
# `open` hands its environment to the app. An agent of Folio OS carries this one,
# and with it the new app would start as plain Node and end at once.
unset ELECTRON_RUN_AS_NODE

app="Folio OS (Beta).app"
base_url="${FOLIO_OS_RELEASE_BASE_URL:-https://github.com/MohamedFuad16/folio-os-releases/releases}"
applications="${FOLIO_OS_APPLICATIONS_DIR:-/Applications}"
installed="$applications/$app"
previous="$applications/Folio OS (Beta) previous.app"
staged="$applications/.folio-os-install-$$.app"
lock="$applications/.folio-os-install.lock"
work=
mount=
locked=

language="${FOLIO_OS_LANGUAGE:-$(defaults read -g AppleLanguages 2>/dev/null | sed -n 2p | tr -d ' ",')}"
case "$language" in ja*) language=ja ;; *) language=en ;; esac

# t "English" "Japanese"
t() { if [ "$language" = ja ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say() { printf '  %s\n' "$1"; }
fail() {
  printf '\n%s %s\n' "$(t 'Folio OS install:' 'Folio OSのインストール:')" "$1" >&2
  exit 1
}
# The download and the half-made copy are this script's own files.
finish() {
  if [ -n "$mount" ] && [ -d "$mount/$app" ]; then hdiutil detach "$mount" -quiet 2>/dev/null || true; fi
  if [ -d "$staged" ]; then rm -rf "$staged" 2>/dev/null || true; fi
  if [ -n "$work" ]; then rm -rf "$work" 2>/dev/null || true; fi
  if [ -n "$locked" ]; then rm -rf "$lock" 2>/dev/null || true; fi
}

# True when this script runs in a terminal of the app, or for an agent in it.
inside_app() {
  p=$$
  while [ "$p" -gt 1 ]; do
    line="$(ps -o ppid=,command= -p "$p")" || return 1
    p="$(printf '%s' "$line" | awk '{ print $1 }')"
    case "$(printf '%s' "$line" | sed 's/^ *[0-9]* *//')" in
      "$installed/Contents/"* | "$previous/Contents/"*) return 0 ;;
    esac
  done
  return 1
}

# The last step: quit the app, swap the two, open it. It is a script of its own,
# so it can go on when quitting the app takes this terminal with it.
write_swap() {
  cat >"$1" <<'SWAP'
#!/bin/sh
set -eu
say() { printf '  %s\n' "$1"; }
t() { if [ "$language" = ja ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
cleanup() {
  if [ -d "$staged" ]; then rm -rf "$staged" 2>/dev/null || true; fi
  if [ -n "$detached" ]; then rm -rf "$work" "$lock" 2>/dev/null || true; fi
}
fail() {
  printf '\n%s %s\n' "$(t 'Folio OS install:' 'Folio OSのインストール:')" "$1" >&2
  # Nobody watches a handed-over install: give the person the app back.
  if [ -n "$detached" ] && [ -d "$installed" ] && [ "${FOLIO_OS_NO_OPEN:-}" != 1 ]; then
    open "$installed" || true
  fi
  exit 1
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -n "$detached" ]; then
  trap '' HUP
  echo $$ >"$lock/pid"
  # Lets the terminal show the last line before it closes.
  sleep 2
fi

# An app this script takes away goes to the Trash, so nothing is lost by a mistake.
discard() {
  mkdir -p "$HOME/.Trash" && mv "$1" "$HOME/.Trash/$2 $(date +%Y-%m-%d-%H%M%S)-$$.app" 2>/dev/null
}
# The old app may belong to another user, whose copy cannot move to this Trash.
set_aside() {
  discard "$1" "$2" || mv "$1" "$applications/.$2 $(date +%Y-%m-%d-%H%M%S)-$$.app"
}
# The user of every process of the installed app. The crash reporter does not count: it lives on
# while any program that the app started still runs, and it needs no file of the bundle.
app_processes() {
  ps -axo uid=,command= | ONE="$installed/Contents/" TWO="$previous/Contents/" awk '
    { uid = $1; sub(/^ *[0-9]+ +/, "")
      if (index($0, "/chrome_crashpad_handler")) next
      if (index($0, ENVIRON["ONE"]) == 1 || index($0, ENVIRON["TWO"]) == 1) print uid }'
}
quit_app() {
  running="$(app_processes)"
  [ -n "$running" ] || return 0
  if printf '%s\n' "$running" | grep -qvx "$(id -u)"; then
    fail "$(t 'another user of this Mac has Folio OS open. Quit it there, then run this again.' \
      'このMacの別のユーザーがFolio OSを開いています。そちらで終了してから、もう一度実行してください。')"
  fi
  say "$(t 'Folio OS is open. Asking it to quit...' 'Folio OSが開いています。終了を依頼しています...')"
  if [ -n "${FOLIO_OS_QUIT_COMMAND:-}" ]; then
    "$FOLIO_OS_QUIT_COMMAND" "$installed" >/dev/null 2>&1 &
  else
    osascript -e "tell application \"$installed\" to quit" >/dev/null 2>&1 &
  fi
  waited=0
  while [ -n "$(app_processes)" ]; do
    [ "$waited" -lt "${FOLIO_OS_QUIT_WAIT:-60}" ] ||
      fail "$(t 'Folio OS is still running. Quit it (Command-Q), stop the folio-os background service if you use it, then run this again.' \
        'Folio OSがまだ動いています。終了（Command-Q）し、folio-osのバックグラウンドサービスを使っている場合は停止してから、もう一度実行してください。')"
    sleep 1
    waited=$((waited + 1))
  done
}

# Replacing the files of a running app breaks it, and its agents with it.
quit_app

# Nothing may stop the script between the two renames.
trap '' HUP INT TERM
# An update that a power cut stopped halfway left the old app under this name.
if [ -d "$previous" ]; then
  if [ -e "$installed" ]; then set_aside "$previous" "Folio OS (Beta) replaced"
  else mv "$previous" "$installed"; fi
fi
if [ -e "$installed" ]; then
  mv "$installed" "$previous" ||
    fail "$(t 'could not move the old app. Nothing was changed.' '古いアプリを移動できません。何も変更していません。')"
fi
if ! mv "$staged" "$installed"; then
  if [ -d "$previous" ]; then mv "$previous" "$installed"; fi
  fail "$(t 'could not move the new app into place. The old app is unchanged.' \
    '新しいアプリを配置できません。古いアプリは変わっていません。')"
fi
if [ -d "$previous" ]; then
  set_aside "$previous" "Folio OS (Beta) replaced"
  say "$(t 'The older version is now in the Trash. Your chats and settings stay.' \
    '古いバージョンはゴミ箱に移動しました。チャットと設定はそのままです。')"
fi
for leftover in "$applications"/.folio-os-update-*; do
  [ -O "$leftover" ] || continue
  # The app's own update is still at work in this folder.
  pid="$(cat "$leftover/swap.pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi
  rm -rf "$leftover"
done

if [ "${FOLIO_OS_NO_OPEN:-}" = 1 ]; then
  say "$(t "Folio OS $version is installed." "Folio OS $version をインストールしました。")"
else
  say "$(t "Folio OS $version is installed and opens now." "Folio OS $version をインストールしました。今から開きます。")"
  open "$installed"
fi
SWAP
}

# need_space <folder> <kilobytes>
need_space() {
  free="$(df -Pk "$1" | awk 'NR == 2 { print $4 }')"
  [ "$free" -ge "$2" ] ||
    fail "$(t "not enough free disk space. Free about $(($2 / 1024)) MB and run this again. Nothing was changed." \
      "ディスクの空き容量が足りません。約$(($2 / 1024)) MBを空けてから、もう一度実行してください。何も変更していません。")"
}

# Own retries: with --retry, the curl of macOS can report success for a failed download.
fetch() {
  attempt=1
  until curl -fL --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$@"; do
    [ "$attempt" -lt 3 ] || return 1
    attempt=$((attempt + 1))
    sleep 2
  done
}

main() {
  [ "$(uname -s)" = Darwin ] || fail "$(t 'this installer is for macOS.' 'このインストーラーはmacOS用です。')"
  [ "$(uname -m)" = arm64 ] ||
    fail "$(t 'Folio OS needs a Mac with Apple silicon.' 'Folio OSにはAppleシリコン搭載のMacが必要です。')"
  [ -w "$applications" ] ||
    fail "$(t "you cannot write to $applications. Use an administrator account of this Mac." \
      "$applications に書き込めません。このMacの管理者アカウントを使ってください。")"

  trap finish EXIT
  trap 'exit 1' HUP INT TERM
  if ! mkdir "$lock" 2>/dev/null; then
    other="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$other" ] && ps -p "$other" >/dev/null 2>&1; then
      fail "$(t "another installation is running ($lock). Wait for it to finish." \
        "別のインストールが実行中です（${lock}）。終わるまでお待ちください。")"
    fi
    [ -w "$lock" ] ||
      fail "$(t "another user's installation left a lock. Remove $lock as an administrator, then run this again." \
        "別のユーザーのインストールがロックを残しています。管理者として $lock を削除してから、もう一度実行してください。")"
  fi
  locked=1
  echo $$ >"$lock/pid"
  # A power cut in an update left the old app under another name. Put it back
  # first, so a failed download still leaves an app that opens.
  if [ -d "$previous" ] && [ ! -e "$installed" ] &&
    ! ps -axo command= | TWO="$previous/Contents/" awk 'index($0, ENVIRON["TWO"]) == 1 && !index($0, "/chrome_crashpad_handler") { f = 1 } END { exit !f }'; then
    mv "$previous" "$installed"
  fi
  work="$(mktemp -d)"
  mount="$work/mount"

  if [ -n "${FOLIO_OS_VERSION:-}" ]; then files="$base_url/download/v$FOLIO_OS_VERSION"
  else files="$base_url/latest/download"; fi

  say "$(t 'Finding the release...' 'リリースを確認しています...')"
  fetch -sS "$files/latest-mac.yml" -o "$work/latest-mac.yml" ||
    fail "$(t 'could not read the release list. Check the network and try again.' \
      'リリース一覧を読み込めません。ネットワークを確認して、もう一度実行してください。')"
  version="$(sed -n 's/^version: *//p' "$work/latest-mac.yml" | tr -d "'\"\r")"
  dmg="$(sed -n 's/^ *- url: *\(.*\.dmg\)[[:space:]]*$/\1/p' "$work/latest-mac.yml" | head -n 1)"
  if [ -z "$version" ] || [ -z "$dmg" ]; then
    fail "$(t 'this release has no desktop app.' 'このリリースにはデスクトップアプリがありません。')"
  fi
  case "$dmg" in */*) fail "$(t 'the release list names a file outside the release.' 'リリース一覧が不正です。')" ;; esac
  entry() {
    awk -v name="$dmg" -v key="$1:" '
      $1 == "-" && $2 == "url:" { found = ($3 == name) }
      found && $1 == key { print $2; exit }
    ' "$work/latest-mac.yml"
  }
  expected="$(entry sha512)"
  [ -n "$expected" ] || fail "$(t "the release list has no checksum for $dmg." "$dmg のチェックサムがありません。")"
  size="$(entry size | tr -cd '0-9')"
  [ -n "$size" ] || size=0
  # The image for the download, and about four times that for the unpacked app.
  need_space "$work" $((size / 1024 + 1024))
  need_space "$applications" $((size / 256 + 1024))

  say "$(t "Downloading Folio OS $version..." "Folio OS $version をダウンロードしています...")"
  fetch --progress-bar "$files/$dmg" -o "$work/folio.dmg" ||
    fail "$(t 'the download stopped. Run this again.' 'ダウンロードが中断しました。もう一度実行してください。')"
  actual="$(openssl dgst -sha512 -binary "$work/folio.dmg" | openssl base64 -A)"
  [ "$actual" = "$expected" ] ||
    fail "$(t 'the download does not match its checksum. Nothing was installed.' \
      'ダウンロードしたファイルがチェックサムと一致しません。何もインストールしていません。')"

  mkdir "$mount"
  hdiutil attach "$work/folio.dmg" -nobrowse -readonly -quiet -mountpoint "$mount" ||
    fail "$(t 'could not open the disk image.' 'ディスクイメージを開けません。')"
  [ -d "$mount/$app" ] || fail "$(t "the disk image has no $app." "ディスクイメージに $app がありません。")"
  codesign --verify --deep --strict "$mount/$app" 2>/dev/null ||
    fail "$(t 'the app in the disk image is damaged. Nothing was installed.' \
      'ディスクイメージ内のアプリが壊れています。何もインストールしていません。')"

  say "$(t 'Installing...' 'インストールしています...')"
  ditto "$mount/$app" "$staged" ||
    fail "$(t "could not copy the app to $applications. Nothing was changed." \
      "$applications にコピーできません。何も変更していません。")"
  xattr -dr com.apple.quarantine "$staged" 2>/dev/null || true

  hdiutil detach "$mount" -quiet 2>/dev/null || true

  write_swap "$work/swap.sh"
  export language version app installed previous staged applications work lock
  if ! inside_app; then
    detached= sh "$work/swap.sh"
    return
  fi
  # Quitting the app ends this terminal. A process in its own session goes on.
  log="${FOLIO_OS_LOG:-$HOME/Library/Logs/folio-os-install.log}"
  mkdir -p "$(dirname "$log")"
  command -v perl >/dev/null 2>&1 ||
    fail "$(t 'run this in the Terminal app, not inside Folio OS.' 'Folio OSの中ではなく、「ターミナル」アプリで実行してください。')"
  say "$(t "Folio OS will close now. The installation goes on and opens it again. Log: $log" \
    "Folio OSはこれから終了します。インストールは続き、完了後に開き直します。ログ: $log")"
  detached=1 perl -MPOSIX -e 'exit 0 if fork; POSIX::setsid(); exec @ARGV; exit 1' \
    /bin/sh "$work/swap.sh" >"$log" 2>&1 </dev/null
  # The files are the other process's now.
  work= staged= locked=
}

# Everything runs from here, so a script cut off on the way does nothing.
main
