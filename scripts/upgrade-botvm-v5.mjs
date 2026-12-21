#!/usr/bin/env node
/**
 * 1-Shot Mainnet BotVM v5 Upgrade + 11-Token Dust Seeder + Production Coordinate Updater
 *
 * Safety defaults:
 *   - `--dry-run` (or omitting `--broadcast`) assembles `out/BotVM.sol/BotVM.v5.json`
 *     and runs isolated Anvil fork verification of `0x17 DYNAMIC_WETH_SWEEP` WITHOUT
 *     mutating `out/BotVM.sol/BotVM.json` or production coordinates!
 *   - Only when `--broadcast` is explicitly passed:
 *     Reads OWNER_PRIVATE_KEY / PRIVATE_KEY once from stdin (never touches disk or argv):
 *     1. Assembles `out/BotVM.sol/BotVM.v5.json`.
 *     2. Deploys `BotVM.v5.json` via `scripts/deploy-botvm-v5.mjs --broadcast --stdin-key --confirm-live-mainnet`.
 *     3. Promotes `out/BotVM.sol/BotVM.v5.json` -> `out/BotVM.sol/BotVM.json` ONLY after live deploy succeeds.
 *     4. Seeds ETH + WETH + USDC/USDT/WBTC/DAI/USDS/PYUSD/crvUSD/ENA/ARB
 *        (`>= 2 wei` warm storage dust) via `scripts/seed-botvm-dust.mts --botvm <addr> --seed-from-eth --send --key-stdin`.
 *     5. Atomically updates `PRODUCTION_BOTVM_*` coordinates in
 *        `listener/src/searcher/production-startup-package.mjs` and `.d.mts` (unless `--no-write-coordinates`).
 */
import { spawn } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = "/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node";

const argv = process.argv.slice(2);
const hasBroadcast = argv.includes("--broadcast");
const hasDryRun = argv.includes("--dry-run");
if (hasBroadcast && hasDryRun) {
  console.error("ERROR: --broadcast and --dry-run are mutually exclusive");
  process.exit(1);
}
const isBroadcast = hasBroadcast;
const isDryRun = !isBroadcast;
const writeCoordinates = !argv.includes("--no-write-coordinates") && isBroadcast;

function forwardDeployFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "--fork-block" || a === "--rpc-file" || a === "--rpc-env") && args[i + 1]) {
      out.push(a, args[++i]);
    }
  }
  return out;
}

function runStep(cmd, args, cwd, stdinData = "") {
  return new Promise((resolveStep, rejectStep) => {
    const child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      const s = chunk.toString();
      stdout += s;
      process.stdout.write(s);
    });
    child.on("error", rejectStep);
    child.on("close", (code) => {
      if (code !== 0) rejectStep(new Error(`${args[0]} exited with code ${code}`));
      else resolveStep(stdout);
    });
    child.stdin.end(stdinData);
  });
}

function updateProductionCoordinates(pkgMjsPath, pkgDtsPath, info) {
  let mjs = readFileSync(pkgMjsPath, "utf8");
  const replaceRequired = (src, re, rep, label) => {
    if (!re.test(src)) throw new Error(`Failed to locate ${label}`);
    return src.replace(re, rep);
  };
  mjs = replaceRequired(
    mjs,
    /export const PRODUCTION_BOTVM_ADDRESS = "0x[0-9a-fA-F]{40}";/,
    `export const PRODUCTION_BOTVM_ADDRESS = "${info.deployedAddress}";`,
    "PRODUCTION_BOTVM_ADDRESS in .mjs",
  );
  mjs = replaceRequired(
    mjs,
    /export const PRODUCTION_BOTVM_CODE_HASH =\s*"0x[0-9a-fA-F]{64}";/,
    `export const PRODUCTION_BOTVM_CODE_HASH =\n  "${info.runtimeKeccak256}";`,
    "PRODUCTION_BOTVM_CODE_HASH in .mjs",
  );
  mjs = replaceRequired(
    mjs,
    /export const PRODUCTION_BOTVM_DEPLOY_TX_HASH =\s*"0x[0-9a-fA-F]{64}";/,
    `export const PRODUCTION_BOTVM_DEPLOY_TX_HASH =\n  "${info.txHash}";`,
    "PRODUCTION_BOTVM_DEPLOY_TX_HASH in .mjs",
  );
  mjs = replaceRequired(
    mjs,
    /export const PRODUCTION_BOTVM_DEPLOY_BLOCK = [0-9_]+;/,
    `export const PRODUCTION_BOTVM_DEPLOY_BLOCK = ${info.blockNumber};`,
    "PRODUCTION_BOTVM_DEPLOY_BLOCK in .mjs",
  );
  mjs = replaceRequired(
    mjs,
    /export const PRODUCTION_BOTVM_RUNTIME_BYTES = [0-9_]+;/,
    `export const PRODUCTION_BOTVM_RUNTIME_BYTES = ${info.runtimeBytes};`,
    "PRODUCTION_BOTVM_RUNTIME_BYTES in .mjs",
  );

  let dts = readFileSync(pkgDtsPath, "utf8");
  dts = replaceRequired(
    dts,
    /export declare const PRODUCTION_BOTVM_ADDRESS: "0x[0-9a-fA-F]{40}";/,
    `export declare const PRODUCTION_BOTVM_ADDRESS: "${info.deployedAddress}";`,
    "PRODUCTION_BOTVM_ADDRESS in .d.mts",
  );
  dts = replaceRequired(
    dts,
    /export declare const PRODUCTION_BOTVM_CODE_HASH: "0x[0-9a-fA-F]{64}";/,
    `export declare const PRODUCTION_BOTVM_CODE_HASH: "${info.runtimeKeccak256}";`,
    "PRODUCTION_BOTVM_CODE_HASH in .d.mts",
  );
  dts = replaceRequired(
    dts,
    /export declare const PRODUCTION_BOTVM_DEPLOY_TX_HASH: "0x[0-9a-fA-F]{64}";/,
    `export declare const PRODUCTION_BOTVM_DEPLOY_TX_HASH: "${info.txHash}";`,
    "PRODUCTION_BOTVM_DEPLOY_TX_HASH in .d.mts",
  );
  dts = replaceRequired(
    dts,
    /export declare const PRODUCTION_BOTVM_DEPLOY_BLOCK: [0-9_]+;/,
    `export declare const PRODUCTION_BOTVM_DEPLOY_BLOCK: ${info.blockNumber};`,
    "PRODUCTION_BOTVM_DEPLOY_BLOCK in .d.mts",
  );
  dts = replaceRequired(
    dts,
    /export declare const PRODUCTION_BOTVM_RUNTIME_BYTES: [0-9_]+;/,
    `export declare const PRODUCTION_BOTVM_RUNTIME_BYTES: ${info.runtimeBytes};`,
    "PRODUCTION_BOTVM_RUNTIME_BYTES in .d.mts",
  );

  writeFileSync(pkgMjsPath, mjs, "utf8");
  writeFileSync(pkgDtsPath, dts, "utf8");
}

console.log("=== [0/5] Assembling BotVM v5 (out/BotVM.sol/BotVM.v5.json) ===");
await runStep(NODE, [resolve(root, "scripts/assemble-botvm-v5.mjs")], root);

if (isDryRun) {
  console.log(
    "\n=== [Dry-Run] Fork-verifying BotVM v5 deployment & 0x17 dynamic WETH sweep (BotVM.json NOT mutated) ===",
  );
  await runStep(
    NODE,
    [resolve(root, "scripts/deploy-botvm-v5.mjs"), "--dry-run", ...forwardDeployFlags(argv)],
    root,
  );
  process.exit(0);
}

let keyBuf = "";
for await (const chunk of process.stdin) {
  keyBuf += chunk;
  if (keyBuf.length > 65_536) throw new Error("stdin key input too large");
}
const keyTrimmed = keyBuf.trim();
if (!keyTrimmed) {
  console.error("ERROR: missing OWNER_PRIVATE_KEY / PRIVATE_KEY on stdin");
  process.exit(1);
}

console.log("\n=== [1/5] Deploying BotVM v5 to Ethereum Mainnet ===");
const deployOut = await runStep(
  NODE,
  [
    resolve(root, "scripts/deploy-botvm-v5.mjs"),
    "--broadcast",
    "--stdin-key",
    "--confirm-live-mainnet",
    ...forwardDeployFlags(argv),
  ],
  root,
  keyTrimmed + "\n",
);

const jsonStart = deployOut.indexOf("{");
const jsonEnd = deployOut.lastIndexOf("}");
if (jsonStart < 0 || jsonEnd <= jsonStart) {
  throw new Error("Could not parse JSON output from deploy-botvm-v5.mjs");
}
const deployResult = JSON.parse(deployOut.slice(jsonStart, jsonEnd + 1));
const deployedAddress = deployResult.deployedAddress;
if (!/^0x[0-9a-fA-F]{40}$/.test(deployedAddress ?? "")) {
  throw new Error(`Invalid deployedAddress: ${deployedAddress}`);
}

console.log("\n=== [2/5] Promoting out/BotVM.sol/BotVM.v5.json -> out/BotVM.sol/BotVM.json ===");
copyFileSync(
  resolve(root, "out/BotVM.sol/BotVM.v5.json"),
  resolve(root, "out/BotVM.sol/BotVM.json"),
);

console.log(`\n=== [3/5] Seeding all 11 dust tokens on new BotVM v5 (${deployedAddress}) ===`);
await runStep(
  NODE,
  [
    "--import",
    "tsx",
    resolve(root, "scripts/seed-botvm-dust.mts"),
    "--botvm",
    deployedAddress,
    "--seed-from-eth",
    "--send",
    "--key-stdin",
  ],
  resolve(root, "listener"),
  keyTrimmed + "\n",
);

if (writeCoordinates) {
  console.log("\n=== [4/5] Updating PRODUCTION_BOTVM_* coordinates in production-startup-package.{mjs,d.mts} ===");
  updateProductionCoordinates(
    resolve(root, "listener/src/searcher/production-startup-package.mjs"),
    resolve(root, "listener/src/searcher/production-startup-package.d.mts"),
    deployResult,
  );
  console.log("\n=== [5/5] Verifying production-startup-package.test.mjs ===");
  await runStep(
    NODE,
    ["--test", resolve(root, "scripts/production-startup-package.test.mjs")],
    root,
  );
}

console.log("\n=== BOTVM V5 UPGRADE COMPLETE ===");
console.log(
  JSON.stringify(
    {
      botvmV5Address: deployedAddress,
      deployTxHash: deployResult.txHash,
      deployBlock: deployResult.blockNumber,
      runtimeBytes: deployResult.runtimeBytes,
      runtimeKeccak256: deployResult.runtimeKeccak256,
      botvmJsonPromoted: true,
      coordinatesUpdated: writeCoordinates,
    },
    null,
    2,
  ),
);
