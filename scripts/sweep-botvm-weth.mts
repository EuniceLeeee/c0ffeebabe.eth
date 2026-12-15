/**
 * Standalone Executor WETH -> Owner EOA ETH Sweep Utility (Manual / Threshold-Gated)
 *
 * When `gas-priority-fee` + `0x08` WETH profit guard is active, realized WETH profit
 * accumulates inside the BotVM Executor while the Owner EOA pays gas + priority fees.
 * This script unwraps excess WETH above `--keep-weth` (preserving warm slot dust or
 * self-funded WETH reserve) and forwards native ETH back to Owner EOA in 1 atomic tx.
 *
 * Usage:
 *   # Dry-run check & eth_simulateV1 verification (default, zero on-chain tx):
 *   node --import tsx scripts/sweep-botvm-weth.mts [--keep-weth 0.001] [--min-sweep-eth 0.05]
 *
 *   # Execute on mainnet only when excess WETH >= --min-sweep-eth (requires PRIVATE_KEY or --key-stdin):
 *   PRIVATE_KEY=0x... node --import tsx scripts/sweep-botvm-weth.mts --keep-weth 0.001 --min-sweep-eth 0.05 --send
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "../listener/node_modules/ethers/lib.esm/index.js";
import {
  concatBytes,
  encodeCall,
  encodeCallValue,
} from "../listener/src/encoder.js";
import { buildRawExecuteCalldata } from "../listener/src/shared/executor/botvm-executor.js";
import { ADDR } from "../listener/src/shared/constants/addresses.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
} from "../listener/src/searcher/production-startup-package.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};

if (flag("--help") || flag("-h")) {
  console.log(
    [
      "Usage: node --import tsx scripts/sweep-botvm-weth.mts [options]",
      "  --botvm <ADDR>          Executor address (default: production BotVM)",
      "  --owner <ADDR>          Owner EOA address (default: production owner)",
      "  --keep-weth <ETH>       WETH to keep in Executor (default: 0.0005; keeps storage warm or self-funded reserve)",
      "  --min-sweep-eth <ETH>   Minimum excess WETH required to trigger sweep (default: 0.0015)",
      "  --max-priority-gwei <G> Priority fee in gwei when broadcasting (default: 0.05)",
      "  --rpc-config <FILE>     JSON file with MAINNET_RPC_URL (default: /home/eunice/ds-rpc.json)",
      "  --env-file <FILE>       Optional .env file containing OWNER_PRIVATE_KEY / PRIVATE_KEY",
      "  --key-stdin             Read private key from stdin",
      "  --send                  Actually sign & broadcast (default is dry-run simulation only)",
    ].join("\n"),
  );
  process.exit(0);
}

const botvm = ethers.getAddress(opt("--botvm", PRODUCTION_BOTVM_ADDRESS));
const owner = ethers.getAddress(opt("--owner", PRODUCTION_BOTVM_OWNER));
const keepWethWei = ethers.parseEther(opt("--keep-weth", "0.0005"));
const minSweepWei = ethers.parseEther(opt("--min-sweep-eth", "0.0015"));
const maxPriorityGwei = opt("--max-priority-gwei", "0.05");
const doSend = flag("--send");
const explicitEnvFile = opt("--env-file", "");
const keyStdin = flag("--key-stdin");
const rpcPath = opt("--rpc-config", "/home/eunice/ds-rpc.json");

if (keepWethWei < 1n) {
  throw new Error("--keep-weth must be >= 1 wei so Executor WETH balance slot stays permanently warm");
}
if (minSweepWei <= 0n) {
  throw new Error("--min-sweep-eth must be > 0");
}

function loadRpcUrl(): string {
  const envUrl = process.env.SEARCHER_LIVE_RPC_URL ?? process.env.MAINNET_RPC_URL;
  if (envUrl && /^https?:\/\//.test(envUrl)) return envUrl;
  const parsed = JSON.parse(readFileSync(resolve(rpcPath), "utf8")) as Record<string, unknown>;
  const url = parsed.MAINNET_RPC_URL ?? parsed.rpcUrl ?? parsed.url;
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
    throw new Error(`Invalid RPC URL in ${rpcPath}`);
  }
  return url;
}

function loadPrivateKey(): string | null {
  const normalize = (v: string | undefined) => {
    if (!v) return null;
    const t = v.trim();
    if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(t)) return null;
    return t.startsWith("0x") || t.startsWith("0X") ? t : "0x" + t;
  };
  if (keyStdin) {
    const raw = readFileSync(0, "utf8").trim();
    const direct = normalize(raw);
    if (direct) return direct;
    try {
      const j = JSON.parse(raw) as { OWNER_PRIVATE_KEY?: string; PRIVATE_KEY?: string };
      const hit = normalize(j.OWNER_PRIVATE_KEY) ?? normalize(j.PRIVATE_KEY);
      if (hit) return hit;
    } catch {
      // fall through
    }
    try {
      const p = parseEnv(raw);
      return normalize(p.OWNER_PRIVATE_KEY) ?? normalize(p.PRIVATE_KEY);
    } catch {
      return null;
    }
  }
  const direct = normalize(process.env.OWNER_PRIVATE_KEY) ?? normalize(process.env.PRIVATE_KEY);
  if (direct) return direct;
  const candidates = explicitEnvFile
    ? [resolve(explicitEnvFile)]
    : [
        resolve(process.cwd(), ".env"),
        resolve(repoRoot, ".env"),
        resolve(repoRoot, "listener/.env"),
        resolve(homedir(), ".env"),
      ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseEnv(readFileSync(file, "utf8"));
      const hit = normalize(parsed.OWNER_PRIVATE_KEY) ?? normalize(parsed.PRIVATE_KEY);
      if (hit) return hit;
    } catch {
      // ignore
    }
  }
  return null;
}

const WETH_IFACE = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
  "function withdraw(uint256)",
]);

async function main(): Promise<void> {
  const rpcUrl = loadRpcUrl();
  const provider = new ethers.JsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
  const weth = new ethers.Contract(ADDR.WETH, WETH_IFACE, provider);

  const [execWethBal, ownerEthBal, block] = await Promise.all([
    weth.balanceOf(botvm) as Promise<bigint>,
    provider.getBalance(owner),
    provider.getBlock("latest"),
  ]);
  const excessWei = execWethBal > keepWethWei ? execWethBal - keepWethWei : 0n;

  console.log(
    JSON.stringify(
      {
        mode: doSend ? "send" : "dry-run",
        blockNumber: block?.number ?? null,
        executorWethEth: ethers.formatEther(execWethBal),
        ownerEthBalance: ethers.formatEther(ownerEthBal),
        keepWethEth: ethers.formatEther(keepWethWei),
        minSweepEth: ethers.formatEther(minSweepWei),
        sweepableEth: ethers.formatEther(excessWei),
        thresholdMet: excessWei >= minSweepWei,
      },
      null,
      2,
    ),
  );

  if (excessWei < minSweepWei) {
    console.log("Below --min-sweep-eth threshold; no sweep needed.");
    return;
  }

  // Atomic 1-tx BotVM executeRaw script: WETH.withdraw(excessWei) -> send native ETH to owner.
  const withdrawPayload = ethers.getBytes(WETH_IFACE.encodeFunctionData("withdraw", [excessWei]));
  const script = concatBytes(
    encodeCall(ADDR.WETH, withdrawPayload),
    encodeCallValue(owner, excessWei, new Uint8Array(0)),
  );
  const calldataHex = buildRawExecuteCalldata(script);

  const baseFee = block?.baseFeePerGas ?? ethers.parseUnits("1", "gwei");
  const priorityFee = ethers.parseUnits(maxPriorityGwei, "gwei");
  const maxFeePerGas = baseFee * 2n + priorityFee;

  const simResp = await provider.send("eth_simulateV1", [
    {
      blockStateCalls: [
        {
          calls: [
            {
              from: owner,
              to: botvm,
              data: calldataHex,
              gas: "0x30000",
              maxFeePerGas: ethers.toBeHex(maxFeePerGas),
              maxPriorityFeePerGas: ethers.toBeHex(priorityFee),
            },
          ],
        },
      ],
      validation: false,
    },
    "latest",
  ]);
  const simCall = simResp?.[0]?.calls?.[0];
  if (!simCall || simCall.status !== "0x1") {
    throw new Error(`Sweep eth_simulateV1 failed: ${JSON.stringify(simCall)}`);
  }
  const simGas = BigInt(simCall.gasUsed);
  console.log(
    JSON.stringify(
      {
        simVerified: true,
        simGasUsed: simGas.toString(),
        estGasCostEth: ethers.formatEther(simGas * (baseFee + priorityFee)),
        postExecutorWethEth: ethers.formatEther(execWethBal - excessWei),
      },
      null,
      2,
    ),
  );

  if (!doSend) {
    console.log("Dry-run verified. Re-run with --send to broadcast.");
    return;
  }

  const pk = loadPrivateKey();
  if (!pk) {
    throw new Error("Missing OWNER_PRIVATE_KEY / PRIVATE_KEY for --send");
  }
  const wallet = new ethers.Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== owner.toLowerCase()) {
    throw new Error("Loaded key does not match --owner address");
  }
  const tx = await wallet.sendTransaction({
    to: botvm,
    data: calldataHex,
    type: 2,
    gasLimit: (simGas * 13n + 9n) / 10n,
    maxFeePerGas,
    maxPriorityFeePerGas: priorityFee,
  });
  console.log(`Broadcast sweep tx: ${tx.hash}`);
  const receipt = await tx.wait(1);
  console.log(
    JSON.stringify(
      {
        txHash: tx.hash,
        blockNumber: receipt?.blockNumber ?? null,
        status: receipt?.status ?? null,
        gasUsed: receipt?.gasUsed?.toString() ?? null,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
