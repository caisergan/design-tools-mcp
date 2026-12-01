#!/usr/bin/env bun
// Element / variant tagging (MCP-PLAN 3.4) against catalog/taxonomy.json. Pure: no corpus files read.
// Items are pinned by name instead of a registry count, so the checks survive re-harvests.
import { test, expect } from "bun:test";
import { tagItem, tok, elementsIn, TAXONOMY, recordAssetGate, withAssetReg, regOf } from "./tag.mjs";

const item = (reg, name, title = "", type = "registry:block") => ({ reg, name, title, description: "", type });
const els = (...a) => tagItem(item(...a)).elements.sort();
const vars = (el, ...a) => (tagItem(item(...a)).variants[el] || []).sort();

test("taxonomy ids are unique and every entry has id, label, definition, aliases", () => {
  for (const list of ["categories", "types", "elements", "synonyms"]) {
    const ids = TAXONOMY[list].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of TAXONOMY[list]) for (const k of ["id", "label", "definition", "aliases"]) expect(e[k]).toBeTruthy();
  }
  for (const e of TAXONOMY.elements) {
    const vids = (e.variants || []).map((v) => v.id);
    expect(new Set(vids).size).toBe(vids.length);
  }
});

test("tokens split camelCase, digits and punctuation", () => {
  expect(tok("PillNav-TS-TW")).toEqual(["pill", "nav", "ts", "tw"]);
  expect(tok("menu3")).toEqual(["menu", "3"]);
});

test("real navbars are tagged navbar", () => {
  expect(els("ui.aceternity.com", "floating-navbar")).toEqual(["navbar"]);
  expect(els("reactbits.dev", "PillNav-TS-TW", "PillNav")).toEqual(["navbar"]);
  expect(els("efferd.com", "header-1")).toEqual(["navbar"]);
  expect(els("mynaui.com", "appheaders1", "Appheaders1")).toEqual(["navbar"]);
  expect(els("tailark.com", "navigation-menu", "Navigation Menu")).toEqual(["navbar"]);
  expect(els("shadcn.io", "navbar-mega-menu-featured", "Navbar Mega Menu Featured")).toEqual(["navbar"]);
});

test("things that only mention nav or header are not navbars", () => {
  expect(els("fluid-functionalism.vercel.app", "use-keyboard-nav-gate", "useKeyboardNavGate", "registry:hook")).toEqual([]);
  expect(els("shadcn.io", "faq-keyboard-nav", "Faq Keyboard Nav")).toEqual(["faq"]);
  expect(els("shadcncraft.com", "header-1", "Header 1 – Page header with actions and search")).toEqual([]);
  expect(els("sv-table.vercel.app", "header-checkbox", "Header Checkbox")).toEqual(["checkbox"]);
  expect(els("ui.meta-cloud-api.site", "chat-header", "Chat Header")).toEqual(["chat"]);
  expect(els("bundui.io", "card-with-header", "Card")).toEqual(["card"]);
  expect(els("sv-blocks.vercel.app", "hero-header")).toEqual(["hero"]);
  expect(els("ui.aceternity.com", "hero-with-background-and-navbar")).toEqual(["hero"]);
});

test("menubar and sidebar nav are their own elements, not navbars", () => {
  expect(els("ui.shadcn.com", "menubar")).toEqual(["menubar"]);
  expect(els("uiable.com", "menubar-checkbox", "Menubar Checkbox")).toEqual(["checkbox", "menubar"]);
  expect(els("beautifului.dev", "sidebar-nav", "Sidebar Nav")).toEqual(["sidebar"]);
});

test("a dock implies navbar; mega menu implies navbar + mega-menu", () => {
  expect(els("shadcn.io", "menu-dock", "Menu Dock")).toEqual(["dock", "navbar"]);
  expect(vars("navbar", "shadcn.io", "menu-dock", "Menu Dock")).toEqual(["dock"]);
  expect(els("shadcn.io", "blog-mega-menu")).toEqual(["navbar"]);
});

test("loose variant words are gone", () => {
  // every store navbar used to get with-cart through 'store' / 'ecommerce'
  expect(vars("navbar", "shadcn-ui-blocks.vercel.app", "ecommerce-pro-store-navbars-centered-logo-navbar", "Centered Logo Navbar")).toEqual(["centered"]);
  expect(vars("navbar", "shadcn-ui-blocks.vercel.app", "ecommerce-pro-store-navbars-minimal-logo-cart", "Minimal Logo Cart")).toEqual(["with-cart"]);
  expect(vars("hero", "shadcn.io", "hero-gradient-text", "Hero Gradient Text")).toEqual([]);
  expect(vars("hero", "shadcn.io", "hero-animated-counter", "Hero Animated Counter")).toEqual(["with-stats"]);
  expect(vars("hero", "shadcn-ui-blocks.vercel.app", "marketing-pro-help-center-sections-help-search-hero")).toEqual(["with-form"]);
});

test("longest match and the 'with' rule pick the item's own element", () => {
  expect(els("x", "pricing-table")).toEqual(["pricing"]);
  expect(els("x", "alert-dialog", "Alert Dialog")).toEqual(["modal"]);
  expect(els("x", "footer-with-nav")).toEqual(["footer"]);
  expect(els("ui.aceternity.com", "world-map")).toEqual(["map"]);
});

test("new elements and their excludes", () => {
  expect(els("x", "stats-section-01")).toEqual(["stats"]);
  expect(els("x", "team-1")).toEqual(["team"]);
  expect(els("shadcn.io", "sidebar-team-switcher", "Sidebar Team Switcher")).toEqual(["sidebar"]);
  expect(els("shadcn.io", "pricing-team-tiers", "Pricing Team Tiers")).toEqual(["pricing"]);
  expect(els("x", "contact-1")).toEqual(["contact"]);
  expect(els("shadcn.io", "empty-state-no-contacts", "Empty State No Contacts")).toEqual(["empty-state"]);
  expect(els("x", "changelog-1")).toEqual(["changelog"]);
  expect(els("shadcn.io", "banner-top-bar-workspace", "Banner Top Bar Workspace")).toEqual(["banner"]);
  expect(els("x", "alert", "Alert")).toEqual(["alert"]);
  expect(els("x", "accordion-01")).toEqual(["accordion"]);
  expect(els("x", "timeline")).toEqual(["timeline"]);
  expect(els("x", "progress", "Progress")).toEqual(["progress"]);
  expect(els("x", "mind-map")).toEqual([]);
});

test("icon registries and icon items get no elements", () => {
  const ov = { assetDomains: new Set(["icons.pqoqubbw.dev"]), components: {} };
  expect(tagItem(item("icons.pqoqubbw.dev", "calendar-check"), { overrides: ov }).elements).toEqual([]);
  expect(tagItem(item("x", "icons-calendar"), { overrides: ov }).elements).toEqual([]);
});

test("a components override replaces the computed tags", () => {
  const ov = { assetDomains: new Set(), components: { "shadcn.io/faq-sticky-nav": { elements: ["faq"] } } };
  expect(tagItem(item("shadcn.io", "faq-sticky-nav", "Faq Sticky Nav")).elements.sort()).toEqual(["faq", "navbar"]);
  expect(tagItem(item("shadcn.io", "faq-sticky-nav", "Faq Sticky Nav"), { overrides: ov }).elements).toEqual(["faq"]);
});

test("record-type asset gate: an asset type gates only when the record names no component category and most items carry no element", () => {
  const items = (tagged, total) => Array.from({ length: total }, (_, k) => ({ elements: k < tagged ? ["table"] : [] }));
  const icons = { id: "i", type: "icon-set", categories: ["icons"] };
  expect(recordAssetGate(icons, items(5, 70))).toEqual({ gate: true, why: "5 of 70 items carry an element", tagged: 5, items: 70 });
  // most items carry an element: a gradient library whose items are backgrounds, or component docs on an icon page's domain
  expect(recordAssetGate({ ...icons, type: "asset-library" }, items(31, 31))).toMatchObject({ gate: false, why: "31 of 31 items carry an element" });
  expect(recordAssetGate(icons, items(35, 70))).toMatchObject({ gate: false });
  // the record also calls it a component kit: a mis-typed record cannot untag a component registry
  expect(recordAssetGate({ ...icons, categories: ["media", "components"] }, items(5, 70))).toMatchObject({ gate: false, why: "category components" });
  expect(recordAssetGate({ ...icons, categories: ["registries"] }, items(1, 70))).toMatchObject({ gate: false });
  // not an asset type, or nothing to take away
  expect(recordAssetGate({ ...icons, type: "component-library" }, items(1, 70))).toMatchObject({ gate: false, why: "not an asset type" });
  expect(recordAssetGate(icons, items(0, 70))).toMatchObject({ gate: false, why: "no item carries an element" });
});

test("the gate holds per reg (a domain, or github.com/<owner>/<repo>); a component fix still wins", () => {
  expect(regOf({ kind: "site", domain: "icons.example", url: "https://icons.example" })).toBe("icons.example");
  expect(regOf({ kind: "repo", domain: "github.com", url: "https://github.com/o/icons" })).toBe("github.com/o/icons");
  const ov = withAssetReg({ assetDomains: new Set(), components: { "icons.example/hamburger-menu": { elements: ["navbar"] } } }, "icons.example");
  expect(tagItem(item("icons.example", "menu-icon-table"), { overrides: ov }).elements).toEqual([]);
  expect(tagItem(item("other.example", "menu-icon-table"), { overrides: ov }).elements).toEqual(["table"]);
  expect(tagItem(item("icons.example", "hamburger-menu"), { overrides: ov }).elements).toEqual(["navbar"]);
});

test("elementsIn sorts matches by earliest span start position (tie-breaking by longest alias)", () => {
  const hits = elementsIn("data table sorting pagination filter", { field: "name" });
  expect([...new Set(hits.map((h) => h.el))]).toEqual(["table", "pagination"]);
  expect(hits[0].alias).toBe("data table");
  const rev = elementsIn("pagination for data table", { field: "name" });
  expect([...new Set(rev.map((h) => h.el))]).toEqual(["pagination", "table"]);
});

test("ai-agent-ui excludes agent skill / coding agent / rules-for-agents phrases while keeping real agent UI", () => {
  expect(elementsIn("agent skill", { field: "name" })).toEqual([]);
  expect(elementsIn("agent skills for design", { field: "name" })).toEqual([]);
  expect(elementsIn("ai agent skills", { field: "name" })).toEqual([]);
  expect(elementsIn("coding agent guidelines", { field: "name" })).toEqual([]);
  expect(elementsIn("claude skill pack", { field: "name" })).toEqual([]);
  expect(elementsIn("design rules for agents", { field: "name" })).toEqual([]);
  expect(elementsIn("agent tool call card", { field: "name" }).map((h) => h.el)).toContain("ai-agent-ui");
  expect(elementsIn("ai agent reasoning panel", { field: "name" }).map((h) => h.el)).toContain("ai-agent-ui");
});

test("taxonomy schema integrity: aliases_tr targets exist, no duplicate Turkish phrases, synonyms valid", () => {
  const validTargets = {
    categories: new Set(TAXONOMY.categories.map((c) => c.id)),
    elements: new Set(TAXONOMY.elements.map((e) => e.id)),
    types: new Set(TAXONOMY.types.map((t) => t.id)),
  };
  const seenTrTargets = new Set();
  const seenTrPhrases = new Map();
  for (const entry of TAXONOMY.aliases_tr) {
    expect(["categories", "elements", "types"]).toContain(entry.target);
    expect(validTargets[entry.target].has(entry.id)).toBe(true);
    const targetKey = `${entry.target}:${entry.id}`;
    expect(seenTrTargets.has(targetKey)).toBe(false);
    seenTrTargets.add(targetKey);
    expect(Array.isArray(entry.aliases) && entry.aliases.length > 0).toBe(true);
    for (const phrase of entry.aliases) {
      expect(typeof phrase === "string" && phrase.trim().length > 0).toBe(true);
      const norm = phrase.trim().toLowerCase();
      expect(seenTrPhrases.has(norm)).toBe(false);
      seenTrPhrases.set(norm, targetKey);
    }
  }
  const seenSynAliases = new Map();
  for (const syn of TAXONOMY.synonyms) {
    expect(Array.isArray(syn.aliases) && syn.aliases.length >= 2).toBe(true);
    for (const a of syn.aliases) {
      const norm = tok(a).join(" ");
      expect(norm.length).toBeGreaterThan(0);
      expect(seenSynAliases.has(norm)).toBe(false);
      seenSynAliases.set(norm, syn.id);
    }
  }
});

test("mobile and app-UI elements tag cleanly and respect excludes", () => {
  // bottom-sheet vs drawer
  expect(els("beui.dev", "bottom-sheet", "Bottom Sheet")).toEqual(["bottom-sheet"]);
  expect(els("gluestack.io", "actionsheet", "Actionsheet")).toEqual(["bottom-sheet"]);
  expect(els("mobbin.com", "action-sheet-mobile-ui-elements", "Action Sheet")).toEqual(["bottom-sheet"]);
  expect(els("shadcnblocks.com", "drawer-bottom-1", "Bottom Drawer")).toEqual(["drawer"]);

  // tab-bar vs tabs & navbar
  expect(els("nativebloom.dev", "react-native-tab-bar", "React Native Tab Bar")).toEqual(["tab-bar"]);
  expect(els("reacticx.com", "curved-bottom-tabs", "Curved Bottom Tabs")).toEqual(["tab-bar"]);
  expect(els("reacticx.com", "morphing-tabbar", "Morphing Tabbar")).toEqual(["tab-bar"]);
  expect(els("more-shadcn.noair.fun", "bottom-nav", "Bottom Navigation")).toEqual(["navbar", "tab-bar"]);
  expect(els("pixeden.com", "tab-bar-icons-ios-7", "Tab Bar Icons")).toEqual([]);
  expect(els("ui.shadcn.com", "tabs", "Tabs")).toEqual(["tabs"]);

  // fab
  expect(els("mobbin.com", "floating-action-button-mobile-ui-elements", "Floating Action Button")).toEqual(["fab"]);
  expect(els("daisyui.com", "fab", "FAB")).toEqual(["fab"]);
  expect(els("animatereactnative.com", "fab-button-animation", "FAB Button")).toEqual(["fab"]);
  expect(els("bpando.org", "branding-fab-media", "Branding Fab Media")).toEqual([]);
  expect(els("thatonecouple.com", "fab-fempreneurs", "Fab Fempreneurs")).toEqual([]);

  // segmented-control
  expect(els("coss.com", "segmented-control", "Segmented Control")).toEqual(["segmented-control"]);
  expect(els("jolyui.dev", "segmented-button", "Segmented Button")).toEqual(["segmented-control"]);
  expect(els("opensourceui.in", "segmented-toggle-button", "Segmented Toggle Button")).toEqual(["button", "segmented-control"]);

  // chip + food/hardware excludes
  expect(els("heroui.com", "chip", "Chip")).toEqual(["chip"]);
  expect(els("ui-beste.co", "filter-chips", "Filter Chips")).toEqual(["chip"]);
  expect(els("ui.watermelon.sh", "choice-chips", "Choice Chips")).toEqual(["chip"]);
  expect(els("mockupcloud.com", "potato-chips-bag-mockup", "Potato Chips Bag Mockup")).toEqual([]);
  expect(els("polyhaven.com", "wood-chips", "Wood Chips")).toEqual([]);
  expect(els("shadcnblocks.com", "credit-card-chip-1", "Credit Card Chip 1")).toEqual(["card"]);
  expect(els("x", "microchip-status")).toEqual([]);
  expect(els("x", "poker-chip")).toEqual([]);
  expect(els("x", "tissue-chip")).toEqual([]);
  expect(els("x", "bet-chips")).toEqual([]);
  expect(els("x", "get-chips")).toEqual([]);

  // onboarding + walkthrough excludes
  expect(els("reui.io", "onboarding-1", "Onboarding 1")).toEqual(["onboarding"]);
  expect(els("shadcn-ui-blocks.vercel.app", "marketing-pro-product-tours-annotated-screenshot", "Product Tour")).toEqual(["onboarding"]);
  expect(els("7ovr.com", "welcome-screen", "Welcome Screen")).toEqual(["onboarding"]);
  expect(els("reui.io", "setup-wizard", "Setup Wizard")).toEqual(["onboarding"]);
  expect(els("shadcn.io", "changelog-video-walkthrough", "Changelog Video Walkthrough")).toEqual(["changelog"]);
  expect(els("x", "process-walkthrough", "Process Walkthrough")).toEqual([]);

  // paywall
  expect(els("mobbin.com", "subscription-paywall-mobile-screens", "Subscription Paywall")).toEqual(["paywall"]);
  expect(els("shadcn.io", "billing-plan-upgrade-modal", "Upgrade Modal")).toEqual(["paywall"]);
  expect(els("hextaui.com", "billing-upgrade-prompt", "Billing Upgrade Prompt")).toEqual(["paywall"]);
  expect(els("21st.dev", "subscription-screen", "Subscription Screen")).toEqual(["paywall"]);

  // settings (strong phrases + weak single-word alias + excludes)
  expect(els("reui.io", "settings-1", "Settings 1")).toEqual(["settings"]);
  expect(els("shadcnexamples.com", "settings-page", "Settings Page")).toEqual(["settings"]);
  expect(els("hextaui.com", "settings-account", "Account Settings")).toEqual(["settings"]);
  expect(els("tool-ui.com", "preferences-panel", "Preferences Panel")).toEqual(["settings"]);
  expect(els("ui.flexnative.com", "card-11", "Settings Card")).toEqual(["card"]);
  expect(els("shadcnblocks.com", "sheet-sheet-settings-2", "Account Settings")).toEqual(["drawer", "settings"]);
  expect(els("shadcnblocks.com", "sheet-settings-1", "Sheet Settings")).toEqual(["drawer"]);
  expect(els("x", "settings-icon", "Settings Icon")).toEqual([]);

  // auth + excludes
  expect(els("reui.io", "auth-1", "Auth 1")).toEqual(["auth"]);
  expect(els("8bitcn.com", "login-page", "Login Page")).toEqual(["auth", "form"]);
  expect(els("tailark.com", "forgot-password-1", "Forgot Password")).toEqual(["auth"]);
  expect(els("shadcnblocks.com", "reset-password1", "Reset Password")).toEqual(["auth"]);
  expect(els("ui.flexnative.com", "two-factor-setup-1", "Two Factor Setup")).toEqual(["auth"]);
  expect(els("shadcnblocks.com", "passkey1", "Passkey")).toEqual(["auth"]);
  expect(els("shadcnblocks.com", "magic-link1", "Magic Link")).toEqual(["auth"]);
  expect(els("landings.dev", "auth0", "Auth0")).toEqual([]);
  expect(els("shadcn-builder.com", "newsletter-signup", "Newsletter Signup")).toEqual(["form"]);
  expect(els("mobbin.com", "sign-in-button", "Sign In Button")).not.toContain("auth");
  expect(els("mobbin.com", "sign-in-button", "Sign In Button")).toContain("button");
});

test("variants on card, button, tabs, drawer, modal, and input", () => {
  // card
  expect(vars("card", "x", "bento-card", "Bento Card")).toEqual(["bento"]);
  expect(vars("card", "x", "3d-tilt-card", "3D Tilt Card")).toEqual(["3d"]);
  expect(vars("card", "x", "flip-card", "Flip Card")).toEqual(["flip"]);
  expect(vars("card", "x", "card-stack", "Card Stack")).toEqual(["stack"]);
  expect(vars("card", "x", "liquid-glass-card", "Liquid Glass Card")).toEqual(["glass"]);
  expect(vars("card", "x", "pricing-plan-card", "Pricing Plan Card")).toEqual(["pricing"]);
  expect(vars("card", "x", "profile-card", "Profile Card")).toEqual(["profile"]);
  expect(vars("card", "x", "kpi-cards-row", "KPI Cards Row")).toEqual(["metric"]);
  expect(vars("card", "x", "swipeable-card", "Swipeable Card")).toEqual(["swipeable"]);
  expect(vars("card", "x", "credit-card-flip-1", "Credit Card Flip")).toEqual(["credit-card", "flip"]);
  expect(vars("card", "x", "expandable-card", "Expandable Card")).toEqual(["expandable"]);
  expect(vars("card", "x", "card-hover-effect", "Card Hover Effect")).toEqual(["hover"]);
  expect(vars("card", "x", "spotlight-card", "Spotlight Card")).toEqual(["hover"]);

  // button
  expect(vars("button", "x", "ripple-button", "Ripple Button")).toEqual(["animated"]);
  expect(vars("button", "x", "shimmer-button", "Shimmer Button")).toEqual(["shimmer"]);
  expect(vars("button", "x", "button-with-icon", "Icon Button")).toEqual(["icon"]);
  expect(vars("button", "x", "floating-button", "Floating Button")).toEqual(["floating"]);
  expect(vars("button", "x", "loading-spinner-button", "Loading Button")).toEqual(["loading"]);
  expect(vars("button", "x", "split-dropdown-button", "Split Button")).toEqual(["split"]);
  expect(vars("button", "x", "magnetic-button", "Magnetic Button")).toEqual(["magnetic"]);
  expect(vars("button", "x", "github-social-button", "GitHub Social Button")).toEqual(["social"]);
  expect(vars("button", "x", "copy-button", "Copy to Clipboard Button")).toEqual(["copy"]);
  expect(vars("button", "x", "hold-confirm-button", "Hold to Confirm Button")).toEqual(["confirm"]);
  expect(vars("button", "x", "pill-button", "Pill Button")).toEqual(["pill"]);
  expect(vars("button", "x", "gradient-button", "Gradient Button")).toEqual(["gradient"]);

  // tabs
  expect(vars("tabs", "x", "animated-sliding-tabs", "Animated Sliding Tabs")).toEqual(["animated"]);
  expect(vars("tabs", "x", "pill-tabs", "Pill Tabs")).toEqual(["pill"]);
  expect(vars("tabs", "x", "vertical-tabs", "Vertical Tabs")).toEqual(["vertical"]);
  expect(vars("tabs", "x", "scrollable-tabslist", "Scrollable Tabs")).toEqual(["scrollable"]);
  expect(vars("tabs", "x", "expanding-icon-tabs", "Tabs with Icons")).toEqual(["icon"]);
  expect(vars("tabs", "reui.io", "c-tabs-9", "Segmented Control")).toEqual(["segmented"]);
  expect(vars("tabs", "x", "underline-tabs", "Underline Tabs")).toEqual(["underline"]);

  // drawer
  expect(vars("drawer", "x", "drawer-bottom-1", "Bottom Drawer")).toEqual(["bottom"]);
  expect(vars("drawer", "x", "mobile-drawer", "Mobile Drawer")).toEqual(["mobile"]);
  expect(vars("drawer", "x", "nested-vaul-drawer", "Nested Drawer")).toEqual(["nested"]);
  expect(vars("drawer", "x", "responsive-drawer-dialog", "Responsive Drawer Dialog")).toEqual(["responsive"]);
  expect(vars("drawer", "x", "drawer-right-1", "Right Drawer")).toEqual(["side"]);
  expect(vars("drawer", "x", "side-sheet", "Side Sheet")).toEqual(["side"]);

  // modal
  expect(vars("modal", "x", "alert-dialog", "Alert Dialog")).toEqual(["confirmation"]);
  expect(vars("modal", "x", "dialog-feedback-form", "Feedback Form Dialog")).toEqual(["form"]);
  expect(vars("modal", "x", "dialog-full-screen", "Full Screen Dialog")).toEqual(["fullscreen"]);
  expect(vars("modal", "x", "drawer-dialog", "Drawer Dialog")).toEqual(["sheet"]);
  expect(vars("modal", "x", "gallery-lightbox", "Gallery Lightbox")).toEqual(["lightbox"]);

  // input
  expect(vars("input", "x", "otp-verification-input", "OTP Verification Input")).toEqual(["otp"]);
  expect(vars("input", "x", "password-input", "Password Input")).toEqual(["password"]);
  expect(vars("input", "x", "search-input", "Search Input")).toEqual(["search"]);
  expect(vars("input", "x", "tag-input", "Tag Input")).toEqual(["tags"]);
  expect(els("x", "tag-input", "Tag Input")).toEqual(["input"]);
  expect(vars("input", "x", "phone-input", "Phone Input")).toEqual(["phone"]);
  expect(vars("input", "x", "currency-amount-input", "Currency Input")).toEqual(["currency"]);
  expect(vars("input", "x", "floating-label-input", "Floating Label Input")).toEqual(["floating-label"]);
  expect(vars("input", "x", "mention-input", "Autocomplete Mention Input")).toEqual(["autocomplete"]);

  // tightened variants reject generic false positives
  expect(vars("button", "x", "button-destructive", "Destructive Button")).toEqual([]);
  expect(vars("button", "x", "button-rounded", "Rounded Button")).toEqual([]);
  expect(vars("modal", "x", "image-upload-modal", "Image Upload Modal")).toEqual([]);

  // compound aliases remain in e.aliases (for sitemap elementIndex) and still fire explicit variants,
  // while non-explicit element aliases (e.g. testimonials "social proof") still suppress inner words
  expect(vars("testimonials", "x", "social-proof", "Social Proof")).toEqual([]);
  const byId = new Map(TAXONOMY.elements.map((e) => [e.id, e]));
  expect(byId.get("input").aliases).toContain("password input");
  expect(byId.get("modal").aliases).toContain("alert dialog");
  expect(byId.get("drawer").aliases).toContain("side sheet");
  expect(byId.get("card").aliases).toContain("profile card");
  expect(byId.get("button").aliases).toContain("icon button");
  expect(byId.get("button").aliases.slice(0, 4)).not.toContain("cta button");
  expect(byId.get("button").aliases.slice(0, 4)).not.toContain("buttongroup");
});
