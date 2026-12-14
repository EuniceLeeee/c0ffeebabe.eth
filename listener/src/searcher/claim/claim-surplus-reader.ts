import { getAddress } from "ethers";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { EthSimulateV1PrefixCall } from "../simulator/eth-simulate-v1.js";
import { postEthSimulateV1 } from "../venues/declarative-claim-proof.js";
import type {
  AdapterRequest,
  AdapterRequestResult,
  CanonicalSource,
} from "../venues/adapter-request-program.js";
import type { ClaimInstance, ClaimRegistry } from "./claim-registry.js";

const DEFAULT_MAX_BATCH_CALLS = 250;
const CLAIM_READ_SENDER = "0x0000000000000000000000000000000000000001";
const CLAIM_READ_GAS = "0x493e0";
/** Unextractable dust threshold (verified on Mainnet block 26605534 eETH: 1 wei rounds to 0 shares). */
export const CLAIM_MIN_EXTRACTABLE_SURPLUS_WEI = 2n;

export interface ClaimQuote {
  readonly instance: ClaimInstance;
  readonly amount: bigint;
  readonly source: CanonicalSource;
}

export interface ClaimSurplusSnapshot {
  readonly source: CanonicalSource;
  readonly quotes: readonly ClaimQuote[];
  readonly claimByToken: ReadonlyMap<string, readonly ClaimQuote[]>;
  readonly quotesByActionGroup: ReadonlyMap<string, readonly ClaimQuote[]>;
  readonly skippedDeficitGroups: readonly string[];
  readonly instancesRead: number;
  readonly batchedCallsCount: number;
}

export type ClaimSurplusBatchTransport = (input: {
  readonly calls: readonly { readonly id: string; readonly to: string; readonly data: string }[];
  readonly source: CanonicalSource;
  readonly prefixCalls: readonly EthSimulateV1PrefixCall[];
  readonly blockOverrides?: {
    readonly number?: string;
    readonly time?: string;
    readonly baseFeePerGas?: string;
  };
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}) => Promise<readonly AdapterRequestResult[]>;

export interface ReadClaimSurplusOptions {
  readonly source: CanonicalSource;
  readonly registry?: ClaimRegistry;
  readonly prefixCalls?: readonly EthSimulateV1PrefixCall[];
  readonly transport?: ClaimSurplusBatchTransport;
  readonly rpcUrl?: string;
  readonly blockOverrides?: {
    readonly number?: string;
    readonly time?: string;
    readonly baseFeePerGas?: string;
  };
  readonly maxBatchCalls?: number;
  readonly minExtractableSurplusWei?: bigint;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export function createEthSimulateV1ClaimSurplusTransport(
  rpcUrl: string,
  maxBatchCalls = DEFAULT_MAX_BATCH_CALLS,
): ClaimSurplusBatchTransport {
  return async ({ calls, source, prefixCalls, blockOverrides, signal, timeoutMs }) => {
    const normalizedPrefix = prefixCalls.map((c) => ({
      from: c.from,
      to: c.to,
      data: c.data,
      value: c.value ?? "0x0",
      gas: c.gas ?? "0x1000000",
      ...(c.maxFeePerGas !== undefined
        ? {
            maxFeePerGas: c.maxFeePerGas,
            ...(c.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: c.maxPriorityFeePerGas } : {}),
          }
        : { gasPrice: c.gasPrice ?? "0x0" }),
      ...(c.type !== undefined ? { type: c.type } : {}),
      ...(c.accessList !== undefined ? { accessList: c.accessList } : {}),
      ...(c.authorizationList !== undefined ? { authorizationList: c.authorizationList } : {}),
      ...(c.blobVersionedHashes && c.blobVersionedHashes.length > 0
        ? { blobVersionedHashes: c.blobVersionedHashes }
        : {}),
    }));

    const provenance = Object.freeze({
      kind: "revm-strict",
      fingerprint: `claim-surplus:${source.hash.toLowerCase()}`,
    });
    const out: AdapterRequestResult[] = [];
    for (let start = 0; start < calls.length; start += maxBatchCalls) {
      const slice = calls.slice(start, start + maxBatchCalls);
      const simCallsInput = [
        ...normalizedPrefix,
        ...slice.map((c) => ({
          from: CLAIM_READ_SENDER,
          to: c.to,
          data: c.data,
          value: "0x0",
          gas: CLAIM_READ_GAS,
          gasPrice: "0x0",
        })),
      ];
      const simCalls = await postEthSimulateV1({
        rpcUrl,
        blockStateCalls: [
          {
            ...(blockOverrides ? { blockOverrides } : {}),
            calls: simCallsInput,
          },
        ],
        sourceHash: source.hash,
        signal,
        timeoutMs: timeoutMs ?? 12_000,
      });

      if (simCalls.length !== simCallsInput.length) {
        throw new Error("claim surplus reader eth_simulateV1 result length mismatch");
      }
      for (let p = 0; p < normalizedPrefix.length; p++) {
        if (simCalls[p]?.status !== "0x1") {
          throw new Error(`claim surplus reader prefix call ${p} reverted`);
        }
      }
      const readResults = simCalls.slice(normalizedPrefix.length);
      for (let i = 0; i < slice.length; i++) {
        const call = slice[i]!;
        const r = readResults[i]!;
        if (r.status !== "0x1") {
          out.push(
            Object.freeze({
              id: call.id,
              ok: false as const,
              source,
              failure: "rpc" as const,
            }),
          );
        } else {
          out.push(
            Object.freeze({
              id: call.id,
              ok: true as const,
              completion: "returned" as const,
              source,
              provenance,
              data: typeof r.returnData === "string" ? r.returnData.toLowerCase() : "0x",
            }),
          );
        }
      }
    }
    return out;
  };
}

/**
 * Shared per-block / post-victim batched surplus reader:
 * builds all declared pricing `eth-call` requests for `instances`, deduplicates
 * identical `(to, data)` reads (so e.g. `getReserves()` executes once per pair across
 * both sides), and executes them in a single `eth_simulateV1` batch after `prefixCalls`.
 */
export async function readClaimSurplus(
  instances: readonly ClaimInstance[],
  options: ReadClaimSurplusOptions,
): Promise<ClaimSurplusSnapshot> {
  if (instances.length === 0) {
    return Object.freeze({
      source: options.source,
      quotes: Object.freeze([]),
      claimByToken: new Map(),
      quotesByActionGroup: new Map(),
      skippedDeficitGroups: Object.freeze([]),
      instancesRead: 0,
      batchedCallsCount: 0,
    });
  }

  // Expand dirty instances to include all siblings in each touched `actionGroupKey` so
  // multi-side groups (e.g. V2 pair token0/token1) check deficit on BOTH sides atomically.
  const expandedByKey = new Map<string, ClaimInstance>();
  for (const inst of instances) {
    expandedByKey.set(inst.instanceId, inst);
    if (options.registry) {
      for (const sib of options.registry.getInstancesForActionGroup(inst.actionGroupKey)) {
        expandedByKey.set(sib.instanceId, sib);
      }
    }
  }
  const expandedInstances = [...expandedByKey.values()];

  const transport =
    options.transport ??
    (options.rpcUrl
      ? createEthSimulateV1ClaimSurplusTransport(options.rpcUrl, options.maxBatchCalls)
      : undefined);
  if (!transport) {
    throw new Error("readClaimSurplus requires transport or rpcUrl");
  }

  const perInstanceRequests: {
    readonly instance: ClaimInstance;
    readonly requests: readonly AdapterRequest[];
    readonly dedupIndexes: readonly number[];
  }[] = [];

  const dedupCalls: { id: string; to: string; data: string }[] = [];
  const callIndexByKey = new Map<string, number>();

  for (const instance of expandedInstances) {
    const requests = instance.claim.pricing.buildRequests({
      target: instance.target,
      tokenOut: instance.tokenOut,
      sideKey: instance.sideKey,
      metadata: instance.metadata,
      source: options.source,
    });
    const dedupIndexes: number[] = [];
    for (const req of requests) {
      if (req.kind !== "eth-call") {
        throw new Error(`unsupported claim pricing request kind ${req.kind}`);
      }
      const key = `${req.to.toLowerCase()}:${req.data.toLowerCase()}`;
      let idx = callIndexByKey.get(key);
      if (idx === undefined) {
        idx = dedupCalls.length;
        callIndexByKey.set(key, idx);
        dedupCalls.push({
          id: `claim-read:${idx}`,
          to: getAddress(req.to).toLowerCase(),
          data: req.data.toLowerCase(),
        });
      }
      dedupIndexes.push(idx);
    }
    perInstanceRequests.push({ instance, requests, dedupIndexes });
  }

  const dedupResults = await transport({
    calls: dedupCalls,
    source: options.source,
    prefixCalls: options.prefixCalls ?? [],
    blockOverrides: options.blockOverrides,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });

  if (dedupResults.length !== dedupCalls.length) {
    throw new Error("claim surplus transport returned mismatched result count");
  }

  const minSurplus = options.minExtractableSurplusWei ?? CLAIM_MIN_EXTRACTABLE_SURPLUS_WEI;
  const deficitGroups = new Set<string>();
  const rawQuotes: ClaimQuote[] = [];

  for (const { instance, requests, dedupIndexes } of perInstanceRequests) {
    const mappedResults: AdapterRequestResult[] = [];
    let staleOrInvalid = false;
    for (let i = 0; i < requests.length; i++) {
      const raw = dedupResults[dedupIndexes[i]!]!;
      if (
        raw.source.number !== options.source.number ||
        raw.source.hash.toLowerCase() !== options.source.hash.toLowerCase() ||
        raw.source.generation !== options.source.generation
      ) {
        staleOrInvalid = true;
        break;
      }
      mappedResults.push(
        raw.ok
          ? Object.freeze({ ...raw, id: requests[i]!.id })
          : Object.freeze({ ...raw, id: requests[i]!.id }),
      );
    }
    if (staleOrInvalid) continue;
    try {
      const detail = instance.claim.pricing.decodeSurplusDetail({
        target: instance.target,
        tokenOut: instance.tokenOut,
        sideKey: instance.sideKey,
        metadata: instance.metadata,
        source: options.source,
        results: mappedResults,
      });
      if (detail.deficit) {
        deficitGroups.add(instance.actionGroupKey);
        continue;
      }
      // Ignore unextractable <= 1 wei dust (e.g. share-scaled rebase token rounding to 0 shares).
      if (detail.surplus >= minSurplus) {
        rawQuotes.push(
          Object.freeze({
            instance,
            amount: detail.surplus,
            source: options.source,
          }),
        );
      }
    } catch {
      // Partial token/pair RPC failures isolate cleanly without crashing sibling targets.
    }
  }

  // Drop every quote whose atomic actionGroupKey has any side in deficit (balance < reserve).
  const quotes: ClaimQuote[] = [];
  const byToken = new Map<string, ClaimQuote[]>();
  const byGroup = new Map<string, ClaimQuote[]>();
  for (const quote of rawQuotes) {
    if (deficitGroups.has(quote.instance.actionGroupKey)) continue;
    quotes.push(quote);
    const tokenLower = quote.instance.tokenOut.toLowerCase();
    const tList = byToken.get(tokenLower);
    if (tList) tList.push(quote);
    else byToken.set(tokenLower, [quote]);
    const gList = byGroup.get(quote.instance.actionGroupKey);
    if (gList) gList.push(quote);
    else byGroup.set(quote.instance.actionGroupKey, [quote]);
  }

  quotes.sort((a, b) => (a.amount === b.amount ? a.instance.instanceId.localeCompare(b.instance.instanceId) : a.amount > b.amount ? -1 : 1));
  const frozenByToken = new Map<string, readonly ClaimQuote[]>();
  for (const [token, list] of byToken) {
    list.sort((a, b) => (a.amount === b.amount ? a.instance.instanceId.localeCompare(b.instance.instanceId) : a.amount > b.amount ? -1 : 1));
    frozenByToken.set(token, Object.freeze(list));
  }
  const frozenByGroup = new Map<string, readonly ClaimQuote[]>();
  for (const [groupKey, list] of byGroup) {
    list.sort((a, b) => (a.amount === b.amount ? a.instance.instanceId.localeCompare(b.instance.instanceId) : a.amount > b.amount ? -1 : 1));
    frozenByGroup.set(groupKey, Object.freeze(list));
  }

  return Object.freeze({
    source: options.source,
    quotes: Object.freeze(quotes),
    claimByToken: frozenByToken,
    quotesByActionGroup: frozenByGroup,
    skippedDeficitGroups: Object.freeze([...deficitGroups].sort()),
    instancesRead: expandedInstances.length,
    batchedCallsCount: dedupCalls.length,
  });
}

export interface SubscribeClaimSurplusReaderOptions {
  readonly onPricingPublished: (listener: (snapshot: BlockScanStateSnapshot) => void) => () => void;
  readonly registry: ClaimRegistry;
  readonly readBlockTouchedObservations?: (
    snapshot: BlockScanStateSnapshot,
  ) => Promise<{
    readonly observations?: readonly import("../blockscan-touched-state.js").BlockTouchedObservation[];
    readonly logs?: readonly import("../backrun/victim-touch.js").ObservedLogLike[];
    readonly touchedAddresses?: readonly string[];
  }>;
  readonly readSurplusOptions?: Omit<ReadClaimSurplusOptions, "source" | "prefixCalls">;
  readonly onSnapshot: (result: ClaimSurplusSnapshot, blockSnapshot: BlockScanStateSnapshot) => Promise<void> | void;
  readonly onError?: (err: unknown, blockSnapshot: BlockScanStateSnapshot) => void;
}

/**
 * Subscribes to the BlockScan runtime's `onPricingPublished` hook, finds dirty
 * claim instances for the published block, verifies identities lazily once,
 * and reads batched surpluses.
 */
export function subscribeClaimSurplusReader(
  options: SubscribeClaimSurplusReaderOptions,
): { unsubscribe: () => void; settled: () => Promise<void> } {
  let active = true;
  let inFlight: Promise<void> | undefined;
  let latestSeq = 0;

  const unsubscribe = options.onPricingPublished((snapshot) => {
    if (!active) return;
    const seq = ++latestSeq;
    const run = (async () => {
      const source: CanonicalSource = Object.freeze({
        number: snapshot.sourceBlock,
        hash: snapshot.sourceBlockHash.toLowerCase(),
        generation: snapshot.generation,
      });
      const touched = options.readBlockTouchedObservations
        ? await options.readBlockTouchedObservations(snapshot)
        : undefined;
      if (!active || seq !== latestSeq) return;
      const dirty = touched
        ? await options.registry.resolveDirtyInstances({
            ...touched,
            source,
          })
        : options.registry.getVerifiedInstances();
      if (!active || seq !== latestSeq) return;
      const surplus = await readClaimSurplus(dirty, {
        ...options.readSurplusOptions,
        source,
      });
      if (!active || seq !== latestSeq) return;
      await options.onSnapshot(surplus, snapshot);
    })().catch((err) => {
      options.onError?.(err, snapshot);
    });
    inFlight = run;
  });

  return {
    unsubscribe() {
      active = false;
      unsubscribe();
    },
    async settled() {
      await inFlight;
    },
  };
}
