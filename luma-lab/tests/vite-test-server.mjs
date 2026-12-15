import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

export async function createTestViteServer(config = {}) {
  const ownsCacheDir = config.cacheDir === undefined;
  const cacheDir = ownsCacheDir ? mkdtempSync(join(tmpdir(), "luma-vite-test-")) : config.cacheDir;

  const removeCacheDir = () => {
    if (!ownsCacheDir) return;
    try {
      rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      // Cache cleanup is best effort.
    }
  };

  let server;
  try {
    server = await createServer({ ...config, cacheDir });
  } catch (error) {
    removeCacheDir();
    throw error;
  }

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await originalClose();
    } finally {
      removeCacheDir();
    }
  };
  return server;
}
