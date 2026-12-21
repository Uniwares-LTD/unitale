"use client";

import { useTranslations } from "next-intl";
import { ConversationReader } from "@/project/components/conversation/reader";
import {
  AgentMessage,
  UserMessage,
} from "@/project/components/conversation/messages";
import type { BookletConversation } from "./application-contract";
import { TestBadge } from "./test-badge";
import { ReplyText, TurnParts, assetUrl } from "./conversation/turn-parts";

const agentName = "Unitale";
const adminAssets = "/api/admin/booklets";
const isolate = (text: string) => "\u2068" + text + "\u2069";

// Administrator read-only copy of the owner's conversation and pages (#228):
// the same turn and reader pieces, with no reply dock, change dock, details
// panel, continue, retry or delete, and pictures from the admin route. It
// never fetches, polls or posts. Model and owner text keeps the book's language.
export function AdminBookView({ data }: { data: BookletConversation }) {
  const t = useTranslations("ui");
  const reader = data.reader;
  const cover = Number(reader?.pages[0]?.cover ?? false);
  return (
    <ol className="space-y-8" aria-label="Conversation">
      <li>
        <UserMessage author="Owner">
          <span dir="auto">{data.idea}</span>
        </UserMessage>
      </li>
      {data.turns.map((turn) => (
        <li key={turn.requestId} className="space-y-6">
          <AgentMessage name={agentName}>
            <TurnParts
              productionId={data.productionId}
              assetBase={adminAssets}
              canvas={data.canvas}
              turn={turn.turn}
              lang={data.language}
              simulatedParts={data.simulatedParts}
            />
          </AgentMessage>
          {turn.reply && (
            <UserMessage author="Owner">
              <ReplyText turn={turn.turn} reply={turn.reply} />
            </UserMessage>
          )}
        </li>
      ))}
      {reader && reader.pages.length > 0 && (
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
            libraryLink={false}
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
              src: assetUrl(
                data.productionId,
                page.assetId,
                undefined,
                adminAssets,
              ),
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
  );
}
