import { defineConfig } from "vite";

export default defineConfig({
  plugins: [{
    name: "katex-woff2",
    enforce: "pre",
    transform(source, id) {
      if (!id.replaceAll("\\", "/").endsWith("/katex/dist/katex.min.css")) return;
      return source.replace(/,url\([^)]*\)\s*format\("(?:woff|truetype)"\)/g, "");
    },
  }],
  build: {
    assetsInlineLimit: file => file.endsWith(".woff2") ? false : undefined,
  },
  server: {
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
