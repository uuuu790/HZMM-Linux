import { reportToastOptions } from './report-bridge';
import { ue4ssCardToastOptions } from './ue4ss-card-bridge';

// HZMM's own update (main/ipc/app-update.ts):
// - UPDATE_EXE_NOT_WRITABLE: the program file can't be made writable, so the
//   update never started.
// - UPDATE_COPY_FAILED: updater.bat couldn't replace the program file and
//   started the version the player had again.
const UPDATE_ERRORS = [
  {
    test: /\bUPDATE_EXE_NOT_WRITABLE\b/,
    key: 'errorUpdateNotWritable',
    fallback: 'HZMM can\'t overwrite its own program file, so the new version wasn\'t installed. Download the new version yourself and use that file instead.',
  },
  {
    test: /\bUPDATE_COPY_FAILED\b/,
    key: 'errorUpdateCopyFailed',
    fallback: 'The new version wasn\'t installed, so this is still the version you had. Try the update again; if it fails again, download the new version yourself.',
  },
];

// Errors a player can act on, from their raw text to a plain sentence. The
// first match wins, so the update codes come first: their raw text may also
// carry an EBUSY that isn't about a mod file.
// - Node's "EBUSY: resource busy or locked" is a Windows sharing violation:
//   the game (it keeps every pak it mounted open while it runs) or another
//   program has the file open.
// - ARCHIVE_ONLY_UE4SS: the archive holds UE4SS itself and no mod of its own.
// - "UE4SS Mods folder not found": the mod needs UE4SS, which isn't installed.
// - INSTALL_INCOMPLETE: the archive's layout was misread; the old version is back.
const PLAIN_ERRORS = [
  ...UPDATE_ERRORS,
  {
    test: /\bEBUSY\b|resource busy or locked/i,
    key: 'errorFileInUse',
    fallback: 'The game or another program is using this mod file. Close the game, then try again.',
  },
  {
    test: /\bARCHIVE_ONLY_UE4SS\b/,
    key: 'errorArchiveOnlyUe4ss',
    fallback: 'This file holds UE4SS itself, not a mod. Install or update UE4SS from the UE4SS Engine card on the Home page.',
  },
  {
    // Nothing to report here: the player's next step is the UE4SS Engine card,
    // so the toast's button goes there.
    test: /UE4SS Mods folder not found/i,
    key: 'errorUe4ssRequired',
    fallback: 'This mod needs UE4SS. Install it from the UE4SS Engine card on the Home page first.',
    goToUe4ssCard: true,
  },
  {
    // UE4SS repaired, the player's registry entries kept beside it for the next try.
    test: /\bUE4SS_REGISTRY_KEPT_ASIDE\b/,
    key: 'errorUe4ssRegistryKept',
    fallback: 'UE4SS is in place, but your mods.txt / mods.json entries could not be written back. They are saved beside it as .hzmm-before; click Repair again to bring them back.',
  },
  {
    // A replacement that didn't land where the game loads it: the install was rolled back.
    test: /\bINSTALL_INCOMPLETE\b/,
    key: 'errorInstallIncomplete',
    fallback: 'HZMM couldn\'t tell where this archive\'s files go, so your previous version was put back. Install it by hand as its mod page describes.',
  },
  {
    // The folder set as the game's is not a HumanitZ install (the game was
    // moved or removed, or an earlier version accepted a wrong folder):
    // nothing is installed into it. Same sentence as choosing such a folder.
    test: /\bGAME_FOLDER_INVALID\b/,
    key: 'pathInvalid',
    fallback: 'Selected folder is not a valid HumanitZ game directory',
  },
];

const rawText = (err) => (typeof err === 'string' ? err : (err?.message || String(err ?? '')));

function plainText(list, t, err) {
  const text = rawText(err);
  const plain = list.find(p => p.test.test(text));
  return plain ? (t[plain.key] || plain.fallback) : text;
}

/** The error the way a player should read it. */
export function friendlyErrorText(t, err) {
  return plainText(PLAIN_ERRORS, t, err);
}

/** The same for HZMM's own update, which only rewords its two update codes:
 *  any other error (an EBUSY while hashing the download, say) is not about a
 *  mod file, so it stays as it is. */
export function friendlyUpdateErrorText(t, err) {
  return plainText(UPDATE_ERRORS, t, err);
}

/** A failed install / update toast with "Report this problem": the toast shows
 *  the readable error, the report keeps the raw one. An error whose fix is
 *  installing UE4SS gets "Install UE4SS" in its place. */
export function showErrorToast(addToast, t, prefix, err) {
  const raw = rawText(err);
  const plain = PLAIN_ERRORS.find(p => p.test.test(raw));
  const options = plain?.goToUe4ssCard ? ue4ssCardToastOptions(t) : reportToastOptions(t, `${prefix}: ${raw}`);
  addToast(`${prefix}: ${friendlyErrorText(t, raw)}`, 'error', options);
}
