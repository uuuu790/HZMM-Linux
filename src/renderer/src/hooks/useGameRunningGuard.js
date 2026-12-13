import { useCallback, useLayoutEffect, useRef } from 'react';

// Nexus installs and updates (and profile applies) change mod files like the
// Library's own actions do, so they ask the same question while the game runs
// (it keeps its paks open: replacing one fails, a new one only applies after a
// restart). The guard is stable and reads the state when called: a memoized
// Nexus card, or a picker opened before the game started, still asks.
// guard(run): run(false) at once when the game isn't running; otherwise asks,
// and runs run(true) once the player confirms. Pass the queueing confirm
// (useConfirmModal's queueConfirm): a guard reached after a wait (a file
// lookup) must not take over a question on screen — replacing a Nexus link's
// question would answer it "no" for the player.
export function useGameRunningGuard({ isGameRunning, showConfirm, t }) {
  const stateRef = useRef({ isGameRunning, showConfirm, t });
  useLayoutEffect(() => {
    stateRef.current = { isGameRunning, showConfirm, t };
  }, [isGameRunning, showConfirm, t]);
  return useCallback((run) => {
    const { isGameRunning: running, showConfirm: ask, t: text } = stateRef.current;
    if (!running) return run(false);
    ask(text.gameRunningWarning, text.gameRunningWarningDesc, () => run(true), 'warning');
    return undefined;
  }, []);
}
