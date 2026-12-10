import { syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";

type MediaKind = "link" | "image";
interface Fields {
  label: string;
  url: string;
  title: string;
  width: string;
  height: string;
}

function readMedia(view: EditorView, kind: MediaKind) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const empty = { label: "", url: "", title: "", width: "", height: "" };
  const text = ({ from, to }: { from: number; to: number }) => state.sliceDoc(from, to);
  const tree = syntaxTree(state);
  for (let node = tree.resolveInner(from, 1); node; node = node.parent!) {
    if (node.to < to) continue;
    if (node.name === "CodeBlock" || node.name === "FencedCode" || node.name === "InlineCode") return null;
    if (node.name === (kind === "link" ? "Link" : "Image")) {
      const [opening, closing, destination] = node.getChildren("LinkMark");
      const url = node.getChild("URL");
      if (!opening || !closing || !destination || text(destination) !== "(") return null;
      const labelSource = state.sliceDoc(opening.to, closing.from);
      const title = node.getChild("LinkTitle");
      return {
        from: node.from, to: node.to, editing: true, labelSource,
        fields: { ...empty, label: labelSource.replace(/\\([\\[\]])/g, "$1"),
          url: url ? text(url).replace(/^<(.*)>$/, "$1").replace(/\\([()])/g, "$1") : "",
          title: title ? text(title).slice(1, -1).replace(/\\(["\\])/g, "$1") : "" },
      };
    }
    if (kind === "image" && (node.name === "HTMLTag" || node.name === "HTMLBlock")) {
      const line = state.doc.lineAt(from);
      const start = Math.max(line.from, node.from);
      const source = state.sliceDoc(start, Math.min(line.to, node.to));
      const match = Array.from(source.matchAll(/<img\s+(?:"[^"]*"|'[^']*'|[^'">])*>/gi)).find(tag =>
        start + tag.index <= from && start + tag.index + tag[0].length >= to);
      if (!match) continue;
      const inert = document.createElement("template");
      inert.innerHTML = match[0];
      const image = inert.content.querySelector("img");
      if (!image) continue;
      const attr = (name: string) => image.getAttribute(name) ?? "";
      const fields = { label: attr("alt"), url: attr("src"), title: attr("title"), width: attr("width"), height: attr("height") };
      return { from: start + match.index, to: start + match.index + match[0].length, editing: true, labelSource: null, fields };
    }
  }
  return { from, to, editing: false, labelSource: null, fields: { ...empty, label: text({ from, to }).replace(/\s+/g, " ") } };
}

function htmlAttribute(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function serialize(kind: MediaKind, fields: Fields, labelSource: string | null = null) {
  const { url, label, title, width, height } = fields;
  if (kind === "image" && (width || height)) {
    const attrs = { src: url, alt: label, title, width, height };
    return "<img " + Object.entries(attrs).filter(([key, value]) => key === "alt" || value)
      .map(([key, value]) => `${key}="${htmlAttribute(value)}"`).join(" ") + ">";
  }
  const destination = url.replace(/</g, "%3C").replace(/>/g, "%3E");
  const labelText = labelSource ?? (label || (kind === "link" ? url : "")).replace(/[\\[\]]/g, "\\$&");
  const titleText = title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
  return `${kind === "image" ? "!" : ""}[${labelText}](${/[\s()]/.test(destination) ? `<${destination}>` : destination}${titleText})`;
}

function validLocation(kind: MediaKind, url: string) {
  if (!url || /[\\\u0000-\u001f\u007f]/.test(url) || url.startsWith("/")) return false;
  const scheme = /^([\w+.-]+):/.exec(url)?.[1].toLowerCase();
  return !scheme || (kind === "image" ? ["https", "data"].includes(scheme) : ["http", "https", "mailto"].includes(scheme));
}

interface MediaOptions {
  view: EditorView;
  anchor: HTMLElement;
  chooseImage(): Promise<string | null>;
  attachImage(path: string): Promise<string | null>;
  previewImage(markdown: string): Promise<string | null>;
  canBrowse: boolean;
  announce(message: string): void;
}

export function createMediaEditor(options: MediaOptions) {
  const dialog = document.querySelector<HTMLDialogElement>("#media-editor")!;
  const control = <T extends HTMLElement>(id: string) => dialog.querySelector<T>("#media-" + id)!;
  const form = dialog.querySelector("form")!;
  const label = control<HTMLInputElement>("label");
  const url = control<HTMLInputElement>("url");
  const title = control<HTMLInputElement>("link-title");
  const width = control<HTMLInputElement>("width");
  const height = control<HTMLInputElement>("height");
  const browse = control<HTMLButtonElement>("browse");
  const remove = control<HTMLButtonElement>("remove");
  const apply = control<HTMLButtonElement>("apply");
  const cancel = control<HTMLButtonElement>("cancel");
  const preview = control<HTMLImageElement>("preview");
  const error = control("error");
  const { view } = options;
  let active: { kind: MediaKind; range: NonNullable<ReturnType<typeof readMedia>>; document: typeof view.state.doc } | null = null;
  let localFile: string | null = null;
  let busy = false;
  let previewRevision = 0;
  let previewTimer: number | undefined;

  function fields(): Fields {
    return { label: label.value, url: url.value.trim(), title: title.value, width: width.value, height: height.value };
  }

  function setError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function queuePreview() {
    const revision = ++previewRevision;
    window.clearTimeout(previewTimer);
    preview.hidden = true;
    preview.removeAttribute("src");
    const data = fields();
    if (active?.kind !== "image" || localFile || !validLocation("image", data.url)) return;
    previewTimer = window.setTimeout(async () => {
      const src = await options.previewImage(serialize("image", data)).catch(() => null);
      if (src && revision === previewRevision && dialog.open) preview.src = src;
    }, 220);
  }

  function updateDocument(insert: string) {
    if (!active || view.state.doc !== active.document) {
      setError("The document changed. Reopen this panel to continue.");
      return;
    }
    const { from, to } = active.range;
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: "input.complete" });
    dialog.close();
  }

  function setBusy(value: boolean) {
    busy = value;
    apply.disabled = cancel.disabled = browse.disabled = value;
  }

  browse.addEventListener("click", async () => {
    try {
      const selected = await options.chooseImage();
      if (!selected || !dialog.open) return;
      localFile = selected;
      url.value = selected.split(/[\\/]/).pop() ?? selected;
      queuePreview();
    } catch (failure) {
      setError(String(failure));
    }
  });
  url.addEventListener("input", () => {
    localFile = null;
    setError();
    queuePreview();
  });
  preview.addEventListener("load", () => { preview.hidden = false; });
  preview.addEventListener("error", () => { preview.hidden = true; });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    active = null;
    queuePreview();
    view.focus();
  });
  remove.addEventListener("click", () => {
    if (active && !busy) updateDocument(active.range.labelSource ?? label.value);
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const target = active;
    if (!target || busy) return;
    const data = fields();
    if (!localFile && !validLocation(target.kind, data.url)) {
      setError(target.kind === "image" ? "Enter an HTTPS image URL or a relative image path." : "Enter a web URL, email link, or relative path.");
      url.focus();
      return;
    }
    if (localFile) {
      setBusy(true);
      try {
        const path = await options.attachImage(localFile);
        if (!path) return;
        data.url = path;
      } catch (failure) {
        setError(String(failure));
        return;
      } finally {
        setBusy(false);
      }
    }
    const labelSource = data.label === target.range.fields.label ? target.range.labelSource : null;
    updateDocument(serialize(target.kind, data, labelSource));
  });

  return (kind: MediaKind) => {
    if (dialog.open) return;
    const range = readMedia(view, kind);
    if (!range) {
      options.announce("Place the cursor in Markdown text or an inline link or image.");
      return;
    }
    active = { kind, range, document: view.state.doc };
    localFile = null;
    const image = kind === "image";
    control("title").textContent = `${range.editing ? "Edit" : "Insert"} ${kind}`;
    control("label-caption").textContent = image ? "Alt text" : "Link text";
    control("dimensions").hidden = !image;
    browse.hidden = !image || !options.canBrowse;
    remove.hidden = image || !range.editing;
    apply.textContent = range.editing ? "Apply" : "Insert";
    ({ label: label.value, url: url.value, title: title.value, width: width.value, height: height.value } = range.fields);
    setError();
    const anchor = options.anchor.getBoundingClientRect();
    dialog.style.setProperty("--media-top", `${Math.min(anchor.bottom + 6, window.innerHeight / 3)}px`);
    dialog.style.setProperty("--media-left", `${Math.max(8, Math.min(anchor.left + 12, window.innerWidth - 376))}px`);
    dialog.showModal();
    url.focus();
    url.select();
    queuePreview();
  };
}
