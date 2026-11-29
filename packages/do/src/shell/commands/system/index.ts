// Process-environment commands: env, printenv, uname, whoami, nproc, date, sleep,
// timeout, mktemp, md5sum, sha*sum, base64.

import type { Command } from "../../exec/context.js";
import { base64 } from "./base64.js";
import { checksumCommand } from "./checksum.js";
import { date } from "./date.js";
import { env } from "./env.js";
import { nproc, printenv, uname, whoami } from "./host.js";
import { mktemp } from "./mktemp.js";
import { sleep } from "./sleep.js";
import { timeout } from "./timeout.js";

export const systemCommands: ReadonlyMap<string, Command> = new Map([
  ["env", env],
  ["printenv", printenv],
  ["uname", uname],
  ["whoami", whoami],
  ["nproc", nproc],
  ["date", date],
  ["sleep", sleep],
  ["timeout", timeout],
  ["mktemp", mktemp],
  ["md5sum", checksumCommand("md5sum", { digest: "MD5", tag: "MD5" })],
  ["sha1sum", checksumCommand("sha1sum", { digest: "SHA-1", tag: "SHA1" })],
  ["sha256sum", checksumCommand("sha256sum", { digest: "SHA-256", tag: "SHA256" })],
  ["sha512sum", checksumCommand("sha512sum", { digest: "SHA-512", tag: "SHA512" })],
  ["base64", base64],
]);
