import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "../src/serve";

const fixture = join(import.meta.dir, "../../runtime/test/fixture");

test("serve polls tracked files when ARCHLAST_WATCH_POLL is enabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "afx-watch-"));
  const dataDir = mkdtempSync(join(tmpdir(), "afx-data-"));
  const changed: string[] = [];
  let notified = false;
  try {
    const server = await serve({
      forgeDir: fixture,
      dev: true,
      env: { ...process.env, PORT: "0", DATA_DIR: dataDir, ADMIN_KEY: "secret", ARCHLAST_WATCH_POLL: "1" },
      watchDir: root,
      onChange: async (files) => {
        changed.push(...files);
        return false;
      },
      onReloading: () => {
        notified = true;
      },
    });

    try {
      writeFileSync(join(root, "changed.ts"), "export const changed = true;\n");
      const deadline = Date.now() + 3_000;
      while (!changed.includes("changed.ts") && Date.now() < deadline) await Bun.sleep(25);
      expect(changed).toContain("changed.ts");
      expect(notified).toBe(true);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
