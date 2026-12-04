import { fastGetAddress } from "./address-fast.js";
import { hashCanonical } from "./canonical-value.js";
import type { CanonicalSource } from "./adapter-request-program.js";
import type { SqlLiveEdgeCoordinates } from "./selector-native-sql-live-binding.js";
import { type SelectorNativeExecutionDefinition } from "./selector-native-definition.js";
import { selectExecutionPrograms } from "./selector-program-role.js";
import { assertSource } from "./selector-execution-evidence.js";

type Data = Record<string, any>;

export interface SelectorSourceIdentity {
  readonly identityKey: string;
  readonly direction?: string;
  readonly source: CanonicalSource;
  readonly binding: Readonly<Data>;
  readonly descriptor: Readonly<Data>;
}

const issued = new WeakMap<object, { definitionHash: string; edgeHash: string }>();
const directIssued = new WeakSet<SelectorSourceIdentity>();
const definitionHashCache = new WeakMap<SelectorNativeExecutionDefinition, string>();

/** Returns the canonical hash of a selector execution definition, cached when frozen. */
export function definitionHashOf(definition: SelectorNativeExecutionDefinition): string {
  const hit = definitionHashCache.get(definition);
  if (hit !== undefined) return hit;
  const digest = hashCanonical(definition as any);
  if (Object.isFrozen(definition)) definitionHashCache.set(definition, digest);
  return digest;
}

function normalizedHookData(hookData: string | null | undefined): string | null {
  if (hookData == null) return null;
  if (typeof hookData !== "string" || hookData.length > 8194 || !/^0x(?:[0-9a-f]{2})*$/i.test(hookData)) {
    throw Error("invalid SQL edge hookData");
  }
  return hookData.toLowerCase();
}

const edgeHashCache = new WeakMap<object, string>();

/** Returns the canonical hash identifying a physical edge and its scope coordinates. */
export function edgeHash(edge: SqlLiveEdgeCoordinates): string {
  const frozen = Object.isFrozen(edge);
  if (frozen) {
    const cached = edgeHashCache.get(edge);
    if (cached !== undefined) return cached;
  }
  const digest = hashCanonical([
    edge.chainId,
    edge.selector,
    fastGetAddress(edge.poolAddress),
    edge.poolId ?? null,
    edge.poolNamespace ?? null,
    fastGetAddress(edge.tokenIn),
    fastGetAddress(edge.tokenOut),
    edge.tokenInId ?? null,
    edge.tokenOutId ?? null,
    normalizedHookData(edge.hookData),
  ]);
  if (frozen) edgeHashCache.set(edge, digest);
  return digest;
}

function freeze<T>(x: T): T {
  if (x && typeof x === "object") {
    Object.values(x).forEach(freeze);
    Object.freeze(x);
  }
  return x;
}

/** Seals an issued selector source identity against its definition and edge hashes. */
export function recordIssuedSelectorSourceIdentity(
  match: SelectorSourceIdentity,
  definitionHash: string,
  edgeHashValue: string,
  direct = false,
): void {
  issued.set(match, { definitionHash, edgeHash: edgeHashValue });
  if (direct) directIssued.add(match);
}

/** Returns whether the source identity was issued for direct no-RPC execution. */
export function isDirectSelectorSourceIdentity(match: SelectorSourceIdentity): boolean {
  return directIssued.has(match);
}

/** Reissues an already-sealed source identity at a canonical block pin. */
export function reissueSelectorSourceIdentityAtSource(
  identity: SelectorSourceIdentity,
  source: CanonicalSource,
): SelectorSourceIdentity {
  const proof = issued.get(identity);
  if (!proof) throw Error("cannot reissue unissued selector source identity");
  const next: SelectorSourceIdentity = freeze({
    ...identity,
    source: { number: source.number, hash: source.hash, generation: source.generation },
  });
  issued.set(next, proof);
  if (directIssued.has(identity)) directIssued.add(next);
  return next;
}

/** Asserts that a source identity was issued for the given definition, edge, source, and program. */
export function assertSelectorSourceIdentity(
  match: SelectorSourceIdentity,
  input: {
    readonly definition: SelectorNativeExecutionDefinition;
    readonly edge: SqlLiveEdgeCoordinates;
    readonly source: CanonicalSource;
    readonly programKey?: string;
  },
): void {
  const proof = issued.get(match);
  const execEntries = selectExecutionPrograms(input.definition);
  const matchedExec =
    input.programKey === undefined ? execEntries : execEntries.filter((e) => e.programKey === input.programKey);
  if (
    !proof ||
    proof.definitionHash !== definitionHashOf(input.definition) ||
    proof.edgeHash !== edgeHash(input.edge) ||
    matchedExec.length === 0 ||
    (match.identityKey.startsWith("direct:parameters:") &&
      input.programKey !== undefined &&
      match.identityKey !== `direct:${input.programKey}`)
  ) {
    throw Error("source identity is unissued, foreign or does not match declared execution program");
  }
  assertSource(match.source, input.source);
}
