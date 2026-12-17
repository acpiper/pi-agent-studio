// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM, VirtualConsole } from "jsdom";

function setup(autoCollapse: boolean, autoCollapseWork = true) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e: any) => console.error("jsdomError:", e.message));
  const numeric: Record<string, string> = {
    PI_FONTSIZE_PLACEHOLDER: "13",
    PI_BG_OPACITY_PLACEHOLDER: "1",
    PI_WIDEMODE_PLACEHOLDER: "false",
    PI_AUTOCOLLAPSETHINKING_PLACEHOLDER: String(autoCollapse),
    PI_AUTOCOLLAPSEWORK_PLACEHOLDER: String(autoCollapseWork),
  };
  // jsdom does not run module scripts. The singlefile bundle has no imports, so it also runs as a
  // classic script once import.meta is stubbed and the script moves after the body (module scripts defer).
  const raw = readFileSync(resolve(process.cwd(), "src/chat/chat-dist.html"), "utf8").replace(
    /PI_[A-Z_]+_PLACEHOLDER/g,
    (m) => numeric[m] ?? "",
  );
  const open = '<script type="module" crossorigin>';
  const start = raw.indexOf(open);
  const end = raw.indexOf("</script>", start) + "</script>".length;
  const bundle = raw
    .slice(start, end)
    .replace(open, "<script>")
    .replaceAll("import.meta", '({ url: "" })');
  const html = (raw.slice(0, start) + raw.slice(end)).replace("</body>", () => bundle + "</body>");
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window: any) {
      window.acquireVsCodeApi = () => ({
        postMessage: () => {},
        getState: () => null,
        setState: () => {},
      });
      window.requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0);
      window.IntersectionObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      window.Element.prototype.scrollIntoView = () => {};
      window.cancelAnimationFrame = (id: any) => clearTimeout(id);
    },
  });
  return dom.window as any;
}

function dispatch(w: any, data: any) {
  w.dispatchEvent(new w.MessageEvent("message", { data }));
}

const history = [
  { role: "user", timestamp: 1000, content: "hi" },
  {
    role: "assistant",
    timestamp: 2000,
    content: [
      { type: "thinking", thinking: "pondering" },
      { type: "text", text: "done" },
    ],
  },
];

async function renderedThinkingOpen(w: any): Promise<boolean> {
  dispatch(w, { type: "messages", messages: history });
  await new Promise((r) => setTimeout(r, 80));
  const block = w.document.querySelector(".thinking-block");
  expect(block).not.toBeNull();
  return block.hasAttribute("open");
}

describe("thinking block auto-collapse", () => {
  it("collapses finished thinking blocks by default", async () => {
    expect(await renderedThinkingOpen(setup(true))).toBe(false);
  });

  it("keeps finished thinking blocks open when auto-collapse is disabled", async () => {
    expect(await renderedThinkingOpen(setup(false))).toBe(true);
  });

  it("applies a live autoCollapseThinking message", async () => {
    const w = setup(true);
    dispatch(w, { type: "autoCollapseThinking", value: false });
    expect(await renderedThinkingOpen(w)).toBe(true);
  });
});

const workHistory = [
  { role: "user", timestamp: 1000, content: "do it" },
  {
    role: "assistant",
    timestamp: 2000,
    content: [{ type: "toolCall", name: "read", id: "tc1", arguments: { path: "f" } }],
  },
  { role: "toolResult", toolCallId: "tc1", content: "ok" },
  { role: "assistant", timestamp: 3000, content: [{ type: "text", text: "done" }] },
];

async function renderedWorkOpen(w: any): Promise<boolean> {
  dispatch(w, { type: "messages", messages: workHistory });
  await new Promise((r) => setTimeout(r, 80));
  const block = w.document.querySelector(".work-block");
  expect(block).not.toBeNull();
  return block.hasAttribute("open");
}

describe("work summary auto-collapse", () => {
  it("collapses the work summary by default", async () => {
    expect(await renderedWorkOpen(setup(true, true))).toBe(false);
  });

  it("keeps the work summary open when auto-collapse is disabled", async () => {
    expect(await renderedWorkOpen(setup(true, false))).toBe(true);
  });

  it("applies a live autoCollapseWork message", async () => {
    const w = setup(true, true);
    dispatch(w, { type: "autoCollapseWork", value: false });
    expect(await renderedWorkOpen(w)).toBe(true);
  });
});
