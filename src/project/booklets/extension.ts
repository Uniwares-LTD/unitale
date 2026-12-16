import { defineExtension } from "../../lib/extensions";
export const bookletsExtension = defineExtension({
  id: "booklets",
  module: {
    requires: ["credits", "runs"],
    configuration: [],
    routes: ["/api/booklets", "/books"],
    workers: [],
    collections: [
      "bookletBooks",
      "bookletProductions",
      "bookletRevisions",
      "bookletRepositoryWrites",
      "bookletWork",
      "bookletAssessments",
      "bookletAcceptances",
      "bookletSettings",
      "bookletCallOrigins",
      "responsivenessRounds",
      "bookletSignals",
    ],
  },
  // Only the new-book entry uses Unibase's focused frame (Back and theme
  // only). The Library and book pages keep the full app header with account,
  // credits and language (#41 L1).
  focusedRoutes: ["/books/new"],
  routes: [
    {
      href: "/books",
      placement: "main",
      label: (t) => t("m1ad84286274b"),
      icon: "library",
    },
  ],
  adminSections: [
    {
      href: "/admin/booklets",
      label: "Booklets",
      description: "Action retry defaults for new booklet productions.",
    },
  ],
});
