import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sources = ["src/catalogOffer/mockMarker.ts"];
const banned = [];
for (const rel of sources) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  const match = text.match(/export const ADMIN_OFFER_MOCK_MARKER = "([^"]+)"/);
  if (!match) throw new Error(`missing ADMIN_OFFER_MOCK_MARKER in ${rel}`);
  banned.push(match[1]);
}
const dist = path.join(root, "dist");
if (!fs.existsSync(dist)) throw new Error("dist/ is missing. Run the production build first.");
const hits = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|css|html|txt|svg|json)$/.test(entry.name) && banned.some((token) => fs.readFileSync(full, "utf8").includes(token))) {
      hits.push(path.relative(root, full));
    }
  }
};
walk(dist);
if (hits.length) throw new Error(`admin offer mock leaked into production output: ${hits.join(", ")}`);
console.log("admin offer mock is absent from dist");
