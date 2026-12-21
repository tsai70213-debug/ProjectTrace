"use strict";

let photoView;
function clearPhotos() {
  photoView?.dispose();
  photoView = null;
  $("photos").replaceChildren();
}

async function compressPhoto(file) {
  if (file.size > 15000000) throw Error("原圖超過 15 MB");
  const image = await createImageBitmap(file).catch(() => {
    throw Error("無法讀取照片，請改選 JPEG、PNG 或 WebP");
  });
  async function resize(max, limit) {
    const scale = Math.min(1, max / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    let blob;
    for (const quality of [.88,.78,.68,.55,.42]) {
      blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= limit) return blob;
    }
    if (!blob || blob.size > 1500000) throw Error("壓縮失敗，請選擇較小的照片");
    return blob;
  }
  try {
    return {full: await resize(1920, 500000), thumb: await resize(320, 100000)};
  } finally {
    image.close();
  }
}

// Keep the local count check and write in the same IndexedDB transaction.
function localPhotos(keys, actor, admin, add, remove) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("projecttrace-photos", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("lines");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("lines", add || remove ? "readwrite" : "readonly");
      const store = tx.objectStore("lines");
      const reads = keys.map(key => store.get(key)), total = store.get("bytes");
      let result;
      tx.onabort = () => { db.close(); reject(Error("無法儲存，請檢查權限、張數與裝置容量")); };
      tx.oncomplete = () => { db.close(); resolve(result); };
      total.onsuccess = () => {
        const items = reads.flatMap(read => read.result || []), limit = 1000000000;
        let used = total.result || 0;
        if (add) {
          used += add.full.size + add.thumb.size;
          if (items.length >= 5 || used > limit) return tx.abort();
          items.push({...add, owner:actor, created:new Date().toISOString(), id:crypto.randomUUID()});
        }
        if (remove) {
          const index = items.findIndex(p => p.id === remove && (admin || p.owner === actor));
          if (index < 0) return tx.abort();
          const [p] = items.splice(index, 1);
          used -= p.full.size + p.thumb.size;
        }
        if (add || remove) {
          store.put(items, keys[0]);
          keys.slice(1).forEach(key => store.delete(key));
          store.put(used, "bytes");
        }
        result = {items, used, limit};
      };
    };
  });
}

function localPhotoHistory() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("projecttrace-photos", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("lines");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("lines");
      const result = new Map();
      const request = tx.objectStore("lines").openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (cursor.key !== "bytes") {
          const [key] = JSON.parse(cursor.key);
          const items = result.get(key) || [];
          for (const {owner, category, created} of cursor.value) items.push({owner, category, created});
          result.set(key, items);
        }
        cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

function photoRows(wire) {
  return new Set([wire.row, ...(wire.lengths?.map(segment => segment.row) || [wire.lengthRow || wire.row])]);
}

function showPhotos(wire) {
  clearPhotos();
  const root = $("photos"), actor = operator;
  const admin = cloudMode ? role === "admin" : actor.toLowerCase() === "m6466";
  const book = workbooks[activeWorkbook].id, worksheet = sheet.name;
  const serial = wire.cells[sheet.serial] || "";
  const wireName = wire.cells[sheet.wireName] || "";
  const localKey = cloudMode ? "" : reviewKey(wire);
  // Include photos originally attached to individual length rows in this review.
  const rows = photoRows(wire);
  const keys = [...rows].map(row => JSON.stringify([localKey,String(row)]));
  const end = wire.lengths?.at(-1)?.row ?? wire.lengthRow ?? wire.row;
  const endpoint = "/api/photos?" + new URLSearchParams({book,sheet:worksheet,line:wire.row,end});
  const usage = node("small");
  const category = node("select");
  category.setAttribute("aria-label","照片分類");
  for (const name of ["施工前","施工中","施工後","異常"]) category.add(new Option(name,name));
  category.value = "施工中";
  const input = node("input"), pick = node("button","從相簿選取"), count = node("strong");
  input.type = "file";
  input.hidden = input.multiple = true;
  input.accept = "image/*";
  pick.type = "button";
  pick.onclick = () => input.click();
  const gallery = node("div", "", "photo-grid"), bar = node("div","","photo-bar");
  const status = node("small"), dialog = node("dialog");
  status.setAttribute("role","status");
  bar.append(category,pick,input);
  const panel = node("details"), summary = node("summary");
  const body = node("div", "", "photo-body");
  summary.append(count);
  body.append(bar,gallery,status,usage);
  panel.append(summary,body);
  root.append(panel);

  // Keep the count visible without requesting images until the first expansion.
  let pending = [];
  function showThumbnails() {
    if (!panel.open || !current()) return;
    pending.forEach(display);
    pending = [];
  }
  panel.addEventListener("toggle", showThumbnails);
  document.body.append(dialog);
  dialog.className = "photo-preview";
  const urls = [];
  const revoke = () => urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  const view = photoView = {dispose() { dialog.close(); dialog.remove(); revoke(); }};
  const current = () => photoView === view;
  const src = (p,small) => {
    if (cloudMode) return "/api/photos?photo=" + p.id + (small ? "&thumb=1" : "");
    const url = URL.createObjectURL(small ? p.thumb : p.full);
    urls.push(url);
    return url;
  };
  function display(p) {
    const card = node("div"), preview = node("button"), img = node("img");
    preview.type = "button";
    img.alt = p.category + "照片，點選放大";
    img.loading = "lazy";
    img.src = src(p,true);
    preview.append(img);
    preview.onclick = () => {
      const full = node("img"), close = node("button","關閉"), zoom = node("button","切換原尺寸");
      full.alt = p.category + " · " + p.owner;
      full.src = src(p,false);
      close.onclick = () => dialog.close();
      zoom.onclick = () => full.classList.toggle("original");
      const frame = node("div");
      frame.append(full);
      dialog.replaceChildren(close,zoom,node("span",full.alt),frame);
      dialog.showModal();
    };
    card.append(preview,node("small",p.category + " · " + p.owner));
    if (admin || actor === p.owner) {
      const remove = node("button","刪除");
      remove.type = "button";
      remove.onclick = () => {
        if (confirm("確定永久刪除這張" + p.category + "照片？")) refresh([],p.id);
      };
      card.append(remove);
    }
    gallery.append(card);
  }

  let remaining = 0;
  async function refresh(files = [], remove) {
    pick.disabled = category.disabled = true;
    pending = [];
    gallery.replaceChildren();
    revoke();
    count.textContent = "現場照片";
    status.textContent = remove ? "刪除中…" : "讀取中…";
    let message = "", done = 0;
    try {
      if (remove) {
        if (cloudMode) await cloudRequest("/api/photos?photo=" + remove,{method:"DELETE"});
        else await localPhotos(keys,actor,admin,null,remove);
        message = "已刪除照片";
      }
      for (const file of files) {
        status.textContent = "處理照片 " + (done+1) + " / " + files.length;
        const data = await compressPhoto(file);
        if (!current()) return;
        if (cloudMode) {
          const body = new FormData();
          body.append("serial", serial);
          body.append("wireName", wireName);
          body.append("full", data.full);
          body.append("thumb", data.thumb);
          await cloudRequest(endpoint + "&category=" + encodeURIComponent(category.value), {method:"POST",body});
        } else await localPhotos(keys,actor,admin,{...data,category:category.value});
        done++;
        if (!current()) return;
      }
      if (done) message = "已儲存 " + done + " 張照片";
    } catch (e) {
      message = (done ? "已儲存 " + done + " 張。" : "") + (e.status === 409 ? "張數或容量已滿，或線表已撤下" :
        e.status ? "操作失敗，請確認登入及儲存權限" : e.message);
    }
    if (!current()) return;
    try {
      const data = cloudMode ? await (await cloudRequest(endpoint)).json() : await localPhotos(keys,actor,admin);
      if (!current()) return;
      const {items, used, limit} = data;
      remaining = Math.max(0, 5 - items.length);
      count.textContent = "現場照片　" + items.length + " / 5";
      pending = items;
      showThumbnails();
      const warn = used >= limit * .8;
      summary.classList.toggle("photo-warning",warn);
      if (warn) count.textContent += " · 容量提醒";
      usage.classList.toggle("photo-warning",warn);
      usage.textContent = (warn ? "容量提醒 · " : "") + (cloudMode ? "共用照片" : "僅存此瀏覽器") +
        " · 已用 " + (used/1e6).toFixed(2) + " / " + limit/1e6 + " MB";
      status.textContent = message || (remaining ? "每筆備註最多 5 張，選取後自動壓縮儲存" : "已達上傳上限");
      pick.disabled = !remaining || used >= limit;
    } catch {
      count.textContent = "現場照片 · 讀取失敗";
      status.textContent = "無法讀取照片，請確認登入及儲存設定。";
      const retry = node("button","重試");
      retry.type = "button";
      retry.onclick = () => refresh();
      status.append(retry);
    } finally {
      category.disabled = false;
    }
  }
  input.onchange = () => {
    const files = [...input.files];
    input.value = "";
    if (files.length > remaining) status.textContent = "尚可新增 " + remaining + " 張，請重新選取";
    else if (files.length) refresh(files);
  };
  refresh();
}
