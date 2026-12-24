import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = [
  ["public/manifest.json", "dist/manifest.json"],
  ["public/side-panel.html", "dist/side-panel.html"],
  ["public/side-panel.css", "dist/side-panel.css"],
  ["public/options.html", "dist/options.html"],
  ["public/options.css", "dist/options.css"],
  ["public/items.html", "dist/items.html"],
  ["public/items.css", "dist/items.css"],
  ["public/reading-stats.html", "dist/reading-stats.html"],
  ["public/reading-stats.css", "dist/reading-stats.css"],
  ["public/reader.html", "dist/reader.html"],
  ["public/reader.css", "dist/reader.css"],
  ["../../packages/knowledge-schema/dist/reading-activity-text.js", "dist/reading-activity-text.js"],
  ["public/annotations.html", "dist/annotations.html"],
  ["public/annotations.css", "dist/annotations.css"],
  ["public/styles", "dist/styles"],
  ["../../node_modules/katex/dist/katex.min.css", "dist/vendor/katex/katex.min.css"],
  ["../../node_modules/katex/dist/katex.min.js", "dist/vendor/katex/katex.min.js"],
  ["../../node_modules/katex/dist/fonts", "dist/vendor/katex/fonts"],
  ["public/vendor/markdown-it/markdown-it.min.js", "dist/vendor/markdown-it/markdown-it.min.js"],
  ["public/vendor/dompurify/purify.min.js", "dist/vendor/dompurify/purify.min.js"]
];

await mkdir(resolve(root, "dist"), { recursive: true });

for (const [from, to] of files) {
  await mkdir(dirname(resolve(root, to)), { recursive: true });
  await cp(resolve(root, from), resolve(root, to), { recursive: true });
}
