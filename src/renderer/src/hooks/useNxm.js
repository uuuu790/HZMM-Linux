import { useState, useEffect, useCallback, useRef } from 'react';
import { showErrorToast } from '../utils/error-toast';
import { nexusKeyToastOptions } from '../utils/nexus-key-bridge';

// nxm:// handler wiring: the Settings toggle state plus toasts for installs
// that arrive from the browser ("Mod Manager Download" button). The install
// itself runs entirely in the main process — this hook only reflects it, and
// asks the player when a link arrives while the game runs. That question is
// queued (queueConfirm): it never takes over a dialog already on screen.
export function useNxm({ addToast, queueConfirm, t, refreshMods, recheckUpdates }) {
  const [nxmEnabled, setNxmEnabled] = useState(false);

  useEffect(() => {
    if (!window.api?.nxm) return;
    window.api.nxm.getStatus().then(s => setNxmEnabled(!!s?.enabled)).catch(() => {});
  }, []);

  // Questions by requestId — shown or waiting (all kept until answered), and
  // answered (the last 200): the main process sends one again when its link is
  // clicked again, and hands the unanswered ones to a renderer that (re)loaded
  // — neither may raise a second dialog for the same link, nor bring back one
  // the player just answered (a resend can still be on its way then).
  const openRef = useRef(new Set());
  const answeredRef = useRef(new Set());
  const askGameRunning = useCallback((q) => {
    if (!q?.requestId || openRef.current.has(q.requestId) || answeredRef.current.has(q.requestId)) return;
    openRef.current.add(q.requestId);
    const answer = (proceed) => {
      openRef.current.delete(q.requestId);
      answeredRef.current.add(q.requestId);
      if (answeredRef.current.size > 200) answeredRef.current.delete(answeredRef.current.values().next().value);
      window.api.nxm.answerGameRunning(q.requestId, proceed).catch(() => { /* main times out on its own */ });
    };
    // Names the download — mod and file — so the question can't pass for another one.
    const desc = (t.nxmGameRunningDesc || 'A Nexus Mods download (mod {modId}, file {fileId}) arrived while the game is running. Install it now?')
      .replace('{modId}', String(q.modId))
      .replace('{fileId}', String(q.fileId ?? '?'));
    queueConfirm(t.gameRunningWarning, desc, () => answer(true), 'warning', () => answer(false));
  }, [queueConfirm, t]);

  useEffect(() => {
    if (!window.api?.nxm) return;
    // Questions sent before this listener existed (the window reloaded).
    window.api.nxm.pendingGameRunning?.()
      .then(list => { for (const q of (Array.isArray(list) ? list : [])) askGameRunning(q); })
      .catch(() => { /* none to show */ });
  }, [askGameRunning]);

  useEffect(() => {
    if (!window.api?.nxm) return;
    const off = window.api.nxm.onEvent(async (ev) => {
      if (ev.type === 'started') {
        addToast(t.nxmInstallStarted || 'Installing from Nexus link…', 'info');
      } else if (ev.type === 'done') {
        // `updated` = the link hit an already-installed mod and went through
        // the update path (state snapshot/restore + version retention).
        addToast(
          ev.updated
            ? (t.updateModSuccess || 'Mod updated')
            : (t.nxmInstallDone || 'Mod installed from Nexus link'),
          'success'
        );
        try { await refreshMods(); } catch { /* list refresh is best-effort */ }
        // Re-check so the sidebar/update badges clear without an app restart.
        if (ev.updated) { try { await recheckUpdates?.(true); } catch { /* badge refresh is best-effort */ } }
      } else if (ev.type === 'failed') {
        const prefix = t.nxmInstallFailed || 'Nexus link install failed';
        if (ev.error === 'NEXUS_API_KEY_REQUIRED') {
          // Report 6WPP-HMEA (2026-12-04): nothing to report here, the next
          // step is the key in Settings, so the toast's button goes there.
          addToast(`${prefix}: ${t.nxmNeedApiKey || 'Set your Nexus API key in Settings first'}`, 'error', nexusKeyToastOptions(t));
        } else {
          showErrorToast(addToast, t, prefix, ev.error || '');
        }
      } else if (ev.type === 'wrong-game') {
        addToast(t.nxmWrongGame || 'That Nexus link is for a different game', 'warning');
      } else if (ev.type === 'confirm-game-running') {
        askGameRunning(ev);
      }
    });
    return off;
  }, [addToast, askGameRunning, t, refreshMods, recheckUpdates]);

  const handleSetNxmEnabled = useCallback(async (enabled) => {
    if (!window.api?.nxm) return;
    try {
      const s = await window.api.nxm.setEnabled(enabled);
      setNxmEnabled(!!s?.enabled);
      if (enabled && s?.error) {
        addToast(t.nxmRegisterFailed || 'Could not register the nxm:// handler', 'error');
      }
    } catch {
      addToast(t.nxmRegisterFailed || 'Could not register the nxm:// handler', 'error');
    }
  }, [addToast, t]);

  return { nxmEnabled, handleSetNxmEnabled };
}
