/**
 * Uniswap V4 (0x48c89491) family-owned offline Touch resolver: wires the custom return-delta hook
 * verifier into the shared family resolver extension point (venues/family-touch-resolvers.ts).
 */
import type { FamilyTouchResolver } from "../../family-touch-resolvers.js";
import { resolveUniswapV4CustomHookTouchDependencies } from "./custom-hook-touch-verifier.js";

export const resolveFamilyTouchDependencies: FamilyTouchResolver = (input) =>
  resolveUniswapV4CustomHookTouchDependencies({
    edges: input.edges,
    traceCall: input.traceCall,
    ...(input.signal ? { signal: input.signal } : {}),
    concurrency: input.concurrency ?? 8,
  });
