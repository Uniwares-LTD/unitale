import { moduleEnabled, moduleForPath, projectExtensions } from "@/lib/project";
import {
  extensionAdminSections,
  groupAdminSections,
  type ExtensionAdminSection,
} from "@/lib/extensions";

// One ordered list feeds the administrator side menu and the overview cards.
// Browser-safe: the shell reads it to draw the menu.
// Project extensions append their sections after the core entries.
export function adminSections() {
  const sections: ExtensionAdminSection[] = [
    {
      href: "/admin/commerce",
      group: "Commerce",
      label: "Commerce",
      description:
        "Purchase offers, products, coupons, publication and refunds.",
    },
    {
      href: "/admin/users",
      group: "People",
      label: "Users",
      description:
        "Find an account to review its profile, access and credit balance.",
    },
    {
      href: "/admin/reports",
      group: "People",
      label: "Reports",
      description:
        "Filter recorded application events and administrator changes.",
    },
    {
      href: "/admin/operations",
      group: "System",
      label: "Operations",
      description: "Worker health, payment recovery and content cleanup.",
    },
    {
      href: "/admin/ai",
      group: "AI",
      label: "AI operations",
      description: "Resolve uncertain executions and check provider usage.",
    },
    {
      href: "/admin/settings",
      group: "System",
      label: "Application settings",
      description: "Application defaults, credits, and run policies.",
    },
    {
      href: "/admin/orchestrators",
      group: "AI",
      label: "Orchestrators",
      description: "Create from a template or register a Dify workflow.",
    },
    {
      href: "/admin/personas",
      group: "AI",
      label: "Personas",
      description:
        "Configure who answers workflow questions and their responder pricing.",
    },
  ];
  // Sections owned by a disabled module are hidden, like their routes.
  const visible = sections.filter((section) => {
    const owner = moduleForPath(section.href);
    return !owner || moduleEnabled(owner);
  });
  const hrefs = new Set(sections.map((section) => section.href));
  for (const section of extensionAdminSections(
    projectExtensions,
    moduleEnabled,
  )) {
    if (hrefs.has(section.href))
      throw new Error(`Admin section ${section.href} is already registered.`);
    visible.push(section);
  }
  return visible;
}

// The same sections grouped for the menu and the overview, in group order.
// Empty groups are left out.
export function adminSectionGroups() {
  return groupAdminSections(adminSections());
}
