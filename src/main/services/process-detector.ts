import { execFile } from 'child_process'

// execFile, NOT exec: exec wraps the command in `/bin/sh -c pgrep -af <exe>`,
// and on shells that fork rather than exec (dash — Debian/Ubuntu's /bin/sh)
// pgrep -f then matches the wrapper shell's own command line, which contains
// the exe name. That made isGameRunning() return true 100% of the time on
// .deb-target systems. execFile spawns pgrep directly, so no process in the
// chain carries the pattern.

// 只偵測 shipping 進程作為「遊戲是否運行中」的依據。根目錄 HumanitZ.exe 是
// ~190KB 的 launcher/bootstrap，生命週期綁在 shipping 上、在異常結束時可能殘留；
// 真正代表遊戲在玩的是 Binaries/Win64 的 shipping 進程，退出遊戲時必定結束。
// 在 Proton 下這顆 .exe 由 wine64-preloader 載入，仍以這個名字出現在命令列。
export const GAME_PROCESS_NAMES: readonly string[] = [
  'HumanitZ-Win64-Shipping.exe'
]

const VALID_EXE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/

// `pgrep -af <pattern>` returns rows like:
//   12345 wine64-preloader HumanitZ-Win64-Shipping.exe -fullscreen
// One matching row anywhere in the output is enough.
//
// Exported for unit testing — the real isGameRunning shells out to pgrep
// which can't be exercised cheaply outside Linux.
export function parsePgrepOutput(stdout: unknown, expectedExeName: string | null | undefined): boolean {
  if (typeof stdout !== 'string' || !expectedExeName) return false
  const lines = stdout.trim().split(/\r?\n/)
  const needle = expectedExeName.toLowerCase()
  for (const line of lines) {
    const lower = line.toLowerCase()
    // Defense-in-depth against self-matching: a row whose command line
    // contains `pgrep` is the search process itself (or a shell wrapping it),
    // never the game — Wine/Proton command lines don't invoke pgrep. Without
    // this, running the search through a forking shell reports the game as
    // permanently running (see execFile note above).
    if (lower.includes('pgrep')) continue
    if (lower.includes(needle)) return true
  }
  return false
}

// -a includes the full command line so we match the .exe name that
// Wine carries even though the kernel process is wine64-preloader.
// -f matches against the full command line (default would be argv[0]).
// pgrep exits 1 when nothing matches — the caller reads that as "not running".
function runPgrep(exeName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'pgrep', ['-af', exeName],
      { encoding: 'utf-8', timeout: 3000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
  })
}

async function checkGameRunning(): Promise<boolean> {
  for (const exeName of GAME_PROCESS_NAMES) {
    // Skip exe names with invalid characters to prevent command injection —
    // pgrep takes a regex pattern, so unescaped metacharacters would also
    // change the match semantics, not just risk injection.
    if (!VALID_EXE_NAME_PATTERN.test(exeName)) {
      continue
    }

    try {
      if (parsePgrepOutput(await runPgrep(exeName), exeName)) return true
    } catch {
      // Exit code 1 = no matches (normal); other errors also treated as
      // "not running" so a missing pgrep doesn't surface as a UI error.
      continue
    }
  }

  return false
}

// One check at a time. The running poller, game:is-running and an nxm link can
// ask together (at startup the poller and the renderer's first query always
// do): whoever asks while a check runs gets that check's answer.
let inFlight: Promise<boolean> | null = null

function isGameRunning(): Promise<boolean> {
  if (!inFlight) {
    inFlight = checkGameRunning().finally(() => { inFlight = null })
  }
  return inFlight
}

export { isGameRunning }
