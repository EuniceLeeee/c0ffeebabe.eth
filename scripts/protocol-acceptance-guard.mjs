import { existsSync } from 'node:fs';

const coreUrl = [
  new URL('../listener/src/searcher/protocol-acceptance-guard-core.mjs', import.meta.url),
  new URL('./runtime/listener/src/searcher/protocol-acceptance-guard-core.mjs', import.meta.url),
].find((candidate) => existsSync(candidate));

if (!coreUrl) {
  throw new Error('protocol-acceptance-guard: unable to locate protocol-acceptance-guard-core.mjs');
}

export const {
  ACCEPTANCE_CAPABILITY_MANIFEST_VERSION,
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  ACCEPTANCE_RECEIPT_FILENAME,
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  REQUIRED_FOUNDATION_GATE_ANCHORS,
  REQUIRED_FOUNDATION_GATE_TEST_FILES,
  assertProtocolAcceptanceLaunchReady,
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
  computeFamilyBundleSha256,
  computeFamilyBundleSha256FromDir,
  computeFamilyDiscoveryHash,
  computeFamilyPricingHash,
  computeFamilySemanticDigest,
  computeIndependentProgramHash,
  diffAcceptanceWork,
  discoverAdaptedSelectorFamilies,
  evaluateAcceptanceReleaseAdmission,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  resolveAcceptanceGateMode,
  resolveAcceptanceLayout,
  resolveUnifiedAcceptanceRuntimeInputs,
  stampReceiptCapabilityFingerprints,
  verifyRequiredFoundationGateRun,
  writeAcceptanceReceiptAtomic,
} = await import(coreUrl.href);
