import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";

const digest = (...contents) => {
  const hash = createHash("sha256");
  for (const content of contents) hash.update(content);
  return hash.digest("hex").slice(0, 16);
};

/** Replaces every placeholder, and fails the build if one is missing from the file or left in it. */
function fill(name, text, values) {
  for (const [placeholder, value] of Object.entries(values)) {
    if (!text.includes(placeholder)) throw new Error(`${name} has no ${placeholder}`);
    text = text.replaceAll(placeholder, () => value);
  }
  const left = text.match(/__[A-Z]+(?:_[A-Z]+)*__/);
  if (left) throw new Error(`${name} still has ${left[0]}`);
  return text;
}

/** Writes the icons and manifest, and puts the version in the page and in the script, style and offline cache names. */
export async function buildPwa(source, output, version) {
  const svg = await readFile(join(source, "icon.svg"));
  const icons = [192, 512].map((size) => {
    const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
    const hash = digest(png);
    return { png, src: `/icon-${size}-${hash}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" };
  });
  await Promise.all(icons.map(({ png, src }) => writeFile(join(output, src.slice(1)), png)));
  const manifest = JSON.parse(await readFile(join(source, "manifest.webmanifest"), "utf8"));
  manifest.icons = icons.map(({ png, ...icon }) => icon);
  await writeFile(join(output, "manifest.webmanifest"), `${JSON.stringify(manifest, null, 2)}\n`);

  // Development versions contain "+", which a query string reads as a space.
  const release = version.replace(/[^A-Za-z0-9._-]/g, ".");
  // The version changes the addresses in each release. The hash tells apart local builds that share a version, and sw.ts
  // checks each file against it.
  const revision = async (file) => `${release}-${digest(await readFile(join(output, file)))}`;
  const assets = { __STYLES_REVISION__: await revision("styles.css"), __APP_REVISION__: await revision("app.js") };

  const pagePath = join(output, "index.html");
  const page = fill("index.html", await readFile(pagePath, "utf8"), { ...assets, __APP_VERSION__: version });
  await writeFile(pagePath, page);

  // The page holds the script and style addresses, and the manifest holds the PNG ones, so this covers those files too.
  // The worker is included so that a changed worker never writes to the cache the current one is using.
  const workerPath = join(output, "sw.js");
  const worker = await readFile(workerPath, "utf8");
  const shell = `${release}-${digest(page, JSON.stringify(manifest), svg, worker)}`;
  await writeFile(workerPath, fill("sw.js", worker, {
    ...assets,
    __SHELL_REVISION__: shell,
    '"__PWA_ICON_PATHS__"': icons.map(({ src }) => JSON.stringify(src)).join(", "),
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(fileURLToPath(import.meta.url));
  const { version } = JSON.parse(await readFile(join(root, "dist/version.json"), "utf8"));
  await buildPwa(join(root, "public"), join(root, "dist/public"), version);
}
