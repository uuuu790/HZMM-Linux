// Lets the "set your Nexus API key first" toast take the player to the key in
// Settings, the way ue4ss-card-bridge opens the UE4SS card: App registers the
// opener once, and the error site passes nexusKeyToastOptions(t) as the
// toast's options.
import { TOAST_LONG_DURATION_MS } from '../hooks/useToast';

let opener = null;

export function setNexusKeyOpener(fn) {
  opener = typeof fn === 'function' ? fn : null;
}

/** Shows Settings with the Nexus API key card pointed out. */
export function openNexusKey() {
  if (opener) opener();
}

/** Toast options for "set your Nexus API key first": stays up longer, with a button that goes to the key. */
export function nexusKeyToastOptions(t) {
  return {
    duration: TOAST_LONG_DURATION_MS,
    action: { label: t.nexusGoToSettings || 'Go to Settings', onClick: openNexusKey },
  };
}
