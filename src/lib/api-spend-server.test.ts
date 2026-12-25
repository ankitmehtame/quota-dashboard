import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("the server reads API spend and credit with admin keys from .env, without passing the keys to ccusage", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-api-spend-"));
  const home = join(root, "home");
  const seen = join(root, "ccusage-env");
  const binary = join(root, "ccusage-stub.sh");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  await mkdir(join(home, ".config", "quota-dashboard"), { recursive: true });
  await writeFile(join(home, ".config", "quota-dashboard", ".env"), `CODEX_API_ADMIN_KEY=sk-admin-SECRET\nCODEX_API_MONTHLY_BUDGET_USD=20\nCLAUDE_API_ADMIN_KEY=sk-ant-admin01-SECRET\nCLAUDE_API_CREDIT_RESETS_AT=${new Date(Date.now() + 15 * 86_400_000).toISOString()}\n`);
  await writeFile(join(root, "config.json"), JSON.stringify({ providers: { codex: { enabled: true }, claude: { enabled: true } }, usageSources: { codex: { enabled: true } } }));
  // Names only: a failed assertion prints what it read, and values can be secrets.
  await writeFile(binary, `#!/bin/sh\nenv | cut -d= -f1 > '${seen}.tmp' && mv '${seen}.tmp' '${seen}'\nprintf '{"daily":[]}\\n'\n`);
  await chmod(binary, 0o700);
  // Answers for OpenAI and Anthropic costs, and only to the right key. Claude's quota is rate limited for a day. The
  // file moves the server's clock on, and the Claude costs with it. Those take a moment, and note when they answered.
  const hours = join(root, "hours");
  const costReads = join(root, "cost-reads");
  await writeFile(hours, "0");
  await writeFile(costReads, "");
  const mock = `import { appendFileSync, readFileSync } from "node:fs";
  const realNow = Date.now; const hours = () => Number(readFileSync(${JSON.stringify(hours)}, "utf8")); Date.now = () => realNow() + hours() * 3600000;
  globalThis.fetch = async (input, init) => String(input).startsWith("https://api.openai.com/v1/organization/costs") && new Headers(init?.headers).get("authorization") === "Bearer sk-admin-SECRET"
    ? Response.json({ data: [{ start_time: Math.floor(Date.now() / 86400000) * 86400, results: [{ amount: { value: 4, currency: "usd" } }] }], has_more: false })
    : String(input).startsWith("https://api.anthropic.com/api/oauth/usage") ? new Response(null, { status: 429, headers: { "retry-after": "86400" } })
    : String(input).startsWith("https://api.anthropic.com/v1/organizations/analytics/cost") && (appendFileSync(${JSON.stringify(costReads)}, "read\\n"), await new Promise((resolve) => setTimeout(resolve, 200)), appendFileSync(${JSON.stringify(costReads)}, realNow() + "\\n"), true) && new Headers(init?.headers).get("x-api-key") === "sk-ant-admin01-SECRET"
    ? Response.json({ data: new URL(String(input)).searchParams.has("time_bucket_width") ? [] : [{ group: { product: "messages_api" }, cost: { amount: String(2340 + hours() * 100), currency: "USD" } }], has_more: false, next_page: null, data_refreshed_at: new Date(Date.now()).toISOString() }) : new Response(null, { status: 404 });`;
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(mock)}`, fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: home, HOST: "127.0.0.1", PORT: String(port), CONFIG_PATH: join(root, "config.json"), USAGE_DATA_DIR: join(root, "usage"),
      QUOTA_LOG_DIR: join(root, "logs"), CCUSAGE_BIN: binary, LOCAL_HOST_ID: "local-box", USAGE_TIMEZONE: "UTC", CLAUDE_OAUTH_TOKEN: "oauth-SECRET" },
    stdio: "ignore",
  });
  const until = async <T>(read: () => Promise<T>): Promise<T> => {
    for (const deadline = Date.now() + 20_000; ;) {
      try { return await read(); } catch (error) { if (Date.now() > deadline) throw error; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  try {
    const quotas = await until(async () => (await fetch(`http://127.0.0.1:${port}/api/v1/quotas?refresh=1`)).text());
    assert.match(quotas, /"apiSpend":\{"budgetUsd":20,"monthUsd":4,/);
    // Claude's own quota fails, which leaves the credit alone.
    const claude = async (path: string) => { const { quotas } = await (await fetch(`http://127.0.0.1:${port}/api/v1/${path}`)).json() as { quotas: { claude: { errorKind?: string; apiCredit?: { spentUsd: number } } } }; return [quotas.claude.errorKind, quotas.claude.apiCredit?.spentUsd]; };
    assert.deepEqual(await claude("quotas"), ["rate_limit", 23.4]);
    assert.deepEqual(await claude("dashboard"), ["rate_limit", 23.4]);
    // Two hours on, the quota is still paused but the credit is read again. Settings alone reads nothing.
    const reads = await readFile(costReads, "utf8");
    await writeFile(hours, "2");
    await (await fetch(`http://127.0.0.1:${port}/api/v1/providers`)).text();
    assert.equal(await readFile(costReads, "utf8"), reads);
    assert.deepEqual(await claude("dashboard"), ["rate_limit", 25.4]);
    assert.notEqual(await readFile(costReads, "utf8"), reads);
    // Every response's clock is from after the costs answered, so a reset in between is not missed.
    for (const [index, path] of ["dashboard", "quotas", "widget-summary"].entries()) {
      await writeFile(hours, String(4 + index * 2));
      const { serverNow } = await (await fetch(`http://127.0.0.1:${port}/api/v1/${path}`)).json() as { serverNow: string };
      assert.ok(Date.parse(serverNow) >= Number((await readFile(costReads, "utf8")).trim().split("\n").at(-1)), path);
    }
    assert.doesNotMatch(quotas, /SECRET/);
    const names = (await until(() => readFile(seen, "utf8"))).split("\n").filter((name) => /^(?:CODEX|CLAUDE)_/.test(name)).sort();
    assert.deepEqual(names, ["CLAUDE_API_CREDIT_RESETS_AT", "CLAUDE_OAUTH_TOKEN", "CODEX_API_MONTHLY_BUDGET_USD"], "the rest of .env is passed on");
  } finally {
    if (child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
    await rm(root, { recursive: true, force: true });
  }
});
