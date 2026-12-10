(() => {
  const engine = globalThis.mermaid;
  if (!engine) return;
  let queue = Promise.resolve();
  let theme;

  window.addEventListener("message", event => {
    const request = event.data;
    if (event.source !== window.parent || request?.kind !== "render-diagram" ||
        !Number.isSafeInteger(request.id) || typeof request.text !== "string") return;

    queue = queue.then(async () => {
      try {
        const text = request.text.trim();
        if (text.startsWith("---") || text.includes("%%{")) {
          throw new Error("Remove Mermaid configuration directives to preview this diagram.");
        }
        if (text.length > 40_000) throw new Error("This Mermaid diagram is too large.");
        const nextTheme = request.dark ? "dark" : "default";
        if (theme !== nextTheme) {
          engine.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            htmlLabels: false,
            suppressErrorRendering: true,
            maxTextSize: 40_000,
            maxEdges: 500,
            theme: nextTheme,
          });
          theme = nextTheme;
        }
        const { svg } = await engine.render("mark-diagram-" + request.id, text);
        window.parent.postMessage({ kind: "diagram-result", id: request.id, svg }, event.origin);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        window.parent.postMessage({ kind: "diagram-result", id: request.id, error: message }, event.origin);
      }
    });
  });
})();
