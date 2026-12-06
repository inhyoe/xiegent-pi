import fs from "node:fs";

const [, , pidFile, readyFile] = process.argv;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
if (readyFile) fs.writeFileSync(readyFile, String(process.pid));
setInterval(() => {}, 60_000);
