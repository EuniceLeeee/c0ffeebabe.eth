#!/usr/bin/env node
// Local Mac human-operated launcher for cloud MEV Blocker OFA-Backrun.
// Reads OWNER_PRIVATE_KEY & MEV_BLOCKER_KEY from local .env (cloud-live-client.json),
// pipes credentials exclusively over IAP SSH stdin (never argv, never written to cloud disk).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

const REMOTE_SUPERVISOR = "/opt/mev-cloud/work/json-all-contlive-r3/scripts/ofa-backrun-supervisor.mjs";

async function main() {
  const modeArg = process.argv[2] ?? "--status";
  assert(
    ["--broadcast", "--dryrun", "--status", "--stop", "--logs"].includes(modeArg),
    "usage: node scripts/cloud-ofa-backrun.mjs [--broadcast | --dryrun | --status | --stop | --logs]",
  );
  const folder = dirname(new URL(import.meta.url).pathname);
  const config = JSON.parse(readFileSync(join(folder, "cloud-live-client.json"), "utf8"));
  let input;
  if (modeArg === "--broadcast" || modeArg === "--dryrun") {
    const secrets = parseEnv(readFileSync(config.envFile, "utf8"));
    const mevBlockerKey = (secrets.MEV_BLOCKER_KEY ?? process.env.MEV_BLOCKER_KEY ?? "").trim();
    const payload = mevBlockerKey.length > 0 ? { MEV_BLOCKER_KEY: mevBlockerKey } : {};
    if (modeArg === "--broadcast") {
      const pk = (secrets.OWNER_PRIVATE_KEY ?? "").trim();
      assert(/^(?:0x)?[0-9a-f]{64}$/i.test(pk), `OWNER_PRIVATE_KEY missing or invalid in ${config.envFile}`);
      payload.OWNER_PRIVATE_KEY = pk.startsWith("0x") || pk.startsWith("0X") ? pk : `0x${pk}`;
    }
    input = JSON.stringify(payload);
  }
  const remote = `${config.node} ${REMOTE_SUPERVISOR} ${modeArg}`;
  const child = spawn(
    "gcloud",
    [
      "--configuration=" + config.configuration,
      "compute",
      "ssh",
      config.instance,
      "--project=" + config.project,
      "--zone=" + config.zone,
      "--tunnel-through-iap",
      "--quiet",
      "--command=" + remote,
      "--",
      "-T",
    ],
    { stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"] },
  );
  if (input !== undefined) child.stdin.end(input);
  const code = await new Promise((done, fail) => {
    child.once("close", done);
    child.once("error", fail);
  });
  process.exitCode = code ?? 1;
}

main().catch((err) => {
  console.error("[cloud-ofa-backrun] FAIL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
