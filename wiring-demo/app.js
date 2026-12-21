"use strict";

const $ = (id) => document.getElementById(id);
const form = $("review");
const fields = form.elements;
const workbookDrawer = $("workbook-drawer");
const workbookToggle = $("workbook-toggle");
const workbookList = $("workbook-list");
const switchOperatorDialog = $("switch-operator-dialog");
const switchOperatorConfirm = $("switch-operator-confirm");
const switchOperatorCancel = $("switch-operator-cancel");
const switchOperatorStatus = $("switch-operator-status");
let switchWithUnsavedDrafts = false;
const reportDialog = $("report-dialog");
const reportOptions = $("report-options");
const reportWorkbooks = $("report-workbooks");
const reportSelectAll = $("report-select-all");
const reportDownload = $("report-download");
const reportOriginal = $("report-original");
const employeeInput = $("employee-id");
const accessInput = $("access-code");
const cloudMode = location.protocol === "https:";
const statuses = { pending: "待核對", complete: "已確認", revise: "需修改" };
const blankReview = { lengthMode: "", adjustment: "", content: "pending", revise: false, note: "" };
const contentResults = {
  pending: { label: "接線待核對", tone: "pending" },
  correct: { label: "接線正確", tone: "complete" },
  wrong: { label: "接線有誤", tone: "revise" },
};
const lengthModes = { "": "待核對", same: "不需調整", increase: "需增加", decrease: "需縮短" };
const auditLabels = {
  lengthMode: "線長調整", adjustment: "調整量（mm）", content: "接線內容",
  revise: "其他修改事項", note: "現場備註",
};
const taipeiTime = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Taipei" });
const storagePrefix = "wiring-review-v1:";
const trackingPrefix = "wiring-tracking-outbox:";
const trackingEnabled = location.protocol === "https:" || (location.hostname === "localhost" && location.protocol === "http:");
const maxCloudWorkbookBytes = 4_000_000;
const number = new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 6 });
const normalized = (value) => String(value ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
const lengthPattern = /^(\d+(?:\.\d+)?|\.\d+)(mm|cm|m|毫米|公厘|公分|公尺)?$/;
const lengthUnits = { mm: 1, 毫米: 1, 公厘: 1, cm: 10, 公分: 10, m: 1000, 公尺: 1000 };

let project;
let sheet;
let selected;
let editingOutsideFilter;
let lengthControls = [];
let reviews = new Map();
const unsavedReviews = new Map();
let workbooks = [];
let workbookVersions = new Map();
let activeWorkbook = -1;
let reportBooks = [];
let reportRequest;
let operator = "";
let role = "";
let ongoingEdit = null;
let pendingReviewLog = null;
let trackingInFlight = false;
let trackingRetry;
const trackingOutbox = new Map();
const cloudBooks = new Map();
const cloudReviews = new Map();
const cloudPending = new Map();
let cloudSession = 0;
let catalogRequest = 0;
let cloudWriteRunning = false;

function node(tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(storagePrefix + key));
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(storagePrefix + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function restoreTrackingOutbox() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(trackingPrefix)) continue;
      const event = JSON.parse(localStorage.getItem(key));
      if (event?.id) trackingOutbox.set(event.id, event);
    }
  } catch {
    // Tracking remains available for this page even when browser storage is unavailable.
  }
}

async function flushTracking() {
  const canSend = (event) => !cloudMode || event.employeeId === operator;
  if (trackingInFlight || ![...trackingOutbox.values()].some(canSend)) return;
  trackingInFlight = true;
  clearTimeout(trackingRetry);
  try {
    for (const [id, event] of trackingOutbox) {
      if (!canSend(event)) continue;
      const response = await fetch("/_tracking", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event), keepalive: true,
      });
      if (!response.ok) break;
      trackingOutbox.delete(id);
      try { localStorage.removeItem(trackingPrefix + id); } catch {}
    }
  } catch {
    // Keep queued actions until the tracking endpoint becomes available.
  } finally {
    trackingInFlight = false;
    if (!cloudMode && [...trackingOutbox.values()].some(canSend)) trackingRetry = setTimeout(flushTracking, 5000);
  }
}

function track(action, details = {}, employeeId = operator, time = new Date().toISOString()) {
  if (!trackingEnabled || !employeeId) return;
  const event = { id: crypto.randomUUID(), time, action, employeeId, details };
  trackingOutbox.set(event.id, event);
  try { localStorage.setItem(trackingPrefix + event.id, JSON.stringify(event)); } catch {}
  flushTracking();
}

function commitReviewLog() {
  if (!pendingReviewLog) return;
  const { entry, details } = pendingReviewLog;
  pendingReviewLog = null;
  track("review_changed", details, entry.employeeId, entry.at);
}

function savedReviewEntries() {
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(storagePrefix))
    .map((key) => [key, localStorage.getItem(key)]);
}

function downloadReviewBackup() {
  const entries = savedReviewEntries();
  if (!entries.length) return "此檔案頁面沒有已儲存的線表紀錄。";
  const backup = JSON.stringify({ format: "wiring-review-backup-v1", entries });
  const url = URL.createObjectURL(new Blob([backup], { type: "application/json" }));
  const link = node("a", "");
  link.href = url;
  link.download = "wiring-review-backup.json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "備份已下載。請在 localhost 登入畫面選擇此備份。";
}

function restoreReviewBackup(backup) {
  if (backup?.format !== "wiring-review-backup-v1" || !Array.isArray(backup.entries) || !backup.entries.length) {
    throw new Error("請選擇從舊版備線核對台下載的備份。");
  }
  if (savedReviewEntries().length) {
    throw new Error("localhost 已有儲存資料，無法直接匯入這份備份。");
  }
  const keys = new Set();
  for (const entry of backup.entries) {
    const [key, value] = Array.isArray(entry) ? entry : [];
    if (typeof key !== "string" || !key.startsWith(storagePrefix) || typeof value !== "string" || keys.has(key)) {
      throw new Error("備份格式有誤。");
    }
    try {
      if (!JSON.parse(value)) throw new Error();
    } catch {
      throw new Error("備份格式有誤。");
    }
    keys.add(key);
  }
  const restored = [];
  try {
    for (const [key, value] of backup.entries) {
      localStorage.setItem(key, value);
      restored.push(key);
    }
  } catch {
    for (const key of restored) localStorage.removeItem(key);
    throw new Error("瀏覽器無法儲存備份，請確認剩餘儲存空間。");
  }
  try {
    initializeDashboard();
  } catch {
    for (const key of restored) localStorage.removeItem(key);
    initializeDashboard();
    throw new Error("備份中的線表資料無法讀取。");
  }
}

function readProject(name, bytes) {
  const workbook = XLSX.read(bytes, { cellHTML: false });
  const sheets = workbook.SheetNames.map((sheetName) => {
    const source = workbook.Sheets[sheetName];
    if (!source["!ref"]) return null;
    const rows = XLSX.utils.sheet_to_json(source, { header: 1, range: 0, raw: false, defval: "" });
    const headerRow = rows.findIndex((row) => {
      const labels = row.map(normalized);
      return labels.some((label) => /^(no\.?|編號|序號)$/.test(label))
        && labels.includes("線名") && labels.includes("前接頭")
        && labels.some((label) => /^(長度|線長|設計長度|線長\(.+\)|長度\(.+\))$/.test(label));
    });
    if (headerRow < 0) return null;

    const headers = rows[headerRow].map((label) => label.trim().replace(/\s+/g, ""));
    const labels = headers.map(normalized);
    const serial = labels.findIndex((label) => /^(no\.?|編號|序號)$/.test(label));
    const wireName = labels.indexOf("線名");
    const front = labels.indexOf("前接頭");
    const length = labels.findIndex((label) => /^(長度|線長|設計長度|線長\(.+\)|長度\(.+\))$/.test(label));
    const back = labels.indexOf("後接頭");
    const remark = labels.findIndex((label) => /^(備註|備考)$/.test(label));
    const specification = labels.findIndex((label) => /線材|^規格$/.test(label));
    const notes = [];
    const wires = [];
    let current = null;
    let inNotes = false;
    rows.slice(headerRow + 1).forEach((row, offset) => {
      const cells = headers.map((_, column) => row[column]?.trim() || "");
      const populated = row.map((value) => value.trim()).filter(Boolean);
      if (!populated.length) return;
      if (/^備註\s*[:：]/.test(populated[0])) inNotes = true;
      if (inNotes) {
        notes.push(populated.join(" ").replace(/^備註\s*[:：]\s*/, ""));
        return;
      }
      if (cells[serial] && (cells[wireName] || cells[length])) {
        current = { row: headerRow + offset + 2, cells, lengths: [] };
        wires.push(current);
      } else if (!cells[serial] && current) {
        cells.forEach((value, column) => {
          if (value) current.cells[column] = [current.cells[column], value].filter(Boolean).join("\n");
        });
      } else return;
      if (cells[length]) {
        current.lengths.push({
          row: headerRow + offset + 2,
          label: [cells[wireName], cells[remark]].filter(Boolean).join(" · "),
          cells: cells.slice(),
        });
      }
    });
    if (!wires.length) return null;
    const metadata = rows.slice(0, headerRow).flat().map((value) => value.trim());
    const meta = (label) => metadata.find((value) => value.startsWith(label))?.replace(/^[^:：]+[:：]\s*/, "") || "";
    return {
      name: sheetName, headers, serial, wireName, front, length, back, remark, specification,
      model: meta("機型"), part: meta("料號"), revision: meta("版次"),
      wires: wires.map(({ lengths, ...wire }) => {
        if (lengths.length > 1) return { ...wire, lengths };
        if (lengths[0] && lengths[0].row !== wire.row) return { ...wire, lengthRow: lengths[0].row };
        return wire;
      }),
      notes: notes.filter(Boolean),
    };
  }).filter(Boolean);
  if (!sheets.length) throw new Error("找不到備線清單。請使用含 NO、線名、前接頭及長度欄位的工作表。");
  return { name, sheets };
}

function reviewKey(wire, worksheet = sheet, { data, version } = workbooks[activeWorkbook]) {
  const key = [data.name, worksheet.name, worksheet.model, worksheet.part, worksheet.revision, worksheet.headers, wire.row, wire.cells];
  if (version > 1) key.push(version);
  return JSON.stringify(key);
}

function reviewFor(wire) {
  return reviews.get(wire.row);
}

function readLength(original, header) {
  const match = normalized(original).match(lengthPattern);
  if (!match) return null;
  const unit = match[2] || normalized(header).match(/\(([^)]+)\)$/)?.[1];
  const scalar = lengthUnits[unit];
  const value = Number(match[1]);
  return Number.isFinite(value * scalar) ? { value, scalar } : null;
}

function designLength(wire, worksheet = sheet, original = wire.cells[worksheet.length]) {
  const length = readLength(original, worksheet.headers[worksheet.length]);
  return length ? length.value * length.scalar : null;
}

function legacyLengthStatus(wire, review, worksheet) {
  const reference = designLength(wire, worksheet);
  if (reference === null || !review.actual || review.tolerance === "") return "pending";
  const actual = Number(review.actual);
  const tolerance = Number(review.tolerance ?? 0);
  const roundingError = 2 * Number.EPSILON * Math.max(actual, reference, tolerance);
  return Math.abs(actual - reference) <= tolerance + roundingError ? "complete" : "revise";
}

function loadReview(wire, worksheet = sheet, includeDraft = true, workbook = workbooks[activeWorkbook]) {
  if (cloudMode) {
    const key = cloudReviewKey(workbook.id, worksheet.name, wire.row);
    const remote = cloudReviews.get(key);
    const saved = { ...blankReview, ...remote?.review_data, history: remote?.history };
    const pending = includeDraft ? cloudPending.get(key) : undefined;
    if (!pending) return saved;
    const draft = { ...pending.changes };
    for (const field of pending.onlyWhenPending ?? []) {
      const group = reviewFieldGroup(field);
      const eligible = field === "content" ? saved.content === "pending" : group.every((name) => !saved[name]);
      if (!eligible) for (const name of group) delete draft[name];
    }
    return { ...saved, ...draft };
  }
  const key = reviewKey(wire, worksheet, workbook);
  const stored = unsavedReviews.get(key) ?? readStorage(key);
  if (!stored || Object.hasOwn(stored, "lengthMode")) return { ...blankReview, ...stored };
  const previousStatus = legacyLengthStatus(wire, stored, worksheet);
  return {
    ...blankReview,
    ...stored,
    lengthMode: previousStatus === "complete" ? "same" : "",
    priorLengthIssue: previousStatus === "revise",
  };
}

function needsAdjustment(mode) {
  return mode === "increase" || mode === "decrease";
}

function adjustedLength(reference, mode, amount) {
  if (reference === null || !mode) return null;
  if (mode === "same") return reference;
  if (!amount) return null;
  return mode === "increase" ? reference + Number(amount) : reference - Number(amount);
}

function statusOf(wire, review = reviewFor(wire)) {
  const modes = wire.lengths?.map(({ row }) => review["lengthMode@" + row]) ?? [review.lengthMode];
  if (review.revise || review.content === "wrong" || modes.some(needsAdjustment)
    || (!wire.lengths && review.priorLengthIssue)) return "revise";
  if (review.content === "correct" && modes.every((mode) => mode === "same")) return "complete";
  return "pending";
}

function badge(status) {
  return node("span", statuses[status], "badge " + status);
}

function drawSummary() {
  const counts = { pending: 0, complete: 0, revise: 0 };
  sheet.wires.forEach((wire) => counts[statusOf(wire)]++);
  $("count-total").textContent = sheet.wires.length;
  Object.keys(counts).forEach((status) => { $("count-" + status).textContent = counts[status]; });
  $("progress").max = sheet.wires.length;
  $("progress").value = counts.complete;
  $("progress-label").textContent = `已確認 ${counts.complete} / ${sheet.wires.length} 筆`;
}

function listColumns() {
  return [...new Set([sheet.serial, sheet.wireName, sheet.front, sheet.specification, sheet.length])].filter((column) => column >= 0).sort((a, b) => a - b);
}

function isSecondaryColumn(column) {
  return column === sheet.front || column === sheet.specification;
}

function matchingWires() {
  if (!sheet) return [];
  const search = normalized($("search").value);
  const filter = $("filter").value;
  return sheet.wires.filter((wire) => {
    return (filter === "all" || statusOf(wire) === filter) && wire.cells.some((cell) => normalized(cell).includes(search));
  });
}

function selectReviewWire(wire, moveFocus = true) {
  drawDetail(wire);
  drawTable();
  if (moveFocus && window.matchMedia("(max-width: 1023px)").matches) {
    $("detail-title").focus({ preventScroll: true });
    $("detail-title").scrollIntoView({ block: "start" });
  } else if (moveFocus) {
    $("table-body").querySelector('.wire-button[aria-pressed="true"]')?.focus({ preventScroll: true });
  }
}

function drawTable({ applyFilter = false, preserveEditing = false } = {}) {
  if (!sheet) return;
  const columns = listColumns();
  const matches = matchingWires();
  const matchesSelection = matches.includes(selected);
  if (applyFilter || matchesSelection) editingOutsideFilter = undefined;
  else if (preserveEditing) editingOutsideFilter = selected;
  const hasPinnedSelection = Boolean(selected && editingOutsideFilter === selected);
  const visibleRows = hasPinnedSelection ? [...matches, selected] : matches;
  const body = $("table-body");
  body.replaceChildren();
  for (const wire of visibleRows) {
    const row = body.insertRow();
    row.classList.add("wire-row");
    row.classList.toggle("selected", wire === selected);
    for (const column of columns) {
      const cell = row.insertCell();
      cell.classList.toggle("secondary-column", isSecondaryColumn(column));
      cell.classList.toggle("serial-column", column === sheet.serial);
      cell.classList.toggle("name-column", column === sheet.wireName);
      cell.classList.toggle("length-column", column === sheet.length);
      if (column === sheet.wireName) {
        const button = node("button", wire.cells[column] || "查看項目", "wire-button");
        button.type = "button";
        button.setAttribute("aria-pressed", String(wire === selected));
        if (sheet.serial >= 0 && sheet.serial !== sheet.wireName) {
          button.append(node("span", `線號 ${wire.cells[sheet.serial] || "未填"}`, "mobile-wire-id"));
        }
        button.addEventListener("click", () => {
          selectReviewWire(wire);
        });
        cell.append(button);
      } else {
        const value = column === sheet.front ? wire.cells[column].split("\n")[0] : wire.cells[column];
        cell.textContent = value || "—";
        if (column === sheet.serial || column === sheet.length) cell.classList.add("code");
      }
    }
    const results = node("div", "", "row-results");
    const content = contentResults[reviewFor(wire).content];
    results.append(badge(statusOf(wire)), node("span", content.label, "row-content " + content.tone));
    if (hasPinnedSelection && wire === selected) results.append(node("span", "正在編輯，狀態已變更", "muted"));
    row.insertCell().append(results);
    row.addEventListener("click", (event) => {
      if (event.target.closest("button, input, select, textarea, a")) return;
      if (window.getSelection()?.toString()) return;
      selectReviewWire(wire);
    });
  }
  if (!visibleRows.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = columns.length + 1;
    cell.className = "empty";
    cell.textContent = "沒有符合條件的備線項目。";
    const clear = node("button", "清除搜尋與篩選", "drawer-close");
    clear.type = "button";
    clear.addEventListener("click", clearWireFilters);
    cell.append(clear);
  }
  $("row-count").textContent = `顯示 ${matches.length} / ${sheet.wires.length} 筆${hasPinnedSelection ? "，另保留編輯中線材" : ""}`;
  const selectionIndex = matches.indexOf(selected);
  $("previous-wire").disabled = selectionIndex <= 0;
  $("next-wire").disabled = selectionIndex < 0 || selectionIndex >= matches.length - 1;
  const outside = Boolean(selected && selectionIndex < 0);
  for (const id of ["selection-filter-hint", "detail-filter-hint"]) {
    const hint = $(id);
    hint.hidden = !outside;
    hint.replaceChildren();
    if (outside) {
      const clear = node("button", "清除搜尋與篩選", "drawer-close");
      clear.type = "button";
      clear.addEventListener("click", clearWireFilters);
      hint.append(hasPinnedSelection
        ? "目前線材的狀態已變更，保留編輯中項目以完成核對。"
        : "原選取的線材不在篩選結果中，編輯區已收起，草稿與紀錄仍保留。", clear);
    }
  }
  $("review").classList.toggle("outside-filter", outside);
  const selectedIsVisible = matchesSelection || hasPinnedSelection;
  const moveFocus = !selectedIsVisible && form.contains(document.activeElement);
  form.hidden = !selectedIsVisible;
  $("detail-name").hidden = !selectedIsVisible;
  $("detail-status").hidden = !selectedIsVisible;
  $("review-operator").hidden = !selectedIsVisible;
  $("review-footer").hidden = !selectedIsVisible && !cloudMode;
  $("empty-detail").hidden = selectedIsVisible;
  if (!selectedIsVisible) $("empty-detail-message").textContent = matches.length
    ? "請從清單重新選取線材。" : "沒有符合條件的線材，請調整搜尋或篩選。";
  if (cloudMode) updateCloudSaveButton();
  if (moveFocus) $("clear-review-filter").focus();
}

function clearWireFilters() {
  $("search").value = "";
  $("filter").value = "all";
  drawTable({ applyFilter: true });
}

function navigateWire(offset) {
  const matches = matchingWires();
  const index = matches.indexOf(selected);
  if (index >= 0 && matches[index + offset]) selectReviewWire(matches[index + offset]);
}

function updateDetail() {
  const review = reviewFor(selected);
  const last = review.history?.at(-1);
  $("review-operator").textContent = last ? `最近核對工號 ${last.employeeId}` : "";
  $("detail-status").replaceChildren(badge(statusOf(selected)));
  const content = contentResults[review.content];
  $("content-result").replaceChildren(node("span", content.label, "badge " + content.tone));
  $("prior-group-length").hidden = !(review.lengthMode || review.adjustment || review.actual)
    || !selected.lengths?.some(({ row }) => !review["lengthMode@" + row]);
  for (const control of lengthControls) updateLengthDetail(control, review);
}

function updateLengthDetail({ mode, amount, reference, adjusted, feedback }, review) {
  const lengthMode = review[mode.name];
  const adjustment = review[amount.name];
  const result = adjustedLength(reference, lengthMode, adjustment);
  adjusted.textContent = result === null ? "—" : `${number.format(result)} mm`;
  feedback.className = "length-feedback";
  if (amount.getAttribute("aria-invalid")) {
    feedback.classList.add("revise");
    feedback.textContent = amount.validationMessage;
  } else if (needsAdjustment(lengthMode)) {
    feedback.classList.add("revise");
    const direction = lengthMode === "increase" ? "增加" : "縮短";
    if (!adjustment) feedback.textContent = `請輸入要${direction}的毫米數。`;
    else if (reference === null) feedback.textContent = `需${direction} ${number.format(Number(adjustment))} mm。原表線長缺少可辨識的數值或單位。`;
    else feedback.textContent = `需${direction} ${number.format(Number(adjustment))} mm。`;
  } else if (lengthMode === "same") {
    feedback.classList.add("complete");
    feedback.textContent = "線長已核對，無需調整。";
  } else if (review.actual && !selected.lengths) {
    feedback.textContent = `上次實測 ${number.format(Number(review.actual))} mm。請確認是否需調整。`;
  } else {
    feedback.textContent = "請確認線長是否需要調整。";
  }
}

function drawWireDiagram(wire) {
  const labels = sheet.headers.map(normalized);
  const stripLength = /^剝線長(?:\(.+\))?$/;
  const frontStrip = labels.findIndex((label, i) => i > sheet.front && i < sheet.length && stripLength.test(label));
  const backName = labels.findIndex((label, i) => i > sheet.length && label === "線名");
  const backStrip = labels.findIndex((label, i) => i > sheet.length && stripLength.test(label));
  const values = {
    "wire-front-name": sheet.wireName,
    "wire-front-connector": sheet.front,
    "wire-front-strip": frontStrip,
    "wire-back-name": backName,
    "wire-back-connector": sheet.back,
    "wire-back-strip": backStrip,
    "wire-specification": sheet.specification,
    "wire-design-length": sheet.length,
  };
  for (const [id, column] of Object.entries(values)) {
    $(id).textContent = wire.cells[column] || "—";
  }
  const middle = $("wire-middle");
  middle.replaceChildren();
  const rightStart = Math.min(...[backName, backStrip, sheet.back].filter((column) => column > sheet.length));
  if (Number.isFinite(rightStart)) {
    for (let column = sheet.length + 1; column < rightStart; column++) {
      const value = wire.cells[column];
      if (!value) continue;
      const field = node("div", "");
      const letter = XLSX.utils.encode_col(column);
      const label = sheet.headers[column];
      field.append(node("dt", label ? `${label}（${letter}欄）` : `${letter} 欄`), node("dd", value));
      middle.append(field);
    }
  }
  middle.hidden = !middle.childElementCount;
  const remark = wire.cells[sheet.remark] || "";
  $("wire-remark-text").textContent = remark;
  $("wire-remarks").hidden = !remark;
}

function drawDetail(wire) {
  commitReviewLog();
  if (wire !== selected) editingOutsideFilter = undefined;
  selected = wire;
  ongoingEdit = null;
  $("detail-title").tabIndex = -1;
  $("detail-name").textContent = `原表第 ${wire.row} 列 · ${wire.cells[sheet.wireName]}`;
  form.hidden = false;
  $("empty-detail").hidden = true;
  drawWireDiagram(wire);
  const all = $("source-all");
  all.replaceChildren();
  sheet.headers.forEach((label, column) => {
    if (!label && !wire.cells[column]) return;
    const repeated = sheet.headers.filter((heading) => heading === label).length > 1;
    const heading = repeated ? `${label}（${XLSX.utils.encode_col(column)}欄）` : label;
    all.append(node("dt", heading || `${XLSX.utils.encode_col(column)} 欄`), node("dd", wire.cells[column] || "—"));
  });
  drawLengthFields(wire);
  fillReviewFields(reviewFor(wire));
  if (operator) showPhotos(wire);
  if (cloudMode) drawCloudDraftStatus();
  else {
    $("save-status").textContent = invalidLengthInput() ? "調整量待填，未完成紀錄已保留在此瀏覽器。" : "核對紀錄儲存在此瀏覽器";
    $("save-status").dataset.state = invalidLengthInput() ? "pending" : "saved";
  }
  updateDetail();
}

function drawLengthFields(wire) {
  const single = $("single-length-fields");
  const segments = $("segment-length-fields");
  single.hidden = Boolean(wire.lengths);
  segments.hidden = !wire.lengths;
  segments.replaceChildren();
  lengthControls = (wire.lengths ?? [null]).map((segment, index) => {
    const controls = segment ? single.cloneNode(true) : single;
    const mode = controls.querySelector('[name="lengthMode"]');
    const amount = controls.querySelector('[name="adjustment"]');
    const amountField = controls.querySelector("#adjustment-field");
    const referenceLabel = controls.querySelector("#reference");
    const adjusted = controls.querySelector("#adjusted-length");
    const feedback = controls.querySelector("#length-feedback");
    const original = (segment?.cells ?? wire.cells)[sheet.length];
    const reference = designLength(wire, sheet, original);
    referenceLabel.textContent = reference === null ? original || "—" : `${number.format(reference)} mm`;
    referenceLabel.title = `原表 ${original || "—"}`;
    if (segment) {
      mode.name += "@" + segment.row;
      amount.name += "@" + segment.row;
      for (const element of [referenceLabel, adjusted, feedback, amountField]) element.id += "-" + segment.row;
      amount.setAttribute("aria-describedby", feedback.id);
      const group = node("fieldset", "", "segment-length");
      const title = [`第 ${index + 1} 條`, segment.label, `原表第 ${segment.row} 列`].filter(Boolean).join(" · ");
      group.append(node("legend", title), ...controls.children);
      segments.append(group);
    }
    return { mode, amount, amountField, reference, adjusted, feedback };
  });
}

function fillReviewFields(review) {
  for (const { mode, amount } of lengthControls) {
    mode.value = review[mode.name] ?? "";
    amount.value = review[amount.name] ?? "";
  }
  fields.content.value = review.content;
  fields.revise.checked = review.revise;
  fields.note.value = review.note;
  lengthControls.forEach(syncValidation);
}

function syncValidation({ mode: select, amount: input, amountField, reference }) {
  const mode = select.value;
  const enabled = needsAdjustment(mode);
  amountField.hidden = !enabled;
  input.disabled = !enabled;
  input.setCustomValidity("");
  if (enabled && input.value === "") {
    input.setCustomValidity(cloudMode
      ? "請填寫調整量；目前僅保留未完成紀錄，尚不能儲存至共用線表或匯出。"
      : "請填寫調整量；未完成紀錄會保留在此瀏覽器，尚不能匯出。");
  } else if (enabled && (input.validity.badInput || (input.value !== "" && !(input.valueAsNumber > 0)))) {
    input.setCustomValidity("請輸入大於 0 的毫米數。");
  } else if (enabled && input.value && reference !== null) {
    const result = adjustedLength(reference, mode, input.value);
    if (result <= 0) input.setCustomValidity("縮短量必須小於設計線長。");
    else if (!Number.isFinite(result)) input.setCustomValidity("請輸入有效的調整量。");
  }
  if (input.validity.valid) input.removeAttribute("aria-invalid");
  else input.setAttribute("aria-invalid", "true");
}

function openSheet(index) {
  editingOutsideFilter = undefined;
  sheet = project.sheets[index];
  $("model").textContent = sheet.model || sheet.name;
  $("part").textContent = sheet.part ? "料號 " + sheet.part : "";
  $("revision").textContent = sheet.revision ? "版次 " + sheet.revision : "";
  $("sheet-name").textContent = `工作表 ${sheet.name}`;
  $("sheet").value = String(index);
  $("search").value = "";
  $("filter").value = "all";
  reviews = new Map(sheet.wires.map((wire) => [wire.row, loadReview(wire)]));
  const header = node("tr", "");
  $("table-head").replaceChildren(header);
  for (const column of [...listColumns(), -1]) {
    const cell = node("th", sheet.headers[column] || "核對狀態");
    if (column >= 0 && isSecondaryColumn(column)) cell.classList.add("secondary-column");
    if (column >= 0 && column === sheet.serial) cell.classList.add("serial-column");
    if (column >= 0 && column === sheet.wireName) cell.classList.add("name-column");
    if (column >= 0 && column === sheet.length) cell.classList.add("length-column");
    cell.scope = "col";
    header.append(cell);
  }
  $("source-notes").hidden = !sheet.notes.length;
  $("notes-list").replaceChildren(...sheet.notes.map((note) => node("li", note)));
  drawDetail(sheet.wires[0]);
  drawSummary();
  drawTable();
}

function openProject(data, index = 0) {
  project = data;
  $("complete-review-status").textContent = "";
  $("file-name").textContent = data.name;
  $("sheet").replaceChildren(...data.sheets.map((item, i) => {
    const option = node("option", item.name);
    option.value = i;
    return option;
  }));
  $("sheet-control").hidden = data.sheets.length < 2;
  $("export-report").disabled = false;
  openSheet(index);
}

function addWorkbook(data, sheetIndex = 0) {
  const matches = workbooks.filter((item) => item.data.name === data.name);
  if (matches.length) {
    const sheets = JSON.stringify(data.sheets);
    const legacySheets = JSON.stringify(data.sheets, (key, value) => ["lengths", "lengthRow"].includes(key) ? undefined : value);
    const existing = matches.find((item) => {
      const saved = JSON.stringify(item.data.sheets);
      return saved === sheets || saved === legacySheets;
    });
    if (existing) {
      existing.data = data;
      return workbooks.indexOf(existing);
    }
  }
  // Keep version numbers unique so a new import cannot pick up another version's reviews.
  const version = (workbookVersions.get(data.name) ?? 0) + 1;
  workbookVersions.set(data.name, version);
  workbooks.push({ data, sheetIndex, version });
  return workbooks.length - 1;
}

function saveWorkbooks(list = workbooks, index = activeWorkbook) {
  return writeStorage("workbooks", {
    workbooks: list, activeWorkbook: index, versions: [...workbookVersions],
  });
}

function selectWorkbook(index) {
  activeWorkbook = index;
  const workbook = workbooks[index];
  $("complete-review").disabled = !workbook || (cloudMode && (!workbook.reviewsReady || cloudWriteRunning));
  $("overview").hidden = !workbook;
  $("workspace").hidden = !workbook;
  $("dashboard-empty").hidden = Boolean(workbook);
  if (workbook) {
    openProject(workbook.data, workbook.sheetIndex);
    if (cloudMode) {
      form.inert = !workbook.reviewsReady;
      if (form.inert) drawCloudDraftStatus("正在讀取共用核對紀錄…");
      refreshCloudReviews().catch((error) => {
        if (workbooks[activeWorkbook] === workbook && !cloudSignInRequired(error)) {
          drawCloudDraftStatus("無法讀取共用核對紀錄，請重新整理。");
        }
      });
    }
  } else {
    clearPhotos();
    project = sheet = selected = undefined;
    reviews.clear();
    $("model").textContent = "現場接線核對";
    $("file-name").textContent = "尚無線表";
    $("part").textContent = "";
    $("revision").textContent = "";
    $("export-report").disabled = true;
  }
  workbookList.querySelectorAll(".workbook-select").forEach((button, i) => {
    button.setAttribute("aria-pressed", String(i === index));
  });
  if (cloudMode) $("refresh-reviews").disabled = !workbook;
}

function workbookMessage(text, isError = false) {
  const status = $("workbook-message");
  status.textContent = text;
  status.classList.toggle("error", isError);
}

async function removeWorkbook(index) {
  const { data, version } = workbooks[index];
  const title = version > 1 ? `${data.name}（版本 ${version}）` : data.name;
  if (!window.confirm(`確定要從線表清單移除「${title}」？\n原始 Excel 和已儲存的核對紀錄會保留。`)) return;

  if (cloudMode) {
    try {
      await cloudRequest("/_shared?id=" + workbooks[index].id, { method: "DELETE" });
      await refreshCloudCatalog();
      workbookMessage(`已移除共用線表「${title}」。`);
      track("workbook_remove", { workbook: data.name, version });
    } catch {
      workbookMessage("無法移除共用線表，請重試。", true);
    }
    return;
  }
  const remaining = workbooks.filter((_, i) => i !== index);
  let next = activeWorkbook;
  if (index === activeWorkbook) next = Math.min(index, remaining.length - 1);
  else if (index < activeWorkbook) next--;

  if (!saveWorkbooks(remaining, next)) {
    workbookMessage("瀏覽器無法儲存變更，線表仍保留在清單中。", true);
    return;
  }
  workbooks = remaining;
  if (index === activeWorkbook) selectWorkbook(next);
  else activeWorkbook = next;
  drawWorkbookList();
  workbookMessage(`已移除「${title}」。`);
  track("workbook_remove", { workbook: data.name, version });
  (workbookList.querySelector('[aria-pressed="true"]') ?? $("import")).focus();
}

function drawWorkbookList() {
  $("workbook-count").textContent = `${workbooks.length} 個`;
  $("workbook-empty").hidden = workbooks.length > 0;
  workbookList.replaceChildren(...workbooks.map(({ data, version }, index) => {
    const item = node("li", "");
    const button = node("button", "", "workbook-select");
    button.type = "button";
    button.setAttribute("aria-pressed", String(index === activeWorkbook));
    const wires = data.sheets.reduce((count, item) => count + item.wires.length, 0);
    const meta = version > 1 ? `版本 ${version} · ${wires} 筆線材` : `${wires} 筆線材`;
    button.append(node("strong", data.name), node("span", meta));
    button.addEventListener("click", () => {
      if (index !== activeWorkbook) {
        selectWorkbook(index);
        const saved = cloudMode || saveWorkbooks();
        message(saved ? "" : "已切換檔案。瀏覽器無法保留這次切換。", !saved);
      }
      workbookDrawer.close();
    });
    const remove = node("button", "移除", "workbook-remove");
    remove.type = "button";
    const versionLabel = version > 1 ? `（版本 ${version}）` : "";
    remove.setAttribute("aria-label", `移除線表 ${data.name}${versionLabel}`);
    remove.addEventListener("click", () => removeWorkbook(index));
    item.append(button);
    if (!cloudMode || role === "admin") item.append(remove);
    return item;
  }));
}

async function readWorkbookFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const compound = bytes[0] === 0xd0 && bytes[1] === 0xcf;
  const biff = bytes[0] === 0x09 && [0, 2, 4, 8].includes(bytes[1]);
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!/\.xlsx?$/i.test(file.name) || !(compound || biff || zip)) throw new Error("請選擇有效的 .xls 或 .xlsx 工作簿。");
  return { data: readProject(file.name, bytes), bytes };
}

async function archiveWorkbook(file, employeeId) {
  if (!trackingEnabled) return null;
  let response;
  try {
    response = await fetch("/_workbooks", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Workbook-Name": encodeURIComponent(file.name),
        "X-Employee-Id": encodeURIComponent(employeeId),
      },
      body: file,
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    throw new Error("無法將 Excel 儲存至 Neon，請重試。");
  }
  if (response.status === 204 && location.hostname === "localhost") return null;
  if (response.status === 413) throw new Error("檔案超過 Neon 匯入上限 4 MB。");
  if (response.status !== 201) throw new Error("無法將 Excel 儲存至 Neon，請重試。");
  return (await response.json()).sha256;
}

function message(text, isError = false) {
  const target = $("message");
  target.textContent = text;
  target.hidden = !text;
  target.classList.toggle("error", isError);
}

async function cloudRequest(url, options = {}) {
  const headers = new Headers(options.headers);
  if (operator) headers.set("X-ProjectTrace-Operator", encodeURIComponent(operator));
  const response = await fetch(url, { cache: "no-store", ...options, headers });
  if (!response.ok) throw Object.assign(new Error("ProjectTrace request failed"), { status: response.status });
  return response;
}

function cloudReviewKey(id, worksheet, row) {
  return JSON.stringify([id, worksheet, row]);
}

function acceptCloudReview(id, record) {
  const key = cloudReviewKey(id, record.worksheet, record.row_number);
  if ((cloudReviews.get(key)?.revision ?? 0) >= record.revision) return false;
  cloudReviews.set(key, record);
  return true;
}

function renderCloudReviews(id) {
  if (!sheet || workbooks[activeWorkbook]?.id !== id) return;
  reviews = new Map(sheet.wires.map((wire) => [wire.row, loadReview(wire)]));
  if (!form.contains(document.activeElement)) fillReviewFields(reviewFor(selected));
  updateDetail();
  drawSummary();
  drawTable();
}

async function refreshCloudReviews(workbook = workbooks[activeWorkbook], signal) {
  if (!workbook || !operator) return;
  const generation = cloudSession;
  const response = await cloudRequest("/_shared?view=reviews&id=" + workbook.id, { signal });
  const records = await response.json();
  if (generation !== cloudSession) return;
  const updates = records.map((record) => acceptCloudReview(workbook.id, record)).some(Boolean);
  workbook.reviewsReady = true;
  if (workbooks[activeWorkbook]?.id === workbook.id) {
    if (form.inert || updates) renderCloudReviews(workbook.id);
    form.inert = false;
    drawCloudDraftStatus();
  }
}

async function refreshCloudCatalog(preferred) {
  const generation = cloudSession;
  const request = ++catalogRequest;
  const response = await cloudRequest("/_shared?view=workbooks");
  const catalog = await response.json();
  const versionByName = new Map();
  const next = [];
  for (const { id, filename, sha256 } of catalog) {
    if (generation !== cloudSession || request !== catalogRequest) return;
    let book = cloudBooks.get(id);
    if (!book) {
      const file = await cloudRequest("/_shared?view=file&id=" + id);
      const data = readProject(filename, new Uint8Array(await file.arrayBuffer()));
      if (generation !== cloudSession || request !== catalogRequest) return;
      book = { id, sha256, data, sheetIndex: 0, reviewsReady: false };
      cloudBooks.set(id, book);
    }
    const version = (versionByName.get(filename) ?? 0) + 1;
    versionByName.set(filename, version);
    book.version = version;
    next.push(book);
  }
  if (generation !== cloudSession || request !== catalogRequest) return;
  const previous = workbooks[activeWorkbook];
  const updated = next.length !== workbooks.length || next.some((book, i) => book !== workbooks[i]);
  const requested = preferred ? next.findIndex((book) => book.data.name === preferred.name && book.sha256 === preferred.sha256) : -1;
  const keep = next.findIndex((book) => book === previous);
  const index = requested >= 0 ? requested : keep >= 0 ? keep : next.length ? 0 : -1;
  workbooks = next;
  if (next[index] !== previous || !project) selectWorkbook(index);
  else activeWorkbook = index;
  if (updated) drawWorkbookList();
}

function saveCloudPending(employeeId = operator) {
  return writeStorage("cloud-pending:" + employeeId, [...cloudPending]);
}

function reviewFieldGroup(name) {
  const [field, row] = name.split("@");
  if (field !== "lengthMode" && field !== "adjustment") return [name];
  const suffix = row ? "@" + row : "";
  return ["lengthMode" + suffix, "adjustment" + suffix];
}

function queueCloudReview(wire, worksheet, review, previous, names, conditionalFields = []) {
  if (!names.some((name) => review[name] !== (previous[name] ?? ""))) return false;
  const id = workbooks[activeWorkbook].id;
  const key = cloudReviewKey(id, worksheet.name, wire.row);
  const existing = cloudPending.get(key);
  const changes = { ...existing?.changes };
  for (const name of names) changes[name] = review[name];
  const onlyWhenPending = new Set(existing?.onlyWhenPending);
  for (const field of names) onlyWhenPending.delete(reviewFieldGroup(field)[0]);
  for (const field of conditionalFields) onlyWhenPending.add(field);
  const draft = { id, worksheet: worksheet.name, row: wire.row, changes };
  if (onlyWhenPending.size) draft.onlyWhenPending = [...onlyWhenPending];
  cloudPending.set(key, draft);
  return true;
}

function persistCloudDrafts() {
  const savedLocally = saveCloudPending();
  drawCloudDraftStatus(savedLocally ? "" : "草稿無法儲存在瀏覽器，請先保留此頁。");
  return savedLocally;
}

function currentCloudDrafts() {
  const id = workbooks[activeWorkbook]?.id;
  return [...cloudPending].filter(([, edit]) => edit.id === id);
}

function drawCloudDraftStatus(messageText = "") {
  const count = currentCloudDrafts().length;
  const incomplete = count ? incompleteAdjustment(workbooks[activeWorkbook], true, currentCloudDrafts().map(([, edit]) => edit)) : "";
  updateCloudSaveButton(count);
  $("save-status").textContent = messageText || incomplete || (cloudWriteRunning ? "正在儲存核對結果…"
    : count ? `${count} 筆修改待儲存` : "目前沒有待儲存的修改");
  $("save-status").dataset.state = messageText && /無法|尚未|重試/.test(messageText) ? "error" : count ? "pending" : "saved";
  $("save-reviews").setAttribute("aria-busy", String(cloudWriteRunning));
  if (reportDialog.open) updateReportSelection();
}

function updateCloudSaveButton(count = currentCloudDrafts().length) {
  $("complete-review").disabled = cloudWriteRunning || !workbooks[activeWorkbook]?.reviewsReady;
  const incomplete = count ? incompleteAdjustment(workbooks[activeWorkbook], true, currentCloudDrafts().map(([, edit]) => edit)) : "";
  $("save-reviews").disabled = cloudWriteRunning || form.inert || !count
    || Boolean(incomplete);
}

function incompleteAdjustment(book, includeDraft = true, wireRows) {
  for (const worksheet of book.data.sheets) {
    for (const wire of worksheet.wires) {
      if (wireRows && !wireRows.some((edit) => edit.worksheet === worksheet.name && edit.row === wire.row)) continue;
      const review = loadReview(wire, worksheet, includeDraft, book);
      for (const segment of wire.lengths ?? [null]) {
        const suffix = segment ? "@" + segment.row : "";
        const mode = review["lengthMode" + suffix];
        if (!needsAdjustment(mode)) continue;
        const amount = Number(review["adjustment" + suffix]);
        const original = segment?.cells[worksheet.length] ?? wire.cells[worksheet.length];
        const adjusted = adjustedLength(designLength(wire, worksheet, original), mode, amount);
        if (!(amount > 0) || !Number.isFinite(amount) || (adjusted !== null && !(adjusted > 0))) {
          return `${book.data.name}，${worksheet.name}，原表第 ${segment?.row ?? wire.row} 列的線長調整量尚未完成。`;
        }
      }
    }
  }
  return "";
}

function invalidLengthInput() {
  return lengthControls.some(({ amount }) => amount.hasAttribute("aria-invalid"));
}

function clearSavedDraft(key, saved) {
  const latest = cloudPending.get(key);
  if (!latest) return;
  const remaining = { ...latest.changes };
  for (const field of Object.keys(saved.changes)) {
    const group = reviewFieldGroup(field);
    const hadGuard = saved.onlyWhenPending?.includes(group[0]) ?? false;
    const hasGuard = latest.onlyWhenPending?.includes(group[0]) ?? false;
    if (hadGuard === hasGuard && group.every((name) => latest.changes[name] === saved.changes[name])) delete remaining[field];
  }
  if (Object.keys(remaining).length) {
    const next = { ...latest, changes: remaining };
    const guards = latest.onlyWhenPending?.filter((field) => Object.hasOwn(remaining, field));
    if (guards?.length) next.onlyWhenPending = guards;
    else delete next.onlyWhenPending;
    cloudPending.set(key, next);
  } else {
    cloudPending.delete(key);
  }
}

async function saveCloudReviews(book = workbooks[activeWorkbook]) {
  if (!operator || cloudWriteRunning || !book) return false;
  const edits = [...cloudPending].filter(([, edit]) => edit.id === book.id);
  const incomplete = incompleteAdjustment(book, true, edits.map(([, edit]) => edit));
  if (incomplete) {
    drawCloudDraftStatus(incomplete);
    return false;
  }
  if (!edits.length) return true;
  const workbookId = edits[0][1].id;
  const generation = cloudSession;
  let result = "";
  let keptSharedReview = false;
  cloudWriteRunning = true;
  drawCloudDraftStatus();
  try {
    for (const [key, edit] of edits) {
      if (generation !== cloudSession) break;
      try {
        const response = await cloudRequest("/_shared", {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(edit),
        });
        const record = await response.json();
        if (generation !== cloudSession) break;
        keptSharedReview ||= edit.onlyWhenPending?.some((field) => record.review_data[field] !== edit.changes[field]) ?? false;
        clearSavedDraft(key, edit);
        acceptCloudReview(edit.id, record);
        saveCloudPending();
      } catch (error) {
        if (generation !== cloudSession) break;
        if (cloudSignInRequired(error)) break;
        result = error.status === 404
          ? "這份線表已停止共用，草稿仍保存在瀏覽器。"
          : "部分修改尚未儲存，請再按儲存重試。";
        break;
      }
    }
  } finally {
    cloudWriteRunning = false;
    if (generation === cloudSession) {
      renderCloudReviews(workbookId);
      const feedback = workbooks[activeWorkbook]?.id === workbookId
        ? result || (keptSharedReview ? "已處理儲存，保留先前已儲存的核對選項。"
          : !currentCloudDrafts().length ? "已儲存至共用線表" : "") : "";
      drawCloudDraftStatus(feedback);
    }
  }
  return generation === cloudSession && ![...cloudPending.values()].some((edit) => edit.id === workbookId);
}

function cloudSignInRequired(error) {
  if (![401, 409].includes(error.status)) return false;
  returnToOperatorGate("登入已過期或另一個分頁已切換工號，請重新登入。");
  return true;
}

function recordReview(previous, next, target, names) {
  let history = previous.history ?? [];
  const changes = names
    .filter((field) => (previous[field] ?? "") !== next[field])
    .map((field) => ({ field, before: previous[field] ?? "", after: next[field] }));
  if (!changes.length) return;

  // Keep one change per focused text or number edit, while still saving each input.
  const draftField = /^(note|adjustment)(@\d+)?$/.test(target.name) ? target.name : null;
  const singleDraft = draftField && changes.length === 1 && changes[0].field === draftField;
  const last = history.at(-1);
  if (singleDraft && ongoingEdit === target && last?.employeeId === operator
    && last.changes.length === 1 && last.changes[0].field === draftField) {
    history = history.slice(0, -1);
    changes[0].before = last.changes[0].before;
    if (changes[0].before === changes[0].after) {
      ongoingEdit = null;
      next.history = history;
      return null;
    }
  }
  ongoingEdit = singleDraft ? target : null;
  const entry = { employeeId: operator, at: new Date().toISOString(), changes };
  next.history = [...history, entry];
  return entry;
}

function reportValue(field, value) {
  field = field.split("@")[0];
  if (field === "lengthMode") return lengthModes[value ?? ""];
  if (field === "content") return contentResults[value].label;
  if (field === "revise") return value ? "是" : "否";
  if (field === "adjustment" && value != null && value !== "") return Number(value);
  return value ?? "";
}

function auditLabel(name) {
  const [field, row] = name.split("@");
  return row ? `${auditLabels[field]}（原表第 ${row} 列）` : auditLabels[field];
}

function returnToOperatorGate(errorText = "") {
  adminStatistics.setEnabled(false);
  if (switchOperatorDialog.open) switchOperatorDialog.close();
  if (reportDialog.open) closeReportDialog();
  if (cloudMode) {
    cloudSession++;
    cloudBooks.clear();
    cloudReviews.clear();
    cloudPending.clear();
    workbooks = [];
    selectWorkbook(-1);
    drawWorkbookList();
  }
  clearPhotos();
  operator = "";
  role = "";
  ongoingEdit = null;
  employeeInput.value = "";
  accessInput.value = "";
  employeeInput.setCustomValidity("");
  $("dashboard").hidden = true;
  $("dashboard-header").hidden = true;
  $("operator-gate").hidden = false;
  $("operator-error").textContent = errorText;
  $("operator-error").hidden = !errorText;
  if (workbookDrawer.open) workbookDrawer.close();
  employeeInput.focus();
}

function trackReviewEdit(entry, previous, review, target, wire = selected, worksheet = sheet) {
  if (!trackingEnabled || entry === undefined) return;
  const isDraft = /^(note|adjustment)(@\d+)?$/.test(target.name);
  if (!entry) {
    if (isDraft) pendingReviewLog = null;
    return;
  }
  const valueForLog = (field, value) => {
    const displayValue = reportValue(field, value);
    return typeof displayValue === "string" && displayValue.length > 1000
      ? displayValue.slice(0, 1000) + "…" : displayValue;
  };
  const details = {
    workbook: project.name, version: workbooks[activeWorkbook].version, worksheet: worksheet.name,
    row: wire.row, wire: wire.cells[worksheet.serial]?.slice(0, 250),
    wireName: wire.cells[worksheet.wireName]?.slice(0, 250),
    statusBefore: pendingReviewLog?.details.statusBefore ?? statuses[statusOf(wire, previous)],
    statusAfter: statuses[statusOf(wire, review)],
    changes: entry.changes.map(({ field, before, after }) => ({
      field: auditLabel(field), before: valueForLog(field, before), after: valueForLog(field, after),
    })),
  };
  pendingReviewLog = { target, entry, details };
  if (!isDraft) commitReviewLog();
}

function appendReviewReportRows(workbook, sourceColumns, results, historyRows) {
  for (const worksheet of workbook.data.sheets) {
    for (const wire of worksheet.wires) {
      const review = loadReview(wire, worksheet, false, workbook);
      const history = review.history ?? [];
      const latest = history.at(-1);
      const identity = [worksheet.name, wire.row, wire.cells[worksheet.serial], wire.cells[worksheet.wireName]];
      for (const segment of wire.lengths ?? [null]) {
        const suffix = segment ? "@" + segment.row : "";
        const mode = review["lengthMode" + suffix] ?? "";
        const amount = review["adjustment" + suffix];
        const cells = segment?.cells ?? wire.cells;
        const original = cells[worksheet.length];
        const adjusted = adjustedLength(designLength(wire, worksheet, original), mode, amount);
        const wireName = cells[worksheet.wireName];
        const source = segment
          ? [worksheet.name, segment.row, wire.cells[worksheet.serial],
            wireName ? segment.label : [identity[3], segment.label].filter(Boolean).join(" · ")]
          : identity;
        const lengthHistory = segment
          ? history.findLast(({ changes }) => changes.some(({ field }) =>
            field.endsWith(suffix) || ["content", "revise", "note"].includes(field)))
          : latest;
        results.push([
          ...sourceColumns, ...source, cells[worksheet.front], cells[worksheet.back], cells[worksheet.specification],
          original, lengthModes[mode], reportValue("adjustment", amount),
          adjusted ?? "", contentResults[review.content].label, reportValue("revise", review.revise),
          statuses[statusOf(wire, review)], review.note, lengthHistory?.employeeId ?? "",
          lengthHistory ? taipeiTime.format(new Date(lengthHistory.at)) : "",
        ]);
      }
      for (const { employeeId, at, changes } of history) {
        for (const { field, before, after } of changes) {
          const row = Number(field.split("@")[1]) || wire.row;
          historyRows.push([...sourceColumns, identity[0], row, ...identity.slice(2), employeeId, taipeiTime.format(new Date(at)), auditLabel(field),
            reportValue(field, before), reportValue(field, after)]);
        }
      }
    }
  }
}

function exportReviewReport(books) {
  const date = taipeiTime.format(new Date());
  const [{ data, version }] = books;
  const multiple = books.length > 1;
  const sourceHeading = multiple ? ["來源線表", "線表版本"] : [];
  const sourceWidths = multiple ? [36, 12] : [];
  const summary = [
    ["備線核對報告"],
    ...(multiple ? [["來源線表數", books.length]] : [["來源線表", data.name], ["線表版本", version]]),
    ["產出者工號", operator],
    ["產出時間（台灣）", date],
    ["備線工作表數", books.reduce((total, book) => total + book.data.sheets.length, 0)],
  ];
  if (multiple) {
    summary.push([], [...sourceHeading, "備線工作表數"]);
    for (const book of books) summary.push([book.data.name, book.version, book.data.sheets.length]);
  }
  const results = [[
    ...sourceHeading, "工作表", "原表列", "線號", "線名", "前接頭", "後接頭", "線材規格", "原設計線長",
    "線長調整", "調整量（mm）", "調整後線長（mm）", "接線核對", "其他修改事項",
    "整體狀態", "現場備註", "最近操作工號", "最近操作時間（台灣）",
  ]];
  const historyRows = [[...sourceHeading, "工作表", "原表列", "線號", "線名", "操作工號",
    "操作時間（台灣）", "欄位", "修改前", "修改後"]];
  for (const book of books) {
    appendReviewReportRows(book, multiple ? [book.data.name, book.version] : [], results, historyRows);
  }
  const report = XLSX.utils.book_new();
  for (const [name, data, widths] of [
    ["報告資訊", summary, multiple ? [40, 24, 16] : [24, 45]],
    ["核對結果", results, [...sourceWidths, 18, 10, 10, 20, 25, 20, 30, 16, 16, 16, 20, 16, 16, 14, 36, 18, 26]],
    ["修改紀錄", historyRows, [...sourceWidths, 18, 10, 10, 20, 18, 26, 18, 36, 36]],
  ]) {
    const reportSheet = XLSX.utils.aoa_to_sheet(data);
    reportSheet["!cols"] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(report, reportSheet, name);
  }
  const versionLabel = version > 1 ? `_版本${version}` : "";
  const source = multiple ? "多線表" : data.name.replace(/\.xlsx?$/i, "") + versionLabel;
  const filename = `${source}_核對報告_${date.slice(0, 10)}.xlsx`;
  XLSX.writeFile(report, filename);
  track("report_export", multiple ? { workbookCount: books.length, filename } : { workbook: data.name, version, filename });
}

function sourceWorkbookKey({ data, version }) {
  return JSON.stringify([data.name, version]);
}

async function originalWorkbookBytes(book, signal) {
  if (cloudMode) {
    const response = await cloudRequest("/_shared?view=file&id=" + book.id, { signal });
    return new Uint8Array(await response.arrayBuffer());
  }
  const saved = await workbookExport.readSource(sourceWorkbookKey(book)).catch(() => null);
  if (saved) return saved;
  if (book.version === 1 && book.data.name === window.demoWorkbook.name) {
    return Uint8Array.from(atob(window.demoWorkbook.base64), (character) => character.charCodeAt(0));
  }
  throw new Error(`找不到「${book.data.name}（版本 ${book.version}）」的原檔，請重新匯入該檔案再試。`);
}

function originalLengthValue(cell, header, delta) {
  if (!cell || cell.f || cell.F) throw new Error("此線長儲存格含公式或無法讀取。");
  const length = readLength(cell.w ?? cell.v, header);
  if (!length) throw new Error("無法辨識原檔的線長或單位。");
  const adjusted = Number(((cell.t === "n" ? cell.v : length.value) + delta / length.scalar).toPrecision(15));
  if (!Number.isFinite(adjusted) || adjusted <= 0) throw new Error("調整後線長必須大於 0。");
  if (cell.t === "n") return adjusted;
  const original = String(cell.v);
  const parts = original.match(/^(\s*)([0-9０-９]*[.．]?[0-9０-９]+)(.*)$/s);
  if (!parts) throw new Error("無法保留原檔的線長格式。");
  const [, leading, amount, trailing] = parts;
  const digits = amount.normalize("NFKC").split(".")[1]?.length ?? 0;
  const format = new Intl.NumberFormat("en-US", {
    useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 20),
  });
  return leading + format.format(adjusted) + trailing;
}

async function prepareOriginalReport(book, signal, revisionTime) {
  const bytes = await originalWorkbookBytes(book, signal);
  if (signal.aborted) throw signal.reason;
  const source = XLSX.read(bytes, { cellHTML: false, cellNF: Boolean(revisionTime) });
  const changes = new Map();
  for (const worksheet of book.data.sheets) {
    const edits = new Map();
    for (const wire of worksheet.wires) {
      const review = loadReview(wire, worksheet, false, book);
      for (const segment of wire.lengths ?? [null]) {
        const suffix = segment ? "@" + segment.row : "";
        const mode = review["lengthMode" + suffix];
        const amount = Number(review["adjustment" + suffix]);
        if (!needsAdjustment(mode) || !(amount > 0 && Number.isFinite(amount))) continue;
        const row = segment?.row ?? wire.lengthRow ?? wire.row;
        const address = XLSX.utils.encode_cell({ r: row - 1, c: worksheet.length });
        try {
          const delta = mode === "increase" ? amount : -amount;
          const cell = source.Sheets[worksheet.name]?.[address];
          const updated = originalLengthValue(cell, worksheet.headers[worksheet.length], delta);
          if (updated !== cell.v) edits.set(address, updated);
        } catch (error) {
          throw new Error(`「${book.data.name}」${worksheet.name} 的 ${address} 無法寫入。 ${error.message}`, { cause: error });
        }
      }
    }
    if (edits.size) changes.set(worksheet.name, edits);
  }
  const name = book.data.name.replace(/[\\/:*?"<>|]/g, "_");
  let version = book.version > 1 ? `_版本${book.version}` : "";
  let revision;
  let updated;
  try {
    if (revisionTime) {
      const names = new Set(book.data.sheets.map((worksheet) => worksheet.name));
      revision = workbookExport.revisionEdits(source, names, revisionTime, changes);
      version = `_版次${revision.exportedRevision}`;
    }
    updated = workbookExport.patch(bytes, source, changes, revision?.preserveStyles);
  } catch (error) {
    throw new Error(`「${book.data.name}」無法依原格式匯出。 ${error.message}`, { cause: error });
  }
  return {
    name: name.replace(/(\.xlsx?)$/i, `${version}_核對後$1`),
    bytes: updated,
    revision,
  };
}

async function recordRevisionDownload(filename, books, files, time, signal) {
  const event = {
    id: crypto.randomUUID(), time: time.toISOString(), action: "report_export", employeeId: operator,
    details: {
      format: "original", revised: true, filename, workbookCount: files.length,
      workbooks: files.map((file, index) => ({
        workbook: books[index].data.name,
        workbookId: books[index].id,
        sha256: books[index].sha256,
        filename: file.name,
        originalRevision: file.revision.originalRevision,
        exportedRevision: file.revision.exportedRevision,
      })),
    },
  };
  try {
    if (trackingEnabled) {
      const post = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(event), signal };
      const response = cloudMode ? await cloudRequest("/_tracking", post) : await fetch("/_tracking", post);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } else if (!writeStorage("revision-download:" + event.id, event)) {
      throw new Error("瀏覽器無法儲存下載紀錄。");
    }
  } catch (error) {
    signal.throwIfAborted();
    if (cloudMode && cloudSignInRequired(error)) throw error;
    throw new Error("無法保存升版下載紀錄，請重試。", { cause: error });
  }
}

async function exportOriginalReport(books, signal) {
  const time = new Date();
  const stamp = taipeiTime.format(time);
  const revise = cloudMode ? role === "admin" : operator.toLowerCase() === "m6466";
  const files = [];
  const names = new Set();
  for (const book of books) {
    const file = await prepareOriginalReport(book, signal, revise ? stamp : undefined);
    const original = file.name;
    let index = 2;
    while (names.has(file.name.toLowerCase())) {
      file.name = original.replace(/(\.xlsx?)$/i, `_${index++}$1`);
    }
    names.add(file.name.toLowerCase());
    files.push(file);
  }
  if (signal.aborted) return;
  const multiple = files.length > 1;
  const filename = multiple ? `原格式核對線表_${stamp.slice(0, 10)}.zip` : files[0].name;
  const bytes = multiple ? workbookExport.zip(files) : files[0].bytes;
  if (revise) await recordRevisionDownload(filename, books, files, time, signal);
  if (signal.aborted) return;
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = node("a", "");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  if (!revise) track("report_export", { format: "original", workbookCount: books.length, filename });
}

const filePage = location.protocol === "file:";
if (filePage || location.hostname === "localhost") {
  $("migration-tools").hidden = false;
  $("migration-hint").textContent = filePage
    ? "下載此檔案頁面已儲存的線表與核對紀錄。"
    : "首次使用 localhost 時，可匯入從舊檔案頁面下載的紀錄。";
  $("migration-action").textContent = filePage ? "下載舊版紀錄" : "選擇備份";
}
function migrationFeedback(text) {
  $("migration-status").textContent = text;
  $("migration-status").hidden = false;
}
$("migration-action").addEventListener("click", () => {
  if (!filePage) {
    $("migration-file").click();
    return;
  }
  try {
    migrationFeedback(downloadReviewBackup());
  } catch {
    migrationFeedback("無法讀取此瀏覽器的舊版紀錄。");
  }
});
$("migration-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file || filePage || operator) return;
  event.target.value = "";
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    migrationFeedback("無法讀取備份，請確認是有效的 JSON 檔案。");
    return;
  }
  if (operator) return;
  try {
    restoreReviewBackup(backup);
    migrationFeedback("已移轉線表和核對紀錄，請輸入工號進入。");
  } catch (error) {
    migrationFeedback(error.message);
  }
});

$("access-code-field").hidden = !cloudMode;
accessInput.required = cloudMode;
$("refresh-workbooks").hidden = !cloudMode;
$("refresh-reviews").hidden = !cloudMode;
$("save-reviews").hidden = !cloudMode;
if (cloudMode) $("operator-hint").textContent = "請輸入工號及通行碼，開啟共用線表。";

$("operator-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const employeeId = employeeInput.value.trim();
  if (!employeeId) {
    employeeInput.setCustomValidity("請輸入工號。");
    employeeInput.reportValidity();
    return;
  }
  const submit = event.currentTarget.querySelector('[type="submit"]');
  if (submit.disabled) return;
  $("operator-error").hidden = true;
  let actor = { employeeId, role: "" };
  if (cloudMode) {
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    submit.textContent = "正在登入…";
    try {
      const response = await cloudRequest("/_session", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId, code: accessInput.value }),
      });
      actor = await response.json();
    } catch (error) {
      $("operator-error").textContent = [400, 401].includes(error.status)
        ? "工號或通行碼錯誤。" : "暫時無法登入，請重試。";
      $("operator-error").hidden = false;
      return;
    } finally {
      submit.disabled = false;
      submit.setAttribute("aria-busy", "false");
      submit.textContent = "進入備線核對台";
    }
    accessInput.value = "";
  }
  operator = actor.employeeId;
  role = actor.role;
  if (!cloudMode && selected) showPhotos(selected);
  adminStatistics.setEnabled(cloudMode ? role === "admin" : operator.toLowerCase() === "m6466");
  if (cloudMode) {
    cloudSession++;
    cloudPending.clear();
    for (const [key, pending] of readStorage("cloud-pending:" + operator) ?? []) cloudPending.set(key, pending);
    workbooks = [];
    selectWorkbook(-1);
    drawWorkbookList();
    $("import").hidden = role !== "admin";
    $("workbook-archive-hint").hidden = role !== "admin";
    $("dashboard-empty").textContent = role === "admin"
      ? "目前沒有共用線表。請開啟「線表檔案」並匯入 Excel。"
      : "目前沒有共用線表。管理者匯入後會顯示在這裡。";
  }
  track("login");
  $("current-operator").textContent = `工號 ${operator}${cloudMode ? (role === "admin" ? " · 管理者" : " · 使用者") : ""}`;
  $("operator-gate").hidden = true;
  $("dashboard-header").hidden = false;
  $("dashboard").hidden = false;
  workbookToggle.focus();
  if (cloudMode) {
    message("正在讀取共用線表…");
    try {
      await refreshCloudCatalog();
      message("");
    } catch (error) {
      if (!cloudSignInRequired(error)) message("無法讀取共用線表，可在側欄重新整理。", true);
    }
  }
});
employeeInput.addEventListener("input", () => employeeInput.setCustomValidity(""));
$("switch-operator").addEventListener("click", () => {
  if (!operator) return;
  switchWithUnsavedDrafts = false;
  switchOperatorStatus.textContent = cloudMode && cloudPending.size ? "尚有未儲存的修改，草稿會保留在此瀏覽器。" : "";
  switchOperatorDialog.showModal();
});
switchOperatorDialog.addEventListener("cancel", (event) => {
  if (switchOperatorConfirm.disabled) event.preventDefault();
});
$("switch-operator-form").addEventListener("submit", async (event) => {
  if (event.submitter !== switchOperatorConfirm) return;
  event.preventDefault();
  if (!operator || switchOperatorConfirm.disabled) return;
  if (cloudMode && cloudPending.size && !saveCloudPending() && !switchWithUnsavedDrafts) {
    switchOperatorStatus.textContent = "草稿無法保存在瀏覽器。再次按確認切換將離開目前工作畫面。";
    switchWithUnsavedDrafts = true;
    return;
  }
  commitReviewLog();
  track("operator_switch");
  if (cloudMode) {
    const generation = cloudSession;
    switchOperatorStatus.textContent = "正在切換工號…";
    switchOperatorConfirm.disabled = switchOperatorCancel.disabled = true;
    try {
      await cloudRequest("/_session", { method: "DELETE" });
    } catch (error) {
      if (error.status !== 409) {
        if (generation === cloudSession) {
          switchOperatorStatus.textContent = "暫時無法登出，請重試或取消。";
          switchOperatorConfirm.disabled = false;
          switchOperatorConfirm.focus();
        }
        return;
      }
    } finally {
      switchOperatorConfirm.disabled = switchOperatorCancel.disabled = false;
    }
    if (generation !== cloudSession) return;
  }
  returnToOperatorGate();
});
function updateReportSelection() {
  const count = reportWorkbooks.querySelectorAll("input:checked").length;
  reportSelectAll.checked = count === reportBooks.length;
  reportSelectAll.indeterminate = count > 0 && count < reportBooks.length;
  const selectedBooks = Array.from(reportWorkbooks.querySelectorAll("input:checked"), (option) => reportBooks[Number(option.value)]);
  const drafts = cloudMode ? [...cloudPending.values()].filter((edit) => selectedBooks.some((book) => book.id === edit.id)) : [];
  const draftWarning = $("report-draft-warning");
  draftWarning.hidden = !drafts.length;
  draftWarning.textContent = drafts.length ? `選取線表有 ${drafts.length} 筆修改尚未儲存。請先儲存，再匯出包含這些修改的報告。` : "";
  $("report-save-first").hidden = !drafts.length;
  $("report-save-first").disabled = cloudWriteRunning || Boolean(reportRequest);
  $("report-close").disabled = Boolean(reportRequest);
  reportDownload.disabled = !count || Boolean(reportRequest) || cloudWriteRunning || Boolean(drafts.length);
  reportOriginal.disabled = reportDownload.disabled;
  $("report-count").textContent = reportRequest ? "正在準備核對報告…" : `已選 ${count} / ${reportBooks.length} 份線表`;
}

function closeReportDialog() {
  reportRequest?.abort();
  reportDialog.close();
}

$("export-report").addEventListener("click", () => {
  if (!operator || !workbooks.length) return;
  reportBooks = workbooks.slice();
  reportWorkbooks.replaceChildren(...reportBooks.map(({ data, version }, index) => {
    const option = node("label", "", "report-option");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = index;
    input.checked = index === activeWorkbook;
    option.append(input, node("span", `${data.name}（版本 ${version}）`));
    return option;
  }));
  $("report-error").hidden = true;
  updateReportSelection();
  reportDialog.showModal();
  (reportWorkbooks.querySelector("input:checked") ?? reportSelectAll).focus();
});
reportOptions.addEventListener("change", (event) => {
  if (event.target === reportSelectAll) {
    for (const option of reportWorkbooks.querySelectorAll("input")) option.checked = reportSelectAll.checked;
  }
  $("report-error").hidden = true;
  updateReportSelection();
});
$("report-cancel").addEventListener("click", closeReportDialog);
$("report-close").addEventListener("click", closeReportDialog);
$("report-save-first").addEventListener("click", async () => {
  const selectedBooks = Array.from(reportWorkbooks.querySelectorAll("input:checked"), (option) => reportBooks[Number(option.value)]);
  $("report-error").hidden = true;
  for (const book of selectedBooks) {
    if (!await saveCloudReviews(book)) {
      if (!reportDialog.open) return;
      const pending = [...cloudPending.values()].filter((edit) => edit.id === book.id);
      $("report-error").textContent = incompleteAdjustment(book, true, pending) || "尚有修改未儲存，請重試後再匯出。";
      $("report-error").hidden = false;
      break;
    }
  }
  updateReportSelection();
});
reportDialog.addEventListener("cancel", () => {
  reportRequest?.abort();
});
$("report-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!operator || reportRequest) return;
  const books = Array.from(reportWorkbooks.querySelectorAll("input:checked"), (option) => reportBooks[Number(option.value)]);
  if (!books.length) return;
  if (cloudWriteRunning || (cloudMode && [...cloudPending.values()].some((edit) => books.some((book) => book.id === edit.id)))) {
    updateReportSelection();
    return;
  }
  const request = new AbortController();
  const originalFormat = event.submitter === reportOriginal;
  reportRequest = request;
  $("report-error").hidden = true;
  $("report-cancel").focus();
  reportOptions.disabled = true;
  updateReportSelection();
  try {
    if (cloudMode) await Promise.all(books.map((book) => refreshCloudReviews(book, request.signal)));
    if (request.signal.aborted) return;
    for (const book of books) {
      const incomplete = incompleteAdjustment(book, false);
      if (incomplete) throw new Error(incomplete + " 請補齊後再匯出。");
    }
    if (originalFormat) await exportOriginalReport(books, request.signal);
    else exportReviewReport(books);
    if (request.signal.aborted) return;
    reportDialog.close();
  } catch (error) {
    if (!request.signal.aborted && (!cloudMode || !cloudSignInRequired(error))) {
      $("report-error").textContent = !error.status && error.message
        ? error.message : "無法匯出核對報告，請重試。";
      $("report-error").hidden = false;
    }
    request.abort();
  } finally {
    reportRequest = undefined;
    reportOptions.disabled = false;
    updateReportSelection();
  }
});

form.addEventListener("submit", (event) => event.preventDefault());
form.addEventListener("focusout", () => {
  commitReviewLog();
  ongoingEdit = null;
  if (cloudMode) setTimeout(() => {
    if (selected && !switchOperatorDialog.open && !form.contains(document.activeElement) && !invalidLengthInput()) {
      fillReviewFields(reviewFor(selected));
    }
  }, 0);
});
form.addEventListener("input", (event) => {
  const target = event.target;
  if (!operator || form.hidden || !target.name) return;
  if (pendingReviewLog && pendingReviewLog.target !== target) commitReviewLog();
  const previous = reviewFor(selected);
  const review = { ...previous };
  const control = lengthControls.find(({ mode, amount }) => target === mode || target === amount);
  if (control) {
    const { mode, amount } = control;
    if (target === mode && (!needsAdjustment(mode.value) || !amount.validity.valid)) amount.value = "";
    syncValidation(control);
    review[mode.name] = mode.value;
    review[amount.name] = needsAdjustment(mode.value) && amount.validity.valid ? amount.value : "";
    if (target === mode && !selected.lengths) review.priorLengthIssue = false;
  } else if (target === fields.revise) {
    review.revise = target.checked;
  } else {
    review[target.name] = target.value;
  }
  applyReviewEdit(previous, review, target, reviewFieldGroup(target.name));
});

function saveLocalReview(wire, worksheet, previous, review, target, names) {
  const issueChanged = names.some((field) => {
    if ((previous[field] ?? "") === (review[field] ?? "")) return false;
    if (field === "content") return previous.content === "wrong" || review.content === "wrong";
    if (field.startsWith("lengthMode")) return needsAdjustment(previous[field]) || needsAdjustment(review[field]);
    return true;
  });
  if (issueChanged || previous.priorLengthIssue !== review.priorLengthIssue) review.editVersion = (previous.editVersion ?? 0) + 1;
  const entry = recordReview(previous, review, target, names);
  const key = reviewKey(wire, worksheet);
  const saved = writeStorage(key, review);
  if (saved) unsavedReviews.delete(key);
  else unsavedReviews.set(key, review);
  trackReviewEdit(entry, previous, review, target, wire, worksheet);
  return saved;
}

function applyReviewEdit(previous, review, target, names) {
  reviews.set(selected.row, review);
  if (cloudMode) {
    if (queueCloudReview(selected, sheet, review, previous, names)) persistCloudDrafts();
    else updateCloudSaveButton();
  } else {
    const saved = saveLocalReview(selected, sheet, previous, review, target, names);
    $("save-status").textContent = saved
      ? invalidLengthInput() ? "調整量待填，未完成紀錄已保留在此瀏覽器。" : "已儲存至此瀏覽器"
      : "瀏覽器無法儲存，請保留此頁。";
    $("save-status").dataset.state = !saved ? "error" : invalidLengthInput() ? "pending" : "saved";
  }
  updateDetail();
  drawSummary();
  drawTable({ preserveEditing: true });
}

function completePendingFields(wire, previous) {
  const review = { ...previous };
  const names = [];
  const onlyWhenPending = [];
  // Older grouped reviews may record an adjustment without identifying the affected segment.
  const hasLegacyLengthIssue = previous.priorLengthIssue || (wire.lengths && needsAdjustment(previous.lengthMode));
  if (!hasLegacyLengthIssue) {
    for (const segment of wire.lengths ?? [null]) {
      const suffix = segment ? "@" + segment.row : "";
      const mode = "lengthMode" + suffix;
      const amount = "adjustment" + suffix;
      if (previous[mode] || previous[amount]) continue;
      review[mode] = "same";
      review[amount] = "";
      names.push(mode, amount);
      onlyWhenPending.push(mode);
    }
  }
  if (previous.content === "pending") {
    review.content = "correct";
    names.push("content");
    onlyWhenPending.push("content");
  }
  return { review, names, onlyWhenPending };
}

$("complete-review").addEventListener("click", (event) => {
  const workbook = workbooks[activeWorkbook];
  if (!operator || !workbook || (cloudMode && (!workbook.reviewsReady || cloudWriteRunning))) return;
  commitReviewLog();
  const target = event.currentTarget;
  let updated = 0;
  let worksheets = 0;
  let needsRevision = 0;
  let saved = true;
  for (const worksheet of workbook.data.sheets) {
    let updatedSheet = false;
    for (const wire of worksheet.wires) {
      const previous = worksheet === sheet ? reviewFor(wire) : loadReview(wire, worksheet, true, workbook);
      const { review, names, onlyWhenPending } = completePendingFields(wire, previous);
      if (statusOf(wire, review) === "revise") needsRevision++;
      if (!names.length) continue;
      updated++;
      updatedSheet = true;
      if (cloudMode) queueCloudReview(wire, worksheet, review, previous, names, onlyWhenPending);
      else if (!saveLocalReview(wire, worksheet, previous, review, target, names)) saved = false;
      if (worksheet !== sheet) continue;
      reviews.set(wire.row, review);
      if (wire === selected) {
        for (const control of lengthControls) {
          const { mode, amount } = control;
          if (!onlyWhenPending.includes(mode.name)) continue;
          mode.value = review[mode.name];
          amount.value = "";
          syncValidation(control);
        }
        if (onlyWhenPending.includes("content")) fields.content.value = review.content;
      }
    }
    if (updatedSheet) worksheets++;
  }
  const status = $("complete-review-status");
  if (!updated) {
    status.textContent = "整份線表沒有可一鍵確認的欄位。";
    return;
  }
  if (cloudMode) saved = persistCloudDrafts();
  else $("save-status").textContent = saved ? "已儲存至此瀏覽器" : "瀏覽器無法儲存，請保留此頁。";
  updateDetail();
  drawSummary();
  drawTable({ applyFilter: true });
  const result = `已補齊 ${number.format(updated)} 筆線材（${number.format(worksheets)} 個工作表）。`;
  const reminder = needsRevision ? ` ${number.format(needsRevision)} 筆仍需修改。` : "";
  const saveHint = !saved
    ? cloudMode ? " 草稿未能保存在瀏覽器，請保留此頁並儲存核對結果。" : " 部分紀錄未能儲存，請保留此頁。"
    : cloudMode ? " 共用線表須按「儲存核對結果」同步。" : "";
  status.textContent = result + reminder + saveHint;
});

$("search").addEventListener("input", () => drawTable({ applyFilter: true }));
$("filter").addEventListener("change", () => drawTable({ applyFilter: true }));
$("clear-review-filter").addEventListener("click", () => {
  $("search").value = "";
  $("filter").value = "all";
  drawTable({ applyFilter: true });
  $("search").focus();
});
$("previous-wire").addEventListener("click", () => navigateWire(-1));
$("next-wire").addEventListener("click", () => navigateWire(1));
$("back-to-list").addEventListener("click", () => {
  const target = $("table-body").querySelector('.wire-button[aria-pressed="true"]') ?? $("list-title");
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center" });
});

workbookToggle.addEventListener("click", () => {
  workbookDrawer.showModal();
  workbookToggle.setAttribute("aria-expanded", "true");
  workbookDrawer.querySelector('[aria-pressed="true"]')?.focus();
});
$("workbook-close").addEventListener("click", () => workbookDrawer.close());
if (!("closedBy" in HTMLDialogElement.prototype)) {
  for (const dialog of [workbookDrawer, reportDialog]) {
    let backdropPointer = null;
    const outside = ({ clientX, clientY }) => {
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      return clientX < left || clientX >= right || clientY < top || clientY >= bottom;
    };
    dialog.addEventListener("pointerdown", (event) => {
      if (event.isPrimary) backdropPointer = outside(event) ? event.pointerId : null;
    });
    dialog.addEventListener("pointerup", (event) => {
      if (event.pointerId !== backdropPointer) return;
      backdropPointer = null;
      if (outside(event)) dialog === reportDialog ? closeReportDialog() : dialog.close();
    });
    dialog.addEventListener("pointercancel", () => { backdropPointer = null; });
  }
}
reportDialog.addEventListener("close", () => reportRequest?.abort());
workbookDrawer.addEventListener("close", () => {
  workbookToggle.setAttribute("aria-expanded", "false");
});
$("sheet").addEventListener("change", (event) => {
  const index = Number(event.target.value);
  workbooks[activeWorkbook].sheetIndex = index;
  openSheet(index);
  if (!cloudMode && !saveWorkbooks()) message("已切換工作表。瀏覽器無法保留這次切換。", true);
});
$("refresh-workbooks").addEventListener("click", async () => {
  try {
    const previous = workbooks[activeWorkbook]?.id;
    await refreshCloudCatalog();
    if (previous === workbooks[activeWorkbook]?.id) await refreshCloudReviews();
    workbookMessage("已更新共用線表與核對結果。");
  } catch (error) {
    if (!cloudSignInRequired(error)) workbookMessage("暫時無法重新整理，請重試。", true);
  }
});
$("refresh-reviews").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await refreshCloudReviews();
    drawCloudDraftStatus(currentCloudDrafts().length ? "" : "已重新整理核對結果");
  } catch (error) {
    if (!cloudSignInRequired(error)) drawCloudDraftStatus("暫時無法重新整理，請重試。");
  } finally {
    button.disabled = !workbooks[activeWorkbook];
  }
});
$("save-reviews").addEventListener("click", () => saveCloudReviews());
$("import").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", async (event) => {
  const files = [...event.target.files];
  if (!files.length) return;
  const importingOperator = operator;
  event.target.value = "";
  $("import").disabled = true;
  workbookList.inert = true;
  workbookMessage("正在讀取 Excel…");
  try {
    const failures = [];
    const notices = [];
    let imported = 0;
    let archived = 0;
    let lastWorkbook = activeWorkbook;
    let lastPublished;
    for (const file of files) {
      try {
        if (location.protocol === "https:" && file.size > maxCloudWorkbookBytes) {
          throw new Error("檔案超過 Neon 匯入上限 4 MB。");
        }
        const { data, bytes } = await readWorkbookFile(file);
        const sha256 = await archiveWorkbook(file, importingOperator);
        if (sha256) archived++;
        if (cloudMode) lastPublished = { name: data.name, sha256 };
        else {
          lastWorkbook = addWorkbook(data);
          try {
            await workbookExport.saveSource(sourceWorkbookKey(workbooks[lastWorkbook]), bytes);
          } catch {
            notices.push(`「${data.name}」原檔只能在本次開啟期間匯出。`);
          }
        }
        track("workbook_import", {
          workbook: data.name, version: cloudMode ? undefined : workbooks[lastWorkbook].version,
          worksheetCount: data.sheets.length, sha256,
        }, importingOperator);
        imported++;
      } catch (error) {
        const detail = /^(找不到|請選擇|檔案超過|無法將 Excel 儲存)/.test(error.message) ? error.message : "無法讀取這份 Excel。";
        failures.push(`${file.name}：${detail}`);
        track("workbook_import_failed", { workbook: file.name, message: detail }, importingOperator);
      }
    }
    let saved = true;
    if (imported) {
      if (cloudMode) {
        try {
          await refreshCloudCatalog(lastPublished);
        } catch {
          notices.push("原檔已儲存，請重新整理以更新共用線表清單。");
        }
      } else {
        drawWorkbookList();
        selectWorkbook(lastWorkbook);
        saved = saveWorkbooks();
      }
      notices.push(`已匯入 ${imported} 個檔案，清單共 ${workbooks.length} 個。`);
      if (archived) notices.push(`已將 ${archived} 個原始 Excel 儲存至 Neon。`);
      if (!saved) notices.push("瀏覽器無法儲存這次匯入，請保留此頁。");
    }
    const result = [...notices, ...failures].join(" ");
    const hasError = failures.length > 0 || !saved;
    workbookMessage(result, hasError);
    message(workbookDrawer.open ? "" : result, hasError);
  } finally {
    workbookList.inert = false;
    $("import").disabled = false;
  }
});

if (trackingEnabled) {
  restoreTrackingOutbox();
  flushTracking();
  if (!cloudMode) {
    window.addEventListener("online", flushTracking);
    window.addEventListener("pagehide", commitReviewLog);
  }
}

function initializeDashboard() {
  const saved = readStorage("workbooks");
  let index = -1;
  workbookVersions = new Map();
  if (Array.isArray(saved?.workbooks)
    && (!saved.workbooks.length || saved.workbooks[saved.activeWorkbook]?.data?.sheets?.length)) {
    workbooks = saved.workbooks;
    if (workbooks.length) index = saved.activeWorkbook;
    workbookVersions = new Map(saved.versions ?? []);
    for (const { data, version } of workbooks) {
      workbookVersions.set(data.name, Math.max(version, workbookVersions.get(data.name) ?? 0));
    }
  } else {
    workbooks = [];
    const { name, base64 } = window.demoWorkbook;
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    index = addWorkbook(readProject(name, bytes));
    const previous = readStorage("active");
    if (previous?.project?.sheets?.[previous.index]?.wires?.length) {
      index = addWorkbook(previous.project, previous.index);
      workbooks[index].sheetIndex = previous.index;
    }
  }
  drawWorkbookList();
  selectWorkbook(index);
}

try {
  if (!cloudMode) initializeDashboard();
} catch {
  workbooks = [];
  selectWorkbook(-1);
  drawWorkbookList();
  message("載入展示資料失敗，請重新匯入 Excel。", true);
}
