# 7-Zip for .7z mods

HZMM opens `.7z` mods with 7-Zip's console tool for Linux, `7zzs`, kept
here instead of coming from the `7zip-bin` package: that package's last
release (5.2.0, 2022) carries p7zip 16.02, a port of 7-Zip from 2016 that
7-Zip's own readme calls outdated. 7-Zip has fixed security bugs since,
among them CVE-2025-11001, CVE-2025-11002 and CVE-2025-55188 (symbolic
links, 25.00 and 25.01), CVE-2026-14266 (XZ, 26.02), and ones it has not
named (26.01 to 26.06; its `History.txt`). HZMM hands 7-Zip only files that
start with the 7z signature, so not every one of them is reachable through
it, but for the unnamed ones nobody can say which are.

| | |
|---|---|
| Version | 7-Zip 26.06 (2026-11-06), Linux x64 |
| From | `7z2606-linux-x64.tar.xz`, linked from https://www.7-zip.org/download.html (the 7-Zip author's release at https://github.com/ip7z/7zip/releases/tag/26.06) |
| `7z2606-linux-x64.tar.xz` SHA-256 | `2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e` (the same as the digest GitHub lists for that file) |
| `7zzs` SHA-256 | `0b58a64e71ebdf53751cd954cad1cc552c6a11ef51336bee6acafbdc54c28c1f` (`7zzs` in that archive) |
| License | `License.txt`, from the same archive: GNU LGPL (some of it with the unRAR license restriction), with parts under the BSD 3-clause and 2-clause licenses. It ships beside `7zzs`, as it requires. |

`7zzs` is the archive's `7zz` built with static library linking: it needs
no `.so` file from the player's system, so it runs wherever HZMM does. Git
keeps it executable (mode 100755), and the packaged app carries it as it
is: the AppImage is read-only, so HZMM could not fix the mode on a
player's machine.

`electron-builder.yml` copies this folder next to `app.asar` in the
packaged app (`extraResources`); `src/main/services/seven-zip.ts` finds it
there, or here when HZMM runs from the source.
`tests/services/seven-zip.test.js` checks that the file here is this
version, by its SHA-256, and on Linux that it runs.

## Updating

1. On https://www.7-zip.org/download.html, take the link to
   `7zXXXX-linux-x64.tar.xz` of the new version and download it into an
   empty folder.
2. Check its SHA-256 against the digest on that version's page at
   https://github.com/ip7z/7zip/releases.
3. On Linux or in WSL, extract `7zzs` and `License.txt` over the two files
   here (`tar -xJf 7zXXXX-linux-x64.tar.xz 7zzs License.txt`); `./7zzs`
   run without arguments prints the version.
4. `git ls-files -s resources/7zip/7zzs` must still show mode `100755`
   (from Windows: `git update-index --chmod=+x resources/7zip/7zzs`).
5. Put the new version and hashes in this file, and the new `7zzs` hash and
   version in `tests/services/seven-zip.test.js`; run `npm run check` on
   Linux.
