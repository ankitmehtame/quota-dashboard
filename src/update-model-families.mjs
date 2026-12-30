// Updates model-families.json and maker-logos.json, the copies of the model families and logos that ship with a release. Run `npm run update-families`.
import { readFile, writeFile } from "node:fs/promises";
import { MODEL_CATALOG_URL, MODEL_FAMILIES_FORMAT, mergeModelCatalogs, parseModelCatalog, parseSnapshot } from "./dist/lib/model-families.js";
import { downloadMakerLogos, parseMakerLogos } from "./dist/lib/maker-logos.js";

const file = new URL("model-families.json", import.meta.url);
const previous = parseSnapshot(JSON.parse(await readFile(file, "utf8")));
const response = await fetch(MODEL_CATALOG_URL);
if (!response.ok) throw new Error(`${MODEL_CATALOG_URL} answered ${response.status}`);
// What has left the catalog stays, for installs that have only this copy.
const { families, models } = mergeModelCatalogs(previous, parseModelCatalog(await response.json()));
const lines = (entries) => Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n");
await writeFile(file, `{\n  "format": ${MODEL_FAMILIES_FORMAT},\n  "checkedAt": ${Date.now()},\n  "families": {\n${lines(families)}\n  },\n  "models": {\n${lines(models)}\n  }\n}\n`);

const logoFile = new URL("maker-logos.json", import.meta.url);
const downloaded = await downloadMakerLogos(Object.values(families).map((family) => family.maker));
if (downloaded.failed.length) throw new Error(`Logos could not be downloaded: ${downloaded.failed.join(", ")}`);
if (downloaded.rejected.length) console.warn(`Logos that failed the check and keep their last copy: ${downloaded.rejected.join(", ")}`);
const kept = parseMakerLogos(JSON.parse(await readFile(logoFile, "utf8")));
const logos = { ...kept.logos, ...downloaded.logos };
// The others have the date of the file.
const dates = Object.fromEntries(Object.entries(kept.dates).filter(([maker]) => !Object.hasOwn(downloaded.logos, maker)));
await writeFile(logoFile, `{\n  "checkedAt": ${Date.now()},\n  "logos": {\n${lines(logos)}\n  },\n  "dates": {${Object.keys(dates).length ? `\n${lines(dates)}\n  ` : ""}}\n}\n`);
console.log(`Saved ${Object.keys(families).length} model families and ${Object.keys(models).length} models, and ${Object.keys(logos).length} logos`);
