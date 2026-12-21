"use strict";

const adminStatistics = (() => {
  const get = (id) => document.getElementById(id);
  const tabList = get("admin-views");
  const tabs = [get("review-tab"), get("statistics-tab")];
  const panels = [get("review-view"), get("statistics-view")];
  const nativeFocus = "focusGroup" in HTMLElement.prototype;
  const refreshButton = get("statistics-refresh");
  const status = get("statistics-status");
  const issueFilter = get("issue-filter");
  const feedback = get("issue-feedback");
  let saving;
  const allButton = get("statistics-all");
  const booksBody = get("statistics-books");
  const more = get("statistics-more");
  const canvas = get("statistics-line");
  const theme = getComputedStyle(document.documentElement);
  const palette = {
    revise: theme.getPropertyValue("--color-revise").trim(),
    fixed: theme.getPropertyValue("--color-accent").trim(),
    pending: theme.getPropertyValue("--color-muted").trim(),
    complete: theme.getPropertyValue("--color-complete").trim(),
  };
  const order = Object.keys(palette);
  const historyPageSize = 50;
  const dayFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei", dateStyle: "short" });
  const percentage = new Intl.NumberFormat("zh-TW", { style: "percent", maximumFractionDigits: 1 });
  let request;
  let books = [];
  let scope = null;
  let history = [];
  let historyLimit = historyPageSize;
  let trend = [];

  function setView(index) {
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === index));
      tab.toggleAttribute("focusgroupstart", i === index);
      if (!nativeFocus) tab.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
    });
  }

  function setEnabled(enabled) {
    saving?.abort();
    saving = undefined;
    issueFilter.value = "open";
    feedback.textContent = "";
    request?.abort();
    request = undefined;
    refreshButton.disabled = false;
    books = [];
    scope = null;
    clearResults();
    tabList.hidden = !enabled;
    if (enabled) {
      panels[0].setAttribute("role", "tabpanel");
      panels[0].setAttribute("aria-labelledby", tabs[0].id);
    } else {
      panels[0].removeAttribute("role");
      panels[0].removeAttribute("aria-labelledby");
    }
    setView(0);
  }

  function emptyCounts() {
    return { pending: 0, complete: 0, revise: 0, fixed: 0 };
  }

  function summarize(workbook, records, photos) {
    const counts = emptyCounts();
    const entries = [];
    const issues = [];
    for (const worksheet of workbook.data.sheets) {
      for (const wire of worksheet.wires) {
        const saved = records?.get(cloudReviewKey(workbook.id, worksheet.name, wire.row));
        const review = records ? { ...blankReview, ...saved?.review_data, history: saved?.history }
          : loadReview(wire, worksheet, false, workbook);
        const state = statusOf(wire, review);
        let confirmation = saved?.modification_confirmation;
        if (!records && state === "revise") {
          const local = readStorage("modification:" + reviewKey(wire, worksheet, workbook));
          if (local && local.version === (review.editVersion ?? null)) confirmation = local;
        }
        counts[state === "revise" && confirmation ? "fixed" : state]++;
        const images = records
          ? [...photoRows(wire)].flatMap(row => photos.get(cloudReviewKey(workbook.id, worksheet.name, row)) || [])
          : photos.get(reviewKey(wire, worksheet, workbook)) || [];
        if (state !== "revise" && !review.history?.length && !images.length) continue;
        const line = { workbook, worksheet, wire, review, confirmation, revision: saved?.revision, photoCount:images.length };
        for (const photo of images) {
          const date = photo.created ? new Date(photo.created) : null;
          entries.push({ ...line, photo, date, event:{ employeeId:photo.owner } });
        }
        if (state === "revise") issues.push(line);
        for (const event of review.history ?? []) {
          const date = new Date(event.at);
          if (Number.isFinite(date.getTime()) && event.changes?.length) entries.push({ ...line, event, date });
        }
      }
    }
    return { workbook, counts, entries, issues };
  }

  function clearResults() {
    get("statistics-data").hidden = true;
    get("statistics-detail").hidden = true;
    for (const id of ["statistics-books", "statistics-issues", "statistics-history", "statistics-days", "statistics-legend"]) {
      get(id).replaceChildren();
    }
    trend = [];
  }

  async function refresh() {
    if (tabList.hidden || request || saving) return;
    const pending = new AbortController();
    request = pending;
    refreshButton.disabled = true;
    status.textContent = "正在讀取線表統計…";
    try {
      let records, photos;
      if (cloudMode) {
        const [response] = await Promise.all([
          cloudRequest("/_shared?view=statistics&photos=1", { signal: pending.signal }),
          refreshCloudCatalog(),
        ]);
        const { reviews:data, photos:uploads } = await response.json();
        photos = new Map();
        for (const photo of uploads) {
          const key = cloudReviewKey(photo.workbook_id, photo.worksheet, photo.line);
          if (!photos.has(key)) photos.set(key, []);
          photos.get(key).push(photo);
        }
        records = new Map(data.map((record) => [cloudReviewKey(record.workbook_id, record.worksheet, record.row_number), record]));
      } else {
        photos = await localPhotoHistory();
      }
      if (pending.signal.aborted) return;
      books = workbooks.map((book) => summarize(book, records, photos)).sort((a, b) =>
        b.counts.revise - a.counts.revise || a.workbook.data.name.localeCompare(b.workbook.data.name, "zh-TW")
        || a.workbook.version - b.workbook.version);
      if (!books.some(({ workbook }) => workbook === scope)) scope = null;
      drawBooks();
      historyLimit = historyPageSize;
      drawScope();
      get("statistics-data").hidden = !books.length;
      get("statistics-detail").hidden = !books.length;
      status.textContent = books.length
        ? `${books.length} 份線表，${books.filter(({ counts }) => counts.revise > 0).length} 份有待修改線材`
        : "目前沒有可統計的線表。";
    } catch (error) {
      pending.abort();
      if (request === pending && (!cloudMode || !cloudSignInRequired(error))) {
        status.textContent = "無法更新線表統計，請重新整理。";
      }
    } finally {
      if (request === pending) {
        request = undefined;
        refreshButton.disabled = false;
      }
    }
  }

  function bookLabel(book) {
    return `${book.data.name}（版本 ${book.version}）`;
  }

  function addRow(body, cells) {
    const row = node("tr", "");
    for (const [index, value] of cells.entries()) {
      const cell = node(index === 0 ? "th" : "td", "");
      if (index === 0) cell.scope = "row";
      cell.dataset.label = body.closest("table").tHead.rows[0].cells[index]?.textContent ?? "";
      cell.append(value);
      row.append(cell);
    }
    body.append(row);
    return row;
  }

  function drawBooks() {
    booksBody.replaceChildren();
    for (const { workbook, counts } of books) {
      const button = node("button", bookLabel(workbook), "statistics-book");
      button.type = "button";
      button.addEventListener("click", () => selectScope(workbook));
      const row = addRow(booksBody, [button, ...order.map((state) => number.format(counts[state]))]);
      if (counts.revise) row.cells[1].classList.add("statistics-needs-revision");
    }
  }

  function selectScope(workbook) {
    scope = workbook;
    historyLimit = historyPageSize;
    drawScope();
    get("statistics-status").textContent = `目前顯示：${scope ? bookLabel(scope) : "全部線表"}`;
  }

  function drawScope() {
    allButton.setAttribute("aria-pressed", String(!scope));
    booksBody.querySelectorAll("button").forEach((button, index) => {
      button.setAttribute("aria-pressed", String(books[index].workbook === scope));
    });
    get("statistics-scope-title").textContent = scope ? bookLabel(scope) : "全部線表";
    const included = scope ? books.filter(({ workbook }) => workbook === scope) : books;
    const counts = emptyCounts();
    for (const book of included) for (const state of order) counts[state] += book.counts[state];
    drawPie(counts);
    drawIssues(included.flatMap(({ issues }) => issues));
    history = included.flatMap(({ entries }) => entries).sort((a, b) => b.date - a.date);
    drawHistory();
    drawTrend();
  }

  function drawPie(counts) {
    const total = order.reduce((sum, state) => sum + counts[state], 0);
    const legend = get("statistics-legend");
    legend.replaceChildren();
    let end = 0;
    const stops = [];
    for (const state of order) {
      const part = total ? counts[state] / total : 0;
      if (part) {
        const start = end;
        end = Math.min(100, end + part * 100);
        stops.push(`${palette[state]} ${start}% ${end}%`);
      }
      const entry = node("div", "");
      const label = node("dt", "");
      const chip = node("i", "", "dot");
      chip.style.backgroundColor = palette[state];
      chip.setAttribute("aria-hidden", "true");
      label.append(chip, state === "fixed" ? "已修改" : state === "revise" ? "待修改" : statuses[state]);
      entry.append(label, node("dd", `${number.format(counts[state])} 筆 · ${percentage.format(part)}`));
      legend.append(entry);
    }
    const pie = get("statistics-pie");
    if (!stops.length) pie.style.removeProperty("--statistics-slices");
    else pie.style.setProperty("--statistics-slices", stops.length === 1 ? palette[order.find((state) => counts[state] > 0)] : `conic-gradient(${stops.join(", ")})`);
  }

  function openIssue({ workbook, worksheet, wire }) {
    const index = workbooks.indexOf(workbook);
    const sheetIndex = workbook.data.sheets.findIndex((entry) => entry.name === worksheet.name);
    const target = workbook.data.sheets[sheetIndex]?.wires.find((entry) => entry.row === wire.row);
    if (index < 0 || !target) {
      status.textContent = "這筆線材已不在線表中，請重新整理統計。";
      return;
    }
    workbook.sheetIndex = sheetIndex;
    selectWorkbook(index);
    selectReviewWire(target, false);
    setView(0);
    const title = get("detail-title");
    title.focus({ preventScroll: true });
    title.scrollIntoView({ block: "center" });
    return true;
  }

  function sourceLabel(item, navigable = false) {
    const { workbook, worksheet, wire } = item;
    const field = node(navigable ? "button" : "div", bookLabel(workbook), navigable ? "statistics-book" : "");
    if (navigable) {
      field.type = "button";
      field.addEventListener("click", () => openIssue(item));
    }
    const serial = wire.cells[worksheet.serial];
    const name = wire.cells[worksheet.wireName];
    field.append(node("span", [worksheet.name, `線號 ${serial}`, name].filter(Boolean).join(" · "), "muted"));
    return field;
  }

  async function changeConfirmation(item, checkbox) {
    const checked = checkbox.checked;
    checkbox.checked = !checked;
    if (request || saving || tabList.hidden) return;
    const pending = new AbortController();
    saving = pending;
    checkbox.disabled = true;
    refreshButton.disabled = true;
    feedback.textContent = "正在儲存修改確認…";
    const { workbook, worksheet, wire, review } = item;
    try {
      if (cloudMode) {
        await cloudRequest("/_shared?view=confirmation", {
          method: "POST", signal: pending.signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: workbook.id, worksheet: worksheet.name, row: wire.row, revision: item.revision, checked }),
        });
      } else {
        const current = loadReview(wire, worksheet, false, workbook);
        const key = "modification:" + reviewKey(wire, worksheet, workbook);
        const last = readStorage(key);
        const version = current.editVersion ?? null;
        const existing = last?.version === version ? last : null;
        if (current.editVersion !== review.editVersion || statusOf(wire, current) !== "revise" ||
          (existing?.at ?? null) !== (item.confirmation?.at ?? null)) throw Object.assign(new Error(), { status: 412 });
        if (!writeStorage(key, checked ? { version, employeeId: operator, at: new Date().toISOString() } : null)) throw new Error();
      }
      if (!pending.signal.aborted) feedback.textContent = checked ? "已標記為已修改。" : "已移回待修改。";
    } catch (error) {
      if (pending.signal.aborted || (cloudMode && cloudSignInRequired(error))) return;
      feedback.textContent = error.status === 412 ? "紀錄已更新，請核對最新內容後再勾選。" : "無法確認儲存結果，請重新整理後再試。";
    } finally {
      if (saving === pending) {
        saving = undefined;
        refreshButton.disabled = false;
        checkbox.disabled = false;
        if (document.activeElement === checkbox || document.activeElement === document.body) issueFilter.focus({ preventScroll: true });
        await refresh();
      }
    }
  }

  function drawIssues(allIssues) {
    const fixed = issueFilter.value === "fixed";
    const issues = allIssues.filter((item) => Boolean(item.confirmation) === fixed);
    const body = get("statistics-issues");
    body.replaceChildren();
    get("statistics-issues-empty").hidden = !!issues.length;
    get("statistics-issues-empty").textContent = fixed ? "目前沒有已修改的線材。" : "目前沒有待修改的線材。";
    get("statistics-issues-table").hidden = !issues.length;
    for (const item of issues) {
      const { wire, worksheet, review } = item;
      const details = [];
      for (const segment of wire.lengths ?? [null]) {
        const suffix = segment ? "@" + segment.row : "";
        const mode = review["lengthMode" + suffix];
        if (!needsAdjustment(mode)) continue;
        const amount = review["adjustment" + suffix];
        const original = segment?.cells[worksheet.length] ?? wire.cells[worksheet.length];
        const adjusted = adjustedLength(designLength(wire, worksheet, original), mode, amount);
        const label = segment ? `原表第 ${segment.row} 列 ` : "";
        const delta = amount ? `${number.format(Number(amount))} mm` : "調整量待填";
        const lengths = adjusted === null ? "" : `（原長 ${original}，調整後 ${number.format(adjusted)} mm）`;
        details.push(`${label}${lengthModes[mode]} ${delta}${lengths}`);
      }
      if (review.content === "wrong") details.push("接線內容有誤");
      if (review.revise) details.push("其他項目需修改");
      if (!wire.lengths && review.priorLengthIssue) details.push("舊版實測線長需確認");
      if (review.note) details.push(review.note);
      const list = node("ul", "");
      for (const detail of details) list.append(node("li", detail));
      const control = node("div", "");
      const label = node("label", "");
      const checkbox = node("input", "");
      checkbox.type = "checkbox";
      checkbox.checked = fixed;
      checkbox.addEventListener("change", () => changeConfirmation(item, checkbox));
      label.append(checkbox, " 已修改");
      control.append(label);
      if (fixed) control.append(node("span", item.confirmation.employeeId + " · " + taipeiTime.format(new Date(item.confirmation.at)), "muted"));
      addRow(body, [sourceLabel(item, true), list, control]);
    }
  }

  function drawHistory() {
    const body = get("statistics-history");
    body.replaceChildren();
    get("statistics-history-empty").hidden = !!history.length;
    get("statistics-history-table").hidden = !history.length;
    more.hidden = history.length <= historyLimit;
    for (const item of history.slice(0, historyLimit)) {
      const { event, date } = item;
      const time = node("div", date ? taipeiTime.format(date) : "舊照片 · 時間未記錄");
      time.append(node("span", `工號 ${event.employeeId || "—"}`, "muted"));
      const list = node("ul", "");
      if (item.photo) list.append(node("li", "新增照片 · " + item.photo.category));
      for (const { field, before, after } of event.changes ?? []) {
        const value = (input) => input == null || input === "" ? "—" : String(reportValue(field, input));
        list.append(node("li", `${auditLabel(field) || field}　${value(before)} → ${value(after)}`));
      }
      const attached = item.photoCount
        ? node("button", "有圖 · " + item.photoCount + " 張", "statistics-book")
        : node("span", "無圖", "muted");
      if (item.photoCount) {
        attached.type = "button";
        attached.onclick = () => {
          if (!openIssue(item)) return;
          const panel = get("photos").querySelector("details");
          if (!panel) return;
          panel.open = true;
          panel.querySelector("summary").focus();
          panel.scrollIntoView({block:"center"});
        };
      }
      addRow(body, [time, sourceLabel(item), list, attached]);
    }
  }

  function drawTrend() {
    const today = Date.parse(dayFormat.format(new Date()) + "T00:00:00Z");
    const days = new Map();
    for (let offset = 13; offset >= 0; offset--) {
      days.set(new Date(today - offset * 86400000).toISOString().slice(0, 10), 0);
    }
    for (const { date, photo } of history) {
      if (photo) continue;
      const day = dayFormat.format(date);
      if (days.has(day)) days.set(day, days.get(day) + 1);
    }
    trend = [...days];
    const body = get("statistics-days");
    body.replaceChildren();
    for (const [date, count] of trend) addRow(body, [date, number.format(count)]);
    const total = trend.reduce((sum, [, count]) => sum + count, 0);
    get("statistics-trend-summary").textContent = `近 14 天共 ${number.format(total)} 筆已儲存核對異動（台灣時間）`;
    paintTrend();
  }

  function paintTrend() {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height || !trend.length) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.scale(ratio, ratio);
    context.font = `12px ${theme.getPropertyValue("--font-body").trim()}`;
    const peak = Math.max(...trend.map(([, count]) => count));
    const step = Math.max(1, Math.ceil(peak / 3));
    const left = Math.max(30, context.measureText(number.format(step * 3)).width + 9);
    const bottom = height - 27;
    const x = (index) => left + index * (width - left - 23) / (trend.length - 1);
    const y = (count) => bottom - count * (bottom - 14) / (step * 3);
    context.fillStyle = theme.getPropertyValue("--color-muted").trim();
    context.strokeStyle = theme.getPropertyValue("--color-rule").trim();
    context.textAlign = "right";
    for (let tick = 0; tick <= 3; tick++) {
      const heightAt = y(tick * step);
      context.beginPath();
      context.moveTo(left, heightAt);
      context.lineTo(width - 20, heightAt);
      context.stroke();
      context.fillText(number.format(tick * step), left - 5, heightAt + 4);
    }
    context.textAlign = "center";
    for (const index of [0, 4, 8, 13]) context.fillText(trend[index][0].slice(5), x(index), height - 8);
    context.strokeStyle = palette.complete;
    context.fillStyle = palette.complete;
    context.lineWidth = 2.5;
    context.beginPath();
    context.moveTo(x(0), y(trend[0][1]));
    for (let index = 1; index < trend.length; index++) context.lineTo(x(index), y(trend[index][1]));
    context.stroke();
    for (const [index, [, count]] of trend.entries()) {
      context.beginPath();
      context.arc(x(index), y(count), 3, 0, Math.PI * 2);
      context.fill();
    }
  }

  tabs.forEach((tab, index) => tab.addEventListener("click", () => {
    if (tabList.hidden || tab.getAttribute("aria-selected") === "true") return;
    setView(index);
    if (index === 1) refresh();
  }));
  if (!nativeFocus) {
    tabList.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      if (!tabs.includes(event.target)) return;
      const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : 1 - tabs.indexOf(event.target);
      tabs[index].focus();
    });
  }
  refreshButton.addEventListener("click", refresh);
  issueFilter.addEventListener("change", drawScope);
  allButton.addEventListener("click", () => selectScope(null));
  more.addEventListener("click", () => { historyLimit += historyPageSize; drawHistory(); });
  new ResizeObserver(paintTrend).observe(canvas);
  return { setEnabled };
})();
