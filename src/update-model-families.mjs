// Updates model-families.json, the copy of the model families that ships with a release. Run `npm run update-families`.
import { writeFile } from "node:fs/promises";
import { MODEL_CATALOG_URL, parseModelCatalog } from "./dist/lib/model-families.js";

const response = await fetch(MODEL_CATALOG_URL);
if (!response.ok) throw new Error(`${MODEL_CATALOG_URL} answered ${response.status}`);
const families = parseModelCatalog(await response.json());
const lines = Object.entries(families).map(([word, family]) => `    ${JSON.stringify(word)}: ${JSON.stringify(family)}`);
await writeFile(new URL("model-families.json", import.meta.url), `{\n  "format": 1,\n  "checkedAt": ${Date.now()},\n  "families": {\n${lines.join(",\n")}\n  }\n}\n`);
console.log(`Saved ${lines.length} model families`);
