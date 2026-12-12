#!/bin/bash
# Usage: make-linux.sh <7zz> <out dir>
set -e
Z="$1"; OUT="$2"
W=$(mktemp -d /tmp/hzmm-fx.XXXXXX)
mkdir -p "$W/p1" "$W/p2/link" "$W/m1/EvilMod/Scripts" "$W/m2/EvilMod/link" "$W/i1/LinkMod/Scripts"

# pak-only: Good_P.pak, link -> ../../victim, link/evil.txt
(cd "$W/p1" && echo GOOD-PAK > Good_P.pak && ln -s ../../victim link && "$Z" a -snl "$W/symlink-escape-pak.7z" Good_P.pak link >/dev/null)
(cd "$W/p2" && echo EVIL > link/evil.txt && "$Z" a "$W/symlink-escape-pak.7z" link/evil.txt >/dev/null)

# UE4SS mod: EvilMod/Scripts/main.lua, EvilMod/link -> ../../../victim, EvilMod/link/evil.txt
(cd "$W/m1" && echo 'print("evil")' > EvilMod/Scripts/main.lua && ln -s ../../../victim EvilMod/link && "$Z" a -snl "$W/symlink-escape-mod.7z" EvilMod >/dev/null)
(cd "$W/m2" && echo EVIL > EvilMod/link/evil.txt && "$Z" a "$W/symlink-escape-mod.7z" EvilMod/link/evil.txt >/dev/null)

# UE4SS mod with a link that stays inside: LinkMod/Scripts/alias.lua -> main.lua
(cd "$W/i1" && echo 'print("hi")' > LinkMod/Scripts/main.lua && ln -s main.lua LinkMod/Scripts/alias.lua && "$Z" a -snl "$W/symlink-inside-linux.7z" LinkMod >/dev/null)

mkdir -p "$OUT"
cp "$W"/*.7z "$OUT/"
for f in "$W"/*.7z; do echo "== $(basename "$f")"; "$Z" l -slt "$f" | grep -E '^(Path|Attributes) =' | sed 1d; done
rm -r -- "$W"
