import { join } from "node:path";

// Magpie can update client configuration when a test gateway starts. An
// inherited CODEX_HOME takes precedence over the temporary home directory.
export function testEnvironment(sandbox, port) {
  return {
    ...process.env,
    HOME: sandbox,
    CODEX_HOME: join(sandbox, ".codex"),
    CLAUDE_CONFIG_DIR: join(sandbox, ".claude"),
    XDG_CONFIG_HOME: join(sandbox, ".config"),
    XDG_CACHE_HOME: join(sandbox, ".cache"),
    XDG_STATE_HOME: join(sandbox, ".local", "state"),
    XDG_DATA_HOME: join(sandbox, ".local", "share"),
    MAGPIE_GATEWAY: "http://127.0.0.1:" + port,
    MAGPIE_ADDR: "127.0.0.1:" + port,
  };
}
