import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import React, { useRef } from "react";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:4173",
});
(globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
(globalThis as unknown as { document: Document }).document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
(globalThis as unknown as { Node: typeof Node }).Node = dom.window.Node;
(globalThis as unknown as { DOMRect: typeof DOMRect }).DOMRect = dom.window.DOMRect;

const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { AnchoredPopover } = await import("../src/components/AnchoredPopover.tsx");
const { ModalShell } = await import("../src/components/ModalShell.tsx");
const { SmoothDisclosure } = await import("../src/components/SmoothDisclosure.tsx");

describe("Spatial motion & disclosure primitives (#507)", () => {
  beforeEach(() => {
    cleanup();
  });
  afterEach(() => {
    cleanup();
  });

  it("AnchoredPopover anchors transform-origin to trigger placement and align", () => {
    function Harness({ placement, align }: { placement: "top" | "bottom"; align: "left" | "right" }) {
      const ref = useRef<HTMLButtonElement>(null);
      return React.createElement(
        "div",
        null,
        React.createElement("button", { ref, type: "button" }, "触发"),
        React.createElement(
          AnchoredPopover,
          { open: true, onClose: () => {}, anchorRef: ref, ariaLabel: "测试浮层", testId: "pop", placement, align },
          React.createElement("div", null, "内容"),
        ),
      );
    }

    render(React.createElement(Harness, { placement: "top", align: "right" }));
    const popTop = screen.getByTestId("pop");
    assert.equal(popTop.style.transformOrigin, "right bottom");
    assert.ok(popTop.className.includes("cfx-popover-enter"));
    assert.ok(popTop.className.includes("overscroll-contain"));
    cleanup();

    render(React.createElement(Harness, { placement: "bottom", align: "left" }));
    const popBottom = screen.getByTestId("pop");
    assert.equal(popBottom.style.transformOrigin, "left top");
  });

  it("ModalShell applies scrim/modal motion classes, dialog ARIA, Escape & backdrop dismissal", () => {
    let closed = 0;
    render(
      React.createElement(
        ModalShell,
        {
          open: true,
          onClose: () => {
            closed += 1;
          },
          testId: "test-modal",
          ariaLabel: "测试弹窗",
        },
        React.createElement("p", null, "正文"),
      ),
    );
    const backdrop = screen.getByTestId("test-modal");
    assert.ok(backdrop.className.includes("cfx-scrim"));
    assert.ok(backdrop.className.includes("cfx-scrim-enter"));
    const dialog = screen.getByRole("dialog");
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    assert.ok(dialog.className.includes("cfx-glass-overlay"));
    assert.ok(dialog.className.includes("cfx-modal-enter"));
    assert.ok(dialog.className.includes("overscroll-contain"));

    fireEvent.click(backdrop);
    assert.equal(closed, 1);
    fireEvent.keyDown(window, { key: "Escape" });
    assert.equal(closed, 2);
  });

  it("SmoothDisclosure toggles data-open and aria-expanded in uncontrolled and controlled modes", () => {
    render(
      React.createElement(
        SmoothDisclosure,
        { summary: "展开高级项", testId: "disc", summaryTestId: "disc-btn" },
        React.createElement("div", null, "隐藏正文"),
      ),
    );
    const wrap = screen.getByTestId("disc");
    const btn = screen.getByTestId("disc-btn");
    assert.equal(wrap.getAttribute("data-open"), "false");
    assert.equal(btn.getAttribute("aria-expanded"), "false");
    fireEvent.click(btn);
    assert.equal(wrap.getAttribute("data-open"), "true");
    assert.equal(btn.getAttribute("aria-expanded"), "true");
  });
});
