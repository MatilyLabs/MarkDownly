let mathModule: Promise<typeof import("katex")> | undefined;
const formulas = new Map<string, string>();

export async function renderMath(root: HTMLElement) {
  const nodes = root.querySelectorAll<HTMLElement>("span.math-inline, span.math-display");
  if (!nodes.length) return;
  mathModule ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([katex]) => katex);
  await mathModule.then(({ default: katex }) => {
    for (const node of nodes) {
      if (!node.isConnected || node.querySelector(".katex")) continue;
      const text = node.textContent ?? "";
      const displayMode = node.classList.contains("math-display");
      const key = (displayMode ? "display:" : "inline:") + text;
      let formula = formulas.get(key);
      if (formula === undefined) {
        if (formulas.size >= 128) formulas.delete(formulas.keys().next().value!);
        if (text.length > 8_000) continue;
        formula = katex.renderToString(text, {
          displayMode, throwOnError: false, trust: false, maxSize: 20, maxExpand: 1_000,
        });
        if (formula.length <= 48_000) formulas.set(key, formula);
      }
      node.innerHTML = formula;
    }
  }).catch(() => {});
}

export async function renderDiagrams(root: HTMLElement, dark: boolean) {
  if (!root.querySelector("pre > code.language-mermaid")) return;
  await import("./diagram-preview").then(({ renderMermaid }) => {
    if (dark === (document.documentElement.dataset.theme === "dark")) return renderMermaid(root, dark);
  }).catch(() => {});
}
