import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPwa } from "./build-pwa.mjs";

const PAGE = '<link href="/styles.css?v=__STYLES_REVISION__"><script src="/app.js?v=__APP_REVISION__"></script><span data-version="__APP_VERSION__">Build __APP_VERSION__</span>';
const assetAddresses = (text) => ({ styles: text.match(/"(\/styles\.css[^"]*)"/)[1], app: text.match(/"(\/app\.js[^"]*)"/)[1] });
const cacheName = (worker) => worker.match(/"(quota-dashboard-shell-[^"]*)"/)[1];

test("PWA builds produce valid, stable PNG URLs and change them when the SVG changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "quota-pwa-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  const original = await readFile(new URL("./public/icon.svg", import.meta.url), "utf8");
  const template = await readFile(new URL("./public/manifest.webmanifest", import.meta.url), "utf8");
  await writeFile(join(source, "manifest.webmanifest"), template);

  async function build(name, { svg = original, version = "1.2.0", app = "app", styles = "styles", page = PAGE, code = "" } = {}) {
    const output = join(root, name);
    await mkdir(output);
    await writeFile(join(source, "icon.svg"), svg);
    await writeFile(join(output, "app.js"), app);
    await writeFile(join(output, "styles.css"), styles);
    await writeFile(join(output, "index.html"), page);
    await writeFile(join(output, "sw.js"), 'const CACHE = "quota-dashboard-shell-v3-__SHELL_REVISION__"; const SHELL = ["/styles.css?v=__STYLES_REVISION__", "/app.js?v=__APP_REVISION__", "__PWA_ICON_PATHS__"];' + code);
    await buildPwa(source, output, version);
    const manifest = JSON.parse(await readFile(join(output, "manifest.webmanifest"), "utf8"));
    const worker = await readFile(join(output, "sw.js"), "utf8");
    assert.equal(manifest.start_url, JSON.parse(template).start_url);
    assert.deepEqual(manifest.icons.map((icon) => icon.sizes), ["192x192", "512x512"]);
    for (const icon of manifest.icons) {
      assert.match(icon.src, /^\/icon-(192|512)-[a-f0-9]{16}\.png$/);
      assert.equal(icon.type, "image/png");
      assert.equal(icon.purpose, "any");
      const png = await readFile(join(output, icon.src.slice(1)));
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      const size = Number(icon.sizes.split("x")[0]);
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
      assert.ok(worker.includes(icon.src));
    }
    const html = await readFile(join(output, "index.html"), "utf8");
    assert.doesNotMatch(worker + html, /__[A-Z_]+__/);
    const addresses = assetAddresses(html);
    assert.deepEqual(assetAddresses(worker), addresses);
    return { manifest, worker, html, addresses, cache: cacheName(worker) };
  }

  const first = await build("first");
  const repeated = await build("repeated");
  assert.deepEqual(repeated, first);
  const changed = await build("changed", { svg: original.replace("#83bfff", "#ff0000") });
  for (let i = 0; i < first.manifest.icons.length; i++) {
    assert.notEqual(changed.manifest.icons[i].src, first.manifest.icons[i].src);
  }
  assert.notEqual(changed.cache, first.cache);

  // A release changes every address and the cache name, even when the files are the same.
  const release = await build("release", { version: "1.3.0" });
  assert.match(release.addresses.app, /^\/app\.js\?v=1\.3\.0-[a-f0-9]{16}$/);
  assert.match(release.addresses.styles, /^\/styles\.css\?v=1\.3\.0-[a-f0-9]{16}$/);
  assert.notEqual(release.addresses.app, first.addresses.app);
  assert.notEqual(release.addresses.styles, first.addresses.styles);
  assert.notEqual(release.cache, first.cache);

  // Local builds can share a version while a file differs.
  const edited = await build("edited", { app: "edited" });
  assert.notEqual(edited.addresses.app, first.addresses.app);
  assert.equal(edited.addresses.styles, first.addresses.styles);
  assert.notEqual(edited.cache, first.cache);
  assert.notEqual((await build("page", { page: `${PAGE}<p>` })).cache, first.cache);

  assert.notEqual((await build("worker", { code: "// edited" })).cache, first.cache);

  const development = await build("development", { version: "1.2.0-dev.3+gba87213" });
  assert.match(development.addresses.app, /^\/app\.js\?v=1\.2\.0-dev\.3\.gba87213-[a-f0-9]{16}$/);

  // The page shows the version in full and compares it with the server's, so it keeps the "+".
  assert.ok(development.html.includes('<span data-version="1.2.0-dev.3+gba87213">Build 1.2.0-dev.3+gba87213</span>'));

  await assert.rejects(build("missing", { page: PAGE.replace("?v=__APP_REVISION__", "") }), /index\.html has no __APP_REVISION__/);
  await assert.rejects(build("unknown", { page: `${PAGE}__OTHER_VALUE__` }), /index\.html still has __OTHER_VALUE__/);
});

test("production build uses the same versioned addresses and icons in the page, manifest and offline shell", async () => {
  const base = new URL("./dist/public/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", base), "utf8"));
  const worker = await readFile(new URL("sw.js", base), "utf8");
  const page = await readFile(new URL("index.html", base), "utf8");
  const { version } = JSON.parse(await readFile(new URL("../version.json", base), "utf8"));
  assert.doesNotMatch(worker + page, /__[A-Z_]+__/);
  assert.deepEqual(assetAddresses(worker), assetAddresses(page));
  assert.ok(page.includes(`data-version="${version}"`));
  assert.ok(page.includes(`>Build ${version}<`));
  assert.ok(page.includes(`<strong>Client: ${version} <i id="version-status"></i></strong>`));
  const release = version.replace("+", ".");
  assert.ok(assetAddresses(page).app.startsWith(`/app.js?v=${release}-`));
  assert.ok(assetAddresses(page).styles.startsWith(`/styles.css?v=${release}-`));
  assert.ok(cacheName(worker).startsWith(`quota-dashboard-shell-v3-${release}-`));
  // Post-compilation substitutions invalidate TypeScript's column mappings.
  assert.doesNotMatch(worker, /sourceMappingURL/);
  await assert.rejects(readFile(new URL("sw.js.map", base)), { code: "ENOENT" });
  assert.equal(manifest.icons.length, 2);
  for (const icon of manifest.icons) {
    assert.equal(icon.type, "image/png");
    assert.ok(worker.includes(icon.src));
    await readFile(new URL(icon.src.slice(1), base));
  }
});
