import { existsSync } from 'node:fs';

const coreUrl = [
  new URL('../listener/src/searcher/production-startup-package.mjs', import.meta.url),
  new URL('./runtime/listener/src/searcher/production-startup-package.mjs', import.meta.url),
].find((candidate) => existsSync(candidate));

if (!coreUrl) {
  throw new Error('production-startup-package: unable to locate production-startup-package.mjs');
}

export const {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_DEPLOY_BLOCK,
  PRODUCTION_BOTVM_DEPLOY_TX_HASH,
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_BOTVM_RUNTIME_BYTES,
  PRODUCTION_CHAIN_ID,
  PRODUCTION_DEFAULT_PROFIT_MODE,
  PRODUCTION_DEFAULT_WETH_INPUT,
  PRODUCTION_FORMAL_RUNTIME_BUDGET_MS,
  PRODUCTION_IDLE_PROGRESS_BUDGET_MS,
  PRODUCTION_LIVE_CONTINUATION_DIR,
  PRODUCTION_LIVE_STRATEGIES,
  PRODUCTION_LIVE_STRATEGY_MATRIX,
  PRODUCTION_MAX_BLOCKS,
  PRODUCTION_MAX_WALLET_ETH,
  PRODUCTION_PAMM_OVERLAY_MODES,
  PRODUCTION_REFERENCE_WETH_INPUT_WEI,
  PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES,
  PRODUCTION_SQL_RUNTIME_INPUT_FILES,
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  PRODUCTION_STARTUP_PREWARM_BUDGET_MS,
  PRODUCTION_WALL_CLOCK_BUDGET_MS,
  applyReplayStartupEnvFromPackage,
  buildKeylessDryRunBaseSettings,
  buildSealedLiveRunConfig,
  buildSealedLiveSettings,
  buildStrategyLiveBackrunEnv,
  decodeContinuationEnvelope,
  inspectLiveContinuationJournal,
  parseDisabledSelectors,
  permitModeForLiveStrategy,
  resolveContinuationPinnedDiscoveryToBlock,
  resolveDisabledSelectorEnvOverrides,
  resolvePreferredStartupPackageBinding,
  resolveSealedPackageFamilyActivation,
  resolveStrategyPammOverlayMode,
  seedBindingsCacheFromContinuation,
  seedBindingsCacheFromPriorRunCaches,
  seedStartupPackageBindingsAndCaches,
  strategyRequiresMevBlockerKey,
  stripInheritedBackrunLiveAuthEnv,
  verifySealedPackageAcceptedFamilies,
} = await import(coreUrl.href);
