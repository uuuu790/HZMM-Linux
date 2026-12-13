import { useEffect, useRef } from 'react';
import { Trash2, AlertTriangle } from 'lucide-react';

const ConfirmModal = ({ isOpen, title, description, onConfirm, onCancel, t, confirmVariant = 'danger' }) => {
  // The dialog sits above every other modal, so Escape answers it alone: the
  // capture-phase listener runs before the bubbling ones other modals close on,
  // and stops the key there.
  useEffect(() => {
    if (!isOpen || typeof onCancel !== 'function') return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      e.stopPropagation();
      onCancel();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onCancel]);

  // Move keyboard focus to the primary action (confirm) when the modal opens,
  // so keyboard / screen-reader users land inside the dialog.
  const confirmRef = useRef(null);
  useEffect(() => {
    if (isOpen) confirmRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    // Above every other modal (z-90 / z-100): a question raised while one is
    // open — an install picked in it, a Nexus link arriving — must be seen,
    // since it takes the keyboard focus. Below toasts and the self-update
    // overlay (z-200).
    <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 [-webkit-app-region:no-drag]" onClick={onCancel}>
      <div className="absolute inset-0 bg-black/30 dark:bg-black/50 backdrop-blur-sm animate-zoom-in duration-300" />
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-modal-title"
        className="relative w-full max-w-sm bg-white/80 dark:bg-slate-900/80 backdrop-blur-2xl border border-white/60 dark:border-slate-700/50 rounded-[2rem] shadow-[0_25px_50px_-12px_rgba(0,0,0,0.1)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.4)] p-6 md:p-8 animate-modal-spring flex flex-col items-center text-center gap-4"
      >
        <div className={`p-4 rounded-full ${confirmVariant === 'danger' ? 'bg-rose-100 dark:bg-rose-900/30 text-rose-500' : 'bg-amber-100 dark:bg-amber-900/30 text-amber-500'}`}>
          {confirmVariant === 'danger' ? <Trash2 className="w-7 h-7" /> : <AlertTriangle className="w-7 h-7" />}
        </div>

        <h3 id="confirm-modal-title" className="text-lg font-black text-slate-800 dark:text-white tracking-tight">{title}</h3>
        {typeof description === 'string'
          ? <p className="text-sm text-slate-500 dark:text-slate-400 font-medium leading-relaxed whitespace-pre-line">{description}</p>
          : <div className="text-sm text-slate-500 dark:text-slate-400 font-medium leading-relaxed">{description}</div>
        }

        <div className="flex items-center gap-3 w-full mt-2">
          <button
            onClick={onCancel}
            className="flex-1 px-4 py-2.5 text-sm font-bold rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition-all duration-300 active:scale-95"
          >
            {t.confirmCancel}
          </button>
          <button
            ref={confirmRef}
            onClick={() => { onConfirm(); onCancel(); }}
            className={`flex-1 px-4 py-2.5 text-sm font-bold rounded-full text-white transition-all duration-300 active:scale-95 ${
              confirmVariant === 'danger'
                ? 'bg-rose-500 hover:bg-rose-600 shadow-[0_10px_15px_-3px_rgba(244,63,94,0.3)]'
                : 'bg-amber-500 hover:bg-amber-600 shadow-[0_10px_15px_-3px_rgba(245,158,11,0.3)]'
            }`}
          >
            {t.confirmYes}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ConfirmModal;
