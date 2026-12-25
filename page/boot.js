async function openSettings() {
  await magpie.ready;
  const { catalogPort = 34827 } = await magpie.options.get() ?? {};
  if (!Number.isInteger(catalogPort) || catalogPort < 1024 || catalogPort > 65535) {
    location.replace("index.html");
    return;
  }
  location.replace(magpie.service || "http://127.0.0.1:" + catalogPort + "/");
}

openSettings().catch(() => location.replace("index.html"));
