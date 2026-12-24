import type {
  ReadingActivityQuery, ReadingActivityRange, ReadingActivityStats
} from "@uknowledge/knowledge-schema";
import { ApiRequestError, createKnowledgeApiClient } from "./api-client.js";
import { hasServerProfileChange } from "./server-profiles.js";
import { getSettings } from "./settings.js";
import { bindThemeModePreference } from "./theme.js";

const PAGE_SIZE = 20;
const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const number = new Intl.NumberFormat("en");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat("en", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
const clock = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const offsetClock = new Intl.DateTimeFormat("en", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset"
});

const filters = element<HTMLFormElement>("filters");
const period = element<HTMLSelectElement>("period");
const category = element<HTMLSelectElement>("category");
const customRange = element("custom-range");
const fromInput = element<HTMLInputElement>("from");
const toInput = element<HTMLInputElement>("to");
const rangeLabel = element("range-label");
const filterError = element("filter-error");
const loadState = element("load-state");
const status = element("status");
const retry = element<HTMLButtonElement>("retry");
const results = element("results");
const chartScale = element("chart-scale");
const bars = element("trend-bars");
const trendNote = element("trend-note");
const trendChars = element<HTMLButtonElement>("trend-chars");
const trendBlocks = element<HTMLButtonElement>("trend-blocks");
const details = element("item-details");
const detailsRange = element("details-range");
const clearBucket = element<HTMLButtonElement>("clear-bucket");
const table = element<HTMLTableElement>("items-table");
const items = element<HTMLTableSectionElement>("items");
const detailsStatus = element("details-status");
const retryDetails = element<HTMLButtonElement>("retry-details");
const pagination = element("pagination");
const previous = element<HTMLButtonElement>("previous");
const next = element<HTMLButtonElement>("next");

const settings = await getSettings();
const client = createKnowledgeApiClient(settings);
bindThemeModePreference(settings.themeMode);
element("library-name").textContent = settings.profiles.find(({ id }) => id === settings.activeProfileId)?.name ?? "";

let currentQuery: ReadingActivityQuery | undefined;
let overview: ReadingActivityStats | undefined;
let selectedBucket: ReadingActivityRange | undefined;
let detailOffset = 0;
let metric: "readChars" | "readBlocks" = "readChars";
let overviewRequest: AbortController | undefined;
let detailRequest: AbortController | undefined;

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && hasServerProfileChange(changes)) globalThis.location.reload();
});
period.addEventListener("change", () => {
  const custom = period.value === "custom";
  customRange.hidden = !custom;
  fromInput.disabled = toInput.disabled = !custom;
  filterError.hidden = true;
  if (custom) {
    if (!fromInput.value && currentQuery) {
      fromInput.value = localInputValue(currentQuery.from);
      toInput.value = localInputValue(currentQuery.to);
    }
    fromInput.focus();
  } else {
    applyFilters();
  }
});
category.addEventListener("change", applyFilters);
filters.addEventListener("submit", (event) => {
  event.preventDefault();
  applyFilters();
});
retry.addEventListener("click", () => {
  void loadOverview();
});
retryDetails.addEventListener("click", () => {
  void loadDetails();
});
clearBucket.addEventListener("click", () => selectBucket());
trendChars.addEventListener("click", () => setMetric("readChars"));
trendBlocks.addEventListener("click", () => setMetric("readBlocks"));
previous.addEventListener("click", () => {
  detailOffset = Math.max(0, detailOffset - PAGE_SIZE);
  void loadDetails();
});
next.addEventListener("click", () => {
  detailOffset += PAGE_SIZE;
  void loadDetails();
});

void client.categories().then(({ categories }) => {
  category.append(...categories.map((name) => new Option(name, name)));
}).catch(() => {
  // The all-categories query remains available if the catalog request fails.
});
applyFilters();

function applyFilters(): void {
  const range = selectedRange();
  filterError.hidden = Boolean(range);
  if (!range) {
    filterError.textContent = "Enter a valid range with an end time after the start time.";
    return;
  }
  currentQuery = { ...range, timeZone, category: category.value || undefined, offset: 0, limit: PAGE_SIZE };
  rangeLabel.textContent = `${formatRange(range)} · ${timeZone}`;
  void loadOverview();
}

function selectedRange(): (ReadingActivityRange & Pick<ReadingActivityQuery, "bucket">) | undefined {
  if (period.value === "custom") {
    const from = new Date(fromInput.value).getTime();
    const to = new Date(toInput.value).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || from >= to
      || localInputValue(from) !== fromInput.value || localInputValue(to) !== toInput.value) return;
    return { from, to, bucket: to - from <= 48 * 60 * 60 * 1000 ? "hour" : "day" };
  }
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const previousDays = period.value === "month" ? 29 : period.value === "week" ? 6 : 0;
  start.setDate(start.getDate() - previousDays);
  return { from: start.getTime(), to: Math.max(now.getTime(), start.getTime() + 1), bucket: previousDays ? "day" : "hour" };
}

async function loadOverview(): Promise<void> {
  if (!currentQuery) return;
  overviewRequest?.abort();
  detailRequest?.abort();
  const request = new AbortController();
  overviewRequest = request;
  overview = undefined;
  selectedBucket = undefined;
  detailOffset = 0;
  results.hidden = true;
  loadState.hidden = false;
  retry.hidden = true;
  status.textContent = "Loading reading stats…";
  try {
    const data = await client.readingActivityStats(currentQuery, request.signal);
    if (request.signal.aborted) return;
    overview = data;
    element("total-chars").textContent = number.format(data.totals.readChars);
    element("total-blocks").textContent = number.format(data.totals.readBlocks);
    loadState.hidden = true;
    results.hidden = false;
    renderTrend();
    updateDetailsRange();
    renderDetails(data);
  } catch (error) {
    if (request.signal.aborted) return;
    status.textContent = overviewError(error);
    retry.hidden = false;
  }
}

function overviewError(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 400) return "Couldn't load this date range. Try a shorter range.";
    if (error.status === 401 || error.status === 403) return "Couldn't access this library. Check your server credentials in Settings.";
  }
  return "Couldn't load reading stats. Check your server connection and try again.";
}

function setMetric(value: typeof metric): void {
  metric = value;
  trendChars.setAttribute("aria-pressed", String(metric === "readChars"));
  trendBlocks.setAttribute("aria-pressed", String(metric === "readBlocks"));
  renderTrend();
}

function renderTrend(): void {
  if (!overview || !currentQuery) return;
  const { buckets } = overview;
  const highest = Math.max(0, ...buckets.map((bucket) => bucket[metric]));
  bars.dataset.metric = metric;
  bars.style.setProperty("--bucket-count", String(buckets.length));
  const hourly = currentQuery.bucket === "hour";
  const axis = highest > 1 ? [highest, Math.round(highest / 2), 0] : [highest, 0];
  chartScale.replaceChildren(...[...new Set(axis)].map((value) => {
    const tick = document.createElement("span");
    tick.textContent = compact.format(value);
    tick.style.bottom = `${highest ? value / highest * 100 : 0}%`;
    return tick;
  }));
  const step = Math.ceil(buckets.length / 8);
  bars.replaceChildren(...buckets.map((bucket, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "trend-bar";
    button.dataset.from = String(bucket.from);
    const formatter = hourly ? offsetClock : dateTime;
    const caption = `${formatter.format(bucket.from)} – ${formatter.format(bucket.to)} · ${countLabel(bucket.readChars, "character")} · ${countLabel(bucket.readBlocks, "block")}`;
    button.setAttribute("aria-label", caption);
    button.title = caption;
    const fill = document.createElement("span");
    fill.className = "bar-fill";
    fill.style.height = highest && bucket[metric] ? `max(3px, ${bucket[metric] / highest * 100}%)` : "2px";
    fill.classList.toggle("is-empty", !bucket[metric]);
    const label = document.createElement("span");
    label.className = "bar-label";
    label.setAttribute("aria-hidden", "true");
    if (index % step === 0) label.textContent = (hourly ? clock : day).format(bucket.from);
    button.append(fill, label);
    button.addEventListener("click", () => selectBucket(selectedBucket?.from === bucket.from ? undefined : bucket));
    return button;
  }));
  trendNote.textContent = highest
    ? `${hourly ? "Hourly" : "Daily"} totals count each block once per period. Select a bar to see its items.`
    : "No reading activity in this date range.";
  updateChartSelection();
}

function updateChartSelection(): void {
  for (const button of Array.from(bars.querySelectorAll("button"))) {
    button.setAttribute("aria-pressed", String(button.dataset.from === String(selectedBucket?.from)));
  }
}

function selectBucket(bucket?: ReadingActivityRange): void {
  selectedBucket = bucket;
  detailOffset = 0;
  updateChartSelection();
  updateDetailsRange();
  if (!bucket && overview) {
    detailRequest?.abort();
    renderDetails(overview);
  } else {
    void loadDetails();
  }
}

function updateDetailsRange(): void {
  detailsRange.textContent = selectedBucket ? formatRange(selectedBucket) : "Full date range";
  clearBucket.hidden = !selectedBucket;
}

async function loadDetails(): Promise<void> {
  if (!currentQuery) return;
  detailRequest?.abort();
  const request = new AbortController();
  detailRequest = request;
  table.hidden = pagination.hidden = retryDetails.hidden = true;
  details.setAttribute("aria-busy", "true");
  detailsStatus.hidden = false;
  detailsStatus.textContent = "Loading items…";
  try {
    const data = await client.readingActivityStats({
      ...currentQuery, ...selectedBucket, offset: detailOffset
    }, request.signal);
    if (!request.signal.aborted) renderDetails(data);
  } catch {
    if (request.signal.aborted) return;
    details.removeAttribute("aria-busy");
    detailsStatus.textContent = "Couldn't load items.";
    retryDetails.hidden = false;
  }
}

function renderDetails(data: ReadingActivityStats): void {
  details.removeAttribute("aria-busy");
  retryDetails.hidden = true;
  table.hidden = data.items.length === 0;
  detailsStatus.hidden = !table.hidden;
  detailsStatus.textContent = "No items in this period.";
  items.replaceChildren(...data.items.map((item) => {
    const row = document.createElement("tr");
    const title = row.insertCell();
    if (item.title) {
      const link = document.createElement("a");
      link.href = `reader.html?${new URLSearchParams({ itemId: item.itemId, category: item.category })}`;
      link.textContent = item.title;
      title.append(link);
    } else {
      title.textContent = item.itemId;
    }
    row.insertCell().textContent = item.category;
    row.insertCell().textContent = number.format(item.readChars);
    row.insertCell().textContent = number.format(item.readBlocks);
    return row;
  }));
  pagination.hidden = data.itemCount <= PAGE_SIZE && detailOffset === 0;
  element("item-count").textContent = countLabel(data.itemCount, "item");
  previous.disabled = detailOffset === 0;
  next.disabled = detailOffset + PAGE_SIZE >= data.itemCount;
}

function localInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatRange(range: ReadingActivityRange): string {
  return dateTime.formatRange(range.from, range.to);
}

function countLabel(count: number, noun: string): string {
  return `${number.format(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing element: ${id}`);
  return target as T;
}
