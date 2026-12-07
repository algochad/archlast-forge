import { startServer, type AppHost, type RunningServer } from "@archlast/forge-runtime/server";
import { readdirSync, statSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { fail, loadApiDocs, loadDashboard } from "./common";

export interface ServeOptions {
  forgeDir: string;
  dev: boolean;
  env: Record<string, string | undefined>;
  /** Watch this directory and call `onChange` with changed files (dev). */
  watchDir?: string;
  /** Prepares for a reload (codegen, installs); return false to skip it. */
  onChange?: (files: string[]) => Promise<boolean>;
  /** Tracks a watched save from codegen to the replacement runtime being ready. */
  onReloading?: (pending: Promise<void>) => void;
  /** A frontend served next to the API (framework mode). */
  app?: AppHost;
}

/**
 * Runs the server in this process: SIGTERM/SIGINT stop gracefully, SIGHUP reloads the function runtime. The dashboard's Restart (to apply
 * saved settings) stops it and starts it again here; the object returned follows whichever server is current.
 */
export async function serve(opts: ServeOptions): Promise<RunningServer> {
  const dashboard = await loadDashboard();
  const apiDocs = await loadApiDocs();
  let current: RunningServer;
  let restarting: Promise<void> | undefined;
  // How another server of this app is started (SERVER_PROCESSES): this command again; it learns its place in the cluster from its environment.
  const cluster = { command: [process.execPath, ...process.argv.slice(1)] };
  const start = () => startServer({ forgeDir: opts.forgeDir, dev: opts.dev, env: opts.env, dashboard, apiDocs, app: opts.app, restart, cluster });
  async function restart() {
    if (restarting) return restarting;
    restarting = (async () => {
      console.log("↻ restarting to apply the saved settings…");
      await current.stop({ keepApp: true });
      try {
        current = await start();
        console.log(`✓ restarted on ${current.url}`);
      } catch (e) {
        // The settings it was asked to apply don't work: say so and exit, as a failed start would.
        fail(`restart failed: ${(e as Error).message}`);
      }
    })().finally(() => (restarting = undefined));
    return restarting;
  }
  current = await start().catch((e) => fail(e.message));
  let stopWatching = () => {};
  const server: RunningServer = {
    get url() {
      return current.url;
    },
    get config() {
      return current.config;
    },
    get runtime() {
      return current.runtime;
    },
    reload: () => current.reload(),
    stop: async (o) => {
      stopWatching();
      await current.stop(o);
    },
  };
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) process.exit(1); // second signal: don't wait
    stopping = true;
    console.log(`\n${signal}: draining connections…`);
    await restarting?.catch(() => {});
    await current.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on(
    "SIGHUP",
    () =>
      void current.reload().then(
        () => console.log("✓ function runtime reloaded (SIGHUP)"),
        (e) => console.error(`✗ ${e.message}`),
      ),
  );

  if (opts.watchDir && opts.onChange) {
    const changed = new Set<string>();
    let timer: Timer | undefined;
    let running = Promise.resolve();
    const apply = async () => {
      const files = [...changed];
      changed.clear();
      try {
        if (!(await opts.onChange!(files))) return;
        await current.reload();
        console.log(
          `✓ function runtime restarted (${files
            .map((f) => basename(f))
            .slice(0, 3)
            .join(", ")}${files.length > 3 ? ", …" : ""})`,
        );
      } catch (e) {
        console.error(`✗ ${(e as Error).message}`);
      }
    };
    const tracked = (file: string) =>
      !/(^|\/)(node_modules|\.|data\/)/.test(file) && (/\.(ts|js)$/.test(file) || ["package.json", "bun.lock"].includes(basename(file)));
    const queue = (file: string) => {
      changed.add(file);
      clearTimeout(timer);
      timer = setTimeout(() => {
        running = running.then(apply);
        opts.onReloading?.(running);
      }, 150);
    };
    const root = opts.watchDir;
    if (opts.env.ARCHLAST_WATCH_POLL === "1") {
      // 9p makes host edits visible to stat but does not emit guest inotify events.
      function snapshot() {
        const versions = new Map<string, string>();
        function scan(relative: string) {
          for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
            const file = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory() && !entry.name.startsWith(".") && !["node_modules", "data"].includes(entry.name)) {
              scan(file);
            } else if (tracked(file)) {
              const info = statSync(join(root, file), { throwIfNoEntry: false });
              // shortcut: same-size edits with restored timestamps can be missed; hash files if a supported mount exhibits that.
              if (info?.isFile()) versions.set(file, `${info.mtimeMs}:${info.ctimeMs}:${info.size}`);
            }
          }
        }
        scan("");
        return versions;
      }
      let previous = snapshot();
      const poller = setInterval(() => {
        try {
          const next = snapshot();
          for (const [file, version] of next) if (version !== previous.get(file)) queue(file);
          for (const file of previous.keys()) if (!next.has(file)) queue(file);
          previous = next;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`✗ ${(error as Error).message}`);
        }
      }, 750);
      poller.unref();
      stopWatching = () => clearInterval(poller);
    } else {
      const watcher = watch(root, { recursive: true }, (_event, file) => { if (file && tracked(file)) queue(file); });
      stopWatching = () => watcher.close();
    }
  }
  return server;
}
