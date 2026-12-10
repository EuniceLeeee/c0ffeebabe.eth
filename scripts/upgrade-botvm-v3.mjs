#!/usr/bin/env node
/**
 * 1-Shot Mainnet BotVM v3 Upgrade + 11-Token Dust Seeder
 *
 * Reads OWNER_PRIVATE_KEY / PRIVATE_KEY once from stdin (never touches disk or argv):
 *   1. Deploys `out/BotVM.sol/BotVM.v3.json` via `scripts/deploy-botvm-v3.mjs --broadcast --stdin-key --confirm-live-mainnet`
 *   2. Automatically extracts `deployedAddress` and runs `scripts/seed-botvm-dust.mts --botvm <addr> --seed-from-eth --send --key-stdin`
 *      to fund 0.00002 ETH and seed ETH + WETH + USDC/USDT/WBTC/DAI/USDS/PYUSD/crvUSD/ENA/ARB in 1 command.
 */
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = "/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node";

function runStep(cmd, args, cwd, stdinData) {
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

console.log("=== [1/2] Deploying BotVM v3 to Ethereum Mainnet ===");
const deployOut = await runStep(
  NODE,
  [resolve(root, "scripts/deploy-botvm-v3.mjs"), "--broadcast", "--stdin-key", "--confirm-live-mainnet"],
  root,
  keyTrimmed + "\n",
);

const jsonStart = deployOut.indexOf("{");
const jsonEnd = deployOut.lastIndexOf("}");
if (jsonStart < 0 || jsonEnd <= jsonStart) {
  throw new Error("Could not parse JSON output from deploy-botvm-v3.mjs");
}
const deployResult = JSON.parse(deployOut.slice(jsonStart, jsonEnd + 1));
const deployedAddress = deployResult.deployedAddress;
if (!/^0x[0-9a-fA-F]{40}$/.test(deployedAddress ?? "")) {
  throw new Error(`Invalid deployedAddress: ${deployedAddress}`);
}

console.log(`\n=== [2/2] Seeding all 11 dust tokens on new BotVM v3 (${deployedAddress}) ===`);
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

console.log(`\n=== UPGRADE COMPLETE ===`);
console.log(JSON.stringify({
  botvmV3Address: deployedAddress,
  deployTxHash: deployResult.txHash,
  deployBlock: deployResult.blockNumber,
  runtimeBytes: deployResult.runtimeBytes,
  runtimeKeccak256: deployResult.runtimeKeccak256,
}, null, 2));
