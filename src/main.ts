import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Text, type EditorState } from "@codemirror/state";
import { createEditor, highlightCode, type Problem } from "./editor";
import { highlightColors, insertItems, type FormatKind } from "./markdown-input";
import { renderDiagrams, renderMath } from "./rich-preview";
import { createMediaEditor } from "./media-editor";
import { setupAbout } from "./about";
import "./styles.css";

type ViewMode = "source" | "split" | "read";
type LineEnding = "LF" | "CRLF" | "CR";

interface FileData {
  text: string;
  lineEnding: string;
  lineEndings: string | null;
  bom: boolean;
  version: string;
}

interface Destination {
  version: string | null;
  sameFile: boolean;
}

type SaveOutcome = { status: "saved"; version: string }
  | { status: "conflict"; version: string | null; diskText: string | null };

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
  lineEndings: string | null;
  bom: boolean;
  version: string | null;
}

interface Recovery extends DocumentState {
  text: string;
  draftLineEndings: string | null;
}

interface DocumentTab {
  id: number;
  state: DocumentState;
  contents: string | EditorState;
  savedDocument: Text;
  draftLineEndings: string | null;
  mode: ViewMode;
  sourceScroll: number;
  sourceLeft: number;
  previewScroll: number;
  identity: string | null;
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
const conflictDialog = element<HTMLDialogElement>("#save-conflict");
const reloadButton = element<HTMLButtonElement>("#reload-file");
const preferencesDialog = element<HTMLDialogElement>("#preferences");
const smartTyping = element<HTMLInputElement>("#smart-typing");
const wrapLines = element<HTMLInputElement>("#wrap-lines");
const insertButton = element<HTMLButtonElement>("#insert-open");
const insertMenu = element<HTMLElement>("#insert-menu");
const highlightButton = element<HTMLButtonElement>("#highlight-open");
const highlightMenu = element<HTMLElement>("#highlight-menu");
const editorHost = element<HTMLElement>("#editor");
const formattingBar = element<HTMLElement>("#formatting-bar");
const toolbarButtons = Array.from(formattingBar.querySelectorAll<HTMLButtonElement>("button"));
const formatButtons = Array.from(formattingBar.querySelectorAll<HTMLButtonElement>("[data-format]"));
const formatToggles = formatButtons.filter(button => button.hasAttribute("aria-pressed"));
const undoButton = element<HTMLButtonElement>("#undo-edit");
const redoButton = element<HTMLButtonElement>("#redo-edit");
let tabbableFormat = formatButtons[0];
const fileButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".file-actions button"));
const tabList = element("#document-tabs");
const tabs: DocumentTab[] = [];
let activeTab: DocumentTab | undefined;
let nextTabId = 1;
const viewSwitcher = element("#view-switcher");
const modeButtons = Array.from(viewSwitcher.querySelectorAll("button"));

let state: DocumentState = { path: null, savedText: starter, lineEnding: "LF", lineEndings: null, bom: false, version: null };
let draftLineEndings: string | null = null;
let mode: ViewMode = "split";
let revision = 0;
let renderTimer: number | undefined;
let rendering = false;
let renderQueued = false;
let previewRender: Promise<void> = Promise.resolve();
let previewAssets: Promise<unknown> = Promise.resolve();
let pendingAnchor: string | null = null;
let pendingPreviewScroll: number | null = null;
const pendingOpen: string[] = [];
let recoveryTimer: number | undefined;
let fileOperationPending = false;
let discardRecoveryForUpdate = false;
let allowClose = false;
let caption = "";
let savedDocument = Text.of(starter.split("\n"));
let previewHtml: string | undefined;
let previewDocument: Text | undefined;
let previewOutline = "";
let previewProblems = "";

const editor = createEditor(editorHost, {
  onChange(update) {
    if (update.state.doc.eq(savedDocument)) {
      draftLineEndings = state.lineEndings;
    } else if (draftLineEndings !== null) {
      const endings = draftLineEndings;
      const original = update.startState.doc;
      const defaultEnding = { LF: "l", CRLF: "w", CR: "c" }[state.lineEnding];
      let next = "";
      let cursor = 0;
      update.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
        const first = original.lineAt(from).number - 1;
        const last = original.lineAt(to).number - 1;
        if (first === last && inserted.lines === 1) return;
        const count = inserted.lines - 1;
        const preserved = Math.min(last - first, count);
        next += endings.slice(cursor, first + preserved) + defaultEnding.repeat(count - preserved);
        cursor = last;
      });
      draftLineEndings = next + endings.slice(cursor);
    }
    updateFileMeta();
    scheduleRender();
    window.clearTimeout(recoveryTimer);
    recoveryTimer = window.setTimeout(storeRecovery, 350);
  },
  onHistory(canUndo, canRedo) {
    if (undoButton.disabled === canUndo) undoButton.disabled = !canUndo;
    if (redoButton.disabled === canRedo) redoButton.disabled = !canRedo;
    if (tabbableFormat.disabled) {
      tabbableFormat.tabIndex = -1;
      tabbableFormat = formatButtons[0];
      tabbableFormat.tabIndex = 0;
    }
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
  onEditLink() {
    applyEditorFormat("link");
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
  reloadButton.disabled = fileOperationPending || !state.path;
  const title = `${dirty ? "• " : ""}${name} | MarkDownly - A tiny MD viewer and editor`;
  const shownName = dirty ? `${name} •` : name;
  if (filename.textContent !== shownName) filename.textContent = shownName;
  if (filename.title !== (state.path ?? name)) filename.title = state.path ?? name;
  if (lineEndingDisplay.textContent !== state.lineEnding) lineEndingDisplay.textContent = state.lineEnding;
  const encoding = state.bom ? "UTF-8 with BOM" : "UTF-8";
  if (lineEndingDisplay.title !== encoding) lineEndingDisplay.title = encoding;
  if (activeTab) updateTabLabel(activeTab, state.path, dirty);
  if (title !== caption) {
    caption = title;
    document.title = title;
    if (native) void getCurrentWindow().setTitle(title).catch(() => {});
  }
}

function tabIsDirty(tab: DocumentTab) {
  return tab === activeTab ? isDirty() : typeof tab.contents === "string"
    ? tab.contents !== tab.state.savedText : !tab.contents.doc.eq(tab.savedDocument);
}

function updateTabLabel(tab: DocumentTab, path: string | null, dirty: boolean) {
  const button = document.getElementById(`document-tab-${tab.id}`);
  if (!button) return;
  const name = fileName(path);
  const label = dirty ? `• ${name}` : name;
  if (button.textContent !== label) button.textContent = label;
  button.title = path ?? name;
  button.setAttribute("aria-label", dirty ? `${name}, unsaved changes` : name);
  button.nextElementSibling?.setAttribute("aria-label", `Close ${name}`);
}

function renderTabs(focus = false) {
  tabList.replaceChildren(...tabs.map(tab => {
    const item = document.createElement("div");
    item.className = "document-tab";
    item.setAttribute("role", "presentation");
    const label = document.createElement("button");
    label.id = `document-tab-${tab.id}`;
    label.type = "button";
    label.setAttribute("role", "tab");
    label.setAttribute("aria-controls", "document-panel");
    label.setAttribute("aria-selected", String(tab === activeTab));
    label.tabIndex = tab === activeTab ? 0 : -1;
    label.addEventListener("click", () => {
      if (!fileOperationPending && tab !== activeTab) activateTab(tab, true);
    });
    label.addEventListener("keydown", event => {
      const at = tabs.indexOf(tab);
      const to = event.key === "ArrowRight" ? (at + 1) % tabs.length
        : event.key === "ArrowLeft" ? (at + tabs.length - 1) % tabs.length
        : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
      if (to === -1 || fileOperationPending) return;
      event.preventDefault();
      activateTab(tabs[to], true);
    });
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.textContent = "×";
    close.title = "Close tab (Ctrl+W)";
    close.tabIndex = tab === activeTab ? 0 : -1;
    close.addEventListener("click", () => closeTab(tab));
    item.append(label, close);
    return item;
  }));
  for (const tab of tabs) {
    updateTabLabel(tab, tab === activeTab ? state.path : tab.state.path, tabIsDirty(tab));
  }
  const activeButton = tabList.querySelector<HTMLButtonElement>('[aria-selected="true"]');
  if (activeButton) {
    if (focus) activeButton.focus({ preventScroll: true });
    activeButton.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function snapshotActive() {
  if (!activeTab) return;
  activeTab.state = state;
  activeTab.contents = editor.view.state;
  activeTab.savedDocument = savedDocument;
  activeTab.draftLineEndings = draftLineEndings;
  activeTab.mode = mode;
  activeTab.sourceScroll = editor.view.scrollDOM.scrollTop;
  activeTab.sourceLeft = editor.view.scrollDOM.scrollLeft;
  activeTab.previewScroll = pendingPreviewScroll ?? preview.scrollTop;
}

function activateTab(tab: DocumentTab, focus = false) {
  if (activeTab === tab) return;
  snapshotActive();
  activeTab = tab;
  state = tab.state;
  savedDocument = tab.savedDocument;
  draftLineEndings = tab.draftLineEndings;
  pendingAnchor = null;
  pendingPreviewScroll = tab.previewScroll;
  previewDocument = undefined;
  editor.setText(tab.contents);
  setMode(tab.mode);
  previewProblems = "";
  setProblems([]);
  updateFileMeta();
  renderTabs(focus);
  editor.view.requestMeasure({
    read: () => activeTab === tab,
    write: current => {
      if (!current || activeTab !== tab) return;
      editor.view.scrollDOM.scrollTop = tab.sourceScroll;
      editor.view.scrollDOM.scrollLeft = tab.sourceLeft;
    },
  });
  renderNow();
}

function makeTab(text: string, document: DocumentState, endings = document.lineEndings): DocumentTab {
  return {
    id: nextTabId++, state: document, contents: text, savedDocument: Text.of(document.savedText.split("\n")),
    draftLineEndings: endings, mode: "split", sourceScroll: 0, sourceLeft: 0, previewScroll: 0, identity: null,
  };
}

function blankTab(text = "") {
  return makeTab(text, { path: null, savedText: text, lineEnding: "LF", lineEndings: null, bom: false, version: null });
}

function setTheme(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  if (mode !== "source") renderDiagrams(article, theme === "dark");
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
  const previewWasHidden = mode === "source";
  mode = next;
  workspace.dataset.mode = next;
  viewSwitcher.dataset.mode = next;
  for (const button of modeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === next));
  }
  if (previewWasHidden && next !== "source") {
    renderDiagrams(article, document.documentElement.dataset.theme === "dark");
    renderNow();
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
    snapshotActive();
    const dirtyTabs = tabs.filter(tabIsDirty);
    if (dirtyTabs.length && !discardRecoveryForUpdate) {
      const drafts: Recovery[] = dirtyTabs.map(tab => ({
        ...tab.state, text: typeof tab.contents === "string" ? tab.contents : tab.contents.doc.toString(),
        draftLineEndings: tab.draftLineEndings,
      }));
      localStorage.setItem(recoveryKey, JSON.stringify({
        drafts, active: activeTab ? dirtyTabs.indexOf(activeTab) : 0,
      }));
    } else {
      localStorage.removeItem(recoveryKey);
    }
  } catch {
    // File operations remain available if the recovery draft exceeds storage quota.
  }
}

function validateRecovery(value: Recovery | null): Recovery | null {
    if (
      value &&
      typeof value.text === "string" &&
      typeof value.savedText === "string" &&
      (value.path === null || typeof value.path === "string") &&
      typeof value.lineEnding === "string" &&
      typeof value.bom === "boolean"
    ) {
      const validEndings = (map: unknown, text: string) =>
        typeof map === "string" && /^[lwc]*$/.test(map) && map.length === text.split("\n").length - 1 ? map : null;
      return {
        ...value,
        lineEnding: normalizeLineEnding(value.lineEnding),
        lineEndings: validEndings(value.lineEndings, value.savedText),
        draftLineEndings: validEndings(value.draftLineEndings, value.text),
        version: typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version) ? value.version : null,
      };
    }
  return null;
}

function readRecovery() {
  try {
    const value = JSON.parse(localStorage.getItem(recoveryKey) ?? "null");
    if (Array.isArray(value?.drafts)) {
      const drafts = (value.drafts as Recovery[]).map(validateRecovery).filter(draft => draft !== null);
      return { drafts, active: drafts.length && Number.isInteger(value.active) ? Math.max(0, Math.min(value.active, drafts.length - 1)) : 0 };
    }
    const legacy = validateRecovery(value);
    return { drafts: legacy ? [legacy] : [], active: 0 };
  } catch {
    return { drafts: [], active: 0 };
  }
}

function setDocument(text: string, next: DocumentState, currentEndings = next.lineEndings) {
  state = next;
  pendingAnchor = null;
  pendingPreviewScroll = 0;
  draftLineEndings = currentEndings;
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
  renderQueued = false;
  window.clearTimeout(renderTimer);
  const largeDocument = editor.view.state.doc.length >= 512 * 1024;
  renderTimer = window.setTimeout(() => {
    renderTimer = undefined;
    enqueueRender();
  }, mode === "source" ? 400 : largeDocument ? 280 : 140);
}

function renderNow() {
  revision += 1;
  window.clearTimeout(renderTimer);
  renderTimer = undefined;
  enqueueRender();
}

function enqueueRender() {
  if (rendering) {
    renderQueued = true;
    return;
  }
  renderQueued = false;
  rendering = true;
  previewRender = renderLatest();
}

async function renderLatest() {
  const currentRevision = revision;
  const documentAtRender = editor.view.state.doc;
  try {
    const text = editor.getText();
    const rendered = native
      ? await invoke<RenderedDocument>("render_document", { text, path: state.path })
      : browserPreview(text);
    if (currentRevision !== revision) return;
    if (mode !== "source" && previewHtml !== rendered.html) {
      const active = document.activeElement;
      const focusedTask = active instanceof HTMLInputElement && article.contains(active)
        ? active.dataset : undefined;
      previewHtml = rendered.html;
      article.innerHTML = rendered.html;
      labelCallouts();
      if (focusedTask?.taskLine && focusedTask.taskColumn) {
        const line = CSS.escape(focusedTask.taskLine);
        const column = CSS.escape(focusedTask.taskColumn);
        article.querySelector<HTMLInputElement>(`input[data-task-line="${line}"][data-task-column="${column}"]`)
          ?.focus({ preventScroll: true });
      }
      previewAssets = Promise.all([
        highlightPreview(),
        renderMath(article),
        renderDiagrams(article, document.documentElement.dataset.theme === "dark"),
      ]);
      if (!rendered.html && text.trim() === "") {
        const empty = document.createElement("p");
        empty.className = "empty-preview";
        empty.textContent = "Your preview will appear here.";
        article.append(empty);
      }
    }
    if (mode !== "source") {
      previewDocument = documentAtRender;
      if (pendingPreviewScroll !== null) {
        preview.scrollTop = pendingPreviewScroll;
        pendingPreviewScroll = null;
      }
      if (pendingAnchor !== null) {
        revealAnchor(pendingAnchor);
        pendingAnchor = null;
      }
    }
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
  } finally {
    rendering = false;
    if (renderQueued) enqueueRender();
  }
}

const highlights = new Map<string, ReturnType<typeof highlightCode>>();
let cachedCodeLength = 0;

function highlightPreview() {
  const jobs: Promise<void>[] = [];
  for (const block of article.querySelectorAll<HTMLElement>("pre > code[class]")) {
    const language = Array.from(block.classList).find(name => name.startsWith("language-"))?.slice(9);
    const code = block.textContent;
    if (!language || language === "mermaid" || !code) continue;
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
    jobs.push(tokens.then(spans => {
      if (!block.isConnected || !spans.length) return;
      applyHighlight(block, code, spans);
    }).catch(() => {}));
  }
  return Promise.all(jobs);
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

function labelCallouts() {
  for (const label of ["Note", "Tip", "Important", "Warning", "Caution"]) {
    for (const quote of article.querySelectorAll("blockquote.markdown-alert-" + label.toLowerCase())) {
      const heading = document.createElement("p");
      heading.className = "callout-title";
      heading.textContent = label;
      quote.prepend(heading);
    }
  }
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

async function selectSaveDestination(copyOf?: string) {
  const defaultPath = copyOf ? copyOf.replace(/(\.[^./\\]+)?$/, " copy$1") : state.path ?? "Untitled.md";
  const path = await save({ defaultPath, filters: markdownFilters });
  if (!path) return null;
  const info = await invoke<Destination>("inspect_destination", { path, currentPath: state.path });
  if (!info.sameFile) {
    const other = await findOpenTab(path, await documentIdentity(path));
    if (other && other !== activeTab) {
      announce("That file is already open in another tab.");
      return null;
    }
  }
  if (copyOf) {
    const original = await invoke<Destination>("inspect_destination", { path, currentPath: copyOf });
    if (info.sameFile || original.sameFile) {
      announce("Choose a different filename for the copy.");
      return null;
    }
  }
  return { path, version: info.sameFile ? state.version : info.version, sameFile: info.sameFile };
}

function resolveSaveConflict(path: string, conflict: Extract<SaveOutcome, { status: "conflict" }>, draft: string) {
  element("#save-conflict-message").textContent = conflict.version === null
    ? `${fileName(path)} was removed or moved on disk.`
    : `${fileName(path)} has changed since MarkDownly last read it.`;
  element<HTMLDetailsElement>("#conflict-compare").open = false;
  element<HTMLTextAreaElement>("#conflict-disk").value = conflict.diskText ?? "No readable text on disk.";
  element<HTMLTextAreaElement>("#conflict-draft").value = draft;
  const answer = new Promise<string>(resolve => {
    conflictDialog.addEventListener("close", () => resolve(conflictDialog.returnValue), { once: true });
  });
  conflictDialog.returnValue = "cancel";
  conflictDialog.showModal();
  return answer;
}

async function saveCurrent(saveAs = false): Promise<boolean> {
  if (!native) {
    announce("Open the desktop app to save files.");
    return false;
  }
  let destination = !saveAs && state.path
    ? { path: state.path, version: state.version, sameFile: true }
    : await selectSaveDestination();
  while (destination) {
    const { path, version, sameFile } = destination;
    const document = editor.view.state.doc;
    const text = editor.getText();
    const lineEndings = document.eq(savedDocument) ? state.lineEndings : draftLineEndings;
    const outcome = await invoke<SaveOutcome>("save_document", {
      request: {
        path, text, lineEndings, lineEnding: state.lineEnding, bom: state.bom,
        previousPath: sameFile ? null : state.path, expectedVersion: version,
      },
    });
    if (outcome.status === "saved") {
      const pathChanged = path !== state.path;
      state = { ...state, path, savedText: text, lineEndings, version: outcome.version };
      savedDocument = document;
      if (activeTab && pathChanged) activeTab.identity = await documentIdentity(path);
      updateFileMeta();
      storeRecovery();
      if (pathChanged) renderNow();
      announce(`Saved ${fileName(path)}.`);
      return true;
    }
    const action = await resolveSaveConflict(path, outcome, text);
    if (action === "overwrite") destination = { path, version: outcome.version, sameFile };
    else if (action === "copy") destination = await selectSaveDestination(path);
    else return false;
  }
  return false;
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

async function mayCloseAllTabs() {
  const original = activeTab;
  for (const tab of tabs) {
    if (!tabIsDirty(tab)) continue;
    activateTab(tab);
    if (!await mayReplaceDocument()) {
      if (original) activateTab(original);
      return false;
    }
  }
  return true;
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
    reloadButton.disabled = !state.path;
    openNextRequestedFile();
  }
}

function newDocument() {
  void runFileOperation(async () => {
    const tab = blankTab();
    tabs.push(tab);
    activateTab(tab);
    announce("New document.");
    editor.focus();
  });
}

function closeTab(tab = activeTab) {
  if (!tab) return;
  void runFileOperation(async () => {
    const original = activeTab;
    const index = tabs.indexOf(tab);
    if (index === -1) return;
    if (tabIsDirty(tab)) {
      activateTab(tab);
      if (!await mayReplaceDocument()) {
        if (original) activateTab(original, true);
        return;
      }
    }
    tabs.splice(index, 1);
    if (!tabs.length) tabs.push(blankTab());
    const next = original && original !== tab ? original : tabs[Math.min(index, tabs.length - 1)];
    if (next === activeTab) renderTabs(true);
    else activateTab(next, true);
    storeRecovery();
  });
}

function loadDocument(path: string, data: FileData) {
  setDocument(data.text, {
    path, savedText: data.text, lineEnding: normalizeLineEnding(data.lineEnding),
    lineEndings: data.lineEndings, bom: data.bom, version: data.version,
  });
}

async function documentIdentity(path: string) {
  return invoke<string>("document_identity", { path }).catch(() => path);
}

async function findOpenTab(path: string, identity: string) {
  for (const tab of tabs) {
    const tabPath = tab === activeTab ? state.path : tab.state.path;
    if (!tabPath) continue;
    if (tabPath === path) return tab;
    tab.identity ??= await documentIdentity(tabPath);
    if (tab.identity === identity) return tab;
  }
}

function openDocument(requestedPaths?: string | string[], relative?: { path: string; anchor: string }) {
  void runFileOperation(async () => {
    if (!native) {
      announce("Open the desktop app to browse local files.");
      return;
    }
    if (relative && !state.path) {
      announce("Save the current document to open relative links.");
      return;
    }
    const result = relative
      ? await invoke<string>("resolve_markdown_link", { document: state.path, relative: relative.path })
      : requestedPaths ?? await open({ multiple: true, directory: false, filters: markdownFilters });
    const paths = typeof result === "string" ? [result] : result ?? [];
    let error = "";
    for (const path of paths) {
      try {
        const identity = await documentIdentity(path);
        let tab = await findOpenTab(path, identity);
        if (!tab) {
          const data = await invoke<FileData>("open_document", { path });
          tab = makeTab(data.text, {
            path, savedText: data.text, lineEnding: normalizeLineEnding(data.lineEnding),
            lineEndings: data.lineEndings, bom: data.bom, version: data.version,
          });
          tab.identity = identity;
          if (activeTab && !state.path && !isDirty() && (editor.getText() === "" || editor.getText() === starter)) {
            tabs.splice(tabs.indexOf(activeTab), 1, tab);
          } else tabs.push(tab);
        }
        activateTab(tab);
        if (relative) {
          pendingAnchor = relative.anchor;
          renderNow();
        }
        announce(`Opened ${fileName(path)}.`);
      } catch (failure) {
        error ||= String(failure);
      }
    }
    if (error) announce(error);
  });
}

function openNextRequestedFile() {
  if (fileOperationPending || element<HTMLDialogElement>("#media-editor").open ||
      preferencesDialog.open || element<HTMLDialogElement>("#about").open || changeDialog.open || conflictDialog.open) return;
  if (pendingOpen.length) openDocument(pendingOpen.splice(0));
}

async function receiveOpenRequests() {
  try {
    pendingOpen.push(...await invoke<string[]>("take_open_requests"));
    openNextRequestedFile();
  } catch (error) {
    announce(String(error));
  }
}

function reloadDocument() {
  void runFileOperation(async () => {
    if (!native || !state.path || !await mayReplaceDocument() || !state.path) return;
    const path = state.path;
    const current = editor.view.state.doc;
    const data = await invoke<FileData>("open_document", { path });
    if (current !== editor.view.state.doc) {
      announce("Reload canceled because the draft changed.");
      return;
    }
    loadDocument(path, data);
    announce(`Reloaded ${fileName(path)} from disk.`);
  });
}

function requestSave(saveAs = false) {
  void runFileOperation(async () => { await saveCurrent(saveAs); });
}

function findText() {
  if (mode === "read") setMode("split");
  editor.find();
}

function exportPdf() {
  void runFileOperation(async () => {
    const windows = native && /Windows/i.test(navigator.userAgent);
    const defaultPath = state.path
      ? state.path.replace(/\.[^./\\]+$/, "") + ".pdf" : "Untitled.pdf";
    const path = windows ? await save({ defaultPath, filters: [{ name: "PDF", extensions: ["pdf"] }] }) : null;
    if (windows && !path) return;

    const fromSource = mode === "source";
    const source = editor.view.state.doc;
    if (fromSource) setMode("split");
    try {
      announce("Preparing PDF…");
      renderNow();
      while (rendering && source === editor.view.state.doc) await previewRender;
      if (previewDocument !== source) throw new Error("The preview could not be prepared.");
      let timer: number | undefined;
      try {
        await Promise.race([
          (async () => {
            await previewAssets;
            await Promise.allSettled([...article.querySelectorAll("img")].map(image => image.decode()));
            await document.fonts.ready;
          })(),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error("Preview content is still loading. Try exporting again.")), 20000);
          }),
        ]);
      } finally {
        window.clearTimeout(timer);
      }
      if (source !== editor.view.state.doc) throw new Error("The document changed. Try exporting again.");
      if (native) await invoke("export_preview_pdf", { path });
      else window.print();
      announce(path ? `Exported ${fileName(path)}.` : "Choose Save as PDF in the print dialog.");
    } finally {
      if (fromSource) setMode("source");
    }
  });
}

type ImageSource = { path: string } | { blob: Blob };

const editMedia = createMediaEditor({
  view: editor.view,
  anchor: formattingBar,
  canBrowse: native,
  announce,
  chooseImage: () => open({ multiple: false, directory: false, filters: imageFilters }),
  async attachImage(source) {
    if (!state.path && !await saveCurrent()) return null;
    return invoke<string>("attach_image_file", { document: state.path, source });
  },
  async previewImage(text) {
    if (!native) return null;
    const rendered = await invoke<RenderedDocument>("render_document", { text, path: state.path });
    const fragment = document.createElement("template");
    fragment.innerHTML = rendered.html;
    return fragment.content.querySelector("img")?.getAttribute("src") ?? null;
  },
});

element("#media-editor").addEventListener("close", openNextRequestedFile);
preferencesDialog.addEventListener("close", openNextRequestedFile);
element("#about").addEventListener("close", openNextRequestedFile);
const about = setupAbout({
  native,
  announce,
  async installWhenReady(install) {
    let applied = false;
    let failure: unknown;
    await runFileOperation(async () => {
      if (!await mayCloseAllTabs()) return;
      discardRecoveryForUpdate = tabs.some(tabIsDirty);
      storeRecovery();
      try {
        await install();
        applied = true;
      } catch (error) {
        discardRecoveryForUpdate = false;
        storeRecovery();
        failure = error;
      }
    });
    if (failure) throw failure;
    return applied;
  },
});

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
  if (fileOperationPending) return;
  if (kind === "link" || kind === "image" || kind === "attach") {
    if (mode === "read") setMode("split");
    editMedia(kind === "link" ? "link" : "image");
  } else {
    if (mode === "read") setMode("split");
    if (!editor.insert(kind)) announce("Move outside the code block to insert Markdown.");
  }
}

for (const button of toolbarButtons) {
  button.tabIndex = button === tabbableFormat ? 0 : -1;
  button.addEventListener("focus", () => {
    tabbableFormat.tabIndex = -1;
    tabbableFormat = button;
    button.tabIndex = 0;
  });
}
for (const button of formatButtons) {
  button.addEventListener("click", () => applyEditorFormat(button.dataset.format as FormatKind | "attach"));
}
undoButton.addEventListener("click", () => editor.undo());
redoButton.addEventListener("click", () => editor.redo());
formattingBar.addEventListener("keydown", event => {
  const enabled = toolbarButtons.filter(button => !button.disabled);
  const index = enabled.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  const last = enabled.length - 1;
  let next: number;
  switch (event.key) {
    case "ArrowLeft": next = index === 0 ? last : index - 1; break;
    case "ArrowRight": next = index === last ? 0 : index + 1; break;
    case "Home": next = 0; break;
    case "End": next = last; break;
    default: return;
  }
  event.preventDefault();
  enabled[next].focus();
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

for (const color of [...highlightColors, null]) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "menuitem");
  if (color) {
    const swatch = document.createElement("span");
    swatch.className = "highlight-swatch";
    swatch.dataset.highlight = color;
    swatch.setAttribute("aria-hidden", "true");
    button.append(swatch, color[0].toUpperCase() + color.slice(1));
  } else button.textContent = "Remove highlight";
  button.addEventListener("click", () => {
    highlightMenu.hidePopover();
    if (!editor.highlight(color)) announce("Move outside the code block to highlight Markdown.");
  });
  highlightMenu.append(button);
}

function setupEditorMenu(menu: HTMLElement, trigger: HTMLButtonElement) {
  menu.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    const anchor = trigger.getBoundingClientRect();
    menu.style.top = `${anchor.bottom + 5}px`;
    menu.style.left = `${Math.max(4, Math.min(anchor.right - 205, window.innerWidth - 223))}px`;
    requestAnimationFrame(() => menu.querySelector("button")?.focus());
  });
  menu.addEventListener("keydown", event => {
    const items = Array.from(menu.querySelectorAll("button"));
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const delta = event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    items[(current + delta + items.length) % items.length]?.focus();
  });
}
setupEditorMenu(insertMenu, insertButton);
setupEditorMenu(highlightMenu, highlightButton);

editorHost.addEventListener("paste", event => {
  if (!native) return;
  const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  attachImages(files.map(blob => ({ blob })));
}, true);

element("#new-file").addEventListener("click", newDocument);
element("#new-tab").addEventListener("click", newDocument);
element("#open-file").addEventListener("click", () => openDocument());
reloadButton.addEventListener("click", reloadDocument);
element("#save-file").addEventListener("click", () => requestSave());
element("#save-as").addEventListener("click", () => requestSave(true));
element("#find-text").addEventListener("click", findText);
element("#export-pdf").addEventListener("click", exportPdf);
element("#preferences-open").addEventListener("click", () => preferencesDialog.showModal());
const defaultApps = element<HTMLButtonElement>("#default-apps");
if (native && /Windows/i.test(navigator.userAgent)) {
  element("#about-defaults").hidden = false;
  defaultApps.hidden = false;
  defaultApps.addEventListener("click", () => {
    void invoke("show_default_apps").catch(error => announce(String(error)));
  });
} else if (native && /Macintosh/i.test(navigator.userAgent)) {
  element("#about-defaults").hidden = false;
  element("#default-apps-mac").hidden = false;
}
smartTyping.addEventListener("change", () => updatePreferences(true));
wrapLines.addEventListener("change", () => updatePreferences(true));
for (const button of modeButtons) {
  button.addEventListener("click", () => setMode(button.dataset.mode as ViewMode));
}
viewSwitcher.addEventListener("keydown", event => {
  const index = modeButtons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case "ArrowLeft": next = (index + modeButtons.length - 1) % modeButtons.length; break;
    case "ArrowRight": next = (index + 1) % modeButtons.length; break;
    case "Home": next = 0; break;
    case "End": next = modeButtons.length - 1; break;
    default: return;
  }
  event.preventDefault();
  const button = modeButtons[next];
  button.focus();
  setMode(button.dataset.mode as ViewMode);
});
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
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || document.querySelector("dialog[open]")) return;
  switch (event.key.toLowerCase()) {
    case "n":
      event.preventDefault();
      newDocument();
      break;
    case "o":
      event.preventDefault();
      openDocument();
      break;
    case "r":
      event.preventDefault();
      reloadDocument();
      break;
    case "s":
      event.preventDefault();
      requestSave(event.shiftKey);
      break;
    case "f":
      event.preventDefault();
      findText();
      break;
    case "p":
      event.preventDefault();
      exportPdf();
      break;
    case "w":
      event.preventDefault();
      closeTab();
      break;
    case "tab":
      event.preventDefault();
      switchTab(event.shiftKey ? -1 : 1);
      break;
  }
});

function switchTab(offset: number) {
  if (!activeTab || tabs.length < 2 || fileOperationPending) return;
  const from = tabs.indexOf(activeTab);
  activateTab(tabs[(from + offset + tabs.length) % tabs.length], true);
}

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

function jumpToPreviewSource(event: MouseEvent, target: Element) {
  if (mode !== "split" || previewDocument !== editor.view.state.doc) return;
  const mapped = target.closest<HTMLElement>("[data-source-start][data-source-end]");
  if (!mapped || !article.contains(mapped)) return;
  const doc = editor.view.state.doc;
  let from = Number(mapped.dataset.sourceStart);
  let to = Number(mapped.dataset.sourceEnd);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > doc.length) return;
  const caret = event.detail ? document.caretRangeFromPoint?.(event.clientX, event.clientY) : null;
  const code = target.closest("pre > code");
  const visibleElement = code ?? mapped;
  if (caret && visibleElement.contains(caret.startContainer)) {
    const before = document.createRange();
    before.selectNodeContents(visibleElement);
    before.setEnd(caret.startContainer, caret.startOffset);
    const offset = before.toString().length;
    const visible = visibleElement.textContent ?? "";
    const raw = doc.sliceString(from, to);
    if (raw === visible) {
      const word = editor.view.state.wordAt(Math.min(from + offset, to));
      if (word) {
        from = Math.max(from, word.from);
        to = Math.min(to, word.to);
      }
    } else if (code && /^ {0,3}(?:`{3,}|~{3,})/.test(raw)) {
      const sourceLine = doc.lineAt(from).number + visible.slice(0, offset).split("\n").length;
      const line = doc.line(Math.min(sourceLine, doc.lines));
      if (line.from < to) {
        from = line.from;
        to = Math.min(line.to, to);
      }
    } else if (!mapped.matches("span")) {
      const word = [...visible.matchAll(/[\p{L}\p{N}_]+/gu)].find(match => match.index <= offset && offset <= match.index + match[0].length);
      const index = word ? raw.indexOf(word[0]) : -1;
      if (word && index >= 0 && index === raw.lastIndexOf(word[0])) {
        from += index;
        to = from + word[0].length;
      }
    }
  }
  event.preventDefault();
  editor.highlightSource(from, to);
}

preview.addEventListener("dblclick", event => {
  const clicked = event.target;
  if (!(clicked instanceof Element) || clicked.closest("input, button, summary")) return;
  if (clicked.closest("a[href]") && !event.altKey) return;
  jumpToPreviewSource(event, clicked);
});

preview.addEventListener("click", event => {
  const clicked = event.target;
  if (!(clicked instanceof Element) || clicked.closest("input, button, summary")) return;
  const link = clicked.closest<HTMLAnchorElement>("a[href]");
  if (!link) return;
  event.preventDefault();
  if (event.altKey || !previewDocument) return;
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
    const [pathAndQuery, fragment = ""] = target.split(/#(.*)/s);
    const path = pathAndQuery.split("?")[0];
    if (/\.(md|markdown|mdown|mkd)$/i.test(path) || path.includes("%")) {
      try {
        const decoded = decodeURIComponent(path);
        if (/\.(md|markdown|mdown|mkd)$/i.test(decoded)) {
          openDocument(undefined, { path, anchor: decodeURIComponent(fragment) });
          return;
        }
      } catch {
        announce("The link contains invalid URL encoding.");
        return;
      }
    }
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
    if (!tabs.some(tabIsDirty) && !fileOperationPending) return;
    event.preventDefault();
    void runFileOperation(async () => {
      if (!await mayCloseAllTabs()) return;
      discardRecoveryForUpdate = true;
      storeRecovery();
      allowClose = true;
      try {
        await win.close();
      } catch (error) {
        discardRecoveryForUpdate = false;
        storeRecovery();
        allowClose = false;
        throw error;
      }
    });
  }).catch(error => announce(String(error)));
  void win.onDragDropEvent(event => {
    if (event.payload.type !== "drop") return;
    const paths = event.payload.paths.filter(file => /\.(md|markdown|mdown|mkd)$/i.test(file));
    if (paths.length) {
      pendingOpen.push(...paths);
      openNextRequestedFile();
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
if (recovery.drafts.length) {
  for (const { text, draftLineEndings, ...recoveredState } of recovery.drafts) {
    tabs.push(makeTab(text, recoveredState, draftLineEndings));
  }
  activateTab(tabs[recovery.active]);
  announce(recovery.drafts.length === 1 ? "Recovered your unsaved draft." : "Recovered your unsaved drafts.");
} else {
  const first = blankTab(starter);
  tabs.push(first);
  activateTab(first);
}
if (native) {
  void listen("open-markdown-files", receiveOpenRequests).then(receiveOpenRequests)
    .catch(error => announce(String(error)));
  const actions: Record<string, () => void> = {
    about: () => element("#about-open").click(),
    updates: () => { element("#about-open").click(); void about.checkForUpdates(); },
    defaults: () => { element("#about-open").click(); element("#default-apps").focus(); },
    new: newDocument,
    open: () => openDocument(),
    save: () => requestSave(),
    "save-as": () => requestSave(true),
    "export-pdf": exportPdf,
    reload: reloadDocument,
    "close-tab": () => closeTab(),
    quit: () => { void getCurrentWindow().close().catch(error => announce(String(error))); },
    undo: () => editor.undo(),
    redo: () => editor.redo(),
    find: findText,
    code: () => setMode("source"),
    split: () => setMode("split"),
    preview: () => setMode("read"),
    outline: () => setOutline(outline.hidden),
    next: () => switchTab(1),
    previous: () => switchTab(-1),
  };
  void listen<string>("menu-action", ({ payload }) => {
    const modal = document.querySelector("dialog[open]");
    if (fileOperationPending || (modal && !(modal.id === "about" && payload === "updates"))) return;
    actions[payload]?.();
  }).catch(error => announce(String(error)));
}
