import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const cookieName = "__Host-projecttrace";
const duration = 8 * 60 * 60;
export const adminId = "m6466";
export const noStore = { "Cache-Control": "no-store" };
export const sameOrigin = (request) => request.headers.get("origin") === new URL(request.url).origin;
export const reply = (status, data) => Response.json(data, { status, headers: noStore });

function matches(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}

function sign(value) {
  return createHmac("sha256", process.env.PROJECTTRACE_SESSION_SECRET).update(value).digest("base64url");
}

export function session(request) {
  if (!process.env.PROJECTTRACE_SESSION_SECRET) return null;
  const token = request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!token || token.length > 1024) return null;
  const [body, proof, extra] = token.split(".");
  if (!body || !proof || extra !== undefined || !matches(sign(body), proof)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return claims.exp > Date.now() ? { employeeId: claims.employeeId, role: claims.role } : null;
  } catch {
    return null;
  }
}

export function login(employeeId, code) {
  if (!process.env.PROJECTTRACE_SESSION_SECRET) return { status: 503 };
  const normalized = employeeId.toLowerCase() === adminId ? adminId : employeeId;
  const isAdmin = normalized === adminId;
  const expected = isAdmin ? process.env.PROJECTTRACE_ADMIN_CODE_HASH : process.env.PROJECTTRACE_WORKER_CODE_HASH;
  if (!/^[a-f0-9]{64}$/.test(expected ?? "")) return { status: 503 };
  if (!matches(createHash("sha256").update(code).digest("hex"), expected)) return { status: 401 };
  const actor = { employeeId: normalized, role: isAdmin ? "admin" : "worker" };
  const body = Buffer.from(JSON.stringify({ ...actor, exp: Date.now() + duration * 1000 })).toString("base64url");
  return { status: 200, actor, cookie: sessionCookie(body + "." + sign(body), duration) };
}

export function sessionCookie(value = "", maxAge = 0) {
  return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}
