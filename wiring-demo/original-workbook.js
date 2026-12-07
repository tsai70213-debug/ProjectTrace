"use strict";

const workbookExport = (() => {
  const decoder = new TextDecoder();
  const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bytesOf = (content) => Uint8Array.from(content);
  const readArchive = (bytes) => XLSX.CFB.read(bytes, { type: "array" });
  const localSources = new Map();
  let sourceDatabase;

  function openSourceDatabase() {
    return sourceDatabase ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("projecttrace-source-workbooks", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("sources");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function saveSource(key, bytes) {
    localSources.set(key, bytes);
    const db = await openSourceDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("sources", "readwrite");
      tx.objectStore("sources").put(bytes, key);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }

  async function readSource(key) {
    if (localSources.has(key)) return localSources.get(key);
    const db = await openSourceDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction("sources").objectStore("sources").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function xmlPart(archive, path) {
    const entry = XLSX.CFB.find(archive, "/" + path);
    if (!entry) throw new Error(`原檔缺少 ${path}。`);
    return [entry, new DOMParser().parseFromString(decoder.decode(bytesOf(entry.content)), "application/xml")];
  }

  function resolvePart(base, target) {
    return decodeURIComponent(new URL(target, "https://workbook.invalid/" + base).pathname.slice(1));
  }

  function writeXml(entry, document) {
    entry.content = new TextEncoder().encode(new XMLSerializer().serializeToString(document));
    entry.size = entry.content.length;
  }

  function xlsxStylesPart(archive, workbookPath, workbook, linksEntry, links) {
    const relations = Array.from(links.getElementsByTagNameNS("*", "Relationship"));
    const existing = relations.find((item) => item.getAttribute("Type").endsWith("/styles"));
    if (existing) return xmlPart(archive, resolvePart(workbookPath, existing.getAttribute("Target")));

    // Style-free XLSX files can use the implicit default format at index zero.
    const worksheet = relations.find((item) => item.getAttribute("Type").endsWith("/worksheet"));
    if (!worksheet) throw new Error("找不到原始 XLSX 的工作表格式。");
    const usedIds = new Set(relations.map((item) => item.getAttribute("Id")));
    let id = 1;
    while (usedIds.has("rId" + id)) id++;
    let name = "styles.xml";
    for (let i = 1; XLSX.CFB.find(archive, "/" + resolvePart(workbookPath, name)); i++) name = `styles${i}.xml`;
    const path = resolvePart(workbookPath, name);
    const relation = links.createElementNS(worksheet.namespaceURI, "Relationship");
    relation.setAttribute("Id", "rId" + id);
    relation.setAttribute("Target", name);
    relation.setAttribute("Type", worksheet.getAttribute("Type").replace(/worksheet$/, "styles"));
    links.documentElement.append(relation);
    writeXml(linksEntry, links);
    const [typesEntry, types] = xmlPart(archive, "[Content_Types].xml");
    const partType = types.createElementNS(types.documentElement.namespaceURI, "Override");
    partType.setAttribute("PartName", "/" + path);
    partType.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml");
    types.documentElement.append(partType);
    writeXml(typesEntry, types);
    const defaults = `<styleSheet xmlns="${workbook.documentElement.namespaceURI}">
      <fonts count="1"><font/></fonts>
      <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
      <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`;
    XLSX.CFB.utils.cfb_add(archive, path, new TextEncoder().encode(defaults));
    return xmlPart(archive, path);
  }

  function xlsxHighlightStyles(entry, document) {
    const ns = document.documentElement.namespaceURI;
    const fonts = document.getElementsByTagNameNS(ns, "fonts")[0];
    const fills = document.getElementsByTagNameNS(ns, "fills")[0];
    const formats = document.getElementsByTagNameNS(ns, "cellXfs")[0];
    if (!fonts || !fills || !formats) throw new Error("原始 XLSX 的儲存格格式不完整。");
    const fillId = fills.children.length;
    const fill = document.createElementNS(ns, "fill");
    const pattern = document.createElementNS(ns, "patternFill");
    const yellow = document.createElementNS(ns, "fgColor");
    yellow.setAttribute("rgb", "FFFFFF00");
    pattern.setAttribute("patternType", "solid");
    pattern.append(yellow);
    fill.append(pattern);
    fills.append(fill);
    fills.setAttribute("count", fills.children.length);
    const styles = new Map();
    const redFonts = new Map();
    function highlight(styleId) {
      if (styles.has(styleId)) return styles.get(styleId);
      const format = formats.children[styleId]?.cloneNode(true);
      if (!format) throw new Error("找不到原始 XLSX 的儲存格樣式。");
      const fontId = Number(format.getAttribute("fontId") ?? 0);
      if (!redFonts.has(fontId)) {
        const font = fonts.children[fontId]?.cloneNode(true);
        if (!font) throw new Error("找不到原始 XLSX 的字型。");
        for (const color of Array.from(font.getElementsByTagNameNS(ns, "color"))) color.remove();
        const red = document.createElementNS(ns, "color");
        red.setAttribute("rgb", "FFFF0000");
        font.append(red);
        redFonts.set(fontId, fonts.children.length);
        fonts.append(font);
      }
      format.setAttribute("fontId", redFonts.get(fontId));
      format.setAttribute("fillId", fillId);
      format.setAttribute("applyFont", "1");
      format.setAttribute("applyFill", "1");
      const index = formats.children.length;
      styles.set(styleId, index);
      formats.append(format);
      return index;
    }
    return {
      highlight,
      save() {
        fonts.setAttribute("count", fonts.children.length);
        formats.setAttribute("count", formats.children.length);
        writeXml(entry, document);
      },
    };
  }

  const revisionLabel = /^(\s*版次\s*[:：]\s*)(\d+)(.*)$/s;
  const revisionDate = /^(\s*)(\d{2}|\d{4})([/.\-年])(\d{1,2})([/.\-月])(\d{1,2})(日?)(?:(\s+)(\d{1,2}):(\d{2})(:\d{2})?)?(\s*)$/;

  function formattedRevisionDate(text, [year, month, day, hour, minute, second]) {
    const match = text.match(revisionDate);
    if (!match) return null;
    const [, start, oldYear, first, oldMonth, next, oldDay, suffix, space, oldHour, , seconds, end] = match;
    const display = (value, template) => template.length === 1 ? String(Number(value)) : value;
    const clock = space ? `${space}${display(hour, oldHour)}:${minute}${seconds ? `:${second}` : ""}` : "";
    return `${start}${year.slice(-oldYear.length)}${first}${display(month, oldMonth)}${next}${display(day, oldDay)}${suffix}${clock}${end}`;
  }

  function revisionEdits(workbook, worksheetNames, stamp, changes) {
    const parts = stamp.match(/\d+/g);
    const [year, month, day, hour, minute, second] = parts.map(Number);
    const dayNumber = (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000
      - (workbook.Workbook?.WBProps?.date1904 ? 1462 : 0);
    const fraction = (hour * 3600 + minute * 60 + second) / 86400;
    const preserveStyles = new Map();
    let originalRevision;
    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      const candidates = Object.entries(sheet).filter(([address, cell]) => /^[A-Z]+[1-9]\d*$/.test(address)
        && XLSX.utils.decode_cell(address).r < 12 && typeof cell.v === "string" && /^\s*版次\s*[:：]/.test(cell.v));
      if (!candidates.length && !worksheetNames.has(name)) continue;
      const [address, cell] = candidates[0] ?? [];
      const match = cell?.v.match(revisionLabel);
      if (candidates.length !== 1 || !match || cell.f || cell.F || cell.r?.includes("<r>")) {
        throw new Error(`工作表「${name}」的版次無法唯一辨識或寫入。`);
      }
      const [, label, digits, tail] = match;
      const revision = Number(digits);
      if (!Number.isSafeInteger(revision + 1) || (originalRevision !== undefined && originalRevision !== revision)) {
        throw new Error(`工作表「${name}」的版次超出可用範圍或與其他工作表不一致。`);
      }
      originalRevision = revision;
      const next = String(revision + 1).padStart(digits.length, "0");
      const edits = changes.get(name) ?? new Map();
      const addresses = new Set([address]);
      const inline = tail.trim() ? formattedRevisionDate(tail, parts) : null;
      if (inline !== null && /^\s/.test(tail)) {
        edits.set(address, label + next + inline);
      } else {
        const { r, c } = XLSX.utils.decode_cell(address);
        const dateAddress = XLSX.utils.encode_cell({ r, c: c + 1 });
        const date = sheet[dateAddress];
        let value = null;
        if (!tail.trim() && date && !date.f && !date.F && !date.r?.includes("<r>")) {
          if (date.t === "n" && date.z && XLSX.SSF.is_date(date.z) && /[dy]/i.test(date.z)) {
            value = dayNumber + (/[hs]/i.test(date.z) ? fraction : 0);
          } else if (date.t === "s") value = formattedRevisionDate(date.v, parts);
        }
        if (value !== null) {
          edits.set(address, label + next + tail);
          edits.set(dateAddress, value);
          addresses.add(dateAddress);
        } else if (!tail.trim() && (!date || (date.v === "" && !date.f && !date.F))) {
          // Some templates only have a version label. Put the timestamp in that same cell.
          edits.set(address, `${label}${next}  ${stamp.replaceAll("-", "/")}${tail}`);
        } else {
          throw new Error(`工作表「${name}」的版次旁找不到可寫入的修訂日期。`);
        }
      }
      changes.set(name, edits);
      preserveStyles.set(name, addresses);
    }
    if (originalRevision === undefined) throw new Error("找不到可寫入的版次表頭。");
    return { originalRevision, exportedRevision: originalRevision + 1, preserveStyles };
  }

  function patchXlsx(bytes, changes, preserveStyles) {
    const archive = readArchive(bytes);
    const [, root] = xmlPart(archive, "_rels/.rels");
    const office = Array.from(root.getElementsByTagNameNS("*", "Relationship"))
      .find((item) => item.getAttribute("Type").endsWith("/officeDocument"));
    const workbookPath = resolvePart("", office.getAttribute("Target"));
    const [, workbook] = xmlPart(archive, workbookPath);
    const parts = workbookPath.split("/");
    const workbookFile = parts.pop();
    const [linksEntry, links] = xmlPart(archive, [...parts, "_rels", workbookFile + ".rels"].join("/"));
    let highlights;
    const relationships = new Map(Array.from(links.getElementsByTagNameNS("*", "Relationship"),
      (item) => [item.getAttribute("Id"), item.getAttribute("Target")]));
    for (const sheet of workbook.getElementsByTagNameNS("*", "sheet")) {
      const edits = changes.get(sheet.getAttribute("name"));
      if (!edits) continue;
      const id = Array.from(sheet.attributes).find((attr) => attr.localName === "id" && attr.namespaceURI)?.value;
      const [entry, document] = xmlPart(archive, resolvePart(workbookPath, relationships.get(id)));
      const columns = Array.from(document.getElementsByTagNameNS("*", "col")).filter((col) => col.hasAttribute("style"));
      const expected = new Set(edits.keys());
      for (const cell of document.getElementsByTagNameNS("*", "c")) {
        const address = cell.getAttribute("r");
        if (!expected.delete(address)) continue;
        const value = edits.get(address);
        const ns = cell.namespaceURI;
        const column = XLSX.utils.decode_cell(address).c + 1;
        const defaultStyle = columns.find((col) => Number(col.getAttribute("min")) <= column
          && column <= Number(col.getAttribute("max")))?.getAttribute("style");
        const rowStyle = cell.parentNode.getAttribute("s");
        if (!preserveStyles.get(sheet.getAttribute("name"))?.has(address)) {
          highlights ??= xlsxHighlightStyles(...xlsxStylesPart(archive, workbookPath, workbook, linksEntry, links));
          cell.setAttribute("s", highlights.highlight(Number(cell.getAttribute("s") ?? rowStyle ?? defaultStyle ?? 0)));
        }
        for (const child of Array.from(cell.children)) {
          if (child.namespaceURI === ns && ["v", "is"].includes(child.localName)) child.remove();
        }
        let payload;
        if (typeof value === "number") {
          cell.removeAttribute("t");
          payload = document.createElementNS(ns, "v");
          payload.textContent = String(value);
        } else {
          cell.setAttribute("t", "inlineStr");
          payload = document.createElementNS(ns, "is");
          const text = document.createElementNS(ns, "t");
          text.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
          text.textContent = value;
          payload.append(text);
        }
        cell.prepend(payload);
      }
      if (expected.size) throw new Error("找不到原檔中要更新的儲存格。");
      writeXml(entry, document);
    }
    highlights?.save();
    return XLSX.CFB.write(archive, { fileType: "zip", type: "array", compression: true });
  }

  const biff = {
    end: 0x000a, continue: 0x003c, boundSheet: 0x0085, sharedStrings: 0x00fc, labelSst: 0x00fd,
    extSst: 0x00ff, index: 0x020b, dbCell: 0x00d7, number: 0x0203, rk: 0x027e, multiRk: 0x00bd,
    font: 0x0031, xf: 0x00e0, xfCrc: 0x087c, xfExt: 0x087d,
  };

  function recordAt(data, offset) {
    if (offset + 4 > data.byteLength) throw new Error("原檔的 XLS 記錄不完整。");
    const size = data.getUint16(offset + 2, true);
    if (offset + 4 + size > data.byteLength) throw new Error("原檔的 XLS 記錄不完整。");
    return { id: data.getUint16(offset, true), offset, start: offset + 4, end: offset + size + 4 };
  }

  function makeRecord(id, payloadSize) {
    const bytes = new Uint8Array(4 + payloadSize);
    const data = view(bytes);
    data.setUint16(0, id, true);
    data.setUint16(2, payloadSize, true);
    return { bytes, data };
  }

  // Preserve XFExt border colors and indentation when replacing the font and fill.
  function cloneXfExtension(data, bytes, source, styleIndex) {
    if (!source) return null;
    const properties = [];
    for (let at = source.start + 20; at < source.end;) {
      const type = data.getUint16(at, true);
      const size = data.getUint16(at + 2, true);
      if (size < 4 || at + size > source.end) throw new Error("原始 XLS 的儲存格樣式不完整。");
      if (![4, 5, 6, 13].includes(type)) properties.push(bytes.subarray(at, at + size));
      at += size;
    }
    if (!properties.length) return null;
    const size = properties.reduce((length, item) => length + item.length, 20);
    const extension = makeRecord(biff.xfExt, size);
    extension.bytes.set(bytes.subarray(source.start, source.start + 20), 4);
    extension.data.setUint16(18, styleIndex, true);
    extension.data.setUint16(22, properties.length, true);
    let at = 24;
    for (const item of properties) {
      extension.bytes.set(item, at);
      at += item.length;
    }
    return extension.bytes;
  }

  function xlsHighlightStyles(data, stream, { fonts, formats, extensions, crc }) {
    const fontCopies = [];
    const formatCopies = [];
    const extensionCopies = [];
    const fontIndices = new Map();
    const formatIndices = new Map();
    const extensionIndices = new Map(extensions.map((record) => [data.getUint16(record.start + 14, true), record]));
    function highlight(index) {
      if (formatIndices.has(index)) return formatIndices.get(index);
      const style = formats[index];
      if (!style || style.end - style.start !== 20) throw new Error("原始 XLS 的儲存格樣式不支援。");
      const fontIndex = data.getUint16(style.start, true);
      if (!fontIndices.has(fontIndex)) {
        // BIFF8 skips ordinal 4 in the font index.
        const font = fonts[fontIndex < 4 ? fontIndex : fontIndex - 1];
        const ordinal = fonts.length + fontCopies.length;
        const next = ordinal < 4 ? ordinal : ordinal + 1;
        if (!font || next > 1022) throw new Error("原始 XLS 的字型樣式無法擴充。");
        const copy = stream.slice(font.offset, font.end);
        view(copy).setUint16(8, 2, true); // Built-in red, independent of the palette.
        fontCopies.push(copy);
        fontIndices.set(fontIndex, next);
      }
      const next = formats.length + formatCopies.length;
      if (next >= 4050) throw new Error("原始 XLS 的儲存格樣式已達上限。");
      const extended = cloneXfExtension(data, stream, extensionIndices.get(index), next);
      if (extended) extensionCopies.push(extended);
      const copy = stream.slice(style.offset, style.end);
      const xf = view(copy);
      xf.setUint16(4, fontIndices.get(fontIndex), true);
      copy[13] |= 0x48; // Apply the cell's font and fill instead of inheriting them.
      xf.setUint32(18, (xf.getUint32(18, true) & 0x01ffffff) | (extended ? 0x06000000 : 0x04000000), true);
      xf.setUint16(22, (xf.getUint16(22, true) & 0xc000) | (0x40 << 7) | 5, true); // Solid built-in yellow.
      formatCopies.push(copy);
      formatIndices.set(index, next);
      return next;
    }

    return {
      highlight,
      replacements() {
        if (!formatCopies.length) return [];
        if (crc) {
          // MS-OSHARED MsoCrc32Compute over the data portion of the original and added XF records.
          let checksum = 0;
          const records = formats.map(({ start, end }) => stream.subarray(start, end));
          records.push(...formatCopies.map((copy) => copy.subarray(4)));
          for (const record of records) {
            for (const byte of record) {
              checksum ^= byte << 24;
              for (let bit = 0; bit < 8; bit++) checksum = (checksum << 1) ^ (checksum < 0 ? 0xaf : 0);
            }
          }
          data.setUint16(crc.start + 14, records.length, true);
          data.setUint32(crc.start + 16, checksum, true);
        }
        return [
          [fonts.at(-1).end, fontCopies], [formats.at(-1).end, formatCopies],
          [extensions.at(-1)?.end, extensionCopies],
        ].filter(([, copies]) => copies.length).map(([at, parts]) => ({ start: at, end: at, parts }));
      },
    };
  }

  function expandRk(data, record, row, first, last, values, highlight) {
    const replacement = [];
    for (let col = first; col <= last; col++) {
      const xf = record.start + 4 + (col - first) * 6;
      const edit = values.get(col);
      const numeric = edit !== undefined;
      const { bytes, data: cell } = makeRecord(numeric ? biff.number : biff.rk, numeric ? 14 : 10);
      cell.setUint16(4, row, true);
      cell.setUint16(6, col, true);
      const style = data.getUint16(xf, true);
      cell.setUint16(8, edit?.highlight ? highlight(style) : style, true);
      if (numeric) cell.setFloat64(10, edit.value, true);
      else cell.setUint32(10, data.getUint32(xf + 2, true), true);
      replacement.push(bytes);
    }
    return replacement;
  }

  // Locate each original SST entry without rewriting text, rich formatting, or phonetic data.
  function stringLocations(data, records, count) {
    let part = 0;
    let at = records[0].start + 8;
    const next = () => {
      if (++part >= records.length) throw new Error("原始 XLS 的共用字串表不完整。");
      at = records[part].start;
    };
    const skip = (length) => {
      while (length) {
        if (at === records[part].end) next();
        const take = Math.min(length, records[part].end - at);
        length -= take;
        at += take;
      }
    };
    const locations = [];
    for (let i = 0; i < count; i++) {
      if (at === records[part].end) next();
      const start = at;
      const size = data.getUint16(at, true);
      const flags = data.getUint8(at + 2);
      at += 3;
      const runs = flags & 8 ? data.getUint16(at, true) : 0;
      if (flags & 8) at += 2;
      const phonetics = flags & 4 ? data.getUint32(at, true) : 0;
      if (flags & 4) at += 4;
      locations.push([start, start - records[part].offset]);
      let width = flags & 1 ? 2 : 1;
      let remaining = size;
      while (remaining) {
        if (at === records[part].end) {
          next();
          width = data.getUint8(at++) & 1 ? 2 : 1;
        }
        const take = Math.min(remaining, Math.floor((records[part].end - at) / width));
        if (!take) throw new Error("原始 XLS 的共用字串表格式不支援。");
        at += take * width;
        remaining -= take;
      }
      skip(runs * 4 + phonetics);
    }
    return locations;
  }

  function extendSharedStrings(data, records, strings, styleShift) {
    const first = records[0];
    const count = data.getUint32(first.start + 4, true);
    const locations = stringLocations(data, records, count);
    data.setUint32(first.start + 4, count + strings.size, true);
    const added = [];
    let offset = records.at(-1).end;
    for (const [text, positions] of strings) {
      for (const position of positions) data.setUint32(position, locations.length, true);
      const { bytes, data: record } = makeRecord(biff.continue, 3 + text.length * 2);
      record.setUint16(4, text.length, true);
      record.setUint8(6, 1);
      for (let i = 0; i < text.length; i++) record.setUint16(7 + 2 * i, text.charCodeAt(i), true);
      locations.push([offset + 4, 4]);
      added.push(bytes);
      offset += bytes.length;
    }
    const stride = Math.max(Math.floor(locations.length / 128) + 1, 8);
    const buckets = locations.filter((_, i) => i % stride === 0);
    const { bytes, data: index } = makeRecord(biff.extSst, 2 + buckets.length * 8);
    index.setUint16(4, stride, true);
    buckets.forEach(([offset, relative], i) => {
      index.setUint32(6 + i * 8, offset + styleShift, true);
      index.setUint16(10 + i * 8, relative, true);
    });
    return [...added, bytes];
  }

  function patchXls(bytes, workbook, changes, preserveStyles) {
    const archive = readArchive(bytes);
    const entry = XLSX.CFB.find(archive, "/Workbook");
    if (!entry) throw new Error("此舊版 XLS 無法依原格式匯出。");
    const stream = bytesOf(entry.content);
    const data = view(stream);
    const sheetPointers = [];
    const sst = [];
    const fonts = [];
    const formats = [];
    const extensions = [];
    let crc;
    let extSst;
    for (let offset = 0; offset < stream.length;) {
      const record = recordAt(data, offset);
      if (record.id === biff.end) break;
      if (record.id === biff.boundSheet) sheetPointers.push(record.start);
      if (record.id === biff.sharedStrings || (record.id === biff.continue && sst.at(-1)?.end === offset)) sst.push(record);
      if (record.id === biff.extSst) extSst = record;
      if (record.id === biff.font) fonts.push(record);
      if (record.id === biff.xf) formats.push(record);
      if (record.id === biff.xfExt) extensions.push(record);
      if (record.id === biff.xfCrc) crc = record;
      offset = record.end;
    }
    const highlights = xlsHighlightStyles(data, stream, { fonts, formats, extensions, crc });
    const strings = new Map();
    const priorStrings = new Map(workbook.Strings.flatMap((item, i) => item?.raw?.startsWith("<t") ? [[item.t, i]] : []));
    const indices = [];
    const rowBlocks = [];
    const replacements = [];
    for (const [sheetIndex, pointer] of sheetPointers.entries()) {
      const name = workbook.SheetNames[sheetIndex];
      const edits = new Map(changes.get(name));
      const keep = preserveStyles.get(name);
      for (let offset = data.getUint32(pointer, true); offset < stream.length;) {
        const record = recordAt(data, offset);
        const { id, start, end } = record;
        offset = end;
        if (id === biff.end) break;
        if (id === biff.index) indices.push({ start, end });
        if (id === biff.dbCell) rowBlocks.push(record);
        if (!edits.size || ![biff.labelSst, biff.number, biff.rk, biff.multiRk].includes(id)) continue;
        const row = data.getUint16(start, true);
        const first = data.getUint16(start + 2, true);
        const last = id === biff.multiRk ? data.getUint16(end - 2, true) : first;
        const numbers = new Map();
        for (let col = first; col <= last; col++) {
          const address = XLSX.utils.encode_cell({ r: row, c: col });
          if (!edits.has(address)) continue;
          const value = edits.get(address);
          const highlight = !keep?.has(address);
          edits.delete(address);
          if (id === biff.labelSst && typeof value === "string") {
            if (highlight) data.setUint16(start + 4, highlights.highlight(data.getUint16(start + 4, true)), true);
            if (priorStrings.has(value)) {
              data.setUint32(start + 6, priorStrings.get(value), true);
            } else {
              if (!strings.has(value)) strings.set(value, []);
              strings.get(value).push(start + 6);
            }
          } else if (id === biff.number && typeof value === "number") {
            if (highlight) data.setUint16(start + 4, highlights.highlight(data.getUint16(start + 4, true)), true);
            data.setFloat64(start + 6, value, true);
          } else if ((id === biff.rk || id === biff.multiRk) && typeof value === "number") {
            numbers.set(col, { value, highlight });
          } else {
            throw new Error(`原始 XLS 無法保留 ${address} 的儲存格格式。`);
          }
        }
        if (numbers.size) replacements.push({
          start: record.offset, end, parts: expandRk(data, record, row, first, last, numbers, highlights.highlight),
        });
      }
      if (edits.size) throw new Error("原始 XLS 中有不支援寫入的儲存格格式。");
    }
    const styles = highlights.replacements();
    replacements.push(...styles);
    const styleShift = styles.flatMap(({ parts }) => parts).reduce((size, part) => size + part.length, 0);
    if (strings.size) {
      if (!sst.length) throw new Error("原始 XLS 缺少共用字串表。");
      const insertion = sst.at(-1).end;
      if (extSst && extSst.offset !== insertion) throw new Error("原始 XLS 的共用字串表格式不支援。");
      const additions = extendSharedStrings(data, sst, strings, styleShift);
      replacements.push({ start: insertion, end: extSst?.end ?? insertion, parts: additions });
    } else if (extSst) {
      for (let at = extSst.start + 2; at + 8 <= extSst.end; at += 8) {
        data.setUint32(at, data.getUint32(at, true) + styleShift, true);
      }
    }
    if (replacements.length) {
      replacements.sort((a, b) => a.start - b.start);
      let shift = 0;
      for (const edit of replacements) {
        shift += edit.parts.reduce((length, part) => length + part.length, edit.start - edit.end);
        edit.shift = shift;
      }
      const newOffset = (at) => at + (replacements.findLast((edit) => edit.end <= at)?.shift ?? 0);
      for (const pointer of sheetPointers) data.setUint32(pointer, newOffset(data.getUint32(pointer, true)), true);
      for (const { start, end } of indices) {
        for (let at = start + 12; at + 4 <= end; at += 4) {
          const pointer = data.getUint32(at, true);
          if (pointer) data.setUint32(at, newOffset(pointer), true);
        }
      }
      for (const { offset, start, end } of rowBlocks) {
        const back = data.getUint32(start, true);
        if (!back) continue;
        const firstRow = offset - back;
        data.setUint32(start, newOffset(offset) - newOffset(firstRow), true);
        let previous = recordAt(data, firstRow).end;
        for (let at = start + 4; at + 2 <= end; at += 2) {
          const next = previous + data.getUint16(at, true);
          const distance = newOffset(next) - newOffset(previous);
          if (distance > 65535) throw new Error("原始 XLS 的資料區塊超出可匯出範圍。");
          data.setUint16(at, distance, true);
          previous = next;
        }
      }
      let cursor = 0;
      const parts = [];
      for (const edit of replacements) {
        parts.push(stream.subarray(cursor, edit.start), ...edit.parts);
        cursor = edit.end;
      }
      parts.push(stream.subarray(cursor));
      entry.content = XLSX.CFB.utils.bconcat(parts);
      entry.size = entry.content.length;
    } else {
      entry.content = stream;
    }
    return XLSX.CFB.write(archive, { type: "array" });
  }

  function patch(bytes, workbook, changes, preserveStyles = new Map()) {
    if (!changes.size) return bytes;
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) return patchXls(bytes, workbook, changes, preserveStyles);
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) return patchXlsx(bytes, changes, preserveStyles);
    throw new Error("此舊版 XLS 無法依原格式寫入，請先在 Excel 另存為 XLSX。");
  }

  function zip(files) {
    const encoder = new TextEncoder();
    const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
      return value;
    });
    const content = [];
    const directory = [];
    let position = 0;
    const date = new Date();
    const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    for (const file of files) {
      const filename = encoder.encode(file.name);
      let checksum = 0xffffffff;
      for (const value of file.bytes) checksum = (checksum >>> 8) ^ crcTable[(checksum ^ value) & 255];
      const metadata = new Uint8Array(26);
      const info = view(metadata);
      info.setUint16(0, 20, true);
      info.setUint16(2, 0x0800, true); // UTF-8 file name
      info.setUint16(6, dosTime, true);
      info.setUint16(8, dosDate, true);
      info.setUint32(10, ~checksum, true);
      info.setUint32(14, file.bytes.length, true);
      info.setUint32(18, file.bytes.length, true);
      info.setUint16(22, filename.length, true);
      const local = new Uint8Array(30);
      view(local).setUint32(0, 0x04034b50, true);
      local.set(metadata, 4);
      const central = new Uint8Array(46);
      const entry = view(central);
      entry.setUint32(0, 0x02014b50, true);
      entry.setUint16(4, 20, true);
      central.set(metadata, 6);
      entry.setUint32(42, position, true);
      content.push(local, filename, file.bytes);
      directory.push(central, filename);
      position += local.length + filename.length + file.bytes.length;
    }
    const footer = new Uint8Array(22);
    const end = view(footer);
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directory.reduce((size, bytes) => size + bytes.length, 0), true);
    end.setUint32(16, position, true);
    return new Blob([...content, ...directory, footer], { type: "application/zip" });
  }

  return { patch, revisionEdits, zip, saveSource, readSource };
})();
