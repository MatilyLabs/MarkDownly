import {
  autocompletion,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown';
import {
  HighlightStyle,
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { highlightSelectionMatches, openSearchPanel, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, highlightActiveLineGutter, keymap, lineNumbers, type ViewUpdate } from '@codemirror/view';
import { classHighlighter, highlightTree, tags } from '@lezer/highlight';
import { activeFormats, closeFence, highlightSelection, insertMarkdown, markdownSuggestions, pairMarkdown, type FormatKind, type HighlightColor } from './markdown-input';

export interface Problem {
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

interface EditorOptions {
  onChange(update: ViewUpdate): void;
  onHistory(canUndo: boolean, canRedo: boolean): void;
  onCursor(line: number, column: number, formats: ReadonlySet<string>): void;
  onAttachImage(): void;
  onEditLink(): void;
}

const languages = [
  LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'jsx'], load: async () => (await import('@codemirror/lang-javascript')).javascript() }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts', 'tsx'], load: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }) }),
  LanguageDescription.of({ name: 'JSON', load: async () => (await import('@codemirror/lang-json')).json() }),
  LanguageDescription.of({ name: 'Rust', alias: ['rs'], load: async () => new LanguageSupport(StreamLanguage.define((await import('@codemirror/legacy-modes/mode/rust')).rust)) }),
  LanguageDescription.of({ name: 'Python', alias: ['py'], load: async () => new LanguageSupport(StreamLanguage.define((await import('@codemirror/legacy-modes/mode/python')).python)) }),
  LanguageDescription.of({ name: 'Bash', alias: ['sh', 'shell'], load: async () => new LanguageSupport(StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell)) }),
];

export async function highlightCode(language: string, code: string) {
  const spans: { from: number; to: number; className: string }[] = [];
  const match = LanguageDescription.matchLanguageName(languages, language, false);
  if (match && code.length <= 100_000) {
    const support = match.support ?? await match.load();
    highlightTree(support.language.parser.parse(code), classHighlighter, (from, to, className) => {
      spans.push({ from, to, className });
    });
  }
  return spans;
}

const syntax = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.processingInstruction, tags.meta, tags.punctuation, tags.comment], color: 'var(--secondary, #666)' },
  { tag: [tags.url, tags.link, tags.keyword, tags.operatorKeyword], color: 'var(--link, #315580)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-key, #36643e)' },
  { tag: [tags.bool, tags.number, tags.null], color: 'var(--code-value, #9c4e28)' },
  { tag: [tags.propertyName, tags.attributeName, tags.typeName], color: 'var(--code-key, #36643e)' },
]);

function editorPosition(view: EditorView, lineNumber: number, column: number): number {
  const { doc } = view.state;
  const line = doc.line(Math.max(1, Math.min(doc.lines, lineNumber)));
  let offset = 0;
  let index = 1;
  for (const character of line.text) {
    if (index >= column) break;
    offset += character.length;
    index += 1;
  }
  return line.from + offset;
}

export function createEditor(parent: HTMLElement, options: EditorOptions) {
  const smartTyping = new Compartment();
  const wrapping = new Compartment();
  let smartEnabled = true;
  let wrapEnabled = true;
  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    history(),
    markdown({ base: markdownLanguage, codeLanguages: languages, addKeymap: false }),
    syntaxHighlighting(syntax),
    autocompletion({
      override: [context => smartEnabled || context.explicit ? markdownSuggestions(context, (view, from, to) => {
        view.dispatch({ selection: { anchor: from, head: to } });
        options.onAttachImage();
      }) : null],
      defaultKeymap: false,
    }),
    keymap.of(completionKeymap),
    keymap.of([
      { key: 'Mod-b', run: view => insertMarkdown(view, 'bold') },
      { key: 'Mod-i', run: view => insertMarkdown(view, 'italic') },
      { key: 'Mod-k', run: () => { options.onEditLink(); return true; } },
    ]),
    highlightSelectionMatches(),
    lintGutter(),
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown editor', spellcheck: 'false' }),
    EditorView.updateListener.of(update => {
      if (update.docChanged) options.onChange(update);
      if (update.docChanged || update.selectionSet) reportCursor(update.state);
      if (update.transactions.length) reportHistory(update.state);
    }),
  ];

  const smartTypingExtensions = [pairMarkdown, closeFence, keymap.of(markdownKeymap)];
  const standardKeys = keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]);
  const view = new EditorView({ parent, state: newState('') });
  let serializedDocument = view.state.doc;
  let serializedText = '';

  function newState(doc: string) {
    return EditorState.create({
      doc,
      extensions: [
        extensions,
        smartTyping.of(smartEnabled ? smartTypingExtensions : []),
        wrapping.of(wrapEnabled ? EditorView.lineWrapping : []),
        standardKeys,
      ],
    });
  }

  function reportCursor(state: EditorState) {
    const offset = state.selection.main.head;
    const line = state.doc.lineAt(offset);
    const before = line.text.slice(0, offset - line.from);
    const surrogatePairs = before.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g)?.length ?? 0;
    options.onCursor(line.number, before.length - surrogatePairs + 1, activeFormats(state));
  }

  function reportHistory(state: EditorState) {
    options.onHistory(undoDepth(state) > 0, redoDepth(state) > 0);
  }

  return {
    view,
    getText() {
      if (serializedDocument !== view.state.doc) {
        serializedDocument = view.state.doc;
        serializedText = serializedDocument.toString();
      }
      return serializedText;
    },
    insert(kind: FormatKind) {
      view.focus();
      return insertMarkdown(view, kind);
    },
    highlight(color: HighlightColor | null) {
      view.focus();
      return highlightSelection(view, color);
    },
    insertImages(paths: string[], position: { from: number; to: number }) {
      const lines = paths.map(path => `![Alt text](${path})`);
      view.dispatch({
        changes: { ...position, insert: lines.join('\n') },
        selection: { anchor: position.from + 2, head: position.from + 10 },
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      view.focus();
    },
    setText(text: string | EditorState) {
      view.setState(typeof text === 'string' ? newState(text) : text);
      const nextSmart = smartEnabled ? smartTypingExtensions : [];
      const nextWrap = wrapEnabled ? EditorView.lineWrapping : [];
      view.dispatch({ effects: [smartTyping.reconfigure(nextSmart), wrapping.reconfigure(nextWrap)] });
      reportCursor(view.state);
      reportHistory(view.state);
    },
    undo() {
      if (undo(view)) view.focus();
    },
    redo() {
      if (redo(view)) view.focus();
    },
    setProblems(problems: Problem[]) {
      const diagnostics = problems.map((problem): Diagnostic => {
        const from = editorPosition(view, problem.line, problem.column);
        const line = view.state.doc.lineAt(from);
        const codePoint = line.text.codePointAt(from - line.from);
        const length = codePoint === undefined ? 0 : codePoint > 0xffff ? 2 : 1;
        return { from, to: from + length, severity: problem.severity, message: problem.message };
      });
      view.dispatch(setDiagnostics(view.state, diagnostics));
    },
    goTo(line: number, column = 1, focus = true) {
      const position = editorPosition(view, line, column);
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'nearest' }) });
      if (focus) view.focus();
    },
    highlightSource(from: number, to: number) {
      view.dispatch({
        selection: { anchor: from, head: to },
        effects: EditorView.scrollIntoView(from, { y: 'center' }),
      });
      view.focus();
    },
    setSmartTyping(enabled: boolean) {
      smartEnabled = enabled;
      view.dispatch({ effects: smartTyping.reconfigure(enabled ? smartTypingExtensions : []) });
    },
    setWrap(enabled: boolean) {
      wrapEnabled = enabled;
      view.dispatch({ effects: wrapping.reconfigure(enabled ? EditorView.lineWrapping : []) });
    },
    find: () => { openSearchPanel(view); },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
