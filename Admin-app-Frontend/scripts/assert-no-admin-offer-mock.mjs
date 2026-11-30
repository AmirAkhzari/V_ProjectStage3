import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sources = ["src/catalogOffer/mockMarker.ts"];
const mediaFixtures = "src/media/mock/fixtures.ts";
if (fs.existsSync(path.join(root, mediaFixtures))) sources.push(mediaFixtures);
const patterns = [
  /export const ADMIN_OFFER_MOCK_MARKER = "([^"]+)"/,
  /export const ADMIN_MEDIA_MOCK_MARKER = "([^"]+)"/,
];
const banned = ["visitor-admin:db:v1"];
for (const rel of sources) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  const match = patterns.map((pattern) => text.match(pattern)).find(Boolean);
  if (!match) throw new Error(`missing mock marker in ${rel}`);
  banned.push(match[1]);
}
const dist = path.resolve(process.argv[2] ?? path.join(root, "dist"));
if (!fs.existsSync(dist)) throw new Error("dist/ is missing. Run the production build first.");
const hits = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|css|html|txt|svg|json)$/.test(entry.name)) {
      const body = fs.readFileSync(full, "utf8");
      if (banned.some((token) => body.includes(token))) hits.push(path.relative(root, full));
    }
  }
};
walk(dist);
if (hits.length) throw new Error(`admin offer mock leaked into production output: ${hits.join(", ")}`);
console.log("admin offer mock is absent from dist");
