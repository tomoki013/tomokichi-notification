import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("recovers settings and manages account links through CLI with the Bot offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "notification-cli-"));
  function admin(args: string[], stdin = "") {
    return new Promise<{ code: number | null; out: string; error: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["packages/cli/index.ts", "--persist-to", dir, ...args], {
        env: { ...process.env, WRANGLER_LOG_PATH: join(dir, "wrangler.log") },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let out = "";
      let error = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => { out += data; });
      child.stderr.setEncoding("utf8").on("data", (data: string) => { error += data; });
      child.on("error", reject);
      child.on("close", code => resolve({ code, out, error }));
      child.stdin.end(stdin);
    });
  }
  async function ok(args: string[], stdin?: string) {
    const result = await admin(args, stdin);
    expect(result.code, result.error).toBe(0);
    return result.out;
  }
  try {
    await ok(["migrate"]);
    await ok(["bootstrap", "owner", "telegram", "100"]);
    expect((await admin(["bootstrap", "second", "telegram", "200"])).code).toBe(1);
    expect((await admin(["account-revoke", "telegram", "100"])).code).toBe(1);
    await ok(["operator-put", "backup", "owner"]);
    await ok(["account-link", "backup", "telegram", "200"]);
    await ok(["account-revoke", "telegram", "100"]);

    await ok(["config-put", "providers", "ops", "-", "0"], '{"label":"Test","provider":"mock","address":"fail"}');
    expect((await admin(["service-register", "sample", "Sample", "missing", "support-core"])).code).toBe(1);
    await ok(["service-register", "sample", "Sample", "ops", "support-core"]);
    expect((await admin(["service-register", "sample", "Duplicate", "ops", "another-core"])).code).toBe(1);
    const [service] = JSON.parse(await ok(["config-list", "services"]));
    expect(JSON.parse(service.value).publisher).toBe("support-core");
    await ok(["destination-disable", "ops"]);
    const [destination] = JSON.parse(await ok(["config-list", "providers"]));
    expect(JSON.parse(destination.value).enabled).toBe(false);
    expect(destination.version).toBe(2);
    expect((await admin(["config-put", "providers", "ops", "-", "1"], destination.value)).code).toBe(1);
    await ok(["config-put", "routing", "restored", "-", "0"],
      '{"label":"Restored","service":"sample","event":"*","destination":"ops"}');
    expect(JSON.parse(await ok(["config-list", "routing"]))[0].id).toBe("restored");
    expect(JSON.parse(await ok(["failures"]))).toEqual({ deliveries: [], actions: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
