import type {
  ObservedOrderflowJournal,
  ObservedTxJournalEvent,
} from "./observed-orderflow-journal.js";
import type { VictimFlightRecorder } from "../backrun/victim-flight-recorder.js";

export type PreQueueDropReason = "no_head" | "queue_full" | "stale_block" | "shutting_down";

export interface OrderflowPreQueueDropInput {
  readonly source: string;
  readonly txHash: string;
  readonly reason: PreQueueDropReason;
  readonly receivedAtMs: number;
  readonly targetBlock?: number;
  readonly elapsedUs?: number;
}

export interface UnifiedOrderflowObserver {
  /** Single collector callback writing observed orderflow to journal + zero-payload S1 drops. */
  readonly onOrderflowObserved: (ev: ObservedTxJournalEvent) => void;
  /** Zero-payload pre-queue drop recorder (`no_head`, `queue_full`, `stale_block`, `shutting_down`). */
  readonly recordPreQueueDrop: (input: OrderflowPreQueueDropInput) => void;
}

export interface CreateOrderflowObserverOptions {
  readonly orderflowJournal?: Pick<ObservedOrderflowJournal, "recordTxEvent">;
  readonly flightRecorder?: Pick<VictimFlightRecorder, "recordAdmissionDrop" | "recordPreEvalDrop"> &
    Partial<Pick<VictimFlightRecorder, "recordAdmitted">>;
  readonly getCurrentHeadBlock: () => number;
}

/**
 * Single Live orderflow observer sink shared by ALL runtime victim collectors
 * (`PublicMempoolWsCollector`, `MevBlockerWsCollector`, `ServoWsCollector`, `MevShareSseCollector`).
 *
 * Strictly Live writer only (zero offline analysis):
 *  - Appends admitted, filtered-drop, and valid-head `queue_full` events to `ObservedOrderflowJournal`;
 *  - Emits zero-payload S0/S1/S2 admission & drop facts into `VictimFlightRecorder` (fixed primitives only).
 */
export function createOrderflowObserver(
  opts: CreateOrderflowObserverOptions,
): UnifiedOrderflowObserver {
  let lastKnownHeadBlock = 0;
  const resolveEffectiveHead = (): number => {
    const h = opts.getCurrentHeadBlock();
    if (h > 0) {
      lastKnownHeadBlock = h;
      return h;
    }
    return lastKnownHeadBlock;
  };

  const onOrderflowObserved = (ev: ObservedTxJournalEvent): void => {
    const headBlock = resolveEffectiveHead();
    if (headBlock > 0) {
      opts.orderflowJournal?.recordTxEvent(headBlock, ev);
    }
    if (!opts.flightRecorder) return;
    if (ev.kind === "tx_filtered_drop") {
      opts.flightRecorder.recordAdmissionDrop({
        txHash: ev.txHash,
        source: ev.source,
        targetBlock: headBlock > 0 ? headBlock + 1 : 0,
        reason: ev.dropReason ?? "unmatched_address",
        receivedAtMs: ev.seenAtMs ?? Date.now(),
      });
    } else if (ev.kind === "tx_admitted") {
      opts.flightRecorder.recordAdmitted?.({
        txHash: ev.txHash,
        source: ev.source,
        targetBlock: headBlock > 0 ? headBlock + 1 : 0,
        receivedAtMs: ev.seenAtMs ?? Date.now(),
      });
    }
  };

  const recordPreQueueDrop = (input: OrderflowPreQueueDropInput): void => {
    const headBlock = resolveEffectiveHead();
    if (
      input.reason === "queue_full" &&
      headBlock > 0 &&
      opts.orderflowJournal &&
      (input.source === "mev-blocker" ||
        input.source === "public-mempool" ||
        input.source === "servo" ||
        input.source === "mev-share")
    ) {
      opts.orderflowJournal.recordTxEvent(headBlock, {
        kind: "tx_filtered_drop",
        source: input.source,
        txHash: input.txHash,
        seenAtMs: input.receivedAtMs,
        dropReason: "queue_dropped",
      });
    }
    if (!opts.flightRecorder) return;
    const targetBlock =
      input.targetBlock !== undefined ? input.targetBlock : headBlock > 0 ? headBlock + 1 : 0;
    opts.flightRecorder.recordPreEvalDrop({
      txHash: input.txHash,
      source: input.source,
      targetBlock,
      reason: input.reason,
      receivedAtMs: input.receivedAtMs,
      ...(input.elapsedUs !== undefined ? { elapsedUs: input.elapsedUs } : {}),
    });
  };

  return Object.freeze({
    onOrderflowObserved,
    recordPreQueueDrop,
  });
}
