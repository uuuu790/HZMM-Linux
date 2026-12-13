import { useState, useCallback, useRef } from 'react';

const CLOSED = { isOpen: false, title: '', description: '', onConfirm: null, variant: 'danger' };
// Pause between one dialog closing and a queued one opening, so the next
// question reads as a new dialog, not the same one changing its words.
const QUEUE_GAP_MS = 250;

export function useConfirmModal() {
  const [confirmModal, setConfirmModal] = useState(CLOSED);
  // The open dialog's onDismiss, called when it closes without being confirmed
  // (cancel, Escape, backdrop, or replaced by another confirm).
  const dismissRef = useRef(null);
  // Whether a dialog is on screen, and the questions waiting their turn.
  const openRef = useRef(false);
  const queueRef = useRef([]);

  const showConfirm = useCallback((title, description, onConfirm, variant = 'danger', onDismiss = null) => {
    dismissRef.current?.();
    let settled = false;
    dismissRef.current = onDismiss
      ? () => { if (!settled) { settled = true; onDismiss(); } }
      : null;
    const confirm = () => { settled = true; onConfirm?.(); };
    openRef.current = true;
    setConfirmModal({ isOpen: true, title, description, onConfirm: confirm, variant });
  }, []);

  // For a question that doesn't come from the player's own click (a Nexus
  // link): it never replaces the dialog on screen — the player would answer it
  // believing they answer that one — but waits until that dialog closes.
  const queueConfirm = useCallback((title, description, onConfirm, variant = 'danger', onDismiss = null) => {
    if (openRef.current || queueRef.current.length > 0) {
      queueRef.current.push([title, description, onConfirm, variant, onDismiss]);
      return;
    }
    showConfirm(title, description, onConfirm, variant, onDismiss);
  }, [showConfirm]);

  const closeConfirm = useCallback(() => {
    // ConfirmModal calls onConfirm() then this, so after a confirm `settled`
    // is already set and the dismiss is a no-op.
    const dismiss = dismissRef.current;
    dismissRef.current = null;
    dismiss?.();
    openRef.current = false;
    setConfirmModal(CLOSED);
    if (queueRef.current.length > 0) {
      setTimeout(() => {
        // Another dialog opened meanwhile: its close shows the next one.
        if (openRef.current) return;
        const next = queueRef.current.shift();
        if (next) showConfirm(...next);
      }, QUEUE_GAP_MS);
    }
  }, [showConfirm]);

  return { confirmModal, showConfirm, queueConfirm, closeConfirm };
}
