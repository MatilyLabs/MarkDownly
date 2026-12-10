import mermaidScript from "@mermaid-js/tiny/dist/mermaid.tiny.js?url&no-inline";
import frameScript from "./diagram-frame.js?url&no-inline";

let hostedFrame: Promise<HTMLIFrameElement> | undefined;
let nextId = 0;
const requests = new Map<number, { resolve(svg: string): void; reject(error: Error): void; timer: number }>();

function diagramFrame() {
  return hostedFrame ??= new Promise(resolve => {
    const frame = document.createElement("iframe");
    frame.className = "diagram-renderer";
    frame.title = "Mermaid diagram renderer";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.srcdoc = '<!doctype html><meta charset="UTF-8">' +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${location.origin}; style-src 'unsafe-inline'; img-src data:">` +
      `<body><script src="${new URL(mermaidScript, location.href).href}"></script>` +
      `<script src="${new URL(frameScript, location.href).href}"></script></body>`;
    window.addEventListener("message", event => {
      if (event.source !== frame.contentWindow || event.data?.kind !== "diagram-result") return;
      const request = requests.get(event.data.id);
      if (!request) return;
      requests.delete(event.data.id);
      window.clearTimeout(request.timer);
      if (typeof event.data.svg === "string") request.resolve(event.data.svg);
      else request.reject(new Error(event.data.error || "Mermaid could not render this diagram."));
    });
    frame.addEventListener("load", () => resolve(frame), { once: true });
    document.body.append(frame);
  });
}

async function renderDiagram(text: string, dark: boolean): Promise<string> {
  const frame = await diagramFrame();
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = window.setTimeout(() => {
      requests.delete(id);
      reject(new Error("Mermaid took too long to render this diagram."));
    }, 15_000);
    requests.set(id, { resolve, reject, timer });
    frame.contentWindow!.postMessage({ kind: "render-diagram", id, text, dark }, "*");
  });
}

const cache = new Map<string, Promise<string>>();
const figures = new WeakMap<HTMLElement, { dark: boolean; figure: HTMLElement; ready: Promise<void> }>();

export async function renderMermaid(root: HTMLElement, dark: boolean) {
  const jobs: Promise<void>[] = [];
  for (const block of root.querySelectorAll<HTMLElement>("pre > code.language-mermaid")) {
    const text = block.textContent ?? "";
    const pre = block.parentElement!;
    const existing = figures.get(pre);
    if (!text.trim()) continue;
    if (existing?.dark === dark) {
      jobs.push(existing.ready);
      continue;
    }
    const figure = existing?.figure ?? document.createElement("figure");
    if (!existing) {
      figure.className = "mermaid-preview";
      const source = pre.closest<HTMLElement>("[data-source-start]");
      if (source) {
        figure.dataset.sourceStart = source.dataset.sourceStart;
        figure.dataset.sourceEnd = source.dataset.sourceEnd;
      }
      pre.before(figure);
    }
    const current = { dark, figure, ready: Promise.resolve() };
    figures.set(pre, current);
    const key = (dark ? "dark:" : "light:") + text;
    const result = text.length > 40_000
      ? Promise.reject(new Error("This Mermaid diagram is too large."))
      : cachedDiagram(key, text, dark);
    current.ready = result.then(async svg => {
      if (!pre.isConnected || figures.get(pre) !== current) return;
      const drawing = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
      const width = Number(drawing.getAttribute("viewBox")?.trim().split(/[ ,]+/)[2]);
      const image = document.createElement("img");
      image.alt = drawing.querySelector("title")?.textContent?.trim() || "Mermaid diagram";
      if (width > 0 && Number.isFinite(width)) image.width = Math.ceil(width);
      image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      await image.decode();
      if (!pre.isConnected || figures.get(pre) !== current) return;
      figure.replaceChildren(image);
      pre.hidden = true;
    }).catch(error => {
      if (!pre.isConnected || figures.get(pre) !== current) return;
      const message = document.createElement("figcaption");
      message.textContent = (error instanceof Error ? error.message : "Invalid Mermaid diagram").split("\n")[0];
      figure.replaceChildren(message);
      pre.hidden = false;
    });
    jobs.push(current.ready);
  }
  await Promise.all(jobs);
}

function cachedDiagram(key: string, text: string, dark: boolean) {
  const existing = cache.get(key);
  if (existing) return existing;
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  const result = renderDiagram(text, dark);
  cache.set(key, result);
  return result;
}
