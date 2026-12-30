/**
 * Loaded into a scratch daemon. Paseo's built-in usage sources read the logins on this machine even for
 * providers that are turned off, and each new daemon asks again at once. A few test runs are enough for
 * a provider to refuse the user's own Paseo too, so no request for usage leaves a test.
 */
import { appendFileSync } from "node:fs";

const real = globalThis.fetch;
globalThis.fetch = async function fetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, "http://localhost");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local && /usage|oauth\/profile|quota|billing|credits/i.test(url.pathname)) {
    if (process.env.AUTO_ROUTER_BLOCKED_USAGE) appendFileSync(process.env.AUTO_ROUTER_BLOCKED_USAGE, `${url.host}${url.pathname}\n`);
    throw new Error("Tests do not ask providers for usage");
  }
  return real(input, init);
};
