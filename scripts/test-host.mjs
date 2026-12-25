import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.env.MAGPIE_BIN || "/Applications/magpie.app/Contents/MacOS/magpie";
const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const sandbox = await mkdtemp(join(tmpdir(), "bilingual-p0-"));
const env = {
  ...process.env,
  HOME: sandbox,
  XDG_CONFIG_HOME: join(sandbox, ".config"),
  XDG_CACHE_HOME: join(sandbox, ".cache"),
  MAGPIE_ADDR: "127.0.0.1:" + port,
};
function command(...args) {
  const result = spawnSync(binary, args, { env, encoding: "utf8", timeout: 45000, input: "" });
  if (result.error || result.status !== 0) throw new Error("P0_HOST_COMMAND_FAILED: " + args[0]);
  return result.stdout;
}

let server;
try {
  const targetModels = { coding: "codex/test", "other-test": "other/test" };
  command("plugin", "add", resolve("."));
  command("plugin", "options", resolve("."), JSON.stringify({ targetModels }));
  await writeFile(join(env.XDG_CONFIG_HOME, "magpie", "plugin-auth.json"),
    JSON.stringify({ bilingual: { type: "api", key: "fixture-not-a-secret" } }), { mode: 0o600 });
  // Recent MAGPIE builds populate plugin model lists asynchronously in the running gateway.
  server = spawn(binary, ["serve"], { env, stdio: "ignore" });
  await once(server, "spawn");
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    await delay(250);
    if (server.exitCode !== null) throw new Error("P0_ISOLATED_GATEWAY_EXITED");
    const output = JSON.parse(command("plugin", "--json"));
    const provider = output.providers?.find((entry) => entry.id === "bilingual");
    if (provider?.npm !== "@ai-sdk/anthropic" || !provider.signedIn) continue;
    const ids = (provider.models ?? []).map((model) => model.id);
    if (!Object.keys(targetModels).every((id) => ids.includes(id))) continue;
    if (!output.loaded?.some((plugin) => plugin.provides?.includes("bilingual"))) throw new Error("P0_HOST_PROVIDER_MISSING");
    if (!output.plugins?.some((plugin) => plugin.spec === resolve("."))) throw new Error("P0_HOST_PAGE_MISSING");
    ready = true;
    console.log("P0_HOST_LOAD_OK: isolated MAGPIE registered " + ids.join(", "));
    break;
  }
  if (!ready) throw new Error("P0_HOST_MODELS_MISSING");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (server?.pid && server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const timer = setTimeout(() => server.kill("SIGKILL"), 10000);
    await exited;
    clearTimeout(timer);
  }
  await rm(sandbox, { recursive: true, force: true });
}
