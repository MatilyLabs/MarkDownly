import { snippet, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, type EditorState, type Line } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

export const fenceLanguages = [
  ['Plain text', ''],
  ['Bash', 'bash'],
  ['JavaScript', 'javascript'],
  ['JSON', 'json'],
  ['Mermaid', 'mermaid'],
  ['Python', 'python'],
  ['Rust', 'rust'],
  ['TypeScript', 'typescript'],
] as const;

export const insertItems = [
  ['heading', 'Heading', '#'],
  ['bold', 'Bold', 'Ctrl+B'],
  ['italic', 'Italic', 'Ctrl+I'],
  ['underline', 'Underline', ''],
  ['strike', 'Strikethrough', '~~'],
  ['superscript', 'Superscript', ''],
  ['subscript', 'Subscript', ''],
  ['link', 'Link', 'Ctrl+K'],
  ['image', 'Image link', '!['],
  ['attach', 'Attach image', ''],
  ['inline', 'Inline code', '`'],
  ['fence', 'Code block', '```'],
  ['bullet', 'Bulleted list', '-'],
  ['ordered', 'Numbered list', '1.'],
  ['task', 'Task list', '- [ ]'],
  ['quote', 'Quote', '>'],
  ['table', 'Table', ''],
  ['rule', 'Horizontal rule', '---'],
] as const;

export type InsertKind = typeof insertItems[number][0];
export type FormatKind = Exclude<InsertKind, 'attach'> | 'heading-2' | 'heading-3';

const pairs = { bold: '**', italic: '*', strike: '~~', inline: '`' } as const;
type PairKind = keyof typeof pairs;
const inlineTags = { underline: 'u', superscript: 'sup', subscript: 'sub' } as const;
type InlineTag = typeof inlineTags[keyof typeof inlineTags] | 'mark';
export const highlightColors = ['yellow', 'green', 'blue', 'pink'] as const;
export type HighlightColor = typeof highlightColors[number];
const inlineNodes = {
  bold: ['StrongEmphasis', 'EmphasisMark'],
  italic: ['Emphasis', 'EmphasisMark'],
  strike: ['Strikethrough', 'StrikethroughMark'],
  inline: ['InlineCode', 'CodeMark'],
} as const;
const blockPrefixes = {
  heading: '# ', 'heading-2': '## ', 'heading-3': '### ',
  bullet: '- ', ordered: '1. ', task: '- [ ] ', quote: '> ',
} as const;
type BlockKind = keyof typeof blockPrefixes;

function insideCode(state: EditorState, lineNumber: number, position: number): boolean {
  for (let node: ReturnType<ReturnType<typeof syntaxTree>['resolve']> | null =
    syntaxTree(state).resolve(position, -1); node; node = node.parent) {
    if (node.name === 'InlineCode' && position > node.from && position < node.to) return true;
    if (node.name === 'CodeBlock' || (node.name === 'FencedCode' && state.doc.lineAt(node.from).number < lineNumber)) return true;
  }
  return false;
}

function replace(view: EditorView, from: number, to: number, insert: string, start: number, end = start) {
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + start, head: from + end },
    scrollIntoView: true,
    userEvent: 'input.complete',
  });
}

function wrap(view: EditorView, kind: PairKind, delimiter: string = pairs[kind]) {
  const line = view.state.doc.lineAt(view.state.selection.main.from);
  if (insideCode(view.state, line.number, view.state.selection.main.from)) return false;
  view.dispatch(view.state.changeByRange(range => {
    const selected = view.state.sliceDoc(range.from, range.to);
    const from = range.from + delimiter.length;
    return {
      changes: { from: range.from, to: range.to, insert: delimiter + selected + delimiter },
      range: EditorSelection.range(from, from + selected.length),
    };
  }), { scrollIntoView: true, userEvent: 'input.complete' });
  return true;
}

function inlineMarkers(state: EditorState, kind: PairKind) {
  const { from, to } = state.selection.main;
  const [name, marker] = inlineNodes[kind];
  for (let node: ReturnType<ReturnType<typeof syntaxTree>['resolve']> | null =
    syntaxTree(state).resolve(from, 1); node; node = node.parent) {
    if (node.name !== name) continue;
    const opening = node.getChild(marker);
    const closing = node.lastChild;
    if (opening && closing?.name === marker && opening.to <= from && to <= closing.from) {
      return [opening, closing] as const;
    }
  }
  return null;
}

function toggleInline(view: EditorView, kind: PairKind) {
  const markers = inlineMarkers(view.state, kind);
  if (!markers) return wrap(view, kind);
  const changes = markers.map(({ from, to }) => ({ from, to }));
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.complete' });
  return true;
}

function enclosingTag(state: EditorState, tag: InlineTag) {
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(from);
  if (to > line.to) return null;
  const tokens = new RegExp(`<(/?)${tag}(?:\\s+data-highlight="([a-z]+)")?\\s*>`, 'gi');
  const open = [];
  for (const match of line.text.matchAll(tokens)) {
    const start = line.from + match.index!;
    if (!match[1]) {
      if (start > from) break;
      open.push({ start, end: start + match[0].length, color: match[2] ?? 'yellow' });
      continue;
    }
    const opening = open.pop();
    const end = start + match[0].length;
    if (opening && (opening.end <= from && to <= start || from === opening.start && to === end)) {
      return { opening, closing: { start, end } };
    }
  }
  return null;
}

function toggleHtml(view: EditorView, tag: InlineTag, color?: HighlightColor | null): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  if (insideCode(state, state.doc.lineAt(from).number, from)) return false;
  const startTag = color ? `<mark data-highlight="${color}">` : `<${tag}>`;
  const endTag = `</${tag}>`;
  const sameTag = enclosingTag(state, tag);
  const oppositeTag = tag === 'sub' ? 'sup' : tag === 'sup' ? 'sub' : null;
  const existing = sameTag ?? (oppositeTag ? enclosingTag(state, oppositeTag) : null);
  if (existing) {
    const { opening, closing } = existing;
    const text = state.sliceDoc(opening.end, closing.start);
    const selectedFrom = Math.max(0, from - opening.end);
    const selectedTo = Math.min(text.length, to - opening.end);
    const replaceTag = !sameTag || (tag === 'mark' && color && color !== opening.color);
    const prefix = replaceTag ? startTag : '';
    const suffix = replaceTag ? endTag : '';
    replace(view, opening.start, closing.end, prefix + text + suffix,
      prefix.length + selectedFrom, prefix.length + selectedTo);
  } else if (color !== null) {
    const text = state.sliceDoc(from, to);
    if (text.includes('\n')) {
      for (let number = state.doc.lineAt(from).number + 1; number <= state.doc.lineAt(to - 1).number; number++) {
        const line = state.doc.line(number);
        if (insideCode(state, number, line.from)) return false;
      }
      const wrapped = text.split('\n').map(line => line.trim() ? startTag + line + endTag : line).join('\n');
      replace(view, from, to, wrapped, 0, wrapped.length);
    } else {
      replace(view, from, to, startTag + text + endTag, startTag.length, startTag.length + text.length);
    }
  }
  return true;
}

export function highlightSelection(view: EditorView, color: HighlightColor | null) {
  return toggleHtml(view, 'mark', color);
}

function blockMarker(line: Line) {
  const indent = /^ {0,3}/.exec(line.text)?.[0].length ?? 0;
  const start = line.text.slice(indent);
  const match = /^(?:(#{1,6})(?:[ \t]+|$)|([-+*]|\d{1,9}[.)])[ \t]+(\[[ xX]\](?:[ \t]+|$))?|(>[ \t]?))/.exec(start);
  const from = line.from + indent;
  if (!match) return { from, to: from, kind: undefined };
  const [, heading, list, task] = match;
  const kind = heading ? (heading.length === 1 ? 'heading' : `heading-${heading.length}`)
    : task ? 'task' : list ? (/^\d/.test(list) ? 'ordered' : 'bullet') : 'quote';
  return { from, to: from + match[0].length, kind };
}

function toggleBlock(view: EditorView, kind: BlockKind) {
  const { state } = view;
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  const last = state.doc.lineAt(range.empty ? range.to : Math.max(range.from, range.to - 1));
  const markers = [];
  for (let number = first.number; number <= last.number; number++) {
    const line = state.doc.line(number);
    if (insideCode(state, number, line.from)) return false;
    if (first.number === last.number || line.text.trim()) markers.push(blockMarker(line));
  }
  if (!markers.length) return false;
  const remove = markers.every(marker => marker.kind === kind);
  const changes = state.changes(markers.map(({ from, to, kind: current }, index) => ({
    from, to,
    insert: remove ? '' : kind === 'ordered' ? `${index + 1}. `
      : kind === 'task' && current === 'task' ? state.sliceDoc(from, to) : blockPrefixes[kind],
  })));
  view.dispatch({
    changes,
    selection: range.empty ? { anchor: changes.mapPos(range.head, 1) }
      : { anchor: changes.mapPos(range.anchor, range.anchor === range.from ? -1 : 1),
          head: changes.mapPos(range.head, range.head === range.from ? -1 : 1) },
    scrollIntoView: true,
    userEvent: 'input.complete',
  });
  return true;
}

export function activeFormats(state: EditorState) {
  const selection = state.selection.main;
  const first = state.doc.lineAt(selection.from);
  const active = new Set<string>();
  if (selection.to <= first.to && !insideCode(state, first.number, first.from)) {
    const kind = blockMarker(first).kind;
    if (kind) active.add(kind);
  }
  for (const kind of Object.keys(inlineNodes) as PairKind[]) {
    if (inlineMarkers(state, kind)) active.add(kind);
  }
  if (first.length <= 4096 && first.text.includes('<')) {
    for (const [kind, tag] of Object.entries(inlineTags)) {
      if (enclosingTag(state, tag)) active.add(kind);
    }
  }
  return active;
}

function matchingFenceAhead(state: EditorState, line: Line): boolean {
  for (let node: ReturnType<ReturnType<typeof syntaxTree>['resolve']> | null =
    syntaxTree(state).resolve(line.to, -1); node; node = node.parent) {
    if (node.name === 'FencedCode') {
      return node.getChildren('CodeMark').some(mark => mark.from > line.to);
    }
  }
  return false;
}

function completeFence(view: EditorView, line: Line, indent: string, marker: string, language: string) {
  const opener = indent + marker + language;
  if (matchingFenceAhead(view.state, line)) {
    replace(view, line.from, line.to, opener, opener.length);
    view.dispatch({ selection: { anchor: view.state.doc.line(line.number + 1).from }, scrollIntoView: true });
    return true;
  }
  replace(view, line.from, line.to, opener + '\n' + indent + '\n' + indent + marker, opener.length + 1 + indent.length);
  return true;
}

const fencePattern = /^( {0,3})(`{3,}|~{3,})([\w+-]*)$/;
const headingOptions: Completion[] = Array.from({ length: 6 }, (_, index) => ({
  label: `Heading ${index + 1}`,
  detail: '#'.repeat(index + 1),
  apply: `${'#'.repeat(index + 1)} `,
}));

export function markdownSuggestions(
  context: CompletionContext,
  attach: (view: EditorView, from: number, to: number) => void,
): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const fromLineStart = context.pos - line.from <= 96;
  const before = context.state.sliceDoc(Math.max(line.from, context.pos - 97), context.pos);
  if (insideCode(context.state, line.number, context.pos)) return null;

  const heading = fromLineStart && /^ {0,3}(#{1,6})$/.exec(before);
  if (heading && !context.state.sliceDoc(context.pos, line.to).trim()) {
    const marker = heading[1];
    const active = headingOptions[marker.length - 1];
    return { from: context.pos - marker.length, options: [active, ...headingOptions.filter(option => option !== active)], filter: false };
  }
  const fence = fromLineStart && fencePattern.exec(before);
  if (fence && !context.state.sliceDoc(context.pos, line.to).trim()) {
    const [, indent, marker, search] = fence;
    return {
      from: context.pos - search.length,
      options: fenceLanguages.map(([label, language]) => ({
        label, detail: language,
        apply(view) {
          completeFence(view, view.state.doc.lineAt(view.state.selection.main.head), indent, marker, language);
        },
      })),
    };
  }

  const marker = /(?:^|[\s(])(!\[|\[|\*{1,2}|_{1,2}|~~)$/.exec(before)?.[1];
  if (!marker) return null;
  const from = context.pos - marker.length;
  const option = (label: string, template: string): Completion => ({ label, apply: snippet(template) });
  if (marker === '![') {
    return { from, filter: false, options: [
      { label: 'Attach image', apply: (view, _completion, start, end) => attach(view, start, end) },
      option('Image link', '![${Alt text}](${image.png})${}'),
    ] };
  }
  if (marker === '[') {
    return { from, filter: false, options: [option('Link', '[${Link text}](${https://example.com})${}')] };
  }
  const label = marker === '~~' ? 'Strikethrough' : marker.length === 2 ? 'Bold' : 'Italic';
  const options: Completion[] = [{
    label,
    apply(view, _completion, start, end) { replace(view, start, end, marker + marker, marker.length); },
  }];
  if (marker === '*' && fromLineStart && /^ {0,3}\*$/.test(before) && !context.state.sliceDoc(context.pos, line.to).trim()) {
    options.push({ label: 'Bulleted list', apply: '* ' });
  }
  return { from, options, filter: false };
}

export function insertMarkdown(view: EditorView, kind: FormatKind): boolean {
  const range = view.state.selection.main;
  const line = view.state.doc.lineAt(range.from);
  if (kind in pairs) return toggleInline(view, kind as PairKind);
  if (kind in inlineTags) return toggleHtml(view, inlineTags[kind as keyof typeof inlineTags]);
  if (insideCode(view.state, line.number, range.from)) return false;
  if (kind in blockPrefixes) {
    return toggleBlock(view, kind as BlockKind);
  } else if (kind === 'link' || kind === 'image') {
    if (kind === 'link' && !range.empty) {
      const label = view.state.sliceDoc(range.from, range.to).replace(/[\\\[\]]/g, '\\$&');
      const prefix = `[${label}](`;
      const url = 'https://example.com';
      replace(view, range.from, range.to, prefix + url + ')', prefix.length, prefix.length + url.length);
    } else {
      const template = kind === 'link' ? '[${Link text}](${https://example.com})${}' : '![${Alt text}](${image.png})${}';
      snippet(template)(view, { label: kind }, range.from, range.to);
    }
  } else {
    const prefix = range.from > line.from ? '\n\n' : '';
    const suffix = view.state.doc.lineAt(range.to).to > range.to ? '\n\n' : '';
    if (kind === 'fence' && range.empty) {
      const opening = prefix + '```';
      replace(view, range.from, range.to, opening + suffix, opening.length);
      startCompletion(view);
    } else if (kind === 'fence') {
      const selected = view.state.sliceDoc(range.from, range.to);
      let ticks = 2;
      for (const match of selected.matchAll(/`+/g)) ticks = Math.max(ticks, match[0].length);
      const marker = '`'.repeat(ticks + 1);
      const start = prefix + marker + '\n';
      replace(view, range.from, range.to, start + selected + '\n' + marker + '\n' + suffix, start.length, start.length + selected.length);
    } else if (kind === 'table') {
      snippet(prefix + '| ${Column 1} | ${Column 2} |\n| --- | --- |\n| ${Value 1} | ${Value 2} |\n${}' + suffix)(
        view, { label: 'Table' }, range.from, range.to,
      );
    } else {
      const rule = prefix + '---\n\n';
      replace(view, range.from, range.to, rule + suffix, rule.length);
    }
  }
  return true;
}

export const pairMarkdown = EditorView.inputHandler.of((view, from, to, text) => {
  if (view.composing || view.state.selection.ranges.length !== 1) return false;
  if (from !== to && (text === '*' || text === '_')) return wrap(view, 'italic', text);
  if (text !== '`') return false;
  const line = view.state.doc.lineAt(from);
  const before = view.state.sliceDoc(line.from, from);
  if (from === to && before.endsWith('`') && view.state.sliceDoc(from, from + 1) === '`') {
    view.dispatch({ selection: { anchor: from + 1 }, userEvent: 'select' });
    return true;
  }
  if (insideCode(view.state, line.number, from) || /^ {0,3}`{2,}$/.test(before)) return false;
  return wrap(view, 'inline');
});

export const closeFence = keymap.of([{
  key: 'Enter',
  run(view) {
    const { state } = view;
    const selection = state.selection.main;
    if (!selection.empty || state.selection.ranges.length !== 1) return false;
    const line = state.doc.lineAt(selection.head);
    if (selection.head !== line.to || insideCode(state, line.number, selection.head)) return false;
    const fence = /^( {0,3})(`{3,}|~{3,})([^`~]*)$/.exec(line.text);
    if (!fence || matchingFenceAhead(state, line)) return false;
    return completeFence(view, line, fence[1], fence[2], fence[3]);
  },
}]);
