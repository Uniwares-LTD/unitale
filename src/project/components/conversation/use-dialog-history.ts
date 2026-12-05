"use client";

import { useEffect, useId, useRef } from "react";

// #41 U2: Back closes an open Reader or Book details dialog instead of
// leaving the book. Opening a dialog adds one history entry for the same URL,
// marked with the dialog's id; Back to the entry before it closes the dialog,
// and closing it with its own controls steps back over that entry. The marker
// is added to Next.js's own history state, so the router keeps its tree.

type State = Record<string, unknown> | null;
const key = "unitaleDialog";

/** How to record an opening dialog. A marker left by a handoff is reused. */
export function dialogOpenEntry(state: State, id: string) {
  return {
    method: state?.[key] ? ("replace" as const) : ("push" as const),
    state: { ...state, [key]: id } as Record<string, unknown>,
  };
}

/** After a history move: Back (or Forward) away from the dialog's entry. */
export function dialogLeftEntry(state: State, id: string) {
  return state?.[key] !== id;
}

/** On a close from the dialog's own controls: step back over its entry,
 * unless another dialog takes the entry over (a handoff). */
export function dialogCloseStep(state: State, id: string, handoff: boolean) {
  return !handoff && state?.[key] === id ? ("back" as const) : null;
}

/**
 * Ties a controlled dialog to browser history. `onClose` closes it after Back.
 * Call `handOff()` just before closing the dialog to open another one in its
 * place, so the second dialog reuses the entry and Back closes it.
 */
export function useDialogHistory(open: boolean, onClose: () => void) {
  const id = useId();
  const closeRef = useRef(onClose);
  const handoff = useRef(false);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    const entry = dialogOpenEntry(window.history.state, id);
    if (entry.method === "push")
      window.history.pushState(entry.state, "", window.location.href);
    else window.history.replaceState(entry.state, "", window.location.href);
    let byHistory = false;
    const onPop = () => {
      if (!dialogLeftEntry(window.history.state, id)) return;
      byHistory = true;
      closeRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      const passed = handoff.current;
      handoff.current = false;
      if (
        !byHistory &&
        dialogCloseStep(window.history.state, id, passed) === "back"
      )
        window.history.back();
    };
  }, [open, id]);
  return {
    handOff() {
      handoff.current = true;
    },
  };
}
