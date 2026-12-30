import { highlightCode } from "./code-highlight.js";

export interface PreviewRequest {
  url: string;
  view: "source" | "diff";
  before: number;
  after: number;
}

export interface Preview {
  repo: string;
  path: string;
  sha: string;
  start: number;
  end: number;
  first: number;
  total: number;
  lines: string[];
  patch?: string;
  parent?: string;
}


export function isCodeLink(url: string): boolean {
  return /^https:\/\/[^/?#@]+\/(?:[^/?#]+\/[^/?#]+|[^/?#]+(?:\/[^/?#]+)+\/-)\/blob\/[a-f\d]{8,40}\/[^?#]+#L[1-9]\d*(?:-L?[1-9]\d*)?$/i.test(url);
}

interface DiffLine {
  kind: "context" | "add" | "delete";
  text: string;
  oldLine?: number;
  newLine?: number;
}

interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffLine[];
}

function parseUnifiedDiff(patch: string | undefined): DiffHunk[] {
  if (!patch) return [];
  const hunks: DiffHunk[] = [];
  let current: (DiffHunk & { oldRemaining: number; newRemaining: number; oldLine: number; newLine: number }) | undefined;

  const finish = (): void => {
    if (!current) return;
    hunks.push({
      oldStart: current.oldStart,
      oldCount: current.oldCount,
      newStart: current.newStart,
      newCount: current.newCount,
      header: current.header,
      lines: current.lines
    });
    current = undefined;
  };

  for (const rawLine of patch.split(/\r?\n/)) {
    const line = rawLine ?? "";
    const headerMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (headerMatch) {
      finish();
      const oldStart = Number(headerMatch[1]);
      const oldCount = headerMatch[2] === undefined ? 1 : Number(headerMatch[2]);
      const newStart = Number(headerMatch[3]);
      const newCount = headerMatch[4] === undefined ? 1 : Number(headerMatch[4]);
      current = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: line,
        lines: [],
        oldRemaining: oldCount,
        newRemaining: newCount,
        oldLine: oldStart,
        newLine: newStart
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\")) continue;
    if (current.oldRemaining <= 0 && current.newRemaining <= 0) {
      finish();
      continue;
    }
    const prefix = line.charAt(0);
    if (prefix === "+") {
      current.lines.push({ kind: "add", text: line.slice(1), newLine: current.newLine });
      current.newLine += 1;
      current.newRemaining = Math.max(0, current.newRemaining - 1);
    } else if (prefix === "-") {
      current.lines.push({ kind: "delete", text: line.slice(1), oldLine: current.oldLine });
      current.oldLine += 1;
      current.oldRemaining = Math.max(0, current.oldRemaining - 1);
    } else if (prefix === " " || line === "") {
      const text = prefix === " " ? line.slice(1) : "";
      current.lines.push({
        kind: "context",
        text,
        oldLine: current.oldLine,
        newLine: current.newLine
      });
      current.oldLine += 1;
      current.newLine += 1;
      current.oldRemaining = Math.max(0, current.oldRemaining - 1);
      current.newRemaining = Math.max(0, current.newRemaining - 1);
    } else {
      finish();
    }
  }
  finish();
  return hunks;
}

function lineInRange(line: number | undefined, start: number, end: number): boolean {
  return line !== undefined && line >= start && line <= end;
}


type Load = (req: PreviewRequest, signal: AbortSignal) => Promise<Preview>;
type Card = {
  panel: HTMLElement;
  anchor: HTMLAnchorElement;
  trigger: HTMLElement;
  req: PreviewRequest;
  controller?: AbortController;
  data?: Preview;
  explicit: boolean;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, text?: string) {
  const node = document.createElement(tag);
  node.className = name;
  if (text) node.textContent = text;
  return node;
}

function button(text: string, click: () => void) {
  const node = el("button", "cr-action", text);
  node.type = "button";
  node.onclick = click;
  return node;
}

export function installCodePreview(root: HTMLElement, load: Load): () => void {
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  const cache = new Map<string, Preview>();
  const triggers: HTMLElement[] = [];
  let active: Card | undefined;
  let pinned: Card | undefined;
  let timer: number | undefined;

  function close(card?: Card, focus = false) {
    if (!card) return;
    card.controller?.abort();
    card.panel.remove();
    if (card === active) active = undefined;
    if (card === pinned) pinned = undefined;
    if (focus) card.trigger.focus({ preventScroll: true });
    position();
  }

  function position() {
    const narrow = window.innerWidth < 1060;
    if (pinned) {
      pinned.panel.hidden = Boolean(narrow && active);
      pinned.panel.style.left = "12px";
      pinned.panel.style.top = "auto";
      pinned.panel.style.bottom = "12px";
      pinned.panel.classList.add("cr-pinned");
    }
    if (!active) return;
    const panel = active.panel;
    panel.style.bottom = "auto";
    panel.classList.remove("cr-pinned");
    const link = active.anchor.getBoundingClientRect();
    const minLeft = pinned && !narrow ? pinned.panel.offsetWidth + 24 : 12;
    panel.style.left = Math.max(minLeft, Math.min(link.left, innerWidth - panel.offsetWidth - 12)) + "px";
    if (pinned && !narrow) {
      panel.style.top = "auto";
      panel.style.bottom = "12px";
      return;
    }
    const below = link.bottom + 6;
    panel.style.top = Math.max(8, below + panel.offsetHeight < innerHeight ? below :
      Math.min(link.top - panel.offsetHeight - 6, innerHeight - panel.offsetHeight - 8)) + "px";
  }

  function render(card: Card, message?: string) {
    const { panel, data, anchor, req } = card;
    const head = el("header", "cr-head");
    const label = el("strong", "cr-path", data ? data.repo + " / " + data.path : anchor.textContent || "源码");
    label.title = label.textContent ?? "";
    const original = el("a", "cr-original", "原链接");
    original.href = req.url;
    original.target = "_blank";
    original.rel = "noopener noreferrer";
    const pin = button(pinned === card ? "取消固定" : "固定", () => {
      if (pinned === card) {
        close(active);
        pinned = undefined;
        active = card;
      } else {
        close(pinned);
        pinned = card;
        active = undefined;
      }
      card.explicit = true;
      render(card);
      panel.focus({ preventScroll: true });
    });
    pin.disabled = !data;
    head.append(label, original, pin, button("关闭", () => close(card, true)));
    const body = el("div", "cr-body");
    panel.replaceChildren(head, body);
    if (!data) {
      body.append(el("div", "cr-message", message || "正在读取源码…"));
      if (message) body.append(button("重试", () => void update(card, req)));
      position();
      return;
    }
    const diff = req.view === "diff";
    const controls = el("div", "cr-controls");
    const version = (data.parent ? data.parent.slice(0, 8) + " → " : "") + data.sha.slice(0, 8);
    controls.append(el("code", "cr-version", version + " · L" + data.start + (data.end === data.start ? "" : "–" + data.end)));
    controls.append(button(diff ? "查看源码" : "提交 Diff", () =>
      void update(card, { ...req, view: diff ? "source" : "diff" })));
    if (!diff) {
      for (const side of ["before", "after"] as const) {
        const available = side === "before" ? data.first - 1 : data.total - (data.first + data.lines.length - 1);
        const step = Math.min(20, available, 200 - data.lines.length, 199 - req[side]);
        if (step > 0) controls.append(button((side === "before" ? "↑ " : "↓ ") + step + " 行",
          () => void update(card, { ...req, [side]: req[side] + step })));
      }
    }
    panel.insertBefore(controls, body);
    const row = (num: string, line: string, target: boolean, kind = "") => {
      const item = el("div", "cr-line " + kind + (target ? " cr-target" : ""));
      item.append(el("span", "cr-number", num), highlightCode(line, data.path));
      body.append(item);
    };
    if (diff) {
      for (const hunk of parseUnifiedDiff(data.patch)) {
        body.append(el("div", "cr-hunk", hunk.header));
        for (const line of hunk.lines) {
          const sign = line.kind === "add" ? "+" : line.kind === "delete" ? "−" : " ";
          row(String(line.oldLine ?? "").padStart(5) + " " + String(line.newLine ?? "").padStart(5) + " " + sign,
            line.text, lineInRange(line.newLine, data.start, data.end), "cr-" + line.kind);
        }
      }
      if (!body.querySelector(".cr-add.cr-target")) controls.append(el("small", "", "所选行没有新增"));
    } else {
      data.lines.forEach((line, i) => row(String(data.first + i), line, lineInRange(data.first + i, data.start, data.end)));
    }
    position();
    const target = body.querySelector<HTMLElement>(".cr-target");
    if (target) body.scrollTop = Math.max(0, target.offsetTop - body.clientHeight / 3);
  }

  async function update(card: Card, req: PreviewRequest) {
    card.controller?.abort();
    const controller = card.controller = new AbortController();
    const key = JSON.stringify(req);
    card.req = req;
    const previous = card.data;
    const restoreFocus = card.panel.contains(document.activeElement);
    card.data = undefined;
    render(card);
    try {
      const data = cache.get(key) ?? await load(req, controller.signal);
      if (controller.signal.aborted) return;
      if (data.sha.length === 40 && req.url.includes("/blob/" + data.sha)) cache.set(key, data);
      if (cache.size > 20) cache.delete(cache.keys().next().value!);
      // Once a short ref resolves, keep subsequent actions pinned to its full commit.
      card.req = { ...req, url: req.url.replace(/\/blob\/[0-9a-f]{8,40}\//i, "/blob/" + data.sha + "/") };
      card.data = data;
      render(card);
      if (restoreFocus && document.activeElement === document.body) card.panel.focus({ preventScroll: true });
    } catch (e) {
      if (controller.signal.aborted) return;
      render(card, e instanceof Error ? e.message : "无法加载");
      if (previous) card.panel.append(button("返回源码", () => void update(card, { ...req, view: "source", before: 8, after: 8 })));
    }
  }

  function leave() {
    window.clearTimeout(timer);
    if (active && !active.explicit) timer = window.setTimeout(() => close(active), 240);
  }

  function open(anchor: HTMLAnchorElement, trigger: HTMLElement, explicit: boolean) {
    window.clearTimeout(timer);
    if (pinned?.anchor === anchor) {
      close(active);
      if (explicit) pinned.panel.focus({ preventScroll: true });
      return;
    }
    if (active?.anchor === anchor) {
      if (explicit) { active.explicit = true; active.panel.focus({ preventScroll: true }); }
      return;
    }
    close(active);
    const panel = el("section", "cr-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "源码预览");
    panel.tabIndex = -1;
    const req: PreviewRequest = { url: anchor.href, view: "source", before: 8, after: 8 };
    const range = /#L(\d+)(?:-L?(\d+))?$/.exec(req.url);
    if (range?.[2] && Number(range[2]) - Number(range[1]) >= 184) req.before = req.after = 0;
    const card: Card = active = { anchor, trigger, panel, req, explicit };
    panel.onpointerenter = () => window.clearTimeout(timer);
    panel.onpointerleave = () => { if (card === active) leave(); };
    panel.onpointerdown = () => { card.explicit = true; };
    panel.addEventListener("focusin", () => { card.explicit = true; });
    document.body.append(panel);
    void update(card, req);
    if (explicit) panel.focus({ preventScroll: true });
  }

  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
    if (!isCodeLink(link.href) || link.closest("pre,code")) continue;
    const trigger = button("", () => open(link, trigger, true));
    trigger.className = "cr-trigger";
    trigger.title = "预览源码";
    trigger.setAttribute("aria-label", "预览源码 " + link.textContent);
    link.after(trigger);
    triggers.push(trigger);
    for (const node of [link, trigger]) {
      node.addEventListener("pointerenter", event => {
        if ((event as PointerEvent).pointerType === "touch") return;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => open(link, trigger, false), 300);
      }, options);
      node.addEventListener("pointerleave", leave, options);
    }
  }
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && (active || pinned)) {
      window.clearTimeout(timer);
      e.stopImmediatePropagation();
      const card = active ?? pinned;
      close(card, card?.explicit);
    }
  }, { ...options, capture: true });
  document.addEventListener("pointerdown", e => {
    if (active && e.target instanceof Node && !active.panel.contains(e.target) && !active.trigger.contains(e.target)) close(active);
  }, options);
  window.addEventListener("resize", position, options);
  window.addEventListener("scroll", position, { ...options, capture: true });
  return () => {
    lifetime.abort();
    window.clearTimeout(timer);
    close(active);
    close(pinned);
    triggers.forEach(node => node.remove());
    cache.clear();
  };
}
