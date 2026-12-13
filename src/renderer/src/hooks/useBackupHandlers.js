import { useState, useCallback } from 'react';
import { reportToastOptions } from '../utils/report-bridge';

// "Error invoking remote method 'x': Error: <message>" — keep the message.
const reasonOf = (err) => String(typeof err === 'string' ? err : (err?.message ?? '')).replace(/^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/, '');

/** A failed backup or restore: what failed and why, with "Report this problem". */
function failureToast(addToast, t, what, err) {
  const reason = reasonOf(err);
  const text = what && reason ? `${what}: ${reason}` : (what || reason);
  addToast(text, 'error', reportToastOptions(t, text));
}

export function useBackupHandlers({ addToast, showConfirm, t }) {
  const [backups, setBackups] = useState([]);
  const [backupLoading, setBackupLoading] = useState(false);
  const [worldSelectOpen, setWorldSelectOpen] = useState(false);
  const [worldSelectLoading, setWorldSelectLoading] = useState(false);
  const [availableWorlds, setAvailableWorlds] = useState([]);

  const handleBackup = useCallback(async () => {
    if (!window.api?.saves) return;
    setWorldSelectLoading(true);
    setWorldSelectOpen(true);
    try {
      const worlds = await window.api.saves.listWorlds();
      setAvailableWorlds(worlds);
    } catch (err) {
      console.error('List worlds failed:', err);
      setAvailableWorlds([]);
    } finally {
      setWorldSelectLoading(false);
    }
  }, []);

  const handleConfirmBackup = useCallback(async (worldNames) => {
    setWorldSelectOpen(false);
    if (!window.api?.saves || !worldNames.length) return;
    setBackupLoading(true);
    try {
      await window.api.saves.backup(worldNames);
      addToast(t.toastBackupSuccess, 'success');
      const list = await window.api.saves.listBackups();
      setBackups(Array.isArray(list) ? list : []);
    } catch (err) {
      console.error('Backup failed:', err);
      failureToast(addToast, t, t.toastBackupFailed || 'Backup failed', err);
    } finally {
      setBackupLoading(false);
    }
  }, [t, addToast]);

  const handleListBackups = useCallback(async () => {
    if (!window.api?.saves) return;
    const list = await window.api.saves.listBackups();
    setBackups(Array.isArray(list) ? list : []);
  }, []);

  const handleRestoreBackup = useCallback((backupPath) => {
    showConfirm(t.confirmRestoreTitle, t.confirmRestoreDesc, async () => {
      try {
        await window.api.saves.restoreBackup(backupPath);
        addToast(t.toastRestoreSuccess, 'success');
      } catch (err) {
        console.error('Restore failed:', err);
        // The handler's own sentences say what happened to the saves.
        failureToast(addToast, t, reasonOf(err) ? '' : 'Restore failed', err);
      }
      // Either way the list has changed: a restore backs the current saves up
      // first, and a restore that then fails names that backup.
      try {
        const list = await window.api.saves.listBackups();
        setBackups(Array.isArray(list) ? list : []);
      } catch { /* the list stays as it was */ }
    });
  }, [t, showConfirm, addToast]);

  const handleDeleteBackup = useCallback((backupPath) => {
    showConfirm(t.confirmDeleteBackupTitle || t.confirmTitle, t.confirmDeleteBackupDesc || t.confirmUninstallDesc, async () => {
      try {
        await window.api.saves.deleteBackup(backupPath);
        const list = await window.api.saves.listBackups();
        setBackups(Array.isArray(list) ? list : []);
        addToast(t.toastBackupDeleted || t.toastUninstalled, 'success');
      } catch (err) {
        console.error('Delete backup failed:', err);
      }
    });
  }, [t, showConfirm, addToast]);

  const initBackups = useCallback(async () => {
    if (window.api?.saves?.listBackups) {
      const list = await window.api.saves.listBackups();
      setBackups(Array.isArray(list) ? list : []);
    }
  }, []);

  return {
    backups, backupLoading,
    worldSelectOpen, setWorldSelectOpen,
    worldSelectLoading, availableWorlds,
    handleBackup, handleConfirmBackup, handleListBackups,
    handleRestoreBackup, handleDeleteBackup,
    initBackups,
  };
}
