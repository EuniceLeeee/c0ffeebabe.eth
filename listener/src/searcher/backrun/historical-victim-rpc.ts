import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { toHexQuantity } from "./types.js";
import {
  buildVictimSimCall,
  checkHistoricalPrefix,
  computeVictimEffectiveGasPrice,
  type BackrunRpcTransport,
  type HistoricalPredecessor,
  type JsonRpcRequest,
} from "./victim-evaluator.js";
import type { loadHistoricalVictim } from "../runtime/backrun-victim-runtime.js";

type Victim = Awaited<ReturnType<typeof loadHistoricalVictim>>;

/**
 * One historical dry-run only. The shared simulator requires every call it
 * supplies to succeed. Execute mined predecessors in the same simulated block,
 * verify their actual receipts, then return only the requested calls, unchanged.
 * No production transport, status rewriting or historical sender overrides.
 */
export async function startHistoricalVictimRpc(rpc: BackrunRpcTransport, victim: Victim, triggerOnly: boolean) {
  const prefix: readonly HistoricalPredecessor[] = triggerOnly ? [] : victim.blockPrefixTxs;
  const header = victim.targetBlockOverrides;
  const baseFee = header.baseFeePerGas;
  assert(baseFee !== undefined && header.timestamp && header.gasLimit && header.prevRandao && header.feeRecipient,
    "historical replay requires mined target header");
  const minedCalls = prefix.map(tx => buildVictimSimCall(tx, {
    gasPriceHex: toHexQuantity(computeVictimEffectiveGasPrice(tx, baseFee)),
  }));
  const path = "/" + randomUUID();
  let failure: ReturnType<typeof checkHistoricalPrefix> | "victim_reverted" =
    !triggerOnly && !victim.prefixComplete ? "prefix_incomplete" : null;
  const server = createServer(async (req, res) => {
    if (req.url !== path || req.method !== "POST") return void res.writeHead(404).end();
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString()) as JsonRpcRequest;
      assert(request.method === "eth_simulateV1" || request.method === "eth_call");
      const pin = request.params[1] as { blockHash: string; requireCanonical: boolean };
      assert(pin?.requireCanonical && pin.blockHash.toLowerCase() === victim.parentHead.hash);
      const simulate = request.method === "eth_simulateV1";
      const blocks = (request.params[0] as { blockStateCalls?: Array<{
        calls: Record<string, unknown>[]; blockOverrides: Record<string, string>;
      }> }).blockStateCalls;
      const block = blocks?.[0];
      if (simulate) {
        assert(!failure && blocks?.length === 1 && block);
        const first = block.calls[0];
        assert(first?.from === victim.tx.from && first.to === victim.tx.to && first.data === victim.tx.data);
        assert(BigInt(block.blockOverrides.number!) === BigInt(victim.minedBlock));
        assert(BigInt(block.blockOverrides.time!) === BigInt(header.timestamp!));
        assert(BigInt(block.blockOverrides.baseFeePerGas!) === baseFee);
        assert(BigInt(block.blockOverrides.gasLimit!) === header.gasLimit);
        block.blockOverrides.prevRandao = header.prevRandao!;
        block.blockOverrides.feeRecipient = header.feeRecipient!;
        block.calls = [...minedCalls, ...block.calls];
      }
      const response = await rpc.postSingle(request, controller.signal);
      if (simulate && block) {
        const results = response.result as { calls: { status: string }[] }[];
        const result = results?.[0];
        if (response.error || !Array.isArray(results) || results.length !== 1 ||
            !Array.isArray(result?.calls) || result.calls.length !== block.calls.length) {
          throw new Error("invalid simulation response");
        }
        failure ??= checkHistoricalPrefix(result.calls, prefix);
        const status = result.calls[prefix.length]?.status;
        if (status !== "0x1") failure ??= status === "0x0" ? "victim_reverted" : "rpc_error";
        if (failure) throw new Error(failure);
        result.calls = result.calls.slice(prefix.length);
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
    } catch {
      if (!controller.signal.aborted) failure ??= "rpc_error";
      res.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    simulatorUrl: `http://127.0.0.1:${address.port}${path}`,
    victimHash: victim.tx.hash,
    prefix,
    failure: () => failure,
    close() { server.close(); server.closeAllConnections(); },
  };
}
