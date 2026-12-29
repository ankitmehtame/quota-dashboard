// Updates model-families.json, the copy of the model families that ships with a release. Run `npm run update-families`.
import { readFile, writeFile } from "node:fs/promises";
import { MODEL_CATALOG_URL, MODEL_FAMILIES_FORMAT, mergeModelCatalogs, parseModelCatalog, parseSnapshot } from "./dist/lib/model-families.js";

const file = new URL("model-families.json", import.meta.url);
const previous = parseSnapshot(JSON.parse(await readFile(file, "utf8")));
const response = await fetch(MODEL_CATALOG_URL);
if (!response.ok) throw new Error(`${MODEL_CATALOG_URL} answered ${response.status}`);
// What has left the catalog stays, for installs that have only this copy.
const { families, models } = mergeModelCatalogs(previous, parseModelCatalog(await response.json()));
const lines = (entries) => Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n");
await writeFile(file, `{\n  "format": ${MODEL_FAMILIES_FORMAT},\n  "checkedAt": ${Date.now()},\n  "families": {\n${lines(families)}\n  },\n  "models": {\n${lines(models)}\n  }\n}\n`);
console.log(`Saved ${Object.keys(families).length} model families and ${Object.keys(models).length} models`);
