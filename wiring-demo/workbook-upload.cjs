"use strict";

const { createHash } = require("node:crypto");

const maxWorkbookBytes = 4_000_000;
const headers = { "Cache-Control": "no-store" };

function uploadResult(status, data) {
  return data ? Response.json(data, { status, headers }) : new Response(null, { status, headers });
}

async function storeWorkbookUpload(request, getDatabase) {
  if (request.headers.get("origin") !== new URL(request.url).origin) return uploadResult(403);
  if (request.headers.get("content-type") !== "application/octet-stream") return uploadResult(415);
  let filename;
  let employeeId;
  try {
    filename = decodeURIComponent(request.headers.get("x-workbook-name") ?? "");
    employeeId = decodeURIComponent(request.headers.get("x-employee-id") ?? "").trim();
  } catch {
    return uploadResult(400);
  }
  if (!/\.xlsx?$/i.test(filename) || filename.length > 255 || /[\x00-\x1f/\\]/.test(filename)
    || !employeeId || employeeId.length > 40 || /[\x00-\x1f]/.test(employeeId)) {
    return uploadResult(400);
  }
  if (Number(request.headers.get("content-length")) > maxWorkbookBytes) return uploadResult(413);

  let bytes;
  try {
    const parts = [];
    let size = 0;
    for await (const chunk of request.body ?? []) {
      size += chunk.byteLength;
      if (size > maxWorkbookBytes) return uploadResult(413);
      parts.push(chunk);
    }
    bytes = Buffer.concat(parts, size);
  } catch {
    return uploadResult(400);
  }
  const compound = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"));
  const biff = bytes[0] === 0x09 && [0, 2, 4, 8].includes(bytes[1]);
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!bytes.length || !(compound || biff || zip)) return uploadResult(400);

  try {
    const db = getDatabase();
    if (!db) return uploadResult(503);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await db.saveWorkbook({ filename, sha256, bytes, employeeId });
    return uploadResult(201, { sha256 });
  } catch {
    console.error("Could not save workbook to Neon.");
    return uploadResult(503);
  }
}

module.exports = { storeWorkbookUpload };
