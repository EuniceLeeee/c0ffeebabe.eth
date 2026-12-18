#!/usr/bin/env node
/**
 * BotVM v4 Deployment & Fork-Verification Tool (`scripts/deploy-botvm-v4.mjs`)
 *
 * Safety defaults (per CLAUDE.md §4 Rules 1 & 5):
 *   - `--broadcast` is OFF by default (`--dry-run` mode).
 *   - In dry-run mode, spawns an isolated local loopback Anvil fork (`127.0.0.1`),
 *     deploys `out/BotVM.sol/BotVM.v4.json` creation bytecode via a real `CREATE` tx,
 *     verifies EIP-170 compliance (<= 24,576 B), byte-for-byte parity with
 *     `loadBotVmV3RuntimeCode(deployer)`, `owner() == deployer`, hop diagnostic slot
 *     support, `BOTVMV3\x12` capability marker, and executes a real mainnet-WETH
 *     `0x12` fast WETH sweep tx.
 *   - Live broadcast requires explicit `--broadcast --private-key-env <VAR>` (plus
 *     `/opt/MEV/.deploy-live` marker or `--confirm-live-mainnet`). Never prints RPC URLs
 *     or private key material.
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { parseEnv } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(resolve(root, "listener/package.json"));
const { ethers } = require("ethers");

const WETH_MAINNET = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const HOP_DIAGNOSTIC_SLOT_HEX = ethers.id("BotVM.runtime.hop.diagnostic.key.v1").slice(2);
const NATIVE_SWEEP_MAGIC_HEX = "424f54564d563210";
const V3_FAST_OPCODES_MAGIC_HEX = "424f54564d563312";
const V4_DYN_OPCODES_MAGIC_HEX = "424f54564d563415";

function parseArgs(argv) {
  const opts = {
    broadcast: false,
    dryRun: true,
    rpcFile: "/home/eunice/ds-rpc.json",
    rpcEnv: "MAINNET_RPC_URL",
    privateKeyEnv: "DEPLOYER_PRIVATE_KEY",
    stdinKey: false,
    forkBlock: undefined,
    confirmLiveMainnet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--broadcast") {
      opts.broadcast = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.broadcast = false;
      opts.dryRun = true;
    } else if (a === "--rpc-file" && argv[i + 1]) {
      opts.rpcFile = argv[++i];
    } else if (a === "--rpc-env" && argv[i + 1]) {
      opts.rpcEnv = argv[++i];
    } else if (a === "--private-key-env" && argv[i + 1]) {
      opts.privateKeyEnv = argv[++i];
    } else if (a === "--stdin-key") {
      opts.stdinKey = true;
    } else if (a === "--fork-block" && argv[i + 1]) {
      opts.forkBlock = Number(argv[++i]);
    } else if (a === "--confirm-live-mainnet") {
      opts.confirmLiveMainnet = true;
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "Usage: node scripts/deploy-botvm-v2.mjs [--dry-run] [--fork-block <N>] [--rpc-file <path>]\n" +
          "       node scripts/deploy-botvm-v2.mjs --broadcast --private-key-env <ENV_VAR> [--confirm-live-mainnet]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

function resolveRpcUrl(opts) {
  if (process.env[opts.rpcEnv]) {
    return process.env[opts.rpcEnv].trim();
  }
  if (existsSync(opts.rpcFile)) {
    const parsed = JSON.parse(readFileSync(opts.rpcFile, "utf8"));
    const candidates = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.endpoints)
        ? parsed.endpoints
        : Array.isArray(parsed?.urls)
          ? parsed.urls
          : typeof parsed === "object" && parsed !== null
            ? Object.values(parsed)
            : [];
    for (const item of candidates) {
      const url = typeof item === "string" ? item : item?.url ?? item?.http ?? item?.rpcUrl;
      if (typeof url === "string" && /^https?:\/\//.test(url)) {
        return url;
      }
    }
  }
  return null;
}

function loadArtifact() {
  const artifactPath = resolve(root, "out/BotVM.sol/BotVM.v4.json");
  const parsed = JSON.parse(readFileSync(artifactPath, "utf8"));
  const creationHex = parsed?.bytecode?.object;
  const deployedTemplateHex = parsed?.deployedBytecode?.object;
  const immutableRefs = parsed?.deployedBytecode?.immutableReferences ?? {};
  if (!creationHex || creationHex === "0x" || !deployedTemplateHex || deployedTemplateHex === "0x") {
    throw new Error("Invalid BotVM.v4.json artifact; run `node scripts/assemble-botvm-v3.mjs` first");
  }
  const runtimeBytes = (deployedTemplateHex.length - 2) / 2;
  if (runtimeBytes > 24_576) {
    throw new Error(`EIP-170 limit exceeded: runtimeBytes=${runtimeBytes} > 24576`);
  }
  return { artifactPath, parsed, creationHex, deployedTemplateHex, immutableRefs, runtimeBytes };
}

function patchExpectedRuntime(ownerAddress, deployedTemplateHex, immutableRefs) {
  let runtime = deployedTemplateHex;
  for (const refList of Object.values(immutableRefs)) {
    for (const ref of refList) {
      const encoded = ethers.zeroPadValue(ownerAddress, ref.length).slice(2);
      const start = 2 + ref.start * 2;
      const end = start + ref.length * 2;
      runtime = runtime.slice(0, start) + encoded + runtime.slice(end);
    }
  }
  return runtime.toLowerCase();
}

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitForAnvil(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for local Anvil instance");
}

async function runDryRunVerification(opts, artifact) {
  const port = await getFreePort();
  const anvilUrl = `http://127.0.0.1:${port}`;
  const upstreamUrl = resolveRpcUrl(opts);
  const anvilArgs = ["--host", "127.0.0.1", "--port", String(port), "--hardfork", "cancun", "--silent"];
  if (upstreamUrl) {
    anvilArgs.push("--fork-url", upstreamUrl);
    if (Number.isInteger(opts.forkBlock) && opts.forkBlock > 0) {
      anvilArgs.push("--fork-block-number", String(opts.forkBlock));
    }
  }
  const child = spawn("/usr/local/bin/anvil", anvilArgs, { stdio: "ignore" });
  try {
    await waitForAnvil(anvilUrl);
    const provider = new ethers.JsonRpcProvider(anvilUrl, undefined, { cacheTimeout: -1 });
    // Ephemeral deterministic dry-run test key (never used on mainnet)
    const deployerKey = ethers.id("botvm-v2-local-anvil-dry-run-deployer");
    const wallet = new ethers.Wallet(deployerKey, provider);
    const coinbaseAddr = "0x00000000000000000000000000000000c014ba5e";

    await provider.send("anvil_setBalance", [wallet.address, ethers.toBeHex(ethers.parseEther("10"))]);
    await provider.send("anvil_setCoinbase", [coinbaseAddr]);

    // If running offline without fork, install minimal canonical WETH9 mock at WETH_MAINNET
    const existingWeth = await provider.getCode(WETH_MAINNET);
    if (!existingWeth || existingWeth === "0x") {
      throw new Error("WETH9 code absent; supply --rpc-file or MAINNET_RPC_URL for mainnet-fork dry-run");
    }

    // 1. Deploy BotVM v2 via real CREATE transaction
    const deployTx = await wallet.sendTransaction({ data: artifact.creationHex });
    const deployReceipt = await deployTx.wait();
    if (!deployReceipt || deployReceipt.status !== 1 || !deployReceipt.contractAddress) {
      throw new Error("BotVM v2 CREATE deployment failed on Anvil fork");
    }
    const deployedAddress = deployReceipt.contractAddress;
    const onChainCode = (await provider.getCode(deployedAddress)).toLowerCase();
    const expectedCode = patchExpectedRuntime(
      wallet.address,
      artifact.deployedTemplateHex,
      artifact.immutableRefs,
    );
    if (onChainCode !== expectedCode) {
      throw new Error("Deployed BotVM v2 runtime code differs from loadBotVmRuntimeCode(owner)");
    }

    const botvm = new ethers.Contract(deployedAddress, artifact.parsed.abi, wallet);
    const onChainOwner = await botvm.owner();
    if (onChainOwner.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new Error(`owner() mismatch: got ${onChainOwner}, expected ${wallet.address}`);
    }
    if (!onChainCode.includes(NATIVE_SWEEP_MAGIC_HEX)) {
      throw new Error("Deployed BotVM v4 missing native 0x10 sweep capability marker");
    }
    if (!onChainCode.includes(V3_FAST_OPCODES_MAGIC_HEX)) {
      throw new Error("Deployed BotVM v4 missing 0x11/0x12 fast opcode capability marker");
    }
    if (!onChainCode.includes(HOP_DIAGNOSTIC_SLOT_HEX)) {
      throw new Error("Deployed BotVM v4 missing hop diagnostic slot support");
    }

    // 2. Smoke-test native 0x10 coinbase sweep with pre-existing BotVM WETH inventory
    const weth = new ethers.Contract(
      WETH_MAINNET,
      [
        "function deposit() payable",
        "function transfer(address,uint256) returns (bool)",
        "function balanceOf(address) view returns (uint256)",
      ],
      wallet,
    );
    const preInventory = ethers.parseEther("0.05");
    const grossProfit = ethers.parseEther("0.01");
    const bribeWei = (grossProfit * 9900n) / 10000n;
    const expectedOwnerPayout = grossProfit - bribeWei;

    await (await weth.deposit({ value: preInventory + grossProfit })).wait();
    // Seed pre-existing 0.05 WETH inventory on BotVM + 0.01 WETH on helper vault that transfers on call
    await (await weth.transfer(deployedAddress, preInventory)).wait();
    // Pre-fund BotVM with 0.01 native ETH so inner script `0x01 CALL(WETH, value=0.01 ETH, deposit())` simulates arb profit
    await provider.send("anvil_setBalance", [deployedAddress, ethers.toBeHex(grossProfit)]);

    // Inner script: opcode 0x01 CALL with value `grossProfit` to WETH.deposit() (0xd0e30db0)
    const depositSel = ethers.getBytes("0xd0e30db0");
    const val12 = ethers.getBytes(ethers.toBeHex(grossProfit, 12));
    const innerScript = ethers.concat([
      Uint8Array.of(0x01),
      ethers.getBytes(WETH_MAINNET),
      val12,
      Uint8Array.of(0, 0, 4),
      depositSel,
    ]);
    const sweepScript = ethers.concat([
      Uint8Array.of(0x12),
      ethers.getBytes(ethers.toBeHex(bribeWei, 12)),
      ethers.getBytes(ethers.toBeHex(preInventory + grossProfit, 12)),
      ethers.getBytes(ethers.toBeHex(grossProfit, 12)),
      innerScript,
    ]);

    const coinbaseBefore = await provider.getBalance(coinbaseAddr);
    const ownerBefore = await provider.getBalance(wallet.address);
    const sweepTx = await wallet.sendTransaction({
      to: deployedAddress,
      data: ethers.id("executeRaw()").slice(0, 10) + ethers.hexlify(sweepScript).slice(2),
      maxPriorityFeePerGas: 0n,
    });
    const sweepReceipt = await sweepTx.wait();
    const gasPaid = sweepReceipt.gasUsed * sweepReceipt.gasPrice;
    const coinbaseAfter = await provider.getBalance(coinbaseAddr);
    const ownerAfter = await provider.getBalance(wallet.address);
    const botvmWethAfter = await weth.balanceOf(deployedAddress);

    if (botvmWethAfter !== preInventory) {
      throw new Error(`Pre-existing WETH inventory not conserved: ${botvmWethAfter} !== ${preInventory}`);
    }
    if (coinbaseAfter - coinbaseBefore < bribeWei) {
      throw new Error(`Coinbase did not receive bribeWei: delta=${coinbaseAfter - coinbaseBefore}`);
    }
    if (ownerAfter - (ownerBefore - gasPaid) !== expectedOwnerPayout) {
      throw new Error(
        `Owner ETH payout mismatch: got ${ownerAfter - (ownerBefore - gasPaid)}, expected ${expectedOwnerPayout}`,
      );
    }

    return {
      mode: "dry-run-anvil-fork",
      broadcast: false,
      forkedMainnet: Boolean(upstreamUrl),
      forkBlock: opts.forkBlock ?? "latest",
      deployedAddress,
      owner: wallet.address,
      runtimeBytes: artifact.runtimeBytes,
      eip170LimitBytes: 24_576,
      eip170HeadroomBytes: 24_576 - artifact.runtimeBytes,
      runtimeKeccak256: ethers.keccak256(onChainCode),
      deployGasUsed: deployReceipt.gasUsed.toString(),
      nativeSweepSmokeGasUsed: sweepReceipt.gasUsed.toString(),
      inventoryConservedWei: botvmWethAfter.toString(),
      coinbaseTipWei: bribeWei.toString(),
      ownerPayoutWei: expectedOwnerPayout.toString(),
    };
  } finally {
    child.kill("SIGTERM");
  }
}

async function readPrivateKey(opts) {
  const normalize = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
      return "0x" + trimmed.replace(/^0x/i, "");
    }
    return null;
  };
  if (opts.stdinKey) {
    let buf = "";
    for await (const chunk of process.stdin) {
      buf += chunk;
      if (buf.length > 65_536) throw new Error("stdin credential input too large");
    }
    const trimmed = buf.trim();
    const direct = normalize(trimmed);
    if (direct) return direct;
    if (trimmed.startsWith("{")) {
      const obj = JSON.parse(trimmed);
      const fromJson = normalize(obj.OWNER_PRIVATE_KEY ?? obj.PRIVATE_KEY ?? obj.DEPLOYER_PRIVATE_KEY);
      if (fromJson) return fromJson;
    }
    const envParsed = parseEnv(buf);
    const fromEnv = normalize(
      envParsed.OWNER_PRIVATE_KEY ?? envParsed.PRIVATE_KEY ?? envParsed.DEPLOYER_PRIVATE_KEY,
    );
    if (fromEnv) return fromEnv;
    throw new Error("Unable to parse OWNER_PRIVATE_KEY / PRIVATE_KEY from stdin");
  }
  const fromEnv = normalize(
    process.env[opts.privateKeyEnv] ?? process.env.OWNER_PRIVATE_KEY ?? process.env.PRIVATE_KEY,
  );
  if (!fromEnv) {
    throw new Error(
      `Live broadcast requires a valid 32-byte hex private key in ${opts.privateKeyEnv} (or --stdin-key)`,
    );
  }
  return fromEnv;
}

async function runLiveBroadcast(opts, artifact) {
  if (!existsSync("/opt/MEV/.deploy-live") && !opts.confirmLiveMainnet) {
    throw new Error(
      "Live broadcast blocked: neither /opt/MEV/.deploy-live marker nor --confirm-live-mainnet was supplied",
    );
  }
  const pk = await readPrivateKey(opts);
  const rpcUrl = resolveRpcUrl(opts);
  if (!rpcUrl) {
    throw new Error(`Unable to resolve RPC endpoint from ${opts.rpcEnv} or ${opts.rpcFile}`);
  }
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();
  if (network.chainId !== 1n) {
    throw new Error(`Expected Ethereum mainnet (chainId=1), got chainId=${network.chainId}`);
  }
  const wallet = new ethers.Wallet(pk, provider);
  const [balance, latestBlock, estGas] = await Promise.all([
    provider.getBalance(wallet.address),
    provider.getBlock("latest"),
    provider.estimateGas({ from: wallet.address, data: artifact.creationHex }),
  ]);
  const baseFee = latestBlock?.baseFeePerGas ?? 1_000_000_000n;
  const maxPriorityFeePerGas = 10_000_000n; // 0.01 gwei tip (avoids ethers default 1.5 gwei overcharge)
  const maxFeePerGas = (baseFee * 150n) / 100n + maxPriorityFeePerGas;
  const gasLimit = (estGas * 110n) / 100n;
  const requiredWei = gasLimit * maxFeePerGas;
  if (balance < requiredWei) {
    throw new Error(
      `Insufficient deployer balance on ${wallet.address}: have ${balance} wei, need >= ${requiredWei} wei (baseFee=${baseFee} wei)`,
    );
  }

  const tx = await wallet.sendTransaction({
    data: artifact.creationHex,
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  const receipt = await tx.wait(1);
  if (!receipt || receipt.status !== 1 || !receipt.contractAddress) {
    throw new Error(`Mainnet deployment failed: txHash=${tx.hash}`);
  }
  const onChainCode = (await provider.getCode(receipt.contractAddress)).toLowerCase();
  const expectedCode = patchExpectedRuntime(
    wallet.address,
    artifact.deployedTemplateHex,
    artifact.immutableRefs,
  );
  if (onChainCode !== expectedCode) {
    throw new Error("Mainnet deployed runtime code hash mismatch against local artifact");
  }
  return {
    mode: "live-mainnet-broadcast",
    broadcast: true,
    chainId: Number(network.chainId),
    txHash: tx.hash,
    blockNumber: receipt.blockNumber,
    deployedAddress: receipt.contractAddress,
    owner: wallet.address,
    runtimeBytes: artifact.runtimeBytes,
    runtimeKeccak256: ethers.keccak256(onChainCode),
    deployGasUsed: receipt.gasUsed.toString(),
  };
}

const opts = parseArgs(process.argv.slice(2));
const artifact = loadArtifact();
const result = opts.broadcast
  ? await runLiveBroadcast(opts, artifact)
  : await runDryRunVerification(opts, artifact);
process.stdout.write(JSON.stringify(result, null, 2) + "\n");
