"use strict";

const maxEventBytes = 32 * 1024;
const trackedActions = new Set([
  "login", "operator_switch", "workbook_import", "workbook_import_failed",
  "workbook_remove", "review_changed", "report_export",
]);

function validateTrackingEvent(event) {
  if (!event || !trackedActions.has(event.action)
    || typeof event.id !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(event.id)
    || typeof event.employeeId !== "string" || !event.employeeId.trim() || event.employeeId.length > 40
    || typeof event.time !== "string" || event.time.length !== 24 || !Number.isFinite(Date.parse(event.time))
    || !event.details || typeof event.details !== "object" || Array.isArray(event.details)) {
    return null;
  }
  const { id, time, action, employeeId, details } = event;
  return { id, time, action, employeeId, details };
}

module.exports = { maxEventBytes, validateTrackingEvent };
