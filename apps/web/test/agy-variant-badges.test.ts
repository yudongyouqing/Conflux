import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";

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
g.sessionStorage = dom.window.sessionStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.React = React;
g.IS_REACT_ACT_ENVIRONMENT = true;

const { cleanup, render } = await import("@testing-library/react");
const { RuntimeBadge, runtimeDisplayLabel, sourceVariantTag } = await import("../src/components/brand-icons.tsx");

describe("antigravity source variant labels and badges", () => {
  it("maps cli/app/ide variants to distinct display labels and tags", () => {
    assert.equal(runtimeDisplayLabel("antigravity", "antigravity-cli"), "AGY CLI");
    assert.equal(runtimeDisplayLabel("antigravity", "antigravity-app"), "AGY App");
    assert.equal(runtimeDisplayLabel("antigravity", "antigravity-ide"), "AGY IDE");
    assert.equal(runtimeDisplayLabel("antigravity", null), "Antigravity");
    assert.equal(sourceVariantTag("antigravity-cli"), "CLI");
    assert.equal(sourceVariantTag("antigravity-app"), "App");
    assert.equal(sourceVariantTag("antigravity-ide"), "IDE");
  });

  it("renders distinct badge labels for cli/app/ide sessions", () => {
    const view = render(
      React.createElement(
        "div",
        null,
        React.createElement(RuntimeBadge, { key: "cli", runtime: "antigravity", sourceVariant: "antigravity-cli" }),
        React.createElement(RuntimeBadge, { key: "app", runtime: "antigravity", sourceVariant: "antigravity-app" }),
        React.createElement(RuntimeBadge, { key: "ide", runtime: "antigravity", sourceVariant: "antigravity-ide" }),
      ),
    );
    const badges = [...view.container.querySelectorAll("[data-runtime-badge='antigravity']")];
    assert.equal(badges.length, 3);
    const labels = badges.map((el) => el.getAttribute("aria-label"));
    assert.deepEqual(labels, ["AGY CLI", "AGY App", "AGY IDE"]);
    assert.equal(new Set(labels).size, 3, "each variant must render a distinct badge label");
    cleanup();
  });
});
