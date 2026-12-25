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
  await writeFile(join(home, ".config", "quota-dashboard", ".env"), "CODEX_API_ADMIN_KEY=sk-admin-SECRET\nCODEX_API_MONTHLY_BUDGET_USD=20\nCLAUDE_API_ADMIN_KEY=sk-ant-admin01-SECRET\nCLAUDE_API_CREDIT_RESETS_AT=2027-01-15T03:07:00Z\n");
  await writeFile(join(root, "config.json"), JSON.stringify({ providers: { codex: { enabled: true }, claude: { enabled: true } }, usageSources: { codex: { enabled: true } } }));
  // Names only: a failed assertion prints what it read, and values can be secrets.
  await writeFile(binary, `#!/bin/sh\nenv | cut -d= -f1 > '${seen}.tmp' && mv '${seen}.tmp' '${seen}'\nprintf '{"daily":[]}\\n'\n`);
  await chmod(binary, 0o700);
  // Answers for OpenAI and Anthropic costs, and only to the right key.
  const mock = `globalThis.fetch = async (input, init) => String(input).startsWith("https://api.openai.com/v1/organization/costs") && new Headers(init?.headers).get("authorization") === "Bearer sk-admin-SECRET"
    ? Response.json({ data: [{ start_time: Math.floor(Date.now() / 86400000) * 86400, results: [{ amount: { value: 4, currency: "usd" } }] }], has_more: false })
    : String(input).startsWith("https://api.anthropic.com/v1/organizations/analytics/cost") && new Headers(init?.headers).get("x-api-key") === "sk-ant-admin01-SECRET"
    ? Response.json({ data: [{ cost: { amount: "2340.000000", currency: "USD" } }], has_more: false, next_page: null, data_refreshed_at: new Date().toISOString() }) : new Response(null, { status: 404 });`;
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(mock)}`, fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: home, HOST: "127.0.0.1", PORT: String(port), CONFIG_PATH: join(root, "config.json"), USAGE_DATA_DIR: join(root, "usage"),
      QUOTA_LOG_DIR: join(root, "logs"), CCUSAGE_BIN: binary, LOCAL_HOST_ID: "local-box", USAGE_TIMEZONE: "UTC" },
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
    // There is no Claude login here, so the credit shows without a quota, also after settings checked the login.
    assert.match(quotas, /"apiCredit":\{"creditUsd":100,"spentUsd":23\.4,/);
    await fetch(`http://127.0.0.1:${port}/api/v1/providers`);
    assert.match(await (await fetch(`http://127.0.0.1:${port}/api/v1/quotas`)).text(), /"apiCredit":\{"creditUsd":100,"spentUsd":23\.4,/);
    assert.doesNotMatch(quotas, /SECRET/);
    const names = (await until(() => readFile(seen, "utf8"))).split("\n").filter((name) => /^(?:CODEX|CLAUDE)_/.test(name)).sort();
    assert.deepEqual(names, ["CLAUDE_API_CREDIT_RESETS_AT", "CODEX_API_MONTHLY_BUDGET_USD"], "the rest of .env is passed on");
  } finally {
    if (child.exitCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
    await rm(root, { recursive: true, force: true });
  }
});
