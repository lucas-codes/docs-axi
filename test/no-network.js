import net from "node:net";
import os from "node:os";
import path from "node:path";

/** @returns {never} */
const refuse = () => {
  throw new Error("The check is offline. Inject options.fetch instead of using the network.");
};
globalThis.fetch = refuse;
net.Socket.prototype.connect = refuse;

// The developer's own package manager configuration must not change results.
process.env.HOME = path.join(os.tmpdir(), "docs-axi-no-home");
for (const key of Object.keys(process.env))
  if (/^(p?npm_config_|yarn_|bun_config_|xdg_config_home$)/i.test(key)) delete process.env[key];
