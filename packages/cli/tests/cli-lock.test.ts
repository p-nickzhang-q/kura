import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLibrary, openRuntime } from "@kura/core";

/**
 * CLI 长任务也过一次跨进程租约锁 (ADR 0028 决策 4):
 * 另一个进程持有 long-task 时, CLI 的 scan / scrape / nfo sync --apply /
 * translate / organize --apply 立刻 RETRYABLE(3) 退出; dry-run 预览不占锁。
 */
const repoRoot = join(import.meta.dir, "..", "..", "..");

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["run", join(repoRoot, "packages/cli/src/main.ts"), ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timeout waiting for holder lock");
}

describe("CLI 跨进程长任务锁", () => {
  let root: string;
  let dataDir: string;
  let holder: ReturnType<typeof spawn> | null = null;
  let locked = false;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-cli-lock-"));
    dataDir = join(root, "data");
    const movies = join(root, "movies");
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    await writeFile(join(movies, "ABC-001", "ABC-001.mp4"), Buffer.alloc(64, 2));
    const rt = await openRuntime({ dataDir });
    try {
      createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    } finally {
      rt.close();
    }
    const coreEntry = pathToFileURL(join(repoRoot, "packages/core/src/index.ts")).href;
    const holderScript = join(root, "holder.ts");
    await writeFile(
      holderScript,
      `import { openRuntime, withLongTaskLock } from ${JSON.stringify(coreEntry)};\n` +
        `const rt = await openRuntime({ dataDir: process.argv[2] });\n` +
        `await withLongTaskLock(rt, "占用", async () => {\n` +
        `  console.log("LOCKED");\n` +
        `  await new Promise((r) => setTimeout(r, 6000));\n` +
        `});\n` +
        `rt.close();\n`,
      "utf8",
    );
    holder = spawn(process.execPath, ["run", holderScript, dataDir], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
    holder.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes("LOCKED")) locked = true;
    });
    await waitFor(() => locked);
  });

  afterEach(async () => {
    holder?.kill();
    holder = null;
    await rm(root, { recursive: true, force: true });
  });

  test("scan / scrape / nfo sync --apply / translate / organize --apply 都按 RETRYABLE(3) 失败", () => {
    const cases: string[][] = [
      ["scan", "片库", "--data-dir", dataDir],
      ["scrape", "ABC-001", "--data-dir", dataDir],
      ["nfo", "sync", "片库", "--apply", "--data-dir", dataDir],
      ["translate", "ABC-001", "--data-dir", dataDir],
      ["organize", "片库", "--apply", "--data-dir", dataDir],
    ];
    for (const args of cases) {
      const result = cli([...args, "--json"]);
      expect(result.status).toBe(3);
      const line = result.stdout.trim().split("\n").at(-1) ?? "";
      const parsed = JSON.parse(line) as { ok: boolean; error: { code: string; message: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe("RETRYABLE");
      expect(parsed.error.message).toContain("已有任务在进行");
    }
  });

  test("干跑预览 (organize 不带 --apply) 不占长任务锁", () => {
    const result = cli(["organize", "片库", "--data-dir", dataDir, "--json"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"ok":true');
  });

  test("锁释放后 scan 正常成功", async () => {
    holder?.kill();
    holder = null;
    // 等被杀持锁进程的租约被识别为过期 (同机死进程立刻可接管), 或显式等一小会儿
    await new Promise((resolve) => setTimeout(resolve, 150));
    let result = cli(["scan", "片库", "--data-dir", dataDir, "--json"]);
    // 若刚杀掉的进程心跳仍被判活 (PID 复用极端情况), 最多重试几次
    for (let i = 0; i < 20 && result.status === 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = cli(["scan", "片库", "--data-dir", dataDir, "--json"]);
    }
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as {
      ok: boolean;
      data: { counts: { added: number } };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.counts.added).toBe(1);
  });
});
