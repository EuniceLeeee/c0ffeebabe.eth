#!/usr/bin/env node
/**
 * 1-Shot Mainnet BotVM v4.1 Upgrade + 11-Token Dust Seeder + Production Coordinate Updater
 *
 * Reads OWNER_PRIVATE_KEY / PRIVATE_KEY once from stdin (never touches disk or argv):
 *   1. Re-assembles `out/BotVM.sol/BotVM.v4.json` and promotes it to `out/BotVM.sol/BotVM.json`.
 *   2. Deploys `BotVM.v4.json` via `scripts/deploy-botvm-v4.mjs --broadcast --stdin-key --confirm-live-mainnet`
 *      (or runs local mainnet-fork preflight when `--dry-run` is passed).
 *   3. Funds 0.00002 ETH and seeds ETH + WETH + USDC/USDT/WBTC/DAI/USDS/PYUSD/crvUSD/ENA/ARB
 *      (`>= 2 wei` warm storage dust) via `scripts/seed-botvm-dust.mts --botvm <addr> --seed-from-eth --send --key-stdin`.
 *   4. Atomically updates `PRODUCTION_BOTVM_ADDRESS`, `PRODUCTION_BOTVM_CODE_HASH`,
 *      `PRODUCTION_BOTVM_DEPLOY_TX_HASH`, `PRODUCTION_BOTVM_DEPLOY_BLOCK`, and `PRODUCTION_BOTVM_RUNTIME_BYTES`
 *      in `listener/src/searcher/production-startup-package.mjs` and `.d.mts` (unless `--no-write-coordinates`).
 */
import { spawn } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = "/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node";

const argv = process.argv.slice(2);
const isDryRun = argv.includes("--dry-run");
const writeCoordinates = !argv.includes("--no-write-coordinates") && !isDryRun;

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

console.log("=== [0/4] Assembling BotVM v4.1 & promoting out/BotVM.sol/BotVM.json ===");
await runStep(NODE, [resolve(root, "scripts/assemble-botvm-v4.mjs")], root);
copyFileSync(
  resolve(root, "out/BotVM.sol/BotVM.v4.json"),
  resolve(root, "out/BotVM.sol/BotVM.json"),
);

if (isDryRun) {
  console.log("\n=== [Dry-Run] Fork-verifying BotVM v4.1 deployment & 0x12 native sweep ===");
  await runStep(NODE, [resolve(root, "scripts/deploy-botvm-v4.mjs"), "--dry-run"], root);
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

console.log("\n=== [1/4] Deploying BotVM v4.1 to Ethereum Mainnet ===");
const deployOut = await runStep(
  NODE,
  [resolve(root, "scripts/deploy-botvm-v4.mjs"), "--broadcast", "--stdin-key", "--confirm-live-mainnet"],
  root,
  keyTrimmed + "\n",
);

const jsonStart = deployOut.indexOf("{");
const jsonEnd = deployOut.lastIndexOf("}");
if (jsonStart < 0 || jsonEnd <= jsonStart) {
  throw new Error("Could not parse JSON output from deploy-botvm-v4.mjs");
}
const deployResult = JSON.parse(deployOut.slice(jsonStart, jsonEnd + 1));
const deployedAddress = deployResult.deployedAddress;
if (!/^0x[0-9a-fA-F]{40}$/.test(deployedAddress ?? "")) {
  throw new Error(`Invalid deployedAddress: ${deployedAddress}`);
}

console.log(`\n=== [2/4] Seeding all 11 dust tokens on new BotVM v4.1 (${deployedAddress}) ===`);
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
  console.log("\n=== [3/4] Updating PRODUCTION_BOTVM_* coordinates in production-startup-package.{mjs,d.mts} ===");
  updateProductionCoordinates(
    resolve(root, "listener/src/searcher/production-startup-package.mjs"),
    resolve(root, "listener/src/searcher/production-startup-package.d.mts"),
    deployResult,
  );
  console.log("\n=== [4/4] Verifying production-startup-package.test.mjs ===");
  await runStep(
    NODE,
    ["--test", resolve(root, "scripts/production-startup-package.test.mjs")],
    root,
  );
}

console.log("\n=== BOTVM V4.1 UPGRADE COMPLETE ===");
console.log(
  JSON.stringify(
    {
      botvmV4Address: deployedAddress,
      deployTxHash: deployResult.txHash,
      deployBlock: deployResult.blockNumber,
      runtimeBytes: deployResult.runtimeBytes,
      runtimeKeccak256: deployResult.runtimeKeccak256,
      coordinatesUpdated: writeCoordinates,
    },
    null,
    2,
  ),
);
