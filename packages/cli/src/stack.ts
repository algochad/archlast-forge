// The production stack: `up` builds the app image and starts everything in compose.yaml, `down` stops it.
import { generateSecrets, renderEnv, stackNamespace, stackResource, type StackService } from "create-archlast-forge/stack";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { findWorkspaceRoot, loadWorkspace, portOf, servicesOf } from "create-archlast-forge/workspace";
import { fail, VERSION } from "./common";
import { dockerAvailable, engineImage, ensureEngineImage } from "./docker";
import { loadProjectConfig } from "./project";
import { banner, c, ok, task, warn } from "./ui";

const DOCKER = process.env.DOCKER ?? "docker";

const composeFile = (root: string) => join(root, "compose.yaml");
/** compose.yaml, and compose.override.yaml when there is one (a monorepo's apps have one), as `docker compose` alone would read them. */
const composeFiles = (root: string) => ["-f", composeFile(root), ...(existsSync(join(root, "compose.override.yaml")) ? ["-f", join(root, "compose.override.yaml")] : [])];

function requireStack(root: string) {
  if (!dockerAvailable()) fail("Docker isn't available. Install it and make sure it is running; the stack runs in containers.");
  if (!existsSync(composeFile(root)))
    fail(`No compose.yaml in ${root}. Projects made with \`archlast-forge init\` have one; for an older project, create the stack with:\n  bun create archlast-forge <new-folder> --mode backend\nand copy compose.yaml, Dockerfile and .dockerignore across.`);
}

/** Runs `docker compose` for the project without blocking the spinner. */
async function compose(root: string, args: string[], opts: { inherit?: boolean } = {}) {
  const proc = Bun.spawn([DOCKER, "compose", "--project-directory", root, ...composeFiles(root), ...args], {
    env: { ...process.env, ENGINE_IMAGE: process.env.ENGINE_IMAGE ?? engineImage() },
    stdin: "ignore",
    stdout: opts.inherit ? "inherit" : "pipe",
    stderr: opts.inherit ? "inherit" : "pipe",
  });
  const [out, err, code] = await Promise.all([proc.stdout ? new Response(proc.stdout).text() : "", proc.stderr ? new Response(proc.stderr).text() : "", proc.exited]);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

/** Creates .env with fresh secrets if there isn't one. It is never overwritten: it holds the keys to the data. */
export function ensureEnv(root: string, services: StackService[], port?: number): boolean {
  const file = join(root, ".env");
  if (existsSync(file)) return false;
  try {
    writeFileSync(file, renderEnv(services, generateSecrets(), port), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  return true;
}

const rawEnvValue = (root: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "")?.[1]?.trim();
/** A value from .env, with `${OTHER}` filled in from the same file the way compose does (BETTER_AUTH_URL=https://${DOMAIN}). */
const envValue = (root: string, key: string) => rawEnvValue(root, key)?.replace(/\$\{(\w+)\}/g, (_, other) => rawEnvValue(root, other) ?? "");

const appService = (root: string) => stackResource("app", stackNamespace(readFileSync(composeFile(root), "utf8")));

/** The running app container, preferring its independent stack when present. */
export function appContainer(root: string): string | undefined {
  if (!existsSync(composeFile(root)) || !dockerAvailable()) return undefined;
  const service = appService(root);
  const container = (project: string) => {
    const p = Bun.spawnSync([DOCKER, "compose", "--project-directory", project, ...composeFiles(project), "ps", "-q", service], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: { ...process.env, ENGINE_IMAGE: process.env.ENGINE_IMAGE ?? engineImage() } });
    return p.exitCode === 0 ? p.stdout.toString().trim().split("\n")[0] || undefined : undefined;
  };
  const independent = container(root);
  if (independent) return independent;
  const workspace = findWorkspaceRoot(root);
  if (!workspace || dirname(root) !== join(workspace, "apps") || !existsSync(composeFile(workspace))) return;
  const { ws } = loadWorkspace(workspace);
  const app = basename(root);
  if (ws.main === app || ws.apps[app]?.kind === "service") return container(workspace);
}

/** Builds and starts the stack, and waits until the app reports healthy. */
export async function up(root: string, services: StackService[], opts: { rebuild?: boolean; workspaceMain?: string } = {}) {
  requireStack(root);
  const envRoot = opts.workspaceMain ?? root;
  const imageLabel = opts.workspaceMain ? "the workspace images" : "the app image";
  const example = join(root, ".env.example");
  const port = existsSync(example) ? Number(/^PORT=(\d+)$/m.exec(readFileSync(example, "utf8"))?.[1]) || undefined : undefined;
  if (!opts.workspaceMain && ensureEnv(root, services, port)) ok("Created .env with fresh secrets (keep it out of git; it holds the keys to your data)");
  ensureEngineImage();

  await task(`Building ${imageLabel}`, async () => {
    const r = await compose(root, ["build", ...(opts.rebuild ? ["--no-cache"] : [])]);
    if (!r.ok) throw new Error(r.err || r.out);
  }).catch((e: Error) => fail(`${opts.workspaceMain ? "The workspace images didn't build." : "The app image didn't build."} The end of the output:\n\n${e.message.split("\n").slice(-15).join("\n")}`));

  let upResult: { ok: boolean; err: string } | undefined;
  await task(`Starting ${opts.workspaceMain ? "the workspace stack" : services.length ? `the app and ${services.filter((s) => s !== "caddy").join(", ") || "its proxy"}` : "the app"}`, async () => {
    upResult = await compose(root, ["up", "-d", "--no-build", "--wait", "--wait-timeout", "240"]);
    if (!upResult.ok) throw new Error(upResult.err);
  }).catch(async () => {
    console.error(`\n${upResult?.err.split("\n").slice(-6).join("\n")}\n`);
    const logs = await compose(root, ["logs", "--tail", "30", ...(opts.workspaceMain ? [] : [appService(root)])]);
    console.error(c.dim(logs.out || logs.err));
    fail(`The stack didn't become healthy. ${opts.workspaceMain ? "The workspace's" : "The app's"} last log lines are above; \`archlast-forge logs\` follows them.`);
  });

  const url = envValue(envRoot, "BETTER_AUTH_URL") ?? "http://localhost:3000";
  banner(`${c.green("●")} ${c.bold("up")}`, [
    ["App", url],
    ["Dashboard", `${url}/_dashboard`],
    ["Admin key", `ADMIN_KEY in ${opts.workspaceMain ? `apps/${basename(envRoot)}/` : ""}.env`],
    ["Logs", "archlast-forge logs"],
    ["Stop", "archlast-forge down"],
  ]);
  if (envValue(envRoot, "ALLOW_INSECURE_HTTP") === "1" && !services.includes("caddy")) warn("Serving plain http, which is fine for trying it out. Put it behind https (add Caddy, or your own proxy) before real users arrive.");
}

/** Prepare per-app deployment files and start the workspace as one Compose project. */
export async function upWorkspace(root: string, opts: { rebuild?: boolean } = {}) {
  requireStack(root);
  const { name, ws } = loadWorkspace(root);
  const main = join(root, "apps", ws.main);
  const services = servicesOf(ws);
  for (const app of [ws.main, ...services.map(([app]) => app)]) {
    const project = join(root, "apps", app);
    if (!existsSync(composeFile(project))) continue;
    const infrastructure = loadProjectConfig(join(project, "forge"))?.services ?? [];
    if (ensureEnv(project, infrastructure, portOf(ws, app))) ok(`Created apps/${app}/.env with fresh secrets`);
  }
  if (services.length) {
    const { ensureDashboard, ensureToken, newCtx } = await import("create-archlast-forge/monorepo");
    const context = newCtx(root, name, VERSION, ws);
    ensureToken(context);
    ensureDashboard(context, { preserveAddresses: true });
  }
  return up(root, loadProjectConfig(join(main, "forge"))?.services ?? [], { ...opts, workspaceMain: main });
}

export async function down(root: string, opts: { volumes?: boolean } = {}) {
  requireStack(root);
  const r = await task(opts.volumes ? "Stopping the stack and deleting its data" : "Stopping the stack", () => compose(root, ["down", ...(opts.volumes ? ["--volumes"] : [])]));
  if (!r.ok) fail(r.err);
  if (!opts.volumes) console.log(c.dim("  Data stays in Docker volumes. `archlast-forge down --volumes` deletes it."));
}

/** True when the project's stack has containers (running or not). */
export async function hasStack(root: string): Promise<boolean> {
  if (!existsSync(composeFile(root)) || !dockerAvailable()) return false;
  const r = await compose(root, ["ps", "-a", "-q"]);
  return r.ok && r.out.length > 0;
}

export async function logs(root: string, service?: string) {
  requireStack(root);
  await compose(root, ["logs", "--follow", "--tail", "100", ...(service ? [service === "app" ? appService(root) : service] : [])], { inherit: true });
}

export async function status(root: string) {
  requireStack(root);
  await compose(root, ["ps", "-a"], { inherit: true });
}
