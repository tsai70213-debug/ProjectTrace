"use strict";

const { copyFileSync, mkdirSync } = require("node:fs");
const { dirname, join } = require("node:path");

const root = join(__dirname, "..");
for (const file of ["index.html", "app.js", "photos.js", "admin-statistics.js", "styles.css", "demo-data.js", "original-workbook.js", "vendor/xlsx.full.min.js", "vendor/LICENSE.txt"]) {
  const destination = join(root, "dist", file);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(root, "wiring-demo", file), destination);
}
