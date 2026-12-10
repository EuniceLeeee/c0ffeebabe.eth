import { deriveEdgeTaxonomy, type ProtocolAction, type SlotKind } from "../strategy-taxonomy.js";
import type { AllowedTaxonomy } from "../venues/route-leg-adapter.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from
  "../strict-production-family-declarations.js";

export type TemplateSlotKind = "flash" | "lend" | "claim" | "swap" | "repay" | "guard";

export interface TemplateConstraint {
  type: "token-continuity" | "final-token-equals-start-token";
}

export interface TemplateSlot {
  id: string;
  kind: TemplateSlotKind;
  adapters: string[];
  min?: number;
  max?: number;
}

export interface PathTemplate {
  name: string;
  slots: TemplateSlot[];
  constraints: TemplateConstraint[];
}

export interface TemplateTradeRouteDescriptor {
  readonly edgeAdapterIds: readonly string[];
  readonly allowedTaxonomy: readonly AllowedTaxonomy[];
}

/**
 * Derive closed-loop trade legs from the execution registry. Protocol conversions
 * are intentionally admitted alongside swaps when their taxonomy closes without
 * leaving a standing position. Credit/lend legs remain in the dedicated lend slot.
 */
export function deriveTemplateTradeAdapterIds(
  adapters: readonly TemplateTradeRouteDescriptor[],
): string[] {
  const ids: string[] = [];
  for (const adapter of adapters) {
    if (!adapter.allowedTaxonomy.some(isTemplateTradeTaxonomy)) continue;
    ids.push(...adapter.edgeAdapterIds);
  }
  return [...new Set(ids)];
}

function isTemplateTradeTaxonomy(input: {
  slotKind: SlotKind;
  protocolAction?: ProtocolAction;
}): boolean {
  if (input.slotKind !== "swap" && input.slotKind !== "protocol") return false;
  return !deriveEdgeTaxonomy(input.slotKind, input.protocolAction).leavesStandingPosition;
}

const TRADE_LEG_ADAPTERS = deriveTemplateTradeAdapterIds(
  PRODUCTION_STRICT_FAMILY_DECLARATIONS.routeFamilies,
);

const CLAIM_ADAPTER_IDS = [
  ...PRODUCTION_STRICT_FAMILY_DECLARATIONS.claimActionIds,
];

export const CLAIM_EXIT: PathTemplate = {
  name: "claim-exit",
  slots: [
    {
      id: "claim",
      kind: "claim",
      adapters: CLAIM_ADAPTER_IDS,
      min: 1,
      max: 1,
    },
    { id: "swap", kind: "swap", adapters: TRADE_LEG_ADAPTERS, min: 0, max: 2 },
    { id: "guard", kind: "guard", adapters: ["runtime-claim-exit-flow", "assert-balance"] },
  ],
  constraints: [{ type: "token-continuity" }],
};

export const FLASH_LEND_SWAP_REPAY: PathTemplate = {
  name: "flash-lend-swap-repay",
  slots: [
    {
      id: "flash",
      kind: "flash",
      adapters: [...PRODUCTION_STRICT_FAMILY_DECLARATIONS.fundingActionIds],
    },
    {
      id: "lend",
      kind: "lend",
      adapters: [...PRODUCTION_STRICT_FAMILY_DECLARATIONS.creditActionIds],
      min: 1,
      max: 4,
    },
    { id: "swap", kind: "swap", adapters: TRADE_LEG_ADAPTERS, min: 1, max: 8 },
    { id: "repay", kind: "repay", adapters: ["erc20-approve", "erc20-transfer"] },
    { id: "guard", kind: "guard", adapters: ["assert-balance"] },
  ],
  constraints: [
    { type: "token-continuity" },
    { type: "final-token-equals-start-token" },
  ],
};

export const FLASH_SWAP_REPAY: PathTemplate = {
  name: "flash-swap-repay",
  slots: [
    {
      id: "flash",
      kind: "flash",
      adapters: [...PRODUCTION_STRICT_FAMILY_DECLARATIONS.fundingActionIds],
    },
    { id: "swap", kind: "swap", adapters: TRADE_LEG_ADAPTERS, min: 1, max: 8 },
    { id: "repay", kind: "repay", adapters: ["erc20-approve", "erc20-transfer"] },
    { id: "guard", kind: "guard", adapters: ["assert-balance"] },
  ],
  constraints: [
    { type: "token-continuity" },
    { type: "final-token-equals-start-token" },
  ],
};
