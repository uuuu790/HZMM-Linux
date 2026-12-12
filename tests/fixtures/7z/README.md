# .7z files with symbolic links

Used by `tests/services/archive.test.js` ("links in a .7z never reach the
destination"). In each test the archive is extracted to `<case>/dest`, and
`<case>/victim` is the folder the escaping links point at.

| File | Entries | Made on |
|---|---|---|
| `symlink-escape-pak.7z` | `Good_P.pak`, `link -> ../../victim`, `link/evil.txt` | Linux |
| `symlink-escape-mod.7z` | `EvilMod/Scripts/main.lua`, `EvilMod/link -> ../../../victim`, `EvilMod/link/evil.txt` | Linux |
| `symlink-inside-linux.7z` | `LinkMod/Scripts/main.lua`, `LinkMod/Scripts/alias.lua -> main.lua` | Linux |
| `symlink-inside-windows.7z` | the same as a Windows symbolic link | Windows |

They are the same files as Windows HZMM's `tests/fixtures/7z/`.

The Linux ones: `make-linux-fixtures.sh <7zz> <out dir>`, with `7zz` from
7-Zip 26.06 for Linux (`7z2606-linux-x64.tar.xz`, which also holds the
`7zzs` in `resources/7zip/`), on Linux or in WSL. The Windows one: on
Windows, with Developer Mode on (or elevated), in an empty folder,

```
mkdir LinkMod\Scripts
echo print("hi")> LinkMod\Scripts\main.lua
mklink LinkMod\Scripts\alias.lua main.lua
7za.exe a -snl symlink-inside-windows.7z LinkMod
```

(the last line with the path to 7-Zip 26.06's `7za.exe`, such as the one
Windows HZMM ships in `resources\7zip\`; `-snl` stores the link as a
link).
