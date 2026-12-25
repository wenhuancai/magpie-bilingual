import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCatalog, publishedAliases } from "./catalog.mjs";
import { todayStats } from "./translation-stats.mjs";
import { clearTranslations, listSessions } from "./translation-cache.mjs";

const pageFile = (name) => readFile(new URL("../page/" + name, import.meta.url), "utf8");

// Saving plugin options restarts Bun while the settings iframe stays open.
// Keep the catalog URL usable across those restarts, scoped to this MAGPIE profile.
async function catalogToken() {
  const directory = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "magpie");
  const path = join(directory, "bilingual-page-id");
  const token = randomUUID();
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(path, token, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") {
      const saved = await readFile(path, "utf8").catch(() => "");
      if (/^[a-f0-9-]{36}$/.test(saved)) return saved;
    }
  }
  return token;
}

// The plugin publishes only checked models. Reset a previous manual provider pick
// to MAGPIE's dynamic list, after the new plugin options have taken effect.
const run = promisify(execFile);
async function syncPicks(gateway, aliases, apply) {
  const published = await publishedAliases(gateway);
  if (!published) return "offline";
  if (published.length === aliases.length && published.sort().every((id, i) => id === aliases[i])) return "ready";
  if (!apply) return "pending";
  const binary = process.env.MAGPIE_EXE || (process.platform === "darwin"
    ? "/Applications/magpie.app/Contents/MacOS/magpie" : "magpie");
  try {
    await run(binary, ["provider", "models", "bilingual", aliases.length ? "all" : "none"], { timeout: 8000 });
    return "pending";
  } catch {
    return "failed";
  }
}

export async function pageHandler(gateway, port, aliases) {
  const [html, css, bridge, bundle] = await Promise.all([
    pageFile("index.html"), pageFile("style.css"), pageFile("service.js"), pageFile("bundle.js"),
  ]);
  const host = "127.0.0.1:" + port;
  const origin = "http://" + host;
  let syncing;
  const expected = JSON.stringify(aliases);
  const catalogPath = "models/" + await catalogToken();
  // Inline assets also work inside magpie web's cookie-less sandbox.
  const document = html
    .replace('<link rel="stylesheet" href="style.css">', () => "<style>" + css + "</style>")
    .replace('<script src="_magpie/bridge.js"></script>', () => '<script data-catalog="' + catalogPath + '">' + bridge + '</script>')
    .replace('<script src="bundle.js" defer></script>', "")
    .replace("</body>", () => "<script>" + bundle + "</script></body>");
  return async (request) => {
    const url = new URL(request.url);
    const source = request.headers.get("origin");
    if (request.headers.get("host") !== host
      || (source && source !== "null")) return new Response(null, { status: 403 });
    const headers = {
      "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    };
    if (request.method === "POST" && url.pathname === "/" + catalogPath + "/clear" && source === "null") {
      const cors = { ...headers, "access-control-allow-origin": "null" };
      try {
        const session = await request.text();
        if (session && !/^[a-f0-9]{64}$/.test(session)) return new Response(null, { status: 400, headers: cors });
        await clearTranslations(session || undefined);
        return new Response(null, { status: 204, headers: cors });
      } catch {
        return new Response(null, { status: 500, headers: cors });
      }
    }
    if (request.method === "POST" && url.pathname === "/" + catalogPath + "/sync" && source === "null") {
      const cors = { ...headers, "access-control-allow-origin": "null" };
      // Reject saves that raced a host restart. The client cannot supply CLI arguments.
      if (await request.text() !== expected) return Response.json("reloading", { headers: cors });
      syncing ??= syncPicks(gateway, aliases, !url.searchParams.has("check")).finally(() => { syncing = undefined; });
      return Response.json(await syncing, { headers: cors });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (url.pathname === "/") {
      return new Response(document, { headers: {
        ...headers, "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
          + "connect-src 'self' " + origin + "; frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost; base-uri 'none'; form-action 'none'",
      } });
    }
    if (url.pathname === "/" + catalogPath + "/sessions") {
      const cors = { ...headers, "access-control-allow-origin": "null" };
      try {
        return Response.json(await listSessions(), { headers: cors });
      } catch {
        return new Response(null, { status: 503, headers: cors });
      }
    }
    if (url.pathname === "/" + catalogPath + "/stats") {
      const cors = { ...headers, "access-control-allow-origin": "null" };
      try {
        return Response.json(await todayStats(), { headers: cors });
      } catch {
        return new Response(null, { status: 503, headers: cors });
      }
    }
    if (url.pathname !== "/" + catalogPath) return new Response(null, { status: 404 });
    return Response.json(await loadCatalog(gateway), { headers: { ...headers, "access-control-allow-origin": "null" } });
  };
}

export async function startPageService(gateway, port = 34827, aliases = []) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
  const fetch = await pageHandler(gateway, port, aliases.sort());
  // During reload the previous Bun host may still be draining requests.
  function listen(attempt) {
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch });
    } catch (error) {
      if (error.code === "EADDRINUSE" && attempt < 20) {
        setTimeout(() => listen(attempt + 1), 400).unref();
      } else {
        console.warn("BILINGUAL_PAGE_SERVICE_UNAVAILABLE");
      }
    }
  }
  listen(0);
}
