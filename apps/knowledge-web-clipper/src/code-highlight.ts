// Small, line-local lexer for excerpts. Always create text nodes, even in markup and comments.
const tokens = /\/\/.*|#[^\n]*|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\b(?:const|let|var|func|function|return|new|async|await|import|from|export|type|interface|class|struct|package|if|else|for|while|switch|case|default|break|nil|null|true|false|public|private|static|void|int|string|bool|def|fn|pub|use|match|try|catch|throw|error|defer|go|range|in|of|[0-9]+)\b/g;

export function highlightCode(line: string, path: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let offset = 0;
  if (!/\.(txt|log)$/i.test(path) && line.length <= 3000) {
    for (const token of line.matchAll(tokens)) {
      const value = token[0];
      fragment.append(line.slice(offset, token.index));
      const span = document.createElement("span");
      span.style.color = /^[#/]/.test(value) ? "var(--text-muted)" :
        /^['"`]/.test(value) ? "var(--accent-warm)" : "var(--accent-link)";
      span.textContent = value;
      fragment.append(span);
      offset = token.index! + value.length;
    }
  }
  fragment.append(line.slice(offset));
  return fragment;
}
