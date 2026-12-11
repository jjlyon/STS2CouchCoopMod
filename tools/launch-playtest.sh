#!/usr/bin/env bash
# Offline STS2 launcher with a persistent, separate Linux save directory.
set -euo pipefail

root=${COUCH_PLAYTEST_HOME:-$HOME/.local/share/sts2-couch-playtest}
game_dir=${STS2_GAME_DIR:-$HOME/.local/share/Steam/steamapps/common/Slay the Spire 2}
account='SlayTheSpire2/default/1'

usage() {
    echo 'Usage: bash tools/launch-playtest.sh [--couch-resume | --import-profile OLD_TEST_ROOT | --help]'
    printf 'Persistent profile root: %s\n' "$root"
}

if [[ ${1:-} == --help ]]; then usage; exit 0; fi
if [[ $root != /* || $game_dir != /* ]]; then
    echo 'COUCH_PLAYTEST_HOME and STS2_GAME_DIR must be absolute paths.' >&2
    exit 2
fi

if [[ ${1:-} == --import-profile && $# == 2 ]]; then
    source_account=$2/data/$account
    if [[ ! -d $source_account/modded || ! -f $source_account/settings.save ]]; then
        echo 'Source must be a previous offline playtest root with modded saves and settings.' >&2
        exit 2
    fi
    mkdir -p -- "$root/data/SlayTheSpire2/default"
    if ! mkdir -- "$root/data/$account"; then
        echo 'The destination profile already exists; refusing to overwrite it.' >&2
        exit 1
    fi
    cp -a -- "$source_account/." "$root/data/$account/"
    printf 'Imported a copy into %s/data/%s\n' "$root" "$account"
    exit 0
fi

user_args=()
if [[ ${1:-} == --couch-resume && $# == 1 ]]; then
    user_args=(-- --couch-resume)
elif (( $# != 0 )); then
    usage >&2
    exit 2
fi
if [[ ! -x $game_dir/SlayTheSpire2 ]]; then
    printf 'STS2 executable not found in %s; set STS2_GAME_DIR.\n' "$game_dir" >&2
    exit 1
fi
if pgrep -x SlayTheSpire2 >/dev/null; then
    echo 'STS2 is already running. Close it normally before launching the playtest profile.' >&2
    exit 1
fi
mkdir -p -- "$root/data" "$root/config"
printf 'Launching STS2 with persistent offline profile: %s\n' "$root"
cd -- "$game_dir"
exec env XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" ./SlayTheSpire2 --rendering-driver opengl3 --force-steam off "${user_args[@]}"
