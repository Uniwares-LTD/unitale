import type {
  BookletConversation,
  BookletProductionCommand,
} from "../application-contract";
import type { BookletReply } from "../turn-contract";

type Scope = NonNullable<BookletConversation["change"]>;

/**
 * R06 at a question: the command Confirm sends, or null when there is nothing to send.
 * A start whose outcome is unknown (`unsent`) is sent again exactly, also after its
 * question closed: the change was saved while the waiting step had not ended yet, so
 * the same key starts it once that step ends (#256, limit 5). Otherwise the open
 * question's scope and the creator's accepted price make a new command.
 */
export function changeStartCommand(
  unsent: BookletProductionCommand | null,
  scope: Scope | null,
  quote: {
    requestId: string;
    version: number;
    subjects: string[];
    quoteHash: string;
    credits: number;
  },
  asked: { requestId: string; key: string; reply: BookletReply },
): BookletProductionCommand | null {
  if (unsent) return unsent;
  if (!scope) return null;
  return {
    action: "start-revision",
    requestId: quote.requestId,
    expectedVersion: quote.version,
    category: scope.category,
    subjects: quote.subjects,
    quoteHash: quote.quoteHash,
    acceptedCredits: quote.credits,
    question: asked,
  };
}
