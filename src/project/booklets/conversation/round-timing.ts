import { useCallback, useMemo, useRef } from "react";
import { api } from "@/lib/client/api";
import { csrfSchema } from "@/lib/contracts/profile";
import type { BookletRoundReport } from "../responsiveness-contract";

type Pending = {
  // The question or command this round answers; a different one starts a new round.
  key: string;
  roundId: string;
  action: BookletRoundReport["action"];
  started: number;
  turns: number;
};

/**
 * Times conversation rounds in the background (#64): from the creator's Send to the
 * next turn, the finished book or a stop becoming visible. Changes nothing the creator
 * sees. `navigator.sendBeacon` cannot carry the CSRF header every mutation needs, so
 * the report goes as a `keepalive` fetch, which is delivered the same way and ignored
 * on failure.
 */
export function useRoundTiming(productionId: string) {
  const pending = useRef<Pending | null>(null);
  const start = useCallback(
    (action: Pending["action"], key: string, turns: number) => {
      // A resend of the same reply keeps the round's first press.
      if (pending.current?.key === key) return;
      try {
        pending.current = {
          key,
          roundId: crypto.randomUUID(),
          action,
          started: performance.now(),
          turns,
        };
      } catch {
        // `crypto.randomUUID` needs a secure context; without it nothing is timed.
        pending.current = null;
      }
    },
    [],
  );
  const cancel = useCallback(() => {
    pending.current = null;
  }, []);
  /** Call after the page rendered a change; reports once a round has ended. */
  const observe = useCallback(
    (state: Seen) => {
      const round = pending.current;
      if (!round) return;
      try {
        const outcome = outcomeOf(round, state);
        if (!outcome) return;
        pending.current = null;
        // Timed when the change is committed to the page, so a hidden tab that
        // defers painting does not lengthen the round.
        const ended = performance.now();
        void send(productionId, ended, {
          roundId: round.roundId,
          row: 2,
          action: round.action,
          outcome,
          durationMs: Math.min(
            3_600_000,
            Math.max(0, Math.round(ended - round.started)),
          ),
        });
      } catch {
        // Timing never affects the page.
        pending.current = null;
      }
    },
    [productionId],
  );
  return useMemo(() => ({ start, cancel, observe }), [start, cancel, observe]);
}

type Seen = {
  turns: number;
  completed: boolean;
  stopped: boolean;
};

/** What ended the round, or null while it is still open. */
function outcomeOf(round: Pending, state: Seen) {
  if (state.completed) return "finish" as const;
  // A new turn is answerable as soon as it shows (#64, S2).
  if (state.turns > round.turns) return "turn" as const;
  if (state.stopped) return "stopped" as const;
  return null;
}

async function send(
  productionId: string,
  ended: number,
  timing: Omit<BookletRoundReport, "reportDelayMs">,
) {
  try {
    const csrf = await api("/api/auth/csrf", csrfSchema);
    const delay = Math.round(performance.now() - ended);
    // A report held up longer than a minute would misplace the round; drop it.
    if (delay > 60_000) return;
    const report: BookletRoundReport = {
      ...timing,
      reportDelayMs: Math.max(0, delay),
    };
    await fetch(`/api/booklets/${encodeURIComponent(productionId)}/rounds`, {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf.token,
      },
      body: JSON.stringify(report),
    });
  } catch {
    // Timing is advisory; the page never retries or reports a failure.
  }
}
