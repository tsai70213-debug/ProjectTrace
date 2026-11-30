"use strict";

const $ = (id) => document.getElementById(id);
const form = $("review");
const fields = form.elements;
const workbookDrawer = $("workbook-drawer");
const workbookToggle = $("workbook-toggle");
const workbookList = $("workbook-list");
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

let project;
let sheet;
let selected;
let reviews = new Map();
const unsavedReviews = new Map();
let workbooks = [];
let workbookVersions = new Map();
let activeWorkbook = -1;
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
      } else if (cells[serial] && (cells[wireName] || cells[length])) {
        current = { row: headerRow + offset + 2, cells };
        wires.push(current);
      } else if (!cells[serial] && current) {
        cells.forEach((value, column) => {
          if (value) current.cells[column] = [current.cells[column], value].filter(Boolean).join("\n");
        });
      }
    });
    if (!wires.length) return null;
    const metadata = rows.slice(0, headerRow).flat().map((value) => value.trim());
    const meta = (label) => metadata.find((value) => value.startsWith(label))?.replace(/^[^:：]+[:：]\s*/, "") || "";
    return {
      name: sheetName, headers, serial, wireName, front, length, back, remark, specification,
      model: meta("機型"), part: meta("料號"), revision: meta("版次"),
      wires, notes: notes.filter(Boolean),
    };
  }).filter(Boolean);
  if (!sheets.length) throw new Error("找不到備線清單。請使用含 NO、線名、前接頭及長度欄位的工作表。");
  return { name, sheets };
}

function reviewKey(wire, worksheet = sheet) {
  const key = [project.name, worksheet.name, worksheet.model, worksheet.part, worksheet.revision, worksheet.headers, wire.row, wire.cells];
  const version = workbooks[activeWorkbook].version;
  if (version > 1) key.push(version);
  return JSON.stringify(key);
}

function reviewFor(wire) {
  return reviews.get(wire.row);
}

function designLength(wire, worksheet = sheet) {
  const value = normalized(wire.cells[worksheet.length]);
  const match = value.match(/^(\d+(?:\.\d+)?|\.\d+)(mm|cm|m|毫米|公厘|公分|公尺)?$/);
  if (!match) return null;
  const unit = match[2] || normalized(worksheet.headers[worksheet.length]).match(/\(([^)]+)\)$/)?.[1];
  const multipliers = { mm: 1, 毫米: 1, 公厘: 1, cm: 10, 公分: 10, m: 1000, 公尺: 1000 };
  const converted = Number(match[1]) * multipliers[unit];
  return Number.isFinite(converted) ? converted : null;
}

function legacyLengthStatus(wire, review, worksheet) {
  const reference = designLength(wire, worksheet);
  if (reference === null || !review.actual || review.tolerance === "") return "pending";
  const actual = Number(review.actual);
  const tolerance = Number(review.tolerance ?? 0);
  const roundingError = 2 * Number.EPSILON * Math.max(actual, reference, tolerance);
  return Math.abs(actual - reference) <= tolerance + roundingError ? "complete" : "revise";
}

function loadReview(wire, worksheet = sheet, includeDraft = true) {
  if (cloudMode) {
    const key = cloudReviewKey(workbooks[activeWorkbook]?.id, worksheet.name, wire.row);
    const remote = cloudReviews.get(key);
    const draft = includeDraft ? cloudPending.get(key)?.changes : undefined;
    return { ...blankReview, ...remote?.review_data, ...draft, history: remote?.history };
  }
  const key = reviewKey(wire, worksheet);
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
  if (review.revise || review.content === "wrong" || needsAdjustment(review.lengthMode) || review.priorLengthIssue) return "revise";
  if (review.content === "correct" && review.lengthMode === "same") return "complete";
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

function drawTable() {
  if (!sheet) return;
  const search = normalized($("search").value);
  const filter = $("filter").value;
  const columns = listColumns();
  const matches = sheet.wires.filter((wire) => {
    return (filter === "all" || statusOf(wire) === filter) && wire.cells.some((cell) => normalized(cell).includes(search));
  });
  const body = $("table-body");
  body.replaceChildren();
  for (const wire of matches) {
    const row = body.insertRow();
    row.classList.toggle("selected", wire === selected);
    for (const column of columns) {
      const cell = row.insertCell();
      cell.classList.toggle("secondary-column", isSecondaryColumn(column));
      if (column === sheet.wireName) {
        const button = node("button", wire.cells[column] || "查看項目", "wire-button");
        button.type = "button";
        button.setAttribute("aria-pressed", String(wire === selected));
        button.addEventListener("click", () => {
          drawDetail(wire);
          drawTable();
          $("detail-title").focus();
        });
        cell.append(button);
      } else {
        const value = column === sheet.front ? wire.cells[column].split("\n")[0] : wire.cells[column];
        cell.textContent = value || "—";
        if (column === sheet.serial || column === sheet.length) cell.className = "code";
      }
    }
    const results = node("div", "", "row-results");
    const content = contentResults[reviewFor(wire).content];
    results.append(badge(statusOf(wire)), node("span", content.label, "row-content " + content.tone));
    row.insertCell().append(results);
  }
  if (!matches.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = columns.length + 1;
    cell.className = "empty";
    cell.textContent = "沒有符合條件的備線項目。";
  }
  $("row-count").textContent = `顯示 ${matches.length} / ${sheet.wires.length} 筆`;
}

function updateDetail() {
  const review = reviewFor(selected);
  const last = review.history?.at(-1);
  $("review-operator").textContent = last ? `最近核對工號 ${last.employeeId}` : "";
  const reference = designLength(selected);
  const result = adjustedLength(reference, review.lengthMode, review.adjustment);
  $("detail-status").replaceChildren(badge(statusOf(selected)));
  const content = contentResults[review.content];
  $("content-result").replaceChildren(node("span", content.label, "badge " + content.tone));
  $("adjusted-length").textContent = result === null ? "—" : `${number.format(result)} mm`;
  const feedback = $("length-feedback");
  feedback.className = "length-feedback";
  if (fields.adjustment.getAttribute("aria-invalid")) {
    feedback.classList.add("revise");
    feedback.textContent = fields.adjustment.validationMessage;
  } else if (needsAdjustment(review.lengthMode)) {
    feedback.classList.add("revise");
    const direction = review.lengthMode === "increase" ? "增加" : "縮短";
    if (!review.adjustment) feedback.textContent = `請輸入要${direction}的毫米數。`;
    else if (reference === null) feedback.textContent = `需${direction} ${number.format(Number(review.adjustment))} mm。原表線長缺少可辨識的數值或單位。`;
    else feedback.textContent = `需${direction} ${number.format(Number(review.adjustment))} mm。`;
  } else if (review.lengthMode === "same") {
    feedback.classList.add("complete");
    feedback.textContent = "線長已核對，無需調整。";
  } else if (review.actual) {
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
  const reference = designLength(wire);
  const original = wire.cells[sheet.length] || "—";
  $("reference").textContent = reference === null ? original : `${number.format(reference)} mm`;
  $("reference").title = `原表 ${original}`;

  fillReviewFields(reviewFor(wire));
  if (cloudMode) drawCloudDraftStatus();
  else $("save-status").textContent = "核對紀錄儲存在此瀏覽器";
  updateDetail();
}

function fillReviewFields(review) {
  fields.lengthMode.value = review.lengthMode;
  fields.adjustment.value = review.adjustment;
  fields.content.value = review.content;
  fields.revise.checked = review.revise;
  fields.note.value = review.note;
  syncValidation();
}

function syncValidation() {
  const mode = fields.lengthMode.value;
  const enabled = needsAdjustment(mode);
  const input = fields.adjustment;
  const reference = designLength(selected);
  $("adjustment-field").hidden = !enabled;
  input.disabled = !enabled;
  input.setCustomValidity("");
  if (enabled && (input.validity.badInput || (input.value !== "" && !(input.valueAsNumber > 0)))) {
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
    const existing = matches.find((item) => JSON.stringify(item.data.sheets) === sheets);
    if (existing) return workbooks.indexOf(existing);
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
  return readProject(file.name, bytes);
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

async function refreshCloudReviews() {
  const workbook = workbooks[activeWorkbook];
  if (!workbook || !operator) return;
  const generation = cloudSession;
  const response = await cloudRequest("/_shared?view=reviews&id=" + workbook.id);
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

function queueCloudReview(review, previous, target) {
  const names = ["lengthMode", "adjustment"].includes(target.name)
    ? ["lengthMode", "adjustment"] : [target.name];
  if (!names.some((name) => review[name] !== previous[name])) return;
  const id = workbooks[activeWorkbook].id;
  const key = cloudReviewKey(id, sheet.name, selected.row);
  const changes = { ...cloudPending.get(key)?.changes };
  for (const name of names) changes[name] = review[name];
  cloudPending.set(key, { id, worksheet: sheet.name, row: selected.row, changes });
  const savedLocally = saveCloudPending();
  drawCloudDraftStatus(savedLocally ? "" : "草稿無法儲存在瀏覽器，請先保留此頁。");
}

function currentCloudDrafts() {
  const id = workbooks[activeWorkbook]?.id;
  return [...cloudPending].filter(([, edit]) => edit.id === id);
}

function drawCloudDraftStatus(messageText = "") {
  const count = currentCloudDrafts().length;
  updateCloudSaveButton(count);
  $("save-status").textContent = messageText || (cloudWriteRunning ? "正在儲存核對結果…"
    : count ? `${count} 筆修改待儲存` : "目前沒有待儲存的修改");
}

function updateCloudSaveButton(count = currentCloudDrafts().length) {
  $("save-reviews").disabled = cloudWriteRunning || form.inert || !count
    || fields.adjustment.getAttribute("aria-invalid") === "true";
}

function clearSavedDraft(key, saved) {
  const latest = cloudPending.get(key);
  if (!latest) return;
  const remaining = { ...latest.changes };
  const lengthChanged = ["lengthMode", "adjustment"].some((name) => remaining[name] !== saved.changes[name]);
  for (const field of Object.keys(saved.changes)) {
    const isLengthField = field === "lengthMode" || field === "adjustment";
    if (remaining[field] === saved.changes[field] && !(isLengthField && lengthChanged)) delete remaining[field];
  }
  if (Object.keys(remaining).length) cloudPending.set(key, { ...latest, changes: remaining });
  else cloudPending.delete(key);
}

async function saveCloudReviews() {
  if (!operator || cloudWriteRunning || form.inert || fields.adjustment.getAttribute("aria-invalid")) return;
  const edits = currentCloudDrafts();
  if (!edits.length) return;
  const workbookId = edits[0][1].id;
  const generation = cloudSession;
  let result = "";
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
        clearSavedDraft(key, edit);
        acceptCloudReview(edit.id, record);
        saveCloudPending();
        renderCloudReviews(edit.id);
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
      const feedback = workbooks[activeWorkbook]?.id === workbookId
        ? result || (!currentCloudDrafts().length ? "已儲存至共用線表" : "") : "";
      drawCloudDraftStatus(feedback);
    }
  }
}

function cloudSignInRequired(error) {
  if (![401, 409].includes(error.status)) return false;
  returnToOperatorGate("登入已過期或另一個分頁已切換工號，請重新登入。");
  return true;
}

function recordReview(previous, next, target) {
  let history = previous.history ?? [];
  const changes = Object.keys(auditLabels)
    .filter((field) => previous[field] !== next[field])
    .map((field) => ({ field, before: previous[field], after: next[field] }));
  if (!changes.length) return;

  // Keep one change per focused text or number edit, while still saving each input.
  const draftField = target === fields.note ? "note" : target === fields.adjustment ? "adjustment" : null;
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
  if (field === "lengthMode") return lengthModes[value];
  if (field === "content") return contentResults[value].label;
  if (field === "revise") return value ? "是" : "否";
  if (field === "adjustment" && value !== "") return Number(value);
  return value;
}

function returnToOperatorGate(errorText = "") {
  if (cloudMode) {
    cloudSession++;
    cloudBooks.clear();
    cloudReviews.clear();
    cloudPending.clear();
    workbooks = [];
    selectWorkbook(-1);
    drawWorkbookList();
  }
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

function trackReviewEdit(entry, previous, review, target) {
  if (!trackingEnabled || entry === undefined) return;
  const isDraft = target === fields.note || target === fields.adjustment;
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
    workbook: project.name, version: workbooks[activeWorkbook].version, worksheet: sheet.name,
    row: selected.row, wire: selected.cells[sheet.serial]?.slice(0, 250),
    wireName: selected.cells[sheet.wireName]?.slice(0, 250),
    statusBefore: pendingReviewLog?.details.statusBefore ?? statuses[statusOf(selected, previous)],
    statusAfter: statuses[statusOf(selected, review)],
    changes: entry.changes.map(({ field, before, after }) => ({
      field: auditLabels[field], before: valueForLog(field, before), after: valueForLog(field, after),
    })),
  };
  pendingReviewLog = { target, entry, details };
  if (!isDraft) commitReviewLog();
}

function exportReviewReport() {
  if (!operator || !project) return;
  const date = taipeiTime.format(new Date());
  const version = workbooks[activeWorkbook].version;
  const summary = [
    ["備線核對報告"],
    ["來源線表", project.name],
    ["線表版本", version],
    ["產出者工號", operator],
    ["產出時間（台灣）", date],
    ["備線工作表數", project.sheets.length],
  ];
  const results = [[
    "工作表", "原表列", "線號", "線名", "前接頭", "後接頭", "線材規格", "原設計線長",
    "線長調整", "調整量（mm）", "調整後線長（mm）", "接線核對", "其他修改事項",
    "整體狀態", "現場備註", "最近操作工號", "最近操作時間（台灣）",
  ]];
  const historyRows = [["工作表", "原表列", "線號", "線名", "操作工號", "操作時間（台灣）", "欄位", "修改前", "修改後"]];
  for (const worksheet of project.sheets) {
    for (const wire of worksheet.wires) {
      const review = loadReview(wire, worksheet, false);
      const history = review.history ?? [];
      const latest = history.at(-1);
      const adjusted = adjustedLength(designLength(wire, worksheet), review.lengthMode, review.adjustment);
      const identity = [worksheet.name, wire.row, wire.cells[worksheet.serial], wire.cells[worksheet.wireName]];
      results.push([
        ...identity, wire.cells[worksheet.front], wire.cells[worksheet.back], wire.cells[worksheet.specification],
        wire.cells[worksheet.length], lengthModes[review.lengthMode], reportValue("adjustment", review.adjustment),
        adjusted ?? "", contentResults[review.content].label, reportValue("revise", review.revise),
        statuses[statusOf(wire, review)], review.note, latest?.employeeId ?? "",
        latest ? taipeiTime.format(new Date(latest.at)) : "",
      ]);
      for (const { employeeId, at, changes } of history) {
        for (const { field, before, after } of changes) {
          historyRows.push([...identity, employeeId, taipeiTime.format(new Date(at)), auditLabels[field],
            reportValue(field, before), reportValue(field, after)]);
        }
      }
    }
  }
  const report = XLSX.utils.book_new();
  for (const [name, data, widths] of [
    ["報告資訊", summary, [24, 45]],
    ["核對結果", results, [18, 10, 10, 20, 25, 20, 30, 16, 16, 16, 20, 16, 16, 14, 36, 18, 26]],
    ["修改紀錄", historyRows, [18, 10, 10, 20, 18, 26, 18, 36, 36]],
  ]) {
    const reportSheet = XLSX.utils.aoa_to_sheet(data);
    reportSheet["!cols"] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(report, reportSheet, name);
  }
  const source = project.name.replace(/\.xlsx?$/i, "");
  const versionLabel = version > 1 ? `_版本${version}` : "";
  const filename = `${source}${versionLabel}_核對報告_${date.slice(0, 10)}.xlsx`;
  XLSX.writeFile(report, filename);
  track("report_export", { workbook: project.name, version, filename });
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
    }
    accessInput.value = "";
  }
  operator = actor.employeeId;
  role = actor.role;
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
$("switch-operator").addEventListener("click", async () => {
  if (cloudMode && cloudPending.size && !saveCloudPending() && !window.confirm("草稿無法保存在瀏覽器。確定要離開？")) return;
  commitReviewLog();
  track("operator_switch");
  if (cloudMode) {
    try {
      await cloudRequest("/_session", { method: "DELETE" });
    } catch (error) {
      if (error.status !== 409) {
        message("暫時無法登出，請重試。", true);
        return;
      }
    }
  }
  returnToOperatorGate();
});
$("export-report").addEventListener("click", async () => {
  try {
    if (cloudMode) await refreshCloudReviews();
    exportReviewReport();
  } catch (error) {
    if (!cloudMode || !cloudSignInRequired(error)) message("無法匯出核對報告，請重試。", true);
  }
});

form.addEventListener("submit", (event) => event.preventDefault());
form.addEventListener("focusout", () => {
  commitReviewLog();
  ongoingEdit = null;
  if (cloudMode) setTimeout(() => {
    if (selected && !form.contains(document.activeElement)) fillReviewFields(reviewFor(selected));
  }, 0);
});
form.addEventListener("input", (event) => {
  if (!operator) return;
  if (pendingReviewLog && pendingReviewLog.target !== event.target) commitReviewLog();
  const lengthMode = fields.lengthMode.value;
  const previous = reviewFor(selected);
  if (event.target === fields.lengthMode && !needsAdjustment(lengthMode)) fields.adjustment.value = "";
  syncValidation();
  const review = {
    ...previous,
    lengthMode,
    adjustment: needsAdjustment(lengthMode) && fields.adjustment.validity.valid ? fields.adjustment.value : "",
    priorLengthIssue: event.target === fields.lengthMode ? false : previous.priorLengthIssue,
    content: fields.content.value,
    revise: fields.revise.checked,
    note: fields.note.value,
  };
  if (cloudMode) {
    const changed = ["lengthMode", "adjustment"].includes(event.target.name)
      ? ["lengthMode", "adjustment"] : [event.target.name];
    for (const name of Object.keys(blankReview)) {
      if (!changed.includes(name)) review[name] = previous[name];
    }
  }
  reviews.set(selected.row, review);
  if (cloudMode) {
    queueCloudReview(review, previous, event.target);
    updateCloudSaveButton();
  } else {
    const entry = recordReview(previous, review, event.target);
    const key = reviewKey(selected);
    const saved = writeStorage(key, review);
    if (saved) unsavedReviews.delete(key);
    else unsavedReviews.set(key, review);
    $("save-status").textContent = saved ? "已儲存至此瀏覽器" : "瀏覽器無法儲存，請保留此頁。";
    trackReviewEdit(entry, previous, review, event.target);
  }
  updateDetail();
  drawSummary();
  drawTable();
});

$("search").addEventListener("input", drawTable);
$("filter").addEventListener("change", drawTable);
workbookToggle.addEventListener("click", () => {
  workbookDrawer.showModal();
  workbookToggle.setAttribute("aria-expanded", "true");
  workbookDrawer.querySelector('[aria-pressed="true"]')?.focus();
});
$("workbook-close").addEventListener("click", () => workbookDrawer.close());
workbookDrawer.addEventListener("click", (event) => {
  if (event.target !== workbookDrawer) return;
  const bounds = workbookDrawer.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX >= bounds.right) workbookDrawer.close();
});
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
$("save-reviews").addEventListener("click", saveCloudReviews);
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
    let imported = 0;
    let archived = 0;
    let lastWorkbook = activeWorkbook;
    let lastPublished;
    for (const file of files) {
      try {
        if (location.protocol === "https:" && file.size > maxCloudWorkbookBytes) {
          throw new Error("檔案超過 Neon 匯入上限 4 MB。");
        }
        const data = await readWorkbookFile(file);
        const sha256 = await archiveWorkbook(file, importingOperator);
        if (sha256) archived++;
        if (cloudMode) lastPublished = { name: data.name, sha256 };
        else lastWorkbook = addWorkbook(data);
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
    const notices = [];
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
