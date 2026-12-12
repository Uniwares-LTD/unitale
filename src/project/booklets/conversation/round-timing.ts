import { useCallback, useMemo, useRef } from "react";
import { api } from "@/lib/client/api";
import { csrfSchema } from "@/lib/contracts/profile";
import type { BookletRoundReport } from "../responsiveness-contract";

type Pending = {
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
  const start = useCallback((action: Pending["action"], turns: number) => {
    // A resend of the same reply keeps the round's first press.
    pending.current ??= {
      roundId: crypto.randomUUID(),
      action,
      started: performance.now(),
      turns,
    };
  }, []);
  const cancel = useCallback(() => {
    pending.current = null;
  }, []);
  /** Call after the page rendered a change; reports once a round has ended. */
  const observe = useCallback(
    (state: {
      turns: number;
      ready: boolean;
      completed: boolean;
      stopped: boolean;
    }) => {
      const round = pending.current;
      if (!round) return;
      const outcome = state.completed
        ? "finish"
        : state.turns > round.turns && state.ready
          ? "turn"
          : state.stopped
            ? "stopped"
            : null;
      if (!outcome) return;
      pending.current = null;
      // The next frame is when the change is painted.
      requestAnimationFrame(() => {
        const report: BookletRoundReport = {
          roundId: round.roundId,
          row: 2,
          action: round.action,
          outcome,
          durationMs: Math.min(
            3_600_000,
            Math.max(0, Math.round(performance.now() - round.started)),
          ),
        };
        void send(productionId, report);
      });
    },
    [productionId],
  );
  return useMemo(() => ({ start, cancel, observe }), [start, cancel, observe]);
}

async function send(productionId: string, report: BookletRoundReport) {
  try {
    const csrf = await api("/api/auth/csrf", csrfSchema);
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
