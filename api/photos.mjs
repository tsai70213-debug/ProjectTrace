import { put, get, del } from "@vercel/blob";
import database from "../wiring-demo/database.cjs";
import { session, reply, sameOrigin, noStore } from "../wiring-demo/cloud-session.mjs";

let db;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
// Older uploads have no prefix and remain in their original UUID folders.
function paths(id, prefix) {
  return ["full", "thumb"].map(size => prefix ? `${prefix}_${size}.jpg` : `photos/${id}/${size}.jpg`);
}

function label(value, max = 32) {
  if (typeof value !== "string") return "";
  const clean = value.normalize("NFKC").replace(/[^\p{L}\p{N}_-]+/gu, "-");
  return [...clean].slice(0,max).join("").replace(/^[-_]+|[-_]+$/g, "");
}

function photoPrefix({filename, stamp}, sheet, line, form, employee, category, id) {
  const project = label(filename.replace(/\.xls[xmb]?$/i, ""), 60) || "未命名線表";
  const serial = label(form.get("serial"), 20);
  const wire = [serial && "線號" + serial, label(form.get("wireName")), "第" + line + "列"].filter(Boolean).join("_");
  const name = [stamp, label(employee,40) || "工號未填", category, id.replaceAll("-", "").slice(0,16)].join("_");
  return ["photos", project, label(sheet) || "工作表", wire, name].join("/");
}
const active = "JOIN public.projecttrace_shared_workbooks w ON p.workbook_id=w.id AND w.withdrawn_at IS NULL";

async function handle(request) {
  const actor = session(request);
  if (!actor) return reply(401, {});
  const { method } = request;
  if (method !== "GET" && (!sameOrigin(request) ||
      request.headers.get("x-projecttrace-operator") !== encodeURIComponent(actor.employeeId))) return reply(403, {});
  if (!process.env.BLOB_READ_WRITE_TOKEN) return reply(503, { error: "storage_setup" });
  const q = new URL(request.url).searchParams;
  const limit = Number(process.env.PHOTO_LIMIT_BYTES) || 1000000000;
  try {
    db ??= database.createDatabase(process.env.DATABASE_URL);
    if (q.has("photo")) {
      const id = q.get("photo");
      if (!uuid.test(id)) return reply(400, {});
      const [photo] = await db.photos(`SELECT p.owner, p.blob_prefix FROM public.projecttrace_photos p ${active}
        WHERE p.id=$1 AND ready`, [id]);
      if (!photo) return reply(404, {});
      if (method === "DELETE") {
        if (actor.role !== "admin" && photo.owner !== actor.employeeId) return reply(403, {});
        await del(paths(id, photo.blob_prefix));
        await db.photos("DELETE FROM public.projecttrace_photos WHERE id=$1", [id]);
        return reply(200, {});
      }
      if (method !== "GET") return reply(400, {});
      const file = await get(paths(id, photo.blob_prefix)[q.has("thumb") ? 1 : 0], {access:"private"});
      if (!file?.stream) return reply(404, {});
      return new Response(file.stream, {headers:{...noStore, "Content-Type":"image/jpeg", "X-Content-Type-Options":"nosniff"}});
    }
    const book = q.get("book"), sheet = q.get("sheet"), line = Number(q.get("line"));
    if (!uuid.test(book) || !sheet || sheet.length > 31 || !Number.isInteger(line) || line < 1 || line > 1048576)
      return reply(400, {});
    const end = Number(q.get("end") ?? line);
    if (!Number.isInteger(end) || end < line || end > 1048576) return reply(400,{});
    const key = [book, sheet, line];
    if (method === "GET") {
      const items = await db.photos(`SELECT p.id, category, owner FROM public.projecttrace_photos p ${active}
        WHERE workbook_id=$1 AND worksheet=$2 AND line BETWEEN $3 AND $4 AND ready ORDER BY created`, [...key,end]);
      const [{used}] = await db.photos("SELECT coalesce(sum(bytes),0) AS used FROM public.projecttrace_photos");
      return reply(200, {items, used:Number(used), limit});
    }
    const category = q.get("category");
    if (method !== "POST" || !["施工前","施工中","施工後","異常"].includes(category)) return reply(400,{});
    const form = await request.formData();
    const files = [form.get("full"), form.get("thumb")];
    for (const [i,file] of files.entries()) {
      if (!file || file.type !== "image/jpeg" || file.size > [1500000,150000][i] ||
          Buffer.from(await file.slice(0,3).arrayBuffer()).toString("hex") !== "ffd8ff") return reply(400,{});
    }
    const id = crypto.randomUUID(), bytes = files[0].size + files[1].size;
    // Serialize reservations across function instances, including uploads in flight.
    const reserved = await db.photos(`INSERT INTO public.projecttrace_photos
      (workbook_id,worksheet,line,id,category,owner,bytes)
      SELECT id,$2,$3,$4,$5,$6,$7 FROM public.projecttrace_shared_workbooks WHERE id=$1 AND withdrawn_at IS NULL
      AND (SELECT count(*) FROM public.projecttrace_photos WHERE workbook_id=$1 AND worksheet=$2 AND line BETWEEN $3 AND $9)<5
      AND (SELECT coalesce(sum(bytes),0) FROM public.projecttrace_photos)+$7::integer <= $8
      RETURNING (SELECT filename FROM public.projecttrace_shared_workbooks WHERE id=$1) AS filename,
        to_char(created AT TIME ZONE 'Asia/Taipei','YYYYMMDD_HH24MISS') AS stamp`, [...key,id,category,actor.employeeId,bytes,limit,end], true);
    if (!reserved.length) return reply(409,{});
    const prefix = photoPrefix(reserved[0], sheet, line, form, actor.employeeId, category, id);
    const uploaded = [];
    try {
      for (const [i,path] of paths(id, prefix).entries()) {
        await put(path, files[i], {access:"private", addRandomSuffix:false, contentType:"image/jpeg"});
        uploaded.push(path);
      }
      await db.photos("UPDATE public.projecttrace_photos SET ready=true, blob_prefix=$2 WHERE id=$1", [id,prefix]);
    } catch (error) {
      if (uploaded.length) await del(uploaded).catch(() => {});
      await db.photos("DELETE FROM public.projecttrace_photos WHERE id=$1", [id]);
      throw error;
    }
    return reply(201,{id});
  } catch {
    return reply(503,{error:"photo_unavailable"});
  }
}
export { handle as GET, handle as POST, handle as DELETE };
