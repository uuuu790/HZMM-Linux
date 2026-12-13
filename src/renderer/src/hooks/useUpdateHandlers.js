import { useState, useCallback, useEffect, useRef } from 'react';
import { friendlyUpdateErrorText } from '../utils/error-toast';
import { reportToastOptions } from '../utils/report-bridge';

export function useUpdateHandlers() {
  const [appVersion, setAppVersion] = useState('');
  const [updateState, setUpdateState] = useState('idle');
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateProgress, setUpdateProgress] = useState(0);
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateError, setUpdateError] = useState(null);

  const handleCheckUpdate = useCallback(async () => {
    if (!window.api) return;
    setUpdateState('checking');
    try {
      const result = await window.api.appUpdate.check();
      if (result.hasUpdate) { setUpdateInfo(result); setUpdateState('available'); }
      else { setUpdateState('latest'); }
    } catch { setUpdateState('idle'); }
  }, []);

  const handleDownloadUpdate = useCallback(async () => {
    if (!window.api) return;
    setUpdateState('downloading');
    setUpdateProgress(0);
    const unsub = window.api.appUpdate.onProgress((p) => setUpdateProgress(p));
    try {
      await window.api.appUpdate.download(updateInfo?.downloadUrl, updateInfo?.expectedHash);
      setUpdateState('ready');
    } catch {
      setUpdateState('available');
    } finally {
      unsub();
    }
  }, [updateInfo]);

  const handleInstallUpdate = useCallback(async () => {
    if (!window.api) return;
    setUpdateError(null);
    setIsUpdating(true);
    // On success the main process quits the app. If spawning the updater fails
    // (e.g. AV blocks cmd.exe) it won't quit — listen so the UI doesn't hang on
    // "installing" forever and the user can retry.
    const unsub = window.api.appUpdate.onInstallFailed((message) => {
      setIsUpdating(false);
      setUpdateState('ready');
      setUpdateError(message || 'Update install failed');
      unsub();
    });
    try {
      const result = await window.api.appUpdate.install();
      // Linux manual mode (deb/dev): install opens the releases page and
      // resolves { manual: true } — unblock the UI so the user can keep using
      // the app while they download manually. AppImage mode resolves
      // { manual: false } and the app is about to relaunch itself: keep the
      // "updating" state until the window goes away.
      if (result?.manual) {
        setIsUpdating(false);
        unsub();
      }
    } catch (err) {
      setIsUpdating(false);
      setUpdateState('ready');
      setUpdateError(err?.message || 'Update install failed');
      unsub();
    }
  }, []);

  const initVersion = useCallback(async () => {
    try { const ver = await window.api.appUpdate.getVersion(); setAppVersion(ver); } catch { /* ignore */ }
  }, []);

  return {
    appVersion, updateState, updateInfo, updateProgress, isUpdating, updateError,
    handleCheckUpdate, handleDownloadUpdate, handleInstallUpdate,
    initVersion,
  };
}

// When updater.bat couldn't replace the exe it starts this (old) version again,
// and the main process keeps why. Once the interface is up (`ready`: splash
// gone, language loaded) ask for it once and say so in an error toast that
// stays until the player closes it; its report carries the raw message.
export function useUpdateFailureNotice({ ready, addToast, t }) {
  const askedRef = useRef(false);
  useEffect(() => {
    if (!ready || askedRef.current || !window.api?.appUpdate?.takeInstallFailure) return;
    askedRef.current = true;
    window.api.appUpdate.takeInstallFailure().then((raw) => {
      if (!raw) return;
      const prefix = t.appUpdateFailed || 'HZMM update failed';
      addToast(`${prefix}: ${friendlyUpdateErrorText(t, raw)}`, 'error', { ...reportToastOptions(t, `${prefix}: ${raw}`), duration: 0 });
    }).catch(() => { /* nothing to show without the main process' answer */ });
  }, [ready, addToast, t]);
}
