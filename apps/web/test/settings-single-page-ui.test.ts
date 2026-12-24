import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry, Project } from "@conflux/shared";
import type { SettingsTab } from "../src/components/SettingsView";

// Bootstrap JSDOM before importing @testing-library/react
const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3120/",
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.CustomEvent = dom.window.CustomEvent;
g.MouseEvent = dom.window.MouseEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.localStorage = dom.window.localStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}
g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const originalMatchMedia = dom.window.matchMedia;

const PROBES: CliProbeEntry[] = [];

/** Section ids in canonical page order; the update section keeps its legacy `updater` testid. */
const SECTION_TESTIDS: Record<SettingsTab, string> = {
  appearance: "settings-appearance-section",
  projects: "settings-projects-section",
  sessions: "settings-sessions-section",
  runtimes: "settings-runtimes-section",
  network: "settings-network-section",
  update: "settings-updater-section",
  storage: "settings-storage-section",
};

const FULL_PAGE_IDS: SettingsTab[] = ["appearance", "projects", "sessions", "runtimes", "network", "update", "storage"];
const NO_PROJECTS_IDS = FULL_PAGE_IDS.filter((id) => id !== "projects");

/** jsdom performs no layout: fake sections stacked 500px apart on the page. */
const SECTION_SPACING_PX = 500;
/** Mirrors SECTION_SCROLL_OFFSET_PX — the breathing room kept above a jumped-to section. */
const SECTION_SCROLL_OFFSET_PX = 24;

interface RecordedScroll {
  top: number;
  behavior: string;
}
const scrollCalls: RecordedScroll[] = [];

// jsdom elements have no scrollTo: install a recorder so anchor jumps are observable.
dom.window.HTMLElement.prototype.scrollTo = function patchedScrollTo(
  this: HTMLElement,
  options?: ScrollToOptions | number,
) {
  if (options && typeof options === "object") {
    scrollCalls.push({ top: options.top ?? 0, behavior: String(options.behavior ?? "auto") });
  }
};

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function stubApiFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/appearance/media")) return jsonRes({ items: [] });
    if (url.includes("/projects/discovered")) return jsonRes({ projects: [] });
    if (url.includes("/federation/nodes")) {
      return jsonRes({
        nodes: [],
        settings: { manual_peers: [], auto_discovery: true, has_secret: false },
      });
    }
    if (url.includes("/mica/status")) {
      return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
    }
    if (url.includes("/system/network")) {
      return jsonRes({ hostname: "local", addresses: [], preferred_ip: "127.0.0.1", port: 9527 });
    }
    return jsonRes({ settings: {} });
  }) as typeof fetch;
}

function renderSettings(opts?: {
  withProjects?: boolean;
  focusTab?: SettingsTab;
  onFocusTabConsumed?: () => void;
}) {
  return render(
    withQueryClient(
      React.createElement(SettingsView, {
        cliProbes: PROBES,
        onSelectTheme: () => {},
        ...(opts?.withProjects
          ? {
              localHostname: "local",
              projects: [] as Project[],
              onRefreshWorkspace: () => {},
            }
          : {}),
        ...(opts?.focusTab
          ? { focusTab: opts.focusTab, onFocusTabConsumed: opts.onFocusTabConsumed }
          : {}),
      }),
    ),
  );
}

function makeRect(top: number): DOMRect {
  return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
}

/** Tie fake section tops to a simulated scrollTop so scroll-spy math is testable. */
function installSectionGeometry(
  view: ReturnType<typeof render>,
  ids: string[],
  readScrollTop: () => number,
) {
  ids.forEach((id, idx) => {
    const el = view.getByTestId(SECTION_TESTIDS[id]) as HTMLElement;
    Object.defineProperty(el, "getBoundingClientRect", {
      configurable: true,
      value: () => makeRect(idx * SECTION_SPACING_PX - readScrollTop()),
    });
  });
}

function setScrollState(
  container: HTMLElement,
  state: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(container, "scrollTop", { configurable: true, value: state.scrollTop });
  Object.defineProperty(container, "scrollHeight", { configurable: true, value: state.scrollHeight });
  Object.defineProperty(container, "clientHeight", { configurable: true, value: state.clientHeight });
  fireEvent.scroll(container);
}

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.document.documentElement.dataset.theme = "dark";
  scrollCalls.length = 0;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  dom.window.matchMedia = originalMatchMedia;
});

describe("SettingsView single-page anchor TOC", () => {
  it("renders every section on one continuous page (6 when projects props are absent)", () => {
    stubApiFetch();
    const view = renderSettings({ withProjects: true });
    for (const id of FULL_PAGE_IDS) {
      const el = view.getByTestId(SECTION_TESTIDS[id]);
      assert.ok(el, `${id} section stays mounted`);
      assert.equal(el.id, `settings-section-${id}`, "anchor id matches the nav jump target");
      const heading = el.querySelector("h2");
      assert.ok(heading?.id, `${id} heading carries an id`);
      assert.equal(
        el.getAttribute("aria-labelledby"),
        heading?.id,
        "section is named by its heading for landmark navigation",
      );
    }
    assert.ok(view.getByTestId("settings-nav-projects"));
    assert.equal(view.getByTestId("settings-nav-appearance").getAttribute("aria-current"), "location");
    assert.equal(
      view.getByTestId("settings-nav-appearance").closest("nav")?.getAttribute("aria-label"),
      "设置导航",
      "sidebar nav landmark is labelled",
    );

    cleanup();

    const bare = renderSettings();
    assert.equal(bare.queryByTestId("settings-projects-section"), null);
    assert.equal(bare.queryByTestId("settings-nav-projects"), null);
    for (const id of NO_PROJECTS_IDS) {
      assert.ok(bare.getByTestId(SECTION_TESTIDS[id]));
    }
  });

  it("nav clicks scroll the container to the section, flip the highlight, and never unmount sections", async () => {
    stubApiFetch();
    const view = renderSettings();
    const scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    fireEvent.click(view.getByTestId("settings-nav-network"));
    assert.equal(view.getByTestId("settings-nav-network").getAttribute("aria-current"), "location");
    assert.equal(view.getByTestId("settings-nav-appearance").getAttribute("aria-current"), null);
    assert.equal(view.getByTestId("settings-active-section-title").textContent, "多机联邦");
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last, "container.scrollTo ran");
      assert.equal(last.top, 3 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX);
      assert.equal(last.behavior, "smooth");
    });
    assert.ok(view.getByTestId("settings-appearance-section"), "appearance stays mounted");

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    assert.equal(view.getByTestId("settings-nav-storage").getAttribute("aria-current"), "location");
    assert.equal(view.getByTestId("settings-active-section-title").textContent, "数据与重置");
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last);
      assert.equal(last.top, 5 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX);
    });
    assert.ok(view.getByTestId("settings-appearance-section"), "appearance stays mounted");

    // Jumping to the first section from the top clamps to 0 instead of -24.
    fireEvent.click(view.getByTestId("settings-nav-appearance"));
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last);
      assert.equal(last.top, 0);
    });
  });

  it("focusTab highlights the update section, scrolls to it, and consumes the request once", async () => {
    stubApiFetch();
    let consumed = 0;
    const view = renderSettings({
      focusTab: "update",
      onFocusTabConsumed: () => {
        consumed += 1;
      },
    });
    const scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    assert.equal(view.getByTestId("settings-nav-update").getAttribute("aria-current"), "location");
    assert.ok(view.getByTestId("settings-updater-section"));
    await waitFor(() => assert.equal(consumed, 1));
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last);
      assert.equal(last.top, 4 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX);
      assert.equal(last.behavior, "smooth");
    });
  });

  it("scroll-spy follows manual scrolling and pins storage when the page hits the bottom", async () => {
    stubApiFetch();
    const view = renderSettings();
    const container = view.getByTestId("settings-scroll-container") as HTMLElement;
    let scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    // Reading mid-page: network is the last section whose top entered the 80px band.
    scrollTop = 3 * SECTION_SPACING_PX - 60;
    setScrollState(container, { scrollTop, scrollHeight: 99_999, clientHeight: 600 });
    await waitFor(() => {
      assert.equal(view.getByTestId("settings-nav-network").getAttribute("aria-current"), "location");
      assert.equal(view.getByTestId("settings-active-section-title").textContent, "多机联邦");
    });

    // At the exact bottom the trailing storage section still highlights even
    // though its own top sits 100px below the spy band — only the
    // bottom-of-page shortcut can pick it here.
    scrollTop = 2_400;
    setScrollState(container, { scrollTop, scrollHeight: 3_000, clientHeight: 600 });
    await waitFor(() => {
      assert.equal(view.getByTestId("settings-nav-storage").getAttribute("aria-current"), "location");
    });

    // A page that does not overflow never pins the trailing section: the band
    // loop alone decides, so the highlight stays where the viewport is.
    scrollTop = 0;
    setScrollState(container, { scrollTop, scrollHeight: 600, clientHeight: 600 });
    await waitFor(() => {
      assert.equal(view.getByTestId("settings-nav-appearance").getAttribute("aria-current"), "location");
    });
  });

  it("prefers-reduced-motion jumps scroll instantly (auto) instead of smoothly", async () => {
    stubApiFetch();
    dom.window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof dom.window.matchMedia;

    const view = renderSettings();
    const scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    fireEvent.click(view.getByTestId("settings-nav-sessions"));
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last);
      assert.equal(last.top, 1 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX);
      assert.equal(last.behavior, "auto");
    });
  });

  it("mutes the spy while a nav jump glides past other sections", async () => {
    stubApiFetch();
    const view = renderSettings();
    const container = view.getByTestId("settings-scroll-container") as HTMLElement;
    let scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);
    // Realistic scroll metrics first so the glide target is not clamped to 0.
    setScrollState(container, { scrollTop: 0, scrollHeight: 99_999, clientHeight: 600 });

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    // Long glides outlive the flat 500ms lock; the glide target itself must
    // keep the spy quiet while the page passes mid-page positions.
    await new Promise((resolve) => setTimeout(resolve, 550));
    scrollTop = 1_500;
    setScrollState(container, { scrollTop, scrollHeight: 99_999, clientHeight: 600 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(view.getByTestId("settings-nav-storage").getAttribute("aria-current"), "location");
    assert.equal(view.getByTestId("settings-active-section-title").textContent, "数据与重置");

    // Landing on the target hands control back to the spy, which re-confirms
    // the clicked section.
    scrollTop = 5 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX;
    setScrollState(container, { scrollTop, scrollHeight: 99_999, clientHeight: 600 });
    await waitFor(() => {
      assert.equal(view.getByTestId("settings-nav-storage").getAttribute("aria-current"), "location");
    });
  });

  it("focusTab=projects stays pending without projects props, then lands when they arrive", async () => {
    stubApiFetch();
    let consumed = 0;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    const props = (withProjects: boolean) =>
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(SettingsView, {
          cliProbes: PROBES,
          onSelectTheme: () => {},
          focusTab: "projects" as SettingsTab,
          onFocusTabConsumed: () => {
            consumed += 1;
          },
          ...(withProjects
            ? { localHostname: "local", projects: [] as Project[], onRefreshWorkspace: () => {} }
            : {}),
        }),
      );
    const view = render(props(false));
    assert.equal(consumed, 0, "an unfulfillable request is not silently consumed");
    assert.equal(view.getByTestId("settings-nav-appearance").getAttribute("aria-current"), "location");
    assert.equal(scrollCalls.length, 0, "no jump is attempted for a missing section");
    assert.equal(view.queryByTestId("settings-projects-section"), null);

    // Projects props arrive on a later render: the pending request now applies.
    view.rerender(props(true));
    assert.equal(consumed, 1, "the request is consumed exactly when honored");
    const scrollTop = 0;
    installSectionGeometry(view, FULL_PAGE_IDS, () => scrollTop);
    assert.equal(view.getByTestId("settings-nav-projects").getAttribute("aria-current"), "location");
    await waitFor(() => {
      const last = scrollCalls[scrollCalls.length - 1];
      assert.ok(last);
      assert.equal(last.top, 1 * SECTION_SPACING_PX - SECTION_SCROLL_OFFSET_PX);
    });
  });

  it("falls back to scrollIntoView when scrollTo is missing and still mutes the spy through the lock window", async () => {
    stubApiFetch();
    const view = renderSettings();
    const container = view.getByTestId("settings-scroll-container") as HTMLElement;
    Object.defineProperty(container, "scrollTo", { configurable: true, value: undefined });
    const intoViewCalls: Array<{ behavior?: string; block?: string }> = [];
    const sessionsEl = view.getByTestId("settings-sessions-section") as HTMLElement;
    sessionsEl.scrollIntoView = (opts?: ScrollIntoViewOptions) => {
      intoViewCalls.push({ behavior: opts?.behavior, block: opts?.block });
    };
    let scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    fireEvent.click(view.getByTestId("settings-nav-sessions"));
    await waitFor(() => {
      assert.equal(intoViewCalls.length, 1);
      assert.equal(intoViewCalls[0].behavior, "smooth");
      assert.equal(intoViewCalls[0].block, "start");
    });

    // No glide target exists on this fallback path; the time lock alone must
    // keep the spy from stealing the highlight back mid-jump.
    scrollTop = 1_500;
    setScrollState(container, { scrollTop, scrollHeight: 99_999, clientHeight: 600 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(view.getByTestId("settings-nav-sessions").getAttribute("aria-current"), "location");
  });

  it("keeps the narrow-viewport strip scrolled to the active pill", async () => {
    stubApiFetch();
    const view = renderSettings();
    const pillCalls: Array<{ label: string; inline?: string; block?: string }> = [];
    view.container
      .querySelectorAll<HTMLElement>('nav[aria-label="设置分类"] button')
      .forEach((pill) => {
        pill.scrollIntoView = (opts?: ScrollIntoViewOptions) => {
          pillCalls.push({ label: pill.textContent ?? "", inline: opts?.inline, block: opts?.block });
        };
      });
    const scrollTop = 0;
    installSectionGeometry(view, NO_PROJECTS_IDS, () => scrollTop);

    fireEvent.click(view.getByTestId("settings-nav-storage"));
    await waitFor(() => {
      const last = pillCalls[pillCalls.length - 1];
      assert.ok(last, "active pill was revealed");
      assert.match(last.label, /数据与重置/);
      assert.equal(last.inline, "nearest");
      assert.equal(last.block, "nearest");
    });
  });
});
