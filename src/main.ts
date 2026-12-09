import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Text } from "@codemirror/state";
import { createEditor, highlightCode, type Problem } from "./editor";
import { insertItems, type FormatKind } from "./markdown-input";
import "./styles.css";

type ViewMode = "source" | "split" | "read";
type LineEnding = "LF" | "CRLF" | "CR";

interface FileData {
  text: string;
  lineEnding: string;
  bom: boolean;
}

interface Heading {
  level: number;
  text: string;
  line: number;
  id: string;
}

interface RenderedDocument {
  html: string;
  headings: Heading[];
  problems: Problem[];
}

interface DocumentState {
  path: string | null;
  savedText: string;
  lineEnding: LineEnding;
  bom: boolean;
}

interface Recovery extends DocumentState {
  text: string;
}

const starter = [
  "# Field notes", "", "Notes from the first offline test.", "", "## Setup", "",
  "```bash", "cargo run", "```", "", "## Next steps", "- [ ] Check export", "",
].join("\n");
const recoveryKey = "md-editor-viewer.recovery";
const themeKey = "md-editor-viewer.theme";
const preferencesKey = "md-editor-viewer.preferences";
const outlineKey = "md-editor-viewer.outline";
const markdownFilters = [{ name: "Markdown", extensions: ["md", "markdown", "mdown", "mkd"] }];
const imageFilters = [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }];
const imagePath = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const native = isTauri();

function element<T extends HTMLElement>(selector: string): T {
  const result = document.querySelector<T>(selector);
  if (!result) throw new Error(`Missing interface element: ${selector}`);
  return result;
}

const workspace = element<HTMLElement>(".workspace");
const filename = element("#file-name");
const notice = element("#notice");
const cursor = element("#cursor-position");
const lineEndingDisplay = element("#line-ending");
const outline = element("#outline");
const outlineHeading = element("#outline-heading");
const outlineButton = element<HTMLButtonElement>("#outline-toggle");
const preview = element("#preview");
const article = element(".prose");
const problemsPanel = element("#problems");
const problemsButton = element<HTMLButtonElement>("#problems-toggle");
const problemList = element("#problem-list");
const themeButton = element<HTMLButtonElement>("#theme-toggle");
const changeDialog = element<HTMLDialogElement>("#save-changes");
const preferencesDialog = element<HTMLDialogElement>("#preferences");
const smartTyping = element<HTMLInputElement>("#smart-typing");
const wrapLines = element<HTMLInputElement>("#wrap-lines");
const insertButton = element<HTMLButtonElement>("#insert-open");
const insertMenu = element<HTMLElement>("#insert-menu");
const editorHost = element<HTMLElement>("#editor");
const formattingBar = element<HTMLElement>("#formatting-bar");
const formatButtons = Array.from(formattingBar.querySelectorAll<HTMLButtonElement>("[data-format]"));
const formatToggles = formatButtons.filter(button => button.hasAttribute("aria-pressed"));
const fileButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".file-actions button"));
const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".view-actions button"));

let state: DocumentState = { path: null, savedText: starter, lineEnding: "LF", bom: false };
let mode: ViewMode = "split";
let revision = 0;
let renderTimer: number | undefined;
let recoveryTimer: number | undefined;
let fileOperationPending = false;
let allowClose = false;
let caption = "";
let savedDocument = Text.of(starter.split("\n"));
let previewHtml: string | undefined;
let previewDocument: Text | undefined;
let previewOutline = "";
let previewProblems = "";

const editor = createEditor(editorHost, {
  onChange() {
    updateFileMeta();
    scheduleRender();
    window.clearTimeout(recoveryTimer);
    recoveryTimer = window.setTimeout(storeRecovery, 350);
  },
  onCursor(line, column, formats) {
    cursor.textContent = `Ln ${line}, Col ${column}`;
    for (const button of formatToggles) {
      const active = String(formats.has(button.dataset.format!));
      if (button.getAttribute("aria-pressed") !== active) button.setAttribute("aria-pressed", active);
    }
  },
  onAttachImage() {
    attachImages();
  },
});

function announce(message: string) {
  notice.textContent = message;
}

function fileName(path: string | null) {
  return path?.split(/[\\/]/).pop() || "Untitled.md";
}

function normalizeLineEnding(lineEnding: string): LineEnding {
  const normalized = lineEnding.toUpperCase();
  return normalized === "CRLF" || normalized === "CR" ? normalized : "LF";
}

function isDirty() {
  return !editor.view.state.doc.eq(savedDocument);
}

function updateFileMeta() {
  const name = fileName(state.path);
  const dirty = isDirty();
  const title = `${dirty ? "• " : ""}${name} | MarkDownly - A MD viewer & editor`;
  const shownName = dirty ? `${name} •` : name;
  if (filename.textContent !== shownName) filename.textContent = shownName;
  if (filename.title !== (state.path ?? name)) filename.title = state.path ?? name;
  if (lineEndingDisplay.textContent !== state.lineEnding) lineEndingDisplay.textContent = state.lineEnding;
  const encoding = state.bom ? "UTF-8 with BOM" : "UTF-8";
  if (lineEndingDisplay.title !== encoding) lineEndingDisplay.title = encoding;
  if (title !== caption) {
    caption = title;
    document.title = title;
    if (native) void getCurrentWindow().setTitle(title).catch(() => {});
  }
}

function setTheme(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  if (native) void getCurrentWindow().setTheme(theme).catch(() => {});
  themeButton.title = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  themeButton.setAttribute("aria-pressed", String(theme === "dark"));
  try {
    localStorage.setItem(themeKey, theme);
  } catch {
    // The session can still use either theme without storage.
  }
}

function setOutline(expanded: boolean) {
  workspace.dataset.outline = expanded ? "expanded" : "collapsed";
  outline.hidden = !expanded;
  outlineHeading.hidden = !expanded;
  outlineButton.setAttribute("aria-expanded", String(expanded));
  const label = expanded ? "Collapse outline" : "Expand outline";
  outlineButton.setAttribute("aria-label", label);
  outlineButton.title = label;
  try {
    localStorage.setItem(outlineKey, expanded ? "expanded" : "collapsed");
  } catch {
    // The outline can still be toggled for this session.
  }
}

function setMode(next: ViewMode) {
  mode = next;
  workspace.dataset.mode = next;
  for (const button of modeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === next));
  }
}

function updatePreferences(persist: boolean) {
  editor.setSmartTyping(smartTyping.checked);
  editor.setWrap(wrapLines.checked);
  if (!persist) return;
  try {
    localStorage.setItem(preferencesKey, JSON.stringify({ smart: smartTyping.checked, wrap: wrapLines.checked }));
  } catch {
    // Options still apply to this session.
  }
}

function storeRecovery() {
  try {
    if (isDirty()) {
      localStorage.setItem(recoveryKey, JSON.stringify({ ...state, text: editor.getText() } satisfies Recovery));
    } else {
      localStorage.removeItem(recoveryKey);
    }
  } catch {
    // File operations remain available if the recovery draft exceeds storage quota.
  }
}

function readRecovery(): Recovery | null {
  try {
    const value = JSON.parse(localStorage.getItem(recoveryKey) ?? "null") as Recovery | null;
    if (
      value &&
      typeof value.text === "string" &&
      typeof value.savedText === "string" &&
      (value.path === null || typeof value.path === "string") &&
      typeof value.lineEnding === "string" &&
      typeof value.bom === "boolean"
    ) return { ...value, lineEnding: normalizeLineEnding(value.lineEnding) };
  } catch {
    // Ignore a draft this version cannot read.
  }
  return null;
}

function setDocument(text: string, next: DocumentState) {
  state = next;
  editor.setText(text);
  savedDocument = next.savedText === text ? editor.view.state.doc : Text.of(next.savedText.split("\n"));
  updateFileMeta();
  storeRecovery();
  previewProblems = "";
  setProblems([]);
  void renderNow();
}

function scheduleRender() {
  revision += 1;
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => void renderNow(), 140);
}

async function renderNow() {
  window.clearTimeout(renderTimer);
  const currentRevision = ++revision;
  const documentAtRender = editor.view.state.doc;
  try {
    const text = editor.getText();
    const rendered = native
      ? await invoke<RenderedDocument>("render_document", { text, path: state.path })
      : browserPreview(text);
    if (currentRevision !== revision) return;
    if (previewHtml !== rendered.html) {
      const active = document.activeElement;
      const focusedTask = active instanceof HTMLInputElement && article.contains(active)
        ? active.dataset : undefined;
      previewHtml = rendered.html;
      article.innerHTML = rendered.html;
      if (focusedTask?.taskLine && focusedTask.taskColumn) {
        const line = CSS.escape(focusedTask.taskLine);
        const column = CSS.escape(focusedTask.taskColumn);
        article.querySelector<HTMLInputElement>(`input[data-task-line="${line}"][data-task-column="${column}"]`)
          ?.focus({ preventScroll: true });
      }
      highlightPreview();
      if (!rendered.html && text.trim() === "") {
        const empty = document.createElement("p");
        empty.className = "empty-preview";
        empty.textContent = "Your preview will appear here.";
        article.append(empty);
      }
    }
    previewDocument = documentAtRender;
    const outlineKey = JSON.stringify(rendered.headings);
    if (outlineKey !== previewOutline) {
      previewOutline = outlineKey;
      updateOutline(rendered.headings);
    }
    const problemsKey = JSON.stringify(rendered.problems);
    if (problemsKey !== previewProblems) {
      previewProblems = problemsKey;
      setProblems(rendered.problems);
    }
  } catch (error) {
    if (currentRevision === revision) announce(`Preview unavailable. ${String(error)}`);
  }
}

const highlights = new Map<string, ReturnType<typeof highlightCode>>();
let cachedCodeLength = 0;

function highlightPreview() {
  for (const block of article.querySelectorAll<HTMLElement>("pre > code[class]")) {
    const language = Array.from(block.classList).find(name => name.startsWith("language-"))?.slice(9);
    const code = block.textContent;
    if (!language || !code) continue;
    if (code.length > 100_000) continue;
    const key = language + "\0" + code;
    let tokens = highlights.get(key);
    if (!tokens) {
      while (cachedCodeLength + key.length > 260_000 || highlights.size >= 48) {
        const oldest = highlights.keys().next().value;
        if (oldest === undefined) break;
        highlights.delete(oldest);
        cachedCodeLength -= oldest.length;
      }
      tokens = highlightCode(language, code);
      highlights.set(key, tokens);
      cachedCodeLength += key.length;
    }
    void tokens.then(spans => {
      if (!block.isConnected || !spans.length) return;
      applyHighlight(block, code, spans);
    }).catch(() => {});
  }
}

function applyHighlight(block: HTMLElement, code: string, spans: Awaited<ReturnType<typeof highlightCode>>) {
    const content = document.createDocumentFragment();
    let cursor = 0;
    for (const { from, to, className } of spans) {
      if (from > cursor) content.append(code.slice(cursor, from));
      const token = document.createElement("span");
      token.className = className;
      token.textContent = code.slice(from, to);
      content.append(token);
      cursor = to;
    }
    if (cursor < code.length) content.append(code.slice(cursor));
    block.replaceChildren(content);
}

function browserPreview(text: string): RenderedDocument {
  // This fixture lets the static app showcase its initial layout before Tauri starts.
  if (text !== starter) return { html: "", headings: [], problems: [] };
  return {
    html: '<h1 id="field-notes">Field notes</h1><p>Notes from the first offline test.</p>' +
      '<h2 id="setup">Setup</h2><pre><code class="language-bash">cargo run</code></pre>' +
      '<h2 id="next-steps">Next steps</h2><ul><li><input type="checkbox" disabled> Check export</li></ul>',
    headings: [
      { level: 1, text: "Field notes", line: 1, id: "field-notes" },
      { level: 2, text: "Setup", line: 5, id: "setup" },
      { level: 2, text: "Next steps", line: 11, id: "next-steps" },
    ],
    problems: [],
  };
}

function revealHeading(heading: Heading) {
  if (mode !== "source") revealAnchor(heading.id);
  if (mode !== "read") editor.goTo(heading.line, 1);
}

function revealAnchor(id: string) {
  const target = id ? article.querySelector(`[id="${CSS.escape(id)}"]`) : article.firstElementChild;
  target?.scrollIntoView({ block: "start" });
}

function updateOutline(headings: Heading[]) {
  const items = document.createDocumentFragment();
  if (headings.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No headings";
    items.append(empty);
  } else {
    const firstLevel = headings.reduce((level, heading) => Math.min(level, heading.level), 6);
    for (const heading of headings) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = heading.text;
      button.title = heading.text;
      button.style.setProperty("--depth", String(heading.level - firstLevel));
      button.addEventListener("click", () => revealHeading(heading));
      item.append(button);
      items.append(item);
    }
  }
  outline.replaceChildren(items);
}

function setProblems(problems: Problem[]) {
  editor.setProblems(problems);
  const counts = { error: 0, warning: 0, info: 0 };
  const items = document.createDocumentFragment();
  for (const problem of problems) {
    counts[problem.severity] += 1;
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.severity = problem.severity;
    button.append(problem.message);
    const location = document.createElement("span");
    location.className = "problem-location";
    location.textContent = `Line ${problem.line}, Col ${problem.column}`;
    button.append(location);
    button.addEventListener("click", () => {
      if (mode === "read") setMode("split");
      editor.goTo(problem.line, problem.column);
    });
    item.append(button);
    items.append(item);
  }
  if (!problems.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "No problems found.";
    items.append(item);
  }
  const summary = [
    counts.error ? `${counts.error} error${counts.error === 1 ? "" : "s"}` : "",
    counts.warning ? `${counts.warning} warning${counts.warning === 1 ? "" : "s"}` : "",
    counts.info ? `${counts.info} note${counts.info === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  problemsButton.textContent = summary.join(", ") || "No problems";
  problemsButton.dataset.severity = counts.error ? "error" : counts.warning ? "warning" : "";
  problemList.replaceChildren(items);
}

function toggleProblems(show: boolean) {
  problemsPanel.hidden = !show;
  problemsButton.setAttribute("aria-expanded", String(show));
}

async function saveCurrent(saveAs = false): Promise<boolean> {
  if (!native) {
    announce("Open the desktop app to save files.");
    return false;
  }
  const path = !saveAs && state.path ? state.path : await save({
    defaultPath: state.path ?? "Untitled.md",
    filters: markdownFilters,
  });
  if (!path) return false;
  const document = editor.view.state.doc;
  const text = editor.getText();
  const pathChanged = path !== state.path;
  await invoke("save_document", { path, text, lineEnding: state.lineEnding, bom: state.bom, previousPath: pathChanged ? state.path : null });
  state = { ...state, path, savedText: text };
  savedDocument = document;
  updateFileMeta();
  storeRecovery();
  if (pathChanged) void renderNow();
  announce(`Saved ${fileName(path)}.`);
  return true;
}

async function mayReplaceDocument(): Promise<boolean> {
  if (!isDirty()) return true;
  element("#save-changes-message").textContent = `Save the changes you made to ${fileName(state.path)}?`;
  changeDialog.returnValue = "cancel";
  const answer = new Promise<string>(resolve => {
    changeDialog.addEventListener("close", () => resolve(changeDialog.returnValue), { once: true });
  });
  changeDialog.showModal();
  switch (await answer) {
    case "save": return await saveCurrent() && !isDirty();
    case "discard": return true;
    default: return false;
  }
}

async function runFileOperation(operation: () => Promise<void>) {
  if (fileOperationPending) return;
  fileOperationPending = true;
  for (const button of fileButtons) button.disabled = true;
  try {
    await operation();
  } catch (error) {
    announce(String(error));
  } finally {
    fileOperationPending = false;
    for (const button of fileButtons) button.disabled = false;
  }
}

function newDocument() {
  void runFileOperation(async () => {
    if (!await mayReplaceDocument()) return;
    setDocument("", { path: null, savedText: "", lineEnding: "LF", bom: false });
    if (mode === "read") setMode("split");
    announce("New document.");
    editor.focus();
  });
}

function openDocument(requestedPath?: string) {
  void runFileOperation(async () => {
    if (!native) {
      announce("Open the desktop app to browse local files.");
      return;
    }
    const path = requestedPath ?? await open({ multiple: false, directory: false, filters: markdownFilters });
    if (typeof path !== "string") return;
    const data = await invoke<FileData>("open_document", { path });
    if (!await mayReplaceDocument()) return;
    setDocument(data.text, {
      path,
      savedText: data.text,
      lineEnding: normalizeLineEnding(data.lineEnding),
      bom: data.bom,
    });
    announce(`Opened ${fileName(path)}.`);
  });
}

function requestSave(saveAs = false) {
  void runFileOperation(async () => { await saveCurrent(saveAs); });
}

function findText() {
  if (mode === "read") setMode("split");
  editor.find();
}

type ImageSource = { path: string } | { blob: Blob };

function attachImages(sources?: ImageSource[]) {
  void runFileOperation(async () => {
    if (!native) {
      announce("Open the desktop app to attach images.");
      return;
    }
    const original = editor.view.state.doc;
    const selection = editor.view.state.selection.main;
    if (!sources) {
      const paths = await open({ multiple: true, directory: false, filters: imageFilters });
      if (!paths?.length) {
        editor.focus();
        return;
      }
      sources = paths.map(path => ({ path }));
    }
    if (!state.path && !await saveCurrent()) {
      editor.focus();
      return;
    }
    const document = state.path!;
    const attached: string[] = [];
    let errorText = "";
    for (const source of sources) {
      try {
        if ("path" in source) {
          attached.push(await invoke<string>("attach_image_file", { document, source: source.path }));
        } else {
          if (source.blob.size > 24 * 1024 * 1024) throw new Error("Select an image no larger than 24 MiB");
          const bytes = new Uint8Array(await source.blob.arrayBuffer());
          attached.push(await invoke<string>("attach_image_paste", bytes, {
            headers: { "md-document": encodeURIComponent(document) },
          }));
        }
      } catch (error) {
        errorText ||= String(error);
      }
    }
    if (attached.length) {
      if (mode === "read") setMode("split");
      const head = editor.view.state.selection.main.head;
      const insertion = editor.view.state.doc === original ? selection : { from: head, to: head };
      editor.insertImages(attached, { from: insertion.from, to: insertion.to });
    }
    announce(errorText ? `Some images could not be attached. ${errorText}` :
      attached.length === 1 ? "Image attached. Type to edit its alt text." : `${attached.length} images attached.`);
  });
}

function applyEditorFormat(kind: FormatKind | "attach") {
  if (kind === "attach") attachImages();
  else {
    if (mode === "read") setMode("split");
    if (!editor.insert(kind)) announce("Move outside the code block to insert Markdown.");
  }
}

let tabbableFormat = formatButtons[0];
for (const button of formatButtons) {
  button.tabIndex = button === tabbableFormat ? 0 : -1;
  button.addEventListener("focus", () => {
    tabbableFormat.tabIndex = -1;
    tabbableFormat = button;
    button.tabIndex = 0;
  });
  button.addEventListener("click", () => applyEditorFormat(button.dataset.format as FormatKind | "attach"));
}
formattingBar.addEventListener("keydown", event => {
  const index = formatButtons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  const last = formatButtons.length - 1;
  let next: number;
  switch (event.key) {
    case "ArrowLeft": next = index === 0 ? last : index - 1; break;
    case "ArrowRight": next = index === last ? 0 : index + 1; break;
    case "Home": next = 0; break;
    case "End": next = last; break;
    default: return;
  }
  event.preventDefault();
  formatButtons[next].focus();
});

for (const [kind, label, hint] of insertItems) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  button.textContent = label;
  if (hint) {
    const shortcut = document.createElement("span");
    shortcut.textContent = hint;
    shortcut.setAttribute("aria-hidden", "true");
    button.append(shortcut);
  }
  button.addEventListener("click", () => {
    insertMenu.hidePopover();
    applyEditorFormat(kind);
  });
  insertMenu.append(button);
}

insertMenu.addEventListener("beforetoggle", event => {
  if (event.newState !== "open") return;
  const anchor = insertButton.getBoundingClientRect();
  insertMenu.style.top = `${anchor.bottom + 5}px`;
  insertMenu.style.left = `${Math.max(4, Math.min(anchor.right - 205, window.innerWidth - 223))}px`;
  requestAnimationFrame(() => insertMenu.querySelector("button")?.focus());
});
insertMenu.addEventListener("keydown", event => {
  const items = Array.from(insertMenu.querySelectorAll("button"));
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const delta = event.key === "ArrowDown" ? 1 : -1;
  event.preventDefault();
  items[(current + delta + items.length) % items.length]?.focus();
});

editorHost.addEventListener("paste", event => {
  if (!native) return;
  const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  attachImages(files.map(blob => ({ blob })));
}, true);

element("#new-file").addEventListener("click", newDocument);
element("#open-file").addEventListener("click", () => openDocument());
element("#save-file").addEventListener("click", () => requestSave());
element("#save-as").addEventListener("click", () => requestSave(true));
element("#find-text").addEventListener("click", findText);
element("#preferences-open").addEventListener("click", () => preferencesDialog.showModal());
smartTyping.addEventListener("change", () => updatePreferences(true));
wrapLines.addEventListener("change", () => updatePreferences(true));
for (const button of modeButtons) {
  button.addEventListener("click", () => setMode(button.dataset.mode as ViewMode));
}
themeButton.addEventListener("click", () => {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});
outlineButton.addEventListener("click", () => setOutline(outline.hidden));
problemsButton.addEventListener("click", () => toggleProblems(problemsPanel.hidden));
element("#close-problems").addEventListener("click", () => {
  toggleProblems(false);
  problemsButton.focus();
});

document.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || changeDialog.open || preferencesDialog.open) return;
  switch (event.key.toLowerCase()) {
    case "n":
      event.preventDefault();
      newDocument();
      break;
    case "o":
      event.preventDefault();
      openDocument();
      break;
    case "s":
      event.preventDefault();
      requestSave(event.shiftKey);
      break;
    case "f":
      event.preventDefault();
      findText();
      break;
  }
});

preview.addEventListener("change", event => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.matches('input[type="checkbox"][data-task-line][data-task-column]')) return;
  const document = editor.view.state.doc;
  const line = Number(input.dataset.taskLine);
  const column = Number(input.dataset.taskColumn);
  if (
    document !== previewDocument || !Number.isSafeInteger(line) || line < 1 || line > document.lines
    || !Number.isSafeInteger(column) || column < 1
  ) {
    input.checked = !input.checked;
    return;
  }
  const source = document.line(line);
  let from = source.from;
  let characters = 1;
  for (const character of source.text) {
    if (characters >= column) break;
    from += character.length;
    characters += 1;
  }
  const marker = document.sliceString(from, from + 3);
  if (!/^\[[ xX]\]$/.test(marker)) {
    input.checked = !input.checked;
    return;
  }
  editor.view.dispatch({ changes: { from: from + 1, to: from + 2, insert: input.checked ? "x" : " " }, userEvent: "input" });
  // Toggling one marker leaves the other checkbox positions valid during the preview refresh.
  previewDocument = editor.view.state.doc;
  void renderNow();
});

preview.addEventListener("click", event => {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!link) return;
  event.preventDefault();
  const target = link.getAttribute("href") ?? "";
  if (target.startsWith("#")) {
    try {
      revealAnchor(decodeURIComponent(target.slice(1)));
    } catch {
      announce("The link contains an invalid anchor.");
    }
  } else if (/^(?:https?:|mailto:)/i.test(target)) {
    if (native) void openUrl(target).catch(error => announce(`Could not open link. ${String(error)}`));
    else window.open(target, "_blank", "noopener,noreferrer");
  } else {
    announce(target);
  }
});

window.addEventListener("pagehide", storeRecovery);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") storeRecovery();
});

if (native) {
  const win = getCurrentWindow();
  void win.onCloseRequested(event => {
    if (allowClose) return;
    if (!isDirty() && !fileOperationPending) return;
    event.preventDefault();
    void runFileOperation(async () => {
      if (!await mayReplaceDocument()) return;
      state.savedText = editor.getText();
      savedDocument = editor.view.state.doc;
      storeRecovery();
      allowClose = true;
      try {
        await win.close();
      } finally {
        allowClose = false;
      }
    });
  }).catch(error => announce(String(error)));
  void win.onDragDropEvent(event => {
    if (event.payload.type !== "drop") return;
    const path = event.payload.paths.find(file => /\.(md|markdown|mdown|mkd)$/i.test(file));
    if (path) {
      openDocument(path);
      return;
    }
    const images = event.payload.paths.filter(path => imagePath.test(path));
    if (!images.length) {
      announce("Drop a Markdown file or a PNG, JPEG, GIF, WebP, or SVG image.");
      return;
    }
    if (fileOperationPending) return;
    const ratio = window.devicePixelRatio;
    const coords = { x: event.payload.position.x / ratio, y: event.payload.position.y / ratio };
    if (document.elementFromPoint(coords.x, coords.y)?.closest("#editor")) {
      const at = editor.view.posAtCoords(coords);
      if (at !== null) editor.view.dispatch({ selection: { anchor: at } });
    }
    attachImages(images.map(path => ({ path })));
  }).catch(() => {});
}

try {
  const preference = localStorage.getItem(themeKey);
  setTheme(preference === "dark" ? "dark" : "light");
  setOutline(localStorage.getItem(outlineKey) !== "collapsed");
  const settings = JSON.parse(localStorage.getItem(preferencesKey) ?? "{}") as { smart?: boolean; wrap?: boolean };
  smartTyping.checked = settings.smart !== false;
  wrapLines.checked = settings.wrap !== false;
  updatePreferences(false);
} catch {
  // The markup supplies the default light theme.
}
const recovery = readRecovery();
if (recovery) {
  const { text, ...recoveredState } = recovery;
  setDocument(text, recoveredState);
  announce("Recovered your unsaved draft.");
} else {
  setDocument(starter, state);
}
