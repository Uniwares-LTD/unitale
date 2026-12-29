"use client";

import { useFormatter, useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { api, ApiError } from "@/lib/client/api";
import { Notice } from "@/components/page-patterns";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useGuardedNavigation, useLeaveGuard } from "@/components/leave-guard";
import { ChoiceGroup } from "@/project/components/conversation/choice-group";
import {
  Composer,
  ConversationDock,
  useDockKeyboardOpen,
} from "@/project/components/conversation/composer";
import { ConversationReader } from "@/project/components/conversation/reader";
import {
  useProseReveal,
  wordGroups,
} from "@/project/components/conversation/prose-reveal";
import {
  AgentMessage,
  NewResponseButton,
  UserMessage,
  WaitRow,
  type StoryboardView,
} from "@/project/components/conversation/messages";
import {
  bookletChangesSchema,
  bookletConversationSchema,
  bookletFinishResultSchema,
  bookletReplyResultSchema,
  bookletRunReferenceSchema,
  autoContinuing,
  replyBoxShown,
  conversationPaused,
  type BookletConversation,
} from "../application-contract";
import {
  checkReply,
  heldChangeReply,
  encodeReply,
  type BookletReply,
  type BookletTurn,
  type ReplyProblem,
  answerProblem,
  turnQuestions,
} from "../turn-contract";
import {
  ReplyText,
  TurnParts,
  assetUrl,
  useBookArtworkLabels,
} from "./turn-parts";
import { TestBadge } from "../test-badge";
import { BookDetails } from "./book-details";
import { BookChangeDock } from "./change-dock";
import { CheckpointNote, LockedHint } from "./change-notes";
import { CreditBalance } from "./credit-balance";
import { QuestionChangeQuote, useQuestionChange } from "./question-change";
import { useRoundTiming } from "./round-timing";
import {
  afterLongPoll,
  afterRead,
  nextDelivery,
  readEnded,
  spacingLeft,
  wantRead,
  type Delivery,
  type Reading,
} from "./delivery";
import {
  continuable,
  useDoneText,
  useLongWait,
  usePauseHelp,
  usePauseText,
  useStepText,
} from "./page-messages";
import { bookStages, forwardStage, storyboardOf } from "../page-progress";
import Link from "next/link";
import { Check, Library } from "lucide-react";

type Turn = BookletConversation["turns"][number];
type Interaction = Extract<
  BookletTurn["parts"][number],
  { type: "question" | "styles" | "approval" | "change" }
>;
const interactionOf = (turn: BookletTurn) =>
  turn.parts.find(
    (p): p is Interaction =>
      p.type === "question" ||
      p.type === "styles" ||
      p.type === "approval" ||
      p.type === "change",
  )!;
// The agent's product name; a brand, not translated copy.
const agentName = "Unitale";
// Manager content inside a translated sentence keeps its own direction.
const isolate = (text: string) => "\u2068" + text + "\u2069";
type SendProblem = "changed" | "failed" | "unknown";
type PendingReply = { turn: Turn; reply: BookletReply };
type ReviewDraft = { revisionId: string; subject: string; text: string };
type ReviewDrafts = Record<string, ReviewDraft>;

export function BookConversation({
  initial,
}: {
  initial: BookletConversation;
}) {
  const t = useTranslations("ui");
  const [data, setData] = useState(initial);
  const [sending, setSending] = useState(false);
  const [continuing, setContinuing] = useState(false);
  // Finishing as is at the book-limit pause (owner decision 2026-12-22).
  const [finishOpen, setFinishOpen] = useState(false);
  const [finishing, setFinishing] = useState(false);
  // From a Continue press until the new Run's step line or a new question:
  // the page says at once that the book starts again (#64, question d). Holds
  // the number of turns at the press.
  const [restarting, setRestarting] = useState<number | null>(null);
  // While Continue is sent, and for a read begun before the press, the line holds.
  const posting = useRef(false);
  const pressedAt = useRef(0);
  // When the request behind the conversation shown was sent: an answer to an older
  // request never replaces it (#64 R2 item 6).
  const shownSentAt = useRef(0);
  const [awaiting, setAwaiting] = useState(false);
  const [offline, setOffline] = useState(false);
  const [reconnected, setReconnected] = useState(false);
  const lostConnection = useRef(false);
  const [unread, setUnread] = useState(false);
  const [completionReady, setCompletionReady] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsFocus, setDetailsFocus] = useState<"version" | null>(null);
  // The library's "Edit pages" and "Start a new version" links open Book
  // details once, then drop the hint so a reload or Back does not reopen it.
  useEffect(() => {
    const url = new URL(window.location.href);
    const hint = url.searchParams.get("details");
    if (!hint || !["changes", "pages", "version"].includes(hint)) return;
    url.searchParams.delete("details");
    window.history.replaceState(window.history.state, "", url);
    queueMicrotask(() => {
      setDetailsFocus(hint === "version" ? "version" : null);
      setDetailsOpen(true);
    });
  }, []);
  // The draft survives while the agent works and across turns until sent.
  const [draft, setDraft] = useState("");
  const [reviewDrafts, setReviewDrafts] = useState<ReviewDrafts>({});
  const pendingReply = useRef<PendingReply | null>(null);
  // The owner's message shows in the transcript as soon as Send is pressed (row 1).
  const [shown, setShown] = useState<{
    requestId: string;
    reply: BookletReply;
  } | null>(null);
  // The stamp of the conversation on screen; the long poll waits for a newer one.
  const stamp = useRef(initial.stamp);
  // Re-edit prototype: the confirmed change waits for the Manager's first new
  // question; the reader opens again once the new version is delivered.
  const heldChange = useRef<{ text: string; known: Set<string> } | null>(null);
  const [change, setChange] = useState<"started" | "running" | null>(null);
  const [reopenReader, setReopenReader] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [retryAvailable, setRetryAvailable] = useState(false);
  const pinned = useRef(true);
  const transcript = useRef({
    turns: initial.turns.length,
    completed: initial.completed,
  });
  const reading = useRef<{
    state: Reading;
    promise: Promise<BookletConversation | null> | null;
  }>({ state: { inFlight: false, repeat: false }, promise: null });
  const timing = useRoundTiming(initial.productionId);
  useLeaveGuard({
    dirty: !!draft.trim() || Object.keys(reviewDrafts).length > 0,
  });
  const guarded = useGuardedNavigation();

  const clearSubmittedDraft = useCallback((reply: BookletReply) => {
    if (reply.kind === "answer" && reply.text) {
      setDraft((current) => (current.trim() === reply.text ? "" : current));
    } else if (reply.kind === "answers") {
      // The last question's text is the draft still in the box.
      const text = reply.items.at(-1)?.reply.text;
      if (text) setDraft((current) => (current.trim() === text ? "" : current));
    } else if (reply.kind === "changes") {
      setReviewDrafts((current) => {
        const id = reply.target.revisionId;
        if (current[id]?.text.trim() !== reply.text) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  }, []);

  const refocusReply = useRef(false);
  const open = data.turns.findLast((turn) => turn.status === "open") ?? null;
  const last = data.turns.at(-1) ?? null;
  // A saved manifest stays readable while a paid/included revision is active.
  // A Run that only ran out of steps is continued by the server, with this page open or
  // not (owner decisions 2026-12-19 and 2026-12-20): the page keeps showing the work, not a
  // pause, while the server has neither started nor refused it. A refusal, or the fourth
  // Run in a row, shows the pause with its button; the page never presses Continue itself.
  const auto = autoContinuing(data);
  const working = data.working || awaiting || restarting !== null || auto;
  const confirming = data.activity === "confirming";
  // The Run finished; its charge is settling, or could not be made (#64).
  const chargeConfirming = data.charge === "confirming";
  const chargeFailed = data.charge === "failed";
  const expired = last?.status === "expired";
  // Nothing the person can do here moves the book on (expired or stopped).
  const paused =
    conversationPaused(data) &&
    !awaiting &&
    !sending &&
    restarting === null &&
    !auto;
  // A charge that could not be made replaces the result (S8).
  const reader = chargeFailed ? null : data.reader;
  const cover = Number(reader?.pages[0].cover ?? false);
  const revealTurn =
    data.turns.length > initial.turns.length &&
    last &&
    (last.status === "open" || last.status === "sent")
      ? last
      : null;
  const prose =
    revealTurn?.turn.parts.flatMap((part) =>
      part.type === "prose" ? [part.text] : [],
    ) ?? [];
  // Screen readers hear the new turn's text and then its question.
  const spoken = [
    ...prose,
    ...(revealTurn?.turn.parts.flatMap((part) =>
      part.type === "question" || part.type === "styles" ? [part.prompt] : [],
    ) ?? []),
  ].join(" ");
  const groupCount = prose.reduce(
    (sum, part) => sum + wordGroups(part).length,
    0,
  );
  const { count, revealing } = useProseReveal(
    revealTurn?.requestId ?? null,
    groupCount,
  );
  const waiting = working && !revealing && !confirming && !expired;
  const waitCopy = {
    queued: t("mab589cc2e969"),
    story: t("md4ae3e4a2dc0"),
    art: t("ma37eb951b34b"),
    layout: t("m8f9f10387377"),
    images: t("m901cd6b1061d"),
    review: t("mfda93f5a3baf"),
    retry: t("mcab3e11d26dc"),
    working: t("ma5f833424699"),
    confirming: t("m08d20ade842d"),
  };
  // The step's drafted line (S9), else the stage's text.
  const stepText = useStepText();
  const pauseText = usePauseText();
  const pauseHelp = usePauseHelp();
  // What to do about the pause, under its cause or the Manager's own sentence (#251).
  const pauseNext = data.pauseReason
    ? t("m241ec0ed82b1")
    : pauseHelp(data.pause ?? "general");
  const doneText = useDoneText();
  const waitText =
    restarting !== null
      ? t("m8b6aa6284222")
      : (stepText(data.step) ?? waitCopy[data.activity ?? "working"]);
  // After 20 s without a visible change the line says so (D19).
  const longWait = useLongWait(
    `${data.runId}|${waitText}|${data.turns.length}`,
    waiting,
  );
  const longWaitText = t("m5b45d9f952b8");
  // The book's real stages, in the order the Manager runs them. A review shows
  // inside its artifact's stage, and the indicator never moves back in a Run (S7).
  const shownStage = useRef<{ runId: string | null; stage: number } | null>(
    null,
  );
  const activityStage =
    data.activity === "story" ||
    data.activity === "art" ||
    data.activity === "layout" ||
    data.activity === "images"
      ? data.activity
      : null;
  const stageNow = bookStages.indexOf(
    (data.step?.stage ?? activityStage) as (typeof bookStages)[number],
  );
  const stageShown = forwardStage(shownStage.current, data.runId, stageNow);
  useEffect(() => {
    shownStage.current = { runId: data.runId, stage: stageShown };
  }, [data.runId, stageShown]);
  const bookSteps =
    stageShown < 0
      ? undefined
      : {
          label: t("m585ee1d48321"),
          labels: [
            t("me9e509dcd358"),
            t("m75df3579c730"),
            t("ma511909161e1"),
            t("m1e6245009d67"),
          ],
          current: stageShown,
        };

  // The pictures of the stage being made, one tile each (#64, K6); none for text stages.
  const board = storyboardOf(data.pictures, data.step, data.activity);
  const storyboard: StoryboardView | undefined = board
    ? {
        label: t("m3c1ce167335b"),
        summary:
          board.total === null
            ? t("mf1e1e74e37ca", { done: board.done })
            : t("mf34db939efba", { done: board.done, total: board.total }),
        tiles: board.tiles.map((tile, index) => ({
          state: tile.state,
          // An inherited picture is served under the production that owns it.
          src: tile.assetId
            ? assetUrl(tile.source ?? data.productionId, tile.assetId, 160)
            : null,
          zoomSrc: tile.assetId
            ? assetUrl(tile.source ?? data.productionId, tile.assetId, 1080)
            : null,
          label:
            tile.state === "done"
              ? t("m0b30ab3bbf74", { index: index + 1 })
              : tile.state === "current"
                ? board.total === null
                  ? t("m5e07e174f601", { index: index + 1 })
                  : t("m08d1c2b81dac", { index: index + 1, total: board.total })
                : t("m7b16dcac6272", { index: index + 1 }),
        })),
      }
    : undefined;

  // Takes a conversation read or a woken long poll's copy into the page. `began` is
  // when its request was sent; an answer to an older request than the one shown is
  // dropped (null), so the page never steps back.
  const accept = useCallback(
    (next: BookletConversation, began: number) => {
      if (began < shownSentAt.current) return null;
      shownSentAt.current = began;
      setOffline(false);
      stamp.current = next.stamp;
      setData(next);
      if (!posting.current && began > pressedAt.current)
        setRestarting((at) =>
          at !== null &&
          (next.step || next.turns.length !== at || !next.working)
            ? null
            : at,
        );
      // A reply is acknowledged; wait until the Manager's next turn opens.
      if (next.turns.some((turn) => turn.status === "open") || !next.working)
        setAwaiting(false);
      const pending = pendingReply.current;
      const observed = requestedTurn(next, pending);
      if (
        pending &&
        observed &&
        ["answered", "stale", "expired"].includes(observed.status)
      ) {
        if (
          observed.reply &&
          encodeReply(observed.reply) === encodeReply(pending.reply)
        )
          clearSubmittedDraft(observed.reply);
        pendingReply.current = null;
        setUnconfirmed(false);
        setRetryAvailable(false);
      }
      return next;
    },
    [clearSubmittedDraft],
  );

  // One read at a time; a newer stamp during it repeats the read (#64 R2 item 6).
  const refresh = useCallback(() => {
    const wanted = wantRead(reading.current.state);
    reading.current.state = wanted.state;
    if (!wanted.start) return reading.current.promise!;
    const run = (async () => {
      for (;;) {
        const began = performance.now();
        const next = await api(
          `/api/booklets/${encodeURIComponent(initial.productionId)}?section=conversation`,
          bookletConversationSchema,
        )
          .then(
            // A newer stamp arrived during this read: its result is stale, and the
            // repeat below reads again.
            (value) =>
              reading.current.state.repeat ? null : accept(value, began),
            () => {
              setOffline(true);
              return null;
            },
          )
          .catch((error) => {
            reading.current.state = { inFlight: false, repeat: false };
            throw error;
          });
        const ended = readEnded(reading.current.state);
        reading.current.state = ended.state;
        if (!ended.again) return next;
      }
    })();
    reading.current.promise = run;
    return run;
  }, [initial.productionId, accept]);

  // R06 at a question: the change's price and its Confirm live here, not in the reply
  // box. A start that waits past the step's end (BOOKLET_START_PENDING) closes the
  // question, and the reply box is keyed on the open question, so it is mounted afresh:
  // kept here, the card keeps its message and its Try again (#256, limit 5).
  const changing = useQuestionChange(
    data.productionId,
    open ? data.change : null,
    (reply) => {
      if (open) setShown({ requestId: open.requestId, reply });
      clearSubmittedDraft(reply);
      pinned.current = true;
      setAwaiting(true);
      void refresh();
    },
  );
  const changeAsked = changing.asked;
  const resetChange = changing.cancel;
  const { turns } = data;
  // A new question replaces an earlier one's change, and so does any other answer to its
  // own question, whenever the page learns of it. In a layout effect, so it runs before
  // the reply box prices the new question's own proposal and never clears that.
  useLayoutEffect(() => {
    if (!changeAsked) return;
    const { requestId, reply } = changeAsked;
    const given = turns.find((turn) => turn.requestId === requestId)?.reply;
    if (
      (open && open.requestId !== requestId) ||
      (given && encodeReply(given) !== encodeReply(reply))
    )
      resetChange();
  }, [open, turns, changeAsked, resetChange]);

  // A woken long poll carries the conversation. `sentAt` is when the poll was sent,
  // which is before the server read it. While a read is in flight, or after a read
  // sent later than the poll was shown, the poll's copy cannot be placed in order:
  // the page reads again instead.
  const deliver = useCallback(
    (next: BookletConversation, sentAt: number) => {
      if (reading.current.state.inFlight || !accept(next, sentAt))
        void refresh();
    },
    [accept, refresh],
  );

  // The change's text answers the first question of its revision Run, the
  // same authentic reply the person would send.
  useEffect(() => {
    const held = heldChange.current;
    if (!held || !open || sending) return;
    // Cleared only once a turn accepts the text, so it is never lost.
    const reply = heldChangeReply(held, open);
    if (!reply) return;
    heldChange.current = null;
    void sendReply(open, reply);
  });
  useEffect(() => {
    if (change === "started" && data.state === "in-progress")
      queueMicrotask(() => setChange("running"));
    else if (
      change === "running" &&
      data.state === "completed" &&
      !data.working &&
      !open
    ) {
      queueMicrotask(() => {
        setChange(null);
        setReopenReader(true);
      });
    }
  }, [change, data.state, data.working, open]);

  const listening =
    working ||
    confirming ||
    unconfirmed ||
    chargeConfirming ||
    data.turns.some((turn) => turn.status === "open" || turn.status === "sent");
  // Changes arrive through a long poll (#64): the page reads the conversation
  // as soon as its stamp changes. After a failure it polls every 2 s for a
  // minute, then tries the long poll again.
  useEffect(() => {
    if (!listening) return;
    const stop = new AbortController();
    let delivery: Delivery = { fallbackUntil: 0 };
    void (async () => {
      while (!stop.signal.aborted) {
        // A hidden tab waits; coming back catches up at once.
        if (document.hidden) {
          await visible(stop.signal);
          if (!stop.signal.aborted) await refresh();
          continue;
        }
        const step = nextDelivery(delivery, Date.now());
        if (step.kind === "poll") {
          await sleep(step.delayMs, stop.signal);
          if (!stop.signal.aborted && !document.hidden) await refresh();
          continue;
        }
        const startedAt = Date.now();
        const sentAt = performance.now();
        let outcome: "changed" | "unchanged" | "failed";
        let carried = false;
        try {
          const result = await api(
            `/api/booklets/${encodeURIComponent(initial.productionId)}?section=changes&after=${encodeURIComponent(stamp.current)}`,
            bookletChangesSchema,
            { signal: stop.signal, timeoutMs: 35000 },
          );
          outcome = result.stamp === null ? "unchanged" : "changed";
          // The woken poll returns the conversation: no second request.
          if (result.conversation) {
            deliver(result.conversation, sentAt);
            carried = true;
          }
        } catch {
          if (stop.signal.aborted) return;
          outcome = "failed";
        }
        const next = afterLongPoll(delivery, outcome, startedAt, Date.now());
        delivery = next.state;
        // A change whose read failed moves to the 2 s poll, not a retry each second.
        if (next.refresh && !carried)
          delivery = afterRead(delivery, !!(await refresh()), Date.now());
        // Only what is left of the spacing: the read's own time counts toward it.
        await sleep(
          next.refresh ? spacingLeft(startedAt, Date.now()) : next.delayMs,
          stop.signal,
        );
      }
    })();
    return () => stop.abort();
  }, [listening, refresh, deliver, initial.productionId]);

  // The sticky dock sits in flow at the page end, so the page bottom shows the
  // latest message fully above it.
  const toLatest = () =>
    window.scrollTo({ top: document.documentElement.scrollHeight });
  // Follow new messages only while the reader is at the end; otherwise offer
  // a New response control instead of moving them.
  useEffect(() => {
    // The browser reports a scroll before it reports growth, so measure "at the
    // end" against the height last seen; growth alone never unpins the reader.
    let height = document.documentElement.scrollHeight;
    const onScroll = () => {
      const bottom = window.innerHeight + window.scrollY >= height - 120;
      pinned.current = bottom;
      if (bottom) setUnread(false);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    // Content can still grow after a turn lands (the dock gains its choices or
    // Approve once the message finishes, a picture loads); keep following it.
    const growth = new ResizeObserver(() => {
      if (pinned.current) toLatest();
      height = document.documentElement.scrollHeight;
    });
    growth.observe(document.body);
    return () => {
      window.removeEventListener("scroll", onScroll);
      growth.disconnect();
    };
  }, []);
  // Opening a conversation shows its latest turn. On a link visit the router
  // scrolls to the top after this page mounts, so follow once more next frame.
  useLayoutEffect(() => {
    toLatest();
    const frame = requestAnimationFrame(() => {
      pinned.current = true;
      toLatest();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useLayoutEffect(() => {
    const completed = data.completed && !transcript.current.completed;
    const grew = data.turns.length > transcript.current.turns || completed;
    transcript.current = {
      turns: data.turns.length,
      completed: data.completed,
    };
    if (!grew && !working && !revealing) return;
    const showUnread = grew && !pinned.current;
    if (pinned.current) toLatest();
    // Decide unread state before permitting the completion popup to open.
    if (showUnread || completed)
      queueMicrotask(() => {
        if (showUnread) setUnread(true);
        if (completed) setCompletionReady(true);
      });
  }, [data.turns.length, working, count, data.completed, revealing]);
  // Background round timing (#64): reports once the round's result is on the page.
  useLayoutEffect(() => {
    timing.observe({
      turns: data.turns.length,
      completed: data.completed,
      stopped: paused,
    });
  }, [timing, data.turns.length, data.completed, paused]);

  // A reply sent while offline goes by itself once the connection returns;
  // its per-turn key makes a resend safe if the first one did arrive.
  const resendPending = useEffectEvent(() => {
    const pending = pendingReply.current;
    if (pending && !sending && requestedTurn(data, pending)?.status === "open")
      void sendReply(pending.turn, pending.reply);
  });
  useEffect(() => {
    if (offline) {
      lostConnection.current = true;
      return;
    }
    if (!lostConnection.current) return;
    lostConnection.current = false;
    setReconnected(true);
    resendPending();
    const timer = setTimeout(() => setReconnected(false), 4000);
    return () => clearTimeout(timer);
  }, [offline]);

  async function sendReply(turn: Turn, reply: BookletReply) {
    timing.start("reply", turn.requestId, data.turns.length);
    setShown({ requestId: turn.requestId, reply });
    setSending(true);
    try {
      const result = await api(
        `/api/booklets/${encodeURIComponent(data.productionId)}`,
        bookletReplyResultSchema,
        {
          method: "POST",
          timeoutMs: 30000,
          body: {
            action: "reply",
            key: keyFor(turn.requestId),
            requestId: turn.requestId,
            reply,
          },
        },
      );
      if (result.status === "submitting") {
        pendingReply.current = { turn, reply };
        setUnconfirmed(true);
        setRetryAvailable(false);
        await refresh();
        return "unknown" as const;
      }
      pendingReply.current = null;
      setUnconfirmed(false);
      setRetryAvailable(false);
      clearSubmittedDraft(reply);
      pinned.current = true;
      setAwaiting(true);
      await refresh();
      return null;
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "";
      if (code === "BOOKLET_CONFLICT" || code === "DECISION_UNAVAILABLE") {
        timing.cancel();
        setShown(null);
        await refresh();
        return "changed" as const;
      }
      if (
        error instanceof ApiError &&
        [
          "INVALID_INPUT",
          "BOOKLET_INVALID",
          "BOOKLET_REPLY_INVALID",
          "RATE_LIMITED",
        ].includes(code)
      ) {
        timing.cancel();
        setShown(null);
        return "failed" as const;
      }
      pendingReply.current = { turn, reply };
      setUnconfirmed(true);
      setRetryAvailable(false);
      await refresh();
      return "unknown" as const;
    } finally {
      setSending(false);
    }
  }
  // After expiry the typed text restarts the agent, which reads it as the
  // answer (one key per expired question, reused on retry).
  async function sendLate(turn: Turn, text: string) {
    timing.start("continue", `${turn.requestId}:late`, data.turns.length);
    setSending(true);
    try {
      await api(
        `/api/booklets/${encodeURIComponent(data.productionId)}`,
        bookletRunReferenceSchema,
        {
          method: "POST",
          timeoutMs: 30000,
          body: {
            action: "continue",
            key: keyFor(`${turn.requestId}:late`),
            lateReply: { requestId: turn.requestId, text },
          },
        },
      );
      setDraft("");
      pinned.current = true;
      setAwaiting(true);
      await refresh();
      return null;
    } catch (error) {
      timing.cancel();
      await refresh();
      return error instanceof ApiError && error.code === "BOOKLET_CONFLICT"
        ? ("changed" as const)
        : ("failed" as const);
    } finally {
      setSending(false);
    }
  }
  // Continue after a pause, with a new key per press as Book details does: a
  // Run that follows a Continue can keep its logical ID, so a key per Run could
  // replay the earlier Continue. The button is disabled while one is in flight.
  // Book details shows why a refused Continue cannot go on.
  async function continueBook() {
    // On a finished book Continue only retries the charge (#64, question a):
    // no step starts, so no round is timed and nothing starts again.
    const chargeOnly = data.state === "completed";
    if (!chargeOnly) {
      timing.start("continue", `${data.runId}:continue`, data.turns.length);
      setRestarting(data.turns.length);
    }
    setContinuing(true);
    posting.current = true;
    pressedAt.current = performance.now();
    try {
      await api(
        `/api/booklets/${encodeURIComponent(data.productionId)}`,
        bookletRunReferenceSchema,
        {
          method: "POST",
          timeoutMs: 60000,
          body: { action: "continue", key: crypto.randomUUID() },
        },
      );
      if (!chargeOnly) {
        pinned.current = true;
        setAwaiting(true);
      }
    } catch {
      if (!chargeOnly) timing.cancel();
      setRestarting(null);
      setDetailsFocus(null);
      setDetailsOpen(true);
    } finally {
      posting.current = false;
      await refresh();
      setContinuing(false);
    }
  }
  async function finishBook() {
    setFinishing(true);
    posting.current = true;
    try {
      await api(
        `/api/booklets/${encodeURIComponent(data.productionId)}`,
        bookletFinishResultSchema,
        {
          method: "POST",
          timeoutMs: 60000,
          body: { action: "finish", key: crypto.randomUUID() },
        },
      );
    } catch {
      setDetailsFocus(null);
      setDetailsOpen(true);
    } finally {
      posting.current = false;
      await refresh();
      setFinishing(false);
    }
  }
  async function checkPending() {
    const next = await refresh();
    setRetryAvailable(
      !!next && requestedTurn(next, pendingReply.current)?.status === "open",
    );
  }

  return (
    // The full app header (h-20) and the main padding (py-10, sm:py-12) sit
    // around the page; the page owns its h1.
    <div className="mx-auto flex min-h-[calc(100svh-10rem)] w-full max-w-3xl flex-col sm:min-h-[calc(100svh-11rem)]">
      <h1
        dir="auto"
        className="mb-2 font-heading text-section-title [overflow-wrap:anywhere]"
      >
        {data.title}
      </h1>
      {data.simulated && (
        <div className="mb-2">
          <TestBadge book />
        </div>
      )}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <Button
          asChild
          variant="ghost"
          className="min-h-11 text-muted-foreground"
        >
          <Link href="/books" onNavigate={guarded("/books")}>
            <Library aria-hidden="true" />
            {t("m1ad84286274b")}
          </Link>
        </Button>
        <BookDetails
          productionId={data.productionId}
          runId={data.runId}
          refreshKey={`${data.runId}:${data.activity}:${data.completed}:${data.turns.length}`}
          refreshConversation={() => void refresh()}
          open={detailsOpen}
          onOpenChange={(value) => {
            setDetailsOpen(value);
            if (!value) setDetailsFocus(null);
          }}
          focus={detailsFocus}
        />
      </div>

      <ol className="flex-1 space-y-8 pb-6" aria-label={t("mccca18175753")}>
        <li>
          <UserMessage author={t("m08b041935798")}>
            <span dir="auto">{data.idea}</span>
          </UserMessage>
        </li>
        {data.turns.map((turn) => (
          <li key={turn.requestId} className="space-y-6">
            <AgentMessage
              name={agentName}
              working={revealTurn?.requestId === turn.requestId && revealing}
            >
              <TurnParts
                productionId={data.productionId}
                canvas={data.canvas}
                turn={turn.turn}
                lang={data.language}
                simulatedParts={data.simulatedParts}
                revealCount={
                  revealTurn?.requestId === turn.requestId && revealing
                    ? count
                    : undefined
                }
              />
            </AgentMessage>
            {(() => {
              // The owner's own message shows at once, before the server has it.
              const reply =
                turn.reply ??
                (shown?.requestId === turn.requestId &&
                ["open", "sent", "confirming"].includes(turn.status)
                  ? shown.reply
                  : null);
              return (
                reply && (
                  <UserMessage author={t("m08b041935798")}>
                    <ReplyText turn={turn.turn} reply={reply} />
                  </UserMessage>
                )
              );
            })()}
          </li>
        ))}
        {data.state === "in-progress" && data.finished.length > 0 && (
          // What the book has finished so far, one line each, so the wait reads as progress.
          <li>
            <ul
              aria-label={t("maaec4af67fd1")}
              className="space-y-1 text-caption text-muted-foreground"
            >
              {data.finished.map((done) => (
                <li
                  key={`${done.line}:${done.label ?? done.index ?? ""}`}
                  className="flex items-center gap-2"
                >
                  <Check
                    aria-hidden="true"
                    className="size-4 shrink-0 text-primary"
                  />
                  <span>{doneText(done)}</span>
                </li>
              ))}
            </ul>
          </li>
        )}
        {waiting && (
          // The next reply's own slot: its glowing mascot becomes that reply's
          // header when the text starts streaming in below it. The announcer
          // below speaks its text, since a region added already filled is
          // often silent.
          <li>
            <AgentMessage name={agentName} working>
              <WaitRow steps={bookSteps} storyboard={storyboard}>
                {waitText}
                {longWait && (
                  <span className="mt-1 block text-caption font-normal text-muted-foreground">
                    {longWaitText}
                  </span>
                )}
              </WaitRow>
            </AgentMessage>
          </li>
        )}
        {reader && (
          <li>
            <ConversationReader
              title={data.title}
              heading={t("me75f834e009a")}
              openLabel={t("m920487473fe6")}
              downloadLabel={t("mc2f0e5ba6cce")}
              previousLabel={t("m1208ec01f223")}
              nextLabel={t("mca000000000f")}
              direction={reader.direction}
              hasCover={!!cover}
              autoOpen={
                (data.completed &&
                  !initial.completed &&
                  completionReady &&
                  !unread) ||
                reopenReader
              }
              onRequestChanges={(path) => {
                setDetailsFocus(path === "version" ? "version" : null);
                setDetailsOpen(true);
              }}
              changeLocks={data.locks}
              pageLabel={(index) =>
                reader.pages[index].cover
                  ? t("mfa8d84566676")
                  : t("md746a867988f", {
                      page: index + 1 - cover,
                      total: reader.pages.length - cover,
                    })
              }
              spreadLabel={(first, last) =>
                t("m7d46a0a44195", {
                  first: first + 1 - cover,
                  last: last + 1 - cover,
                  total: reader.pages.length - cover,
                })
              }
              downloadPageLabel={(index) =>
                t("m9d825c70b9fe", { page: index + 1 - cover })
              }
              narrowNote={t("m93344d2f5a77")}
              pages={reader.pages.map((page, index) => ({
                src: assetUrl(data.productionId, page.assetId),
                alt: page.cover
                  ? t("med9a8912b07a", { title: isolate(data.title) })
                  : t("m53329aa02b0b", { page: index + 1 - cover }),
                download: `${data.title} – ${
                  page.cover
                    ? t("mfa8d84566676")
                    : t("ma15000000001", { page: index + 1 - cover })
                }`,
                width: reader.width,
                height: reader.height,
                text: page.text,
                badge: page.simulated ? <TestBadge /> : undefined,
              }))}
            />
          </li>
        )}
      </ol>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {waiting
          ? longWait
            ? `${waitText} ${longWaitText}`
            : waitText
          : revealTurn && !revealing
            ? spoken
            : ""}
      </div>

      {(offline ||
        reconnected ||
        chargeFailed ||
        chargeConfirming ||
        confirming ||
        last?.status === "stale" ||
        paused) && (
        <div className="mb-4">
          {offline ? (
            <Notice
              tone="warning"
              title={unconfirmed ? t("m6e8f58c8b8f3") : t("m263fecfcce38")}
            />
          ) : reconnected && !paused ? (
            <Notice tone="success" title={t("m47bfa636e9a3")} />
          ) : chargeFailed ? (
            <Notice tone="error" title={t("m73a6872c7f5e")}>
              {(data.state === "in-progress" || data.state === "completed") && (
                // The message says to press Continue (S8); on a finished
                // book it retries the charge only.
                <Button
                  type="button"
                  className="me-2 mt-2 min-h-11"
                  disabled={continuing}
                  aria-busy={continuing}
                  onClick={() => void continueBook()}
                >
                  {t("m31fbef162594")}
                </Button>
              )}
              <Button
                asChild
                variant="outline"
                className="mt-2 min-h-11 text-foreground! no-underline!"
              >
                <Link href="/books" onNavigate={guarded("/books")}>
                  <Library aria-hidden="true" />
                  {t("m1ad84286274b")}
                </Link>
              </Button>
            </Notice>
          ) : chargeConfirming ? (
            <Notice tone="info" title={t("m04909618e7e3")} />
          ) : confirming ? (
            <Notice tone="warning" title={t("m08d20ade842d")}>
              {t("m8d854a95e855")}
            </Notice>
          ) : last?.status === "stale" ? (
            <Notice tone="warning" title={t("mad9d3e727b8e")}>
              <Button
                variant="outline"
                className="mt-2"
                onClick={() => void refresh()}
              >
                {t("mbdc090ec61e3")}
              </Button>
            </Notice>
          ) : (
            // Expired or stopped: say so plainly and offer the way out.
            <Notice
              tone={expired ? "warning" : "info"}
              title={
                expired
                  ? t("m28220663726d")
                  : data.state === "in-progress"
                    ? (data.pause ?? "general") === "general" &&
                      data.pauseReason
                      ? t("md86cb1d981e8")
                      : pauseText(data.pause ?? "general")
                    : t("md49bc7868bc1")
              }
            >
              {expired && (
                // The alert balances short text on phones, which breaks this
                // one sentence oddly; wrap it like the wider layouts do.
                <p className="text-pretty">{t("m1a313d9b59e5")}</p>
              )}
              {!expired && data.state === "in-progress" && data.pauseReason && (
                // The Manager's own words when it paused on purpose: model
                // text in the book's language, shown as data.
                <p className="text-pretty" dir="auto">
                  {data.pauseReason}
                </p>
              )}
              {!expired && data.state === "in-progress" && pauseNext && (
                <p className="text-pretty">{pauseNext}</p>
              )}
              {!expired &&
                data.state === "in-progress" &&
                continuable.includes(data.pause ?? "general") && (
                  // The message's one next action (S8).
                  <Button
                    type="button"
                    className="me-2 mt-2 min-h-11"
                    disabled={continuing}
                    aria-busy={continuing}
                    onClick={() => void continueBook()}
                  >
                    {t("m31fbef162594")}
                  </Button>
                )}
              {!expired &&
                data.state === "in-progress" &&
                data.pause === "book-limit" &&
                data.canFinish && (
                  // Finishing as is: the book ends with the pages it has (2026-12-22).
                  <AlertDialog open={finishOpen} onOpenChange={setFinishOpen}>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        className="me-2 mt-2 min-h-11"
                        disabled={finishing}
                        aria-busy={finishing}
                      >
                        {t("mb4d88599c785")}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          {t("mb4d88599c785")}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          {t("mbbbc4b92fbb2")}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>
                          {t("m19766ed6ccb2")}
                        </AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => {
                            setFinishOpen(false);
                            void finishBook();
                          }}
                        >
                          {t("m237bb4aba29e")}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              <Button
                asChild
                variant="outline"
                // The alert underlines and tints every link; keep a normal button.
                className="mt-2 min-h-11 text-foreground! no-underline!"
              >
                <Link href="/books" onNavigate={guarded("/books")}>
                  <Library aria-hidden="true" />
                  {t("m1ad84286274b")}
                </Link>
              </Button>
            </Notice>
          )}
        </div>
      )}
      {unconfirmed && !offline && (
        <div className="mb-3">
          <Notice tone="warning" title={t("m92ef50192b46")}>
            <Button
              type="button"
              variant="outline"
              className="mt-2"
              disabled={sending}
              onClick={() => {
                const pending = pendingReply.current;
                if (
                  !pending ||
                  !retryAvailable ||
                  requestedTurn(data, pending)?.status !== "open"
                )
                  return void checkPending();
                void sendReply(pending.turn, pending.reply);
              }}
            >
              {retryAvailable ? t("md8b8392e2c54") : t("m8fec81657ba8")}
            </Button>
          </Notice>
        </div>
      )}

      {/* Unitale dock layer (20); the dock stays above the transcript. */}
      <div className="sticky bottom-0 z-20 bg-background pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {unread && (
          <div className="mb-2 flex justify-center">
            <NewResponseButton
              label={t("m0d93a6d0a477")}
              onClick={() => {
                pinned.current = true;
                setUnread(false);
                toLatest();
              }}
            />
          </div>
        )}
        {/* A charge that could not be made replaces the result (S8): no change
            starts from it. */}
        {data.completed &&
          !open &&
          !working &&
          // A stopped change on a finished book is continued first (G23).
          !paused &&
          !confirming &&
          !chargeConfirming &&
          !chargeFailed && (
            <BookChangeDock
              productionId={data.productionId}
              draft={draft}
              setDraft={setDraft}
              onStarted={(text) => {
                heldChange.current = {
                  text,
                  known: new Set(data.turns.map((turn) => turn.requestId)),
                };
                setReopenReader(false);
                setChange("started");
                pinned.current = true;
                setAwaiting(true);
                void refresh();
              }}
            />
          )}
        {/* A saved change waiting for Try again keeps its card, also once the step it
              waited for has ended and the book reads as paused (#256, limit 5). */}
        {(changing.retrying ||
          (!open && !!changing.problem) ||
          replyBoxShown({
            completed: data.completed,
            paused,
            expired,
            active: !!open || working || confirming,
          })) && (
          <ReplyDock
            key={open?.requestId ?? (expired ? "late" : "none")}
            productionId={data.productionId}
            simulatedParts={data.simulatedParts}
            language={data.language}
            // The reply box stays usable while the new turn's text is revealed.
            turn={open}
            working={working || confirming}
            sending={sending}
            unconfirmed={unconfirmed}
            draft={draft}
            setDraft={setDraft}
            reviewDrafts={reviewDrafts}
            setReviewDrafts={setReviewDrafts}
            onSend={sendReply}
            changing={changing}
            change={open ? data.change : null}
            locked={data.locked}
            late={expired && !working ? last : null}
            onSendLate={sendLate}
            refocusRef={refocusReply}
          />
        )}
        <div className="mt-2">
          <CreditBalance chargeKey={data.runId} />
        </div>
      </div>
    </div>
  );
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Resolves when the tab is visible again, or on abort. */
function visible(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      if (document.hidden && !signal.aborted) return;
      document.removeEventListener("visibilitychange", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    document.addEventListener("visibilitychange", done);
    signal.addEventListener("abort", done, { once: true });
  });
}

function requestedTurn(
  data: BookletConversation,
  pending: PendingReply | null,
) {
  return pending
    ? data.turns.find((turn) => turn.requestId === pending.turn.requestId)
    : undefined;
}

/** The dock's controls a keyboard user can land on. */
const dockControls = "button:not(:disabled), textarea:not(:disabled)";

// One key per turn reply, reused on retry so a lost response never duplicates.
const replyKeys = new Map<string, string>();
function keyFor(requestId: string) {
  let key = replyKeys.get(requestId);
  if (!key) replyKeys.set(requestId, (key = crypto.randomUUID()));
  return key;
}

export function ReplyDock({
  productionId,
  simulatedParts,
  language,
  turn,
  working,
  sending,
  unconfirmed,
  draft,
  setDraft,
  reviewDrafts,
  setReviewDrafts,
  onSend,
  changing,
  change,
  locked,
  late,
  onSendLate,
  refocusRef,
}: {
  productionId: string;
  simulatedParts: readonly string[];
  language: string;
  turn: Turn | null;
  working: boolean;
  sending: boolean;
  unconfirmed: boolean;
  draft: string;
  setDraft: (value: string) => void;
  reviewDrafts: ReviewDrafts;
  setReviewDrafts: Dispatch<SetStateAction<ReviewDrafts>>;
  onSend: (turn: Turn, reply: BookletReply) => Promise<null | SendProblem>;
  // The price of the change proposed at this question, kept by the page (see above).
  changing: ReturnType<typeof useQuestionChange>;
  // G21: what the open turn's proposed change revises, priced before it starts.
  change: BookletConversation["change"];
  // The stages this book can no longer change (R06).
  locked: BookletConversation["locked"];
  // The expired last question: Send continues the book with the typed text.
  late: Turn | null;
  onSendLate: (turn: Turn, text: string) => Promise<null | SendProblem>;
  refocusRef: RefObject<boolean>;
}) {
  const t = useTranslations("ui");
  const artwork = useBookArtworkLabels();
  const keyboardOpen = useDockKeyboardOpen();
  const field = useRef<HTMLTextAreaElement>(null);
  const [choices, setChoices] = useState<string[]>([]);
  const [problem, setProblem] = useState<ReplyProblem | SendProblem | null>(
    null,
  );
  const [attempt, setAttempt] = useState<BookletReply | null>(null);
  const [focused, setFocused] = useState(false);
  const format = useFormatter();
  // Questions asked together show one after another; the answers stay here,
  // with Back, until the last one is sent as one reply. Leaving sends nothing,
  // so it asks first while any answer is unsent (#64, question f); the typed
  // text has the page's own guard.
  const asks = turn ? turnQuestions(turn.turn) : [];
  const batched = asks.length > 1;
  const [step, setStep] = useState(0);
  const [answered, setAnswered] = useState<
    { choices: string[]; text: string }[]
  >([]);
  useLeaveGuard({
    dirty:
      // A proposed change that is starting must not be left half-sent (G21).
      changing.starting ||
      (batched &&
        !working &&
        !sending &&
        (choices.length > 0 ||
          answered.some((a) => a.choices.length > 0 || !!a.text.trim()))),
  });
  const interaction = turn
    ? batched
      ? asks[step]
      : interactionOf(turn.turn)
    : null;
  const approval = interaction?.type === "approval" ? interaction : null;
  const proposal = interaction?.type === "change" ? interaction : null;
  const multiple =
    interaction?.type === "question" && interaction.kind === "multiple";
  // Typing stays available while the agent works; only Send waits for a question.
  const typingAllowed =
    !interaction ||
    !!approval ||
    !!proposal ||
    (interaction.type === "question" && interaction.freeText);
  const answerable = (!!turn || !!late) && !working && !sending && !unconfirmed;
  const targetId = approval?.target.revisionId;
  const currentReview = targetId ? reviewDrafts[targetId] : undefined;
  const draftText = approval ? (currentReview?.text ?? "") : draft;
  // Approving and asking for changes never overlap: while the owner types (or
  // has unsent text), Approve steps aside, so nothing typed can be skipped.
  const editing = !!approval && (focused || !!draftText.trim());
  // After a keyboard send, focus returns to the next turn's first control (a
  // choice, or Approve) once it is answerable. The flag lives above the dock,
  // which remounts per question. Approve comes before the field, which would
  // hide it on focus.
  useEffect(() => {
    if (!refocusRef.current || !answerable) return;
    refocusRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    field.current
      ?.closest("[data-slot=conversation-dock]")
      ?.querySelector<HTMLElement>(dockControls)
      ?.focus();
  }, [answerable, refocusRef]);
  // A step of questions asked together: Back leaves on the first one and Send
  // turns off, so focus moves to the new question's first control (#64).
  const stepped = useRef(false);
  useEffect(() => {
    if (!stepped.current) return;
    stepped.current = false;
    const controls = [
      ...(field.current
        ?.closest("[data-slot=conversation-dock]")
        ?.querySelectorAll<HTMLElement>(dockControls) ?? []),
    ];
    (
      controls.find((control) => !control.closest("[data-stepper]")) ??
      controls[0]
    )?.focus();
  }, [step]);

  // G21: a proposed change is priced as soon as its turn can be answered; Confirm sends
  // the confirmation with the priced start. Typed text is always sent: the Manager
  // proposes any change it asks for, so the page never prices typed text itself.
  const quoteChange = changing.review;
  const proposalRequestId = proposal && turn ? turn.requestId : null;
  function priceProposal() {
    if (!proposalRequestId || !answerable || !change) return;
    void quoteChange({
      requestId: proposalRequestId,
      key: keyFor(proposalRequestId),
      reply: { version: 1, kind: "answer", choices: ["confirm"], text: "" },
    });
  }
  useEffect(() => {
    priceProposal();
    // Quoted once per proposal; Try again on the card prices it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalRequestId, answerable, !!change]);
  function decline() {
    changing.cancel();
    void submit({ version: 1, kind: "answer", choices: ["decline"], text: "" });
  }

  async function submit(reply: BookletReply) {
    if (!turn || !answerable) return;
    const checked = checkReply(turn.turn, reply);
    if (!checked.ok) {
      setProblem(checked.reason);
      return;
    }
    setProblem(null);
    setAttempt(checked.reply);
    // Send and Approve turn off while the book works, which drops a keyboard
    // user's focus to the page; the next turn's first control takes it.
    refocusRef.current = !!document.activeElement?.matches(":focus-visible");
    const result = await onSend(turn, checked.reply);
    if (result && result !== "unknown") setProblem(result);
    else if (!result) {
      setChoices([]);
    }
  }
  function approve() {
    if (!approval || draftText.trim()) return;
    void submit({ version: 1, kind: "approve", target: approval.target });
  }
  function sendTyped() {
    if (unconfirmed) return;
    const text = draftText.trim();
    if (late && !turn) {
      if (!text || !answerable) return;
      setProblem(null);
      void onSendLate(late, text).then(
        (result) => result && setProblem(result),
      );
      return;
    }
    if (approval) {
      if (text)
        void submit({
          version: 1,
          kind: "changes",
          target: approval.target,
          text,
        });
      return;
    }
    if (!text && !choices.length) return;
    if (batched) {
      const current = { choices, text };
      const unfit = answerProblem(asks[step], {
        version: 1,
        kind: "answer",
        ...current,
      });
      if (unfit) return setProblem(unfit);
      setProblem(null);
      const kept = [
        ...answered.slice(0, step),
        current,
        ...answered.slice(step + 1),
      ];
      if (step < asks.length - 1) return goTo(step + 1, kept);
      setAnswered(kept);
      void submit({
        version: 1,
        kind: "answers",
        items: asks.map((ask, i) => ({
          partId: ask.id!,
          reply: { version: 1, kind: "answer", ...kept[i] },
        })),
      });
      return;
    }
    void submit({ version: 1, kind: "answer", choices, text });
  }
  function goTo(next: number, kept: { choices: string[]; text: string }[]) {
    stepped.current = true;
    setAnswered(kept);
    setStep(next);
    setChoices(kept[next]?.choices ?? []);
    setDraft(kept[next]?.text ?? "");
    setProblem(null);
  }
  function back() {
    if (step === 0) return;
    const kept = [...answered];
    kept[step] = { choices, text: draftText.trim() };
    goTo(step - 1, kept);
  }
  function updateDraft(value: string) {
    if (!approval) return setDraft(value);
    const key = approval.target.revisionId;
    setReviewDrafts((current) => {
      const next = { ...current };
      if (value.trim())
        next[key] = { revisionId: key, subject: approval.subject, text: value };
      else delete next[key];
      return next;
    });
  }

  const problemText = {
    unsupported: t("m54f67109692b"),
    "approve-or-change": t("me3b68f6f4267"),
    "different-version": t("mad9d3e727b8e"),
    "answer-question": t("mb6d8d9d82129"),
    "offered-only": t("mdda232c6efdc"),
    "type-answer": t("ma9c0a994cdc4"),
    "choose-one": t("m336bcb612c43"),
    "choose-some": t("m9e271cb8532b"),
    // Each question shows on its own, so this reads as the same request.
    "answer-each": t("mb6d8d9d82129"),
    "too-long": t("m89296734ec0c"),
    failed: t("m256c277e5562"),
    changed: t("mad9d3e727b8e"),
    unknown: t("m92ef50192b46"),
  } satisfies Record<ReplyProblem | SendProblem, string>;
  const canSend =
    answerable &&
    (approval || late
      ? !!draftText.trim()
      : !!draftText.trim() || choices.length > 0);

  return (
    <ConversationDock>
      {batched && (
        <div
          data-stepper=""
          className="flex min-h-(--control-touch-sm) items-center justify-between gap-2"
        >
          <p className="text-caption text-muted-foreground">
            {t("mc2ac24c71401", {
              current: String(step + 1),
              total: String(asks.length),
            })}
          </p>
          {/* Screen readers hear the place and the question it moved to. */}
          <p className="sr-only" aria-live="polite" aria-atomic="true">
            {`${t("mc2ac24c71401", {
              current: String(step + 1),
              total: String(asks.length),
            })} ${interaction && "prompt" in interaction ? interaction.prompt : ""}`}
          </p>
          {step > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!answerable}
              onClick={back}
            >
              {t("m76900f1bfd16")}
            </Button>
          )}
        </div>
      )}
      {proposal && (
        <div className="min-w-0 space-y-1">
          <p
            id="book-question"
            lang={language}
            dir="auto"
            // The summary already shows in the agent's message above; here it only
            // names the price card for screen readers (G21).
            className="sr-only"
          >
            {proposal.summary}
          </p>
          {change && change.subjects.length > 0 && !changing.choices.length && (
            <p className="text-supporting text-muted-foreground">
              {format.list(
                change.subjects.map((subject) => (
                  <bdi key={subject.id}>{subject.label}</bdi>
                )),
                { type: "unit" },
              )}
            </p>
          )}
          {/* A proposal the app can no longer price is still declined here. */}
          {!change && (
            <Button
              type="button"
              variant="outline"
              className="min-h-(--control-touch-sm)"
              disabled={!answerable}
              onClick={decline}
            >
              {t("m19766ed6ccb2")}
            </Button>
          )}
        </div>
      )}
      {interaction &&
        interaction.type !== "approval" &&
        interaction.type !== "change" && (
          <ChoiceGroup
            legendId="book-question"
            legend={interaction.prompt}
            lang={language}
            hint={multiple ? t("m4f853b02689c") : undefined}
            selected={choices}
            disabled={!answerable}
            artworkLabels={artwork}
            compact={keyboardOpen}
            options={
              interaction.type === "styles"
                ? interaction.options.map((o) => ({
                    id: o.id,
                    label: o.label,
                    image: { src: assetUrl(productionId, o.assetId) },
                    badge:
                      simulatedParts.includes(o.assetId) ||
                      simulatedParts.includes(o.target.revisionId) ? (
                        <TestBadge />
                      ) : undefined,
                  }))
                : interaction.options
            }
            onChoose={(id) => {
              // A tap only selects; Send commits, so a mistaken tap can change.
              if (!multiple) {
                setChoices((current) => (current[0] === id ? [] : [id]));
                return;
              }
              setChoices((current) =>
                current.includes(id)
                  ? current.filter((c) => c !== id)
                  : [...current, id],
              );
            }}
          />
        )}
      <CheckpointNote part={interaction} locked={locked} />
      {approval && (
        <p
          id="book-change-target"
          className="min-w-0 text-supporting text-muted-foreground [overflow-wrap:anywhere]"
        >
          {t("mf77904fc58de", { subject: isolate(approval.subject) })}
        </p>
      )}
      {approval && !editing && (
        <Button
          type="button"
          className="min-h-(--control-touch-md) w-full rounded-(--x-unitale-radius-card) text-body font-semibold shadow-none motion-safe:animate-in motion-safe:fade-in"
          aria-describedby="book-change-target"
          disabled={!answerable}
          onClick={approve}
        >
          {t("mb3f9b4ef46c3")}
        </Button>
      )}
      <QuestionChangeQuote
        state={changing}
        onCancel={proposal ? decline : undefined}
        cancelLabel={proposal ? t("m1c5c33202f9c") : undefined}
        onReprice={proposal && change ? priceProposal : undefined}
        replying={sending}
      />
      {problem && (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-supporting text-destructive">
            {problemText[problem]}
          </p>
          {problem === "failed" && attempt && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!answerable}
              onClick={() => void submit(attempt)}
            >
              {t("md8b8392e2c54")}
            </Button>
          )}
        </div>
      )}
      <div
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setFocused(false);
        }}
      >
        {/* Heard as it appears: the creator is already typing. */}
        <div role="status">
          {(turn || late) && draftText.trim() && (
            <LockedHint id="book-locked" locked={locked} />
          )}
        </div>
        <Composer
          id="book-reply"
          size="dock"
          inputRef={field}
          value={draftText}
          onChange={updateDraft}
          onSend={sendTyped}
          // At a proposal the creator can still type an answer beside its price.
          canSend={canSend && !changing.starting}
          pending={sending || changing.starting}
          readOnly={unconfirmed}
          // Typing a change is its own mode: the field takes the emphasis.
          className={editing ? "border-2 border-primary" : undefined}
          disabled={!typingAllowed}
          maxLength={2000}
          label={approval ? t("m5801a5064e61") : t("m74a41190a3b4")}
          describedBy={approval ? "book-change-target" : undefined}
          labelledBy={
            interaction && interaction.type !== "approval"
              ? "book-question"
              : undefined
          }
          sendLabel={t("mf6f4688ff23d")}
          placeholder={
            !typingAllowed
              ? t("mc2bc01335874")
              : approval
                ? t("m5801a5064e61")
                : turn || late
                  ? t("mcd617a801ef0")
                  : t("m4a70ac5bf862")
          }
        />
      </div>
    </ConversationDock>
  );
}
