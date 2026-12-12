import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blankForm,
  buildBody,
  formFrom,
} from "../src/project/booklets/provision-form";

const settings = {
  capacity: {
    id: "profile",
    revision: 2,
    maxStoryPages: 8,
    coverSupported: true,
    maxCharacters: 0,
    maxLocations: 4,
    maxPanelsPerPage: 4,
    maxStyleSamples: 2,
    canvases: [
      { width: 1024, height: 1024, mime: "image/png" as const },
      { width: 768, height: 1024, mime: "image/webp" as const },
    ],
    languages: [
      { tag: "en", direction: "ltr" as const },
      { tag: "ar", direction: "rtl" as const },
    ],
  },
  retryDefaults: { paidLlm: 1, paidImage: 0, nonPaid: 2 },
  reviewer: { id: "review-policy", revision: 3 },
};

test("re-provision rebuilds the stored policy exactly", () => {
  const { body, errors } = buildBody(
    formFrom({ orchestratorId: "dify-manager", settings }),
  );
  assert.deepEqual(errors, {});
  // Capacity must match byte for byte, or the server refuses a different capacity.
  assert.deepEqual(body, { orchestratorId: "dify-manager", ...settings });
});

test("each bad field gets its own message", () => {
  const { body, errors } = buildBody({
    ...blankForm,
    profileId: "bad id",
    profileRevision: "0",
    maxCharacters: "-1",
    canvases: [{ width: "1024", height: "by", mime: "image/png" }],
    languages: [{ tag: "", direction: "ltr" }],
    paidLlm: "11",
    reviewerRevision: "x",
  });
  assert.equal(body, null);
  for (const key of [
    "orchestratorId",
    "profileId",
    "profileRevision",
    "maxCharacters",
    "maxStoryPages",
    "canvases",
    "languages",
    "paidLlm",
    "paidImage",
    "reviewerId",
    "reviewerRevision",
  ])
    assert.ok(errors[key as keyof typeof errors], key);
  assert.equal(errors.coverSupported, undefined);
});
