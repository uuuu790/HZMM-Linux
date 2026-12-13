// Lets an error toast take the player to the UE4SS Engine card on the Home
// page, the way report-bridge opens the report dialog: App registers the
// opener once, and the error site passes ue4ssCardToastOptions(t) as the
// toast's options.
import { TOAST_LONG_DURATION_MS } from '../hooks/useToast';

let opener = null;

export function setUe4ssCardOpener(fn) {
  opener = typeof fn === 'function' ? fn : null;
}

/** Shows the Home page with the UE4SS Engine card pointed out. */
export function openUe4ssCard() {
  if (opener) opener();
}

/** Toast options for "this mod needs UE4SS": stays up longer, with a button that goes to the card. */
export function ue4ssCardToastOptions(t) {
  return {
    duration: TOAST_LONG_DURATION_MS,
    action: { label: t.installUe4ss || 'Install UE4SS', onClick: openUe4ssCard },
  };
}
