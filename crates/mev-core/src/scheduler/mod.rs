//! Unified 5-Tier Runtime Compute Scheduler (`mev-core::scheduler`).
//!
//! Purely table/config-driven priority scheduling over flat non-nesting `mev-hot-*` and
//! `mev-bulk-*` worker pools:
//! - Tier 0 (`CriticalCutover`): cutover L0 / graph build / probe publish
//! - Tier 1 (`HighPriority`): `StateStream`, `MevShare`, `Servo`, `MevBlocker` with Stage
//!   Finish-First (`Settlement > R3a > Enum > R2 > R1`) + configurable stream weights
//! - Tier 2 (`BestEffort`): `PublicMempool` & `Claim` at the EXACT same tier (R-29 shedding with
//!   separate per-source metrics)
//! - Tier 3 (`BlockScan`): strictly after `PublicMempool` & `Claim`, auto-fills idle cores,
//!   cancels on new head
//! - Tier 4 (`BackgroundBulk`): `SelfHeal` & `ColdCompile` on `mev-bulk-*` with bounded yield +
//!   minimum progress guarantee

#![forbid(unsafe_code)]

pub mod admission;
pub mod cancellation;
pub mod dispatch;
pub mod metrics;
pub mod resources;

pub use admission::{AdmissionController, AdmissionLease, AdmissionRequest};
pub use cancellation::{CancellationScope, EpochCancellationRegistry};
pub use dispatch::{shared_compute_scheduler, UnifiedComputeScheduler};
pub use metrics::UnifiedSchedulerMetrics;
pub use resources::{AdmissionPolicyConfig, SchedulerResourceConfig, SchedulerTaskKind};

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use mev_contracts::{
        ComputePoolError, ComputePriorityTier, ComputeStage, OpportunitySource, StreamWeightConfig,
    };
    use mev_revm::BulkYieldPolicy;

    #[test]
    fn c12_2a_scheduler_five_tier_priority_stage_finish_first_and_claim_mempool_parity() {
        // ---------------------------------------------------------------------
        // 1. Exact 5-tier table mapping & PublicMempool == Claim Tier 2 parity
        // ---------------------------------------------------------------------
        let mut cfg = SchedulerResourceConfig::for_effective_cores(8, Some(1), Some(1));
        cfg.stream_weights = StreamWeightConfig::parse_env_spec("titan-eu=200,bombora=100");
        cfg.admission.max_concurrent_tier1_frames = 1;
        cfg.admission.max_concurrent_best_effort = 2;
        cfg.admission.block_scan_wait_timeout_ms = 500;
        cfg.admission.tier1_admission_wait_timeout_ms = 500;
        cfg.admission.bulk_yield_policy = BulkYieldPolicy {
            max_yield_slice_ms: 1,
            min_progress_interval_ms: 12,
        };

        let sched = UnifiedComputeScheduler::new_isolated(cfg, "c12-2a-sched");
        sched.advance_block_epoch(100);

        assert_eq!(
            sched.tier_for_task(SchedulerTaskKind::Cutover),
            ComputePriorityTier::CriticalCutover
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::StateStream),
            ComputePriorityTier::HighPriority
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::MevShare),
            ComputePriorityTier::HighPriority
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::Servo),
            ComputePriorityTier::HighPriority
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::MevBlocker),
            ComputePriorityTier::HighPriority
        );
        // PublicMempool & Claim MUST share the exact same Tier 2 `BestEffort`!
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::PublicMempool),
            ComputePriorityTier::BestEffort
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::Claim),
            ComputePriorityTier::BestEffort
        );
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::PublicMempool),
            sched.tier_for_opportunity(OpportunitySource::Claim)
        );
        // BlockScan strictly AFTER PublicMempool & Claim
        assert_eq!(
            sched.tier_for_opportunity(OpportunitySource::BlockScan),
            ComputePriorityTier::BlockScan
        );
        assert!(
            sched.tier_for_opportunity(OpportunitySource::Claim)
                < sched.tier_for_opportunity(OpportunitySource::BlockScan)
        );
        assert_eq!(
            sched.tier_for_task(SchedulerTaskKind::SelfHeal),
            ComputePriorityTier::BackgroundBulk
        );
        assert_eq!(
            sched.tier_for_task(SchedulerTaskKind::ColdCompile),
            ComputePriorityTier::BackgroundBulk
        );

        // ---------------------------------------------------------------------
        // 2. Exact execution priority order on HOT=1:
        //    CriticalCutover > HighPriority (Settlement > R3a > Enum > R2 > R1
        //    + titan-eu=200 > bombora=100) > BestEffort > BlockScan
        // ---------------------------------------------------------------------
        let release_gate = Arc::new(AtomicBool::new(false));
        let blocker_started = Arc::new(Barrier::new(2));
        let blocker_started_w = Arc::clone(&blocker_started);
        let release_gate_w = Arc::clone(&release_gate);
        let sched_blocker = Arc::clone(&sched);

        // Pin the single HOT worker briefly via a Cutover blocker so all candidate jobs queue
        // deterministically in the pool's priority heap before releasing.
        let blocker_handle = thread::spawn(move || {
            let lease = sched_blocker
                .acquire_lease(AdmissionRequest::cutover(sched_blocker.new_scope(None)))
                .expect("cutover lease");
            sched_blocker
                .run_single(&lease, ComputeStage::Cutover, "blocker", move || {
                    blocker_started_w.wait();
                    while !release_gate_w.load(Ordering::Acquire) {
                        thread::sleep(Duration::from_millis(1));
                    }
                })
                .expect("blocker run_single");
        });
        blocker_started.wait();

        let order_log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let mut submit_handles = Vec::new();
        let queue_entries: Vec<(&'static str, ComputePriorityTier, ComputeStage, &'static str, u32)> = vec![
            ("tier3_block_scan", ComputePriorityTier::BlockScan, ComputeStage::Enum, "block-scan", 100),
            ("tier2_claim", ComputePriorityTier::BestEffort, ComputeStage::R3a, "claim", 100),
            ("tier1_r1_bombora", ComputePriorityTier::HighPriority, ComputeStage::R1, "bombora", 100),
            ("tier1_r2_titan", ComputePriorityTier::HighPriority, ComputeStage::R2, "titan-eu", 200),
            ("tier1_enum_bombora", ComputePriorityTier::HighPriority, ComputeStage::Enum, "bombora", 100),
            ("tier1_r3a_bombora", ComputePriorityTier::HighPriority, ComputeStage::R3a, "bombora", 100),
            ("tier1_r3a_titan", ComputePriorityTier::HighPriority, ComputeStage::R3a, "titan-eu", 200),
            ("tier1_settlement_bombora", ComputePriorityTier::HighPriority, ComputeStage::Settlement, "bombora", 100),
            ("tier0_cutover", ComputePriorityTier::CriticalCutover, ComputeStage::Cutover, "cutover", 100),
        ];

        for (tag, tier, stage, stream, weight) in queue_entries {
            let pool = Arc::clone(sched.hot_pool());
            let log = Arc::clone(&order_log);
            submit_handles.push(thread::spawn(move || {
                let spec = mev_revm::FlatJobSpec::new(tag, tier, stage).with_stream(stream, weight);
                pool.run_single(spec, Arc::new(AtomicBool::new(false)), move || {
                    log.lock().unwrap().push(tag);
                })
                .expect("queued priority job must execute");
            }));
        }

        // Wait deterministically until all 9 queued submitters have entered the pool heap, then
        // release the blocker (zero timing flakes even under heavy parallel test load).
        let wait_deadline = Instant::now() + Duration::from_secs(2);
        while sched.hot_pool().queued_job_count() < 9 && Instant::now() < wait_deadline {
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(
            sched.hot_pool().queued_job_count(),
            9,
            "all 9 priority jobs must be queued before releasing blocker"
        );
        release_gate.store(true, Ordering::Release);
        blocker_handle.join().expect("blocker join");
        for h in submit_handles {
            h.join().expect("priority submitter join");
        }

        let observed = order_log.lock().unwrap().clone();
        assert_eq!(
            observed,
            vec![
                "tier0_cutover",
                "tier1_settlement_bombora",
                "tier1_r3a_titan",
                "tier1_r3a_bombora",
                "tier1_enum_bombora",
                "tier1_r2_titan",
                "tier1_r1_bombora",
                "tier2_claim",
                "tier3_block_scan",
            ],
            "exact 5-tier + Stage Finish-First + configured stream weight order violated"
        );

        // Verify zero hardcoded stream names in scheduler core: invert weights (`bombora=300 > titan-eu=50`)
        // and confirm `bombora` beats `titan-eu` at the same stage solely via config table!
        let mut inverted_cfg = SchedulerResourceConfig::for_effective_cores(8, Some(1), Some(1));
        inverted_cfg.stream_weights = StreamWeightConfig::parse_env_spec("bombora=300,titan-eu=50");
        inverted_cfg.admission.max_concurrent_tier1_frames = 1;
        let inverted_sched = UnifiedComputeScheduler::new_isolated(inverted_cfg, "c12-2a-inv");
        let holder = inverted_sched
            .acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::StateStream,
                "holder",
                ComputeStage::R1,
                inverted_sched.new_scope(None),
            ))
            .expect("holder lease");
        let inv_order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let s1 = Arc::clone(&inverted_sched);
        let o1 = Arc::clone(&inv_order);
        let w_titan = thread::spawn(move || {
            let l = s1
                .acquire_lease(AdmissionRequest::for_opportunity(
                    OpportunitySource::StateStream,
                    "titan-eu",
                    ComputeStage::R3a,
                    s1.new_scope(None),
                ))
                .expect("titan lease");
            o1.lock().unwrap().push("titan-eu");
            drop(l);
        });
        let s2 = Arc::clone(&inverted_sched);
        let o2 = Arc::clone(&inv_order);
        let w_bombora = thread::spawn(move || {
            let l = s2
                .acquire_lease(AdmissionRequest::for_opportunity(
                    OpportunitySource::StateStream,
                    "bombora",
                    ComputeStage::R3a,
                    s2.new_scope(None),
                ))
                .expect("bombora lease");
            o2.lock().unwrap().push("bombora");
            drop(l);
        });
        let wait_inv = Instant::now() + Duration::from_secs(2);
        while inverted_sched.admission().tier1_waiter_count() < 2 && Instant::now() < wait_inv {
            thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(
            inverted_sched.admission().tier1_waiter_count(),
            2,
            "both Tier 1 waiters must be registered before dropping holder"
        );
        drop(holder);
        w_titan.join().unwrap();
        w_bombora.join().unwrap();
        assert_eq!(
            *inv_order.lock().unwrap(),
            vec!["bombora", "titan-eu"],
            "inverting StreamWeightConfig must invert same-stage admission order with zero code changes"
        );
        inverted_sched.shutdown();

        // ---------------------------------------------------------------------
        // 3. R-29 Tier 2 parity: PublicMempool & Claim shed identically under Tier 1
        //    with separate per-source counters, and both admit when Tier 1 is idle!
        // ---------------------------------------------------------------------
        {
            let _tier1_lease = sched
                .acquire_lease(AdmissionRequest::for_opportunity(
                    OpportunitySource::StateStream,
                    "titan-eu",
                    ComputeStage::R2,
                    sched.new_scope(None),
                ))
                .expect("tier1 lease");

            let mempool_shed = sched.try_acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::PublicMempool,
                "public-mempool",
                ComputeStage::R1,
                sched.new_scope(None),
            ));
            assert_eq!(
                mempool_shed.err(),
                Some(ComputePoolError::RejectedByTier(ComputePriorityTier::BestEffort))
            );

            let claim_shed = sched.try_acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::Claim,
                "claim",
                ComputeStage::R1,
                sched.new_scope(None),
            ));
            assert_eq!(
                claim_shed.err(),
                Some(ComputePoolError::RejectedByTier(ComputePriorityTier::BestEffort))
            );

            // Tier 3 BlockScan MUST also defer while Tier 1 is active
            let bs_deferred = sched.try_acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::BlockScan,
                "block-scan",
                ComputeStage::Enum,
                sched.new_scope(None),
            ));
            assert_eq!(
                bs_deferred.err(),
                Some(ComputePoolError::RejectedByTier(ComputePriorityTier::BlockScan))
            );
        }

        // Now Tier 1 is idle -> BOTH PublicMempool AND Claim admit on Tier 2!
        let mempool_lease = sched
            .try_acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::PublicMempool,
                "public-mempool",
                ComputeStage::R1,
                sched.new_scope(None),
            ))
            .expect("PublicMempool admits when Tier 1 idle");
        let claim_lease = sched
            .try_acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::Claim,
                "claim",
                ComputeStage::R1,
                sched.new_scope(None),
            ))
            .expect("Claim admits alongside PublicMempool on Tier 2 when Tier 1 idle");

        // While Tier 2 (`PublicMempool` & `Claim`) is active, Tier 3 `BlockScan` MUST wait
        // strictly behind Tier 2, then auto-fill idle cores the instant Tier 2 drops!
        let bs_sched = Arc::clone(&sched);
        let bs_admitted_flag = Arc::new(AtomicBool::new(false));
        let bs_admitted_flag_w = Arc::clone(&bs_admitted_flag);
        let bs_handle = thread::spawn(move || {
            let bs_lease = bs_sched
                .acquire_lease(AdmissionRequest::for_opportunity(
                    OpportunitySource::BlockScan,
                    "block-scan",
                    ComputeStage::Enum,
                    bs_sched.new_scope(None),
                ))
                .expect("BlockScan must auto-fill once Tier 2 completes");
            bs_admitted_flag_w.store(true, Ordering::Release);
            let res = bs_sched
                .run_single(&bs_lease, ComputeStage::Enum, "bs-idle-fill", || 777usize)
                .expect("BlockScan executes on idle core");
            assert_eq!(res, 777);
        });
        thread::sleep(Duration::from_millis(15));
        assert!(
            !bs_admitted_flag.load(Ordering::Acquire),
            "BlockScan MUST NOT run while Tier 2 (PublicMempool & Claim) is active"
        );
        drop(mempool_lease);
        thread::sleep(Duration::from_millis(10));
        assert!(
            !bs_admitted_flag.load(Ordering::Acquire),
            "BlockScan MUST still wait while Claim (Tier 2) is active"
        );
        drop(claim_lease);
        bs_handle.join().expect("BlockScan thread joins cleanly");
        assert!(bs_admitted_flag.load(Ordering::Acquire));

        // Verify new head immediately cancels queued BlockScan!
        let _t1_hold = sched
            .acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::MevShare,
                "mev-share",
                ComputeStage::R2,
                sched.new_scope(None),
            ))
            .expect("hold tier1");
        let bs_sched2 = Arc::clone(&sched);
        let bs_cancel_handle = thread::spawn(move || {
            bs_sched2.acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::BlockScan,
                "block-scan",
                ComputeStage::Enum,
                bs_sched2.new_scope(None),
            ))
        });
        thread::sleep(Duration::from_millis(12));
        sched.advance_block_epoch(101);
        let bs_cancel_res = bs_cancel_handle.join().expect("bs cancel join");
        assert_eq!(
            bs_cancel_res.err(),
            Some(ComputePoolError::Cancelled),
            "advancing block epoch must cancel waiting BlockScan immediately"
        );
        drop(_t1_hold);

        // ---------------------------------------------------------------------
        // 4. Delayed retry queue executes WITHOUT blocking compute worker threads!
        // ---------------------------------------------------------------------
        let retry_lease = sched
            .acquire_lease(AdmissionRequest::cutover(sched.new_scope(None)))
            .expect("cutover lease for delayed retry");
        let t0 = Instant::now();
        let waiter = sched.schedule_delayed_retry(
            &retry_lease,
            ComputeStage::Cutover,
            "mdbx-seqlock-retry",
            Duration::from_millis(60),
            || {
                let name = thread::current().name().unwrap_or("").to_string();
                (name, 99u64)
            },
        );
        // Scheduling returns immediately without sleeping the caller or any worker thread!
        assert!(
            t0.elapsed() < Duration::from_millis(30),
            "schedule_delayed_retry must be non-blocking"
        );
        // Meanwhile, the SINGLE HOT worker (HOT=1) is completely free to execute other jobs during
        // the 60ms retry delay (causally verified BEFORE the delayed retry becomes ready)!
        let immediate_val = sched
            .run_single(&retry_lease, ComputeStage::Cutover, "hot-unblocked", || 123u64)
            .expect("HOT=1 worker must remain unblocked during delayed retry wait");
        assert_eq!(immediate_val, 123);
        assert!(
            waiter.try_take().is_none(),
            "HOT=1 worker executed immediate job strictly before the 60ms retry timer fired"
        );
        let (retry_thread, retry_val) = waiter.wait().expect("delayed retry must succeed");
        assert_eq!(retry_val, 99);
        assert!(
            retry_thread.contains("-hot-"),
            "delayed retry must execute back on target FlatComputePool worker, got {retry_thread}"
        );
        assert!(t0.elapsed() >= Duration::from_millis(45));
        drop(retry_lease);

        // ---------------------------------------------------------------------
        // 5. BackgroundBulk bounded yield + minimum progress guarantee under sustained hot load!
        // ---------------------------------------------------------------------
        let hot_sustained_lease = sched
            .acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::StateStream,
                "titan-eu",
                ComputeStage::R3a,
                sched.new_scope(None),
            ))
            .expect("sustained hot lease");
        let bulk_lease = sched
            .acquire_lease(AdmissionRequest::self_heal(sched.new_scope(None)))
            .expect("bulk self-heal lease");
        let bulk_units_done = Arc::new(AtomicUsize::new(0));
        let bulk_units_ref = Arc::clone(&bulk_units_done);
        let bulk_summary = sched
            .run_flat_range(
                &bulk_lease,
                ComputeStage::BulkMaintenance,
                "self-heal-min-progress",
                3,
                1,
                move |s, e| {
                    bulk_units_ref.fetch_add(e - s, Ordering::Relaxed);
                },
            )
            .expect("BackgroundBulk must make bounded progress even while Hot is continuously active");
        assert_eq!(bulk_summary.completed_units, 3);
        assert_eq!(bulk_units_done.load(Ordering::Relaxed), 3);
        drop(bulk_lease);
        drop(hot_sustained_lease);

        // ---------------------------------------------------------------------
        // 6. Verify separate per-source metrics & minimum-progress / retry counters!
        // ---------------------------------------------------------------------
        let snap = sched.metrics_snapshot();
        assert_eq!(snap.public_mempool_shed_by_tier1, 1);
        assert_eq!(snap.claim_shed_by_tier1, 1);
        assert_eq!(snap.public_mempool_admitted, 1);
        assert_eq!(snap.claim_admitted, 1);
        assert!(snap.block_scan_deferred_for_higher_tier >= 2);
        assert!(snap.block_scan_admitted >= 1);
        assert!(snap.block_scan_cancelled_on_new_head >= 1);
        assert!(snap.delayed_retries_scheduled >= 1);
        assert!(snap.delayed_retries_executed >= 1);
        assert!(
            snap.bulk_min_progress_grants >= 1,
            "expected at least 1 bulk minimum-progress grant under sustained hot load, got {}",
            snap.bulk_min_progress_grants
        );
        assert!(
            snap.tier_yield_count >= 1,
            "expected tier_yield_count >= 1, got {}",
            snap.tier_yield_count
        );

        sched.shutdown();
    }

    #[test]
    fn c12_3c_scheduler_fast_path_deep_tail_lane_dispatch() {
        use mev_contracts::{EXEC_LANE_DEEP_TAIL, EXEC_LANE_FAST_PATH};

        let mut cfg = SchedulerResourceConfig::for_effective_cores(8, Some(1), Some(1));
        cfg.admission.max_concurrent_tier1_frames = 2;
        let sched = UnifiedComputeScheduler::new_isolated(cfg, "c12-3c-lane");
        sched.advance_block_epoch(200);

        let lease_fast = sched
            .acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::StateStream,
                "bombora",
                ComputeStage::R2,
                sched.new_scope(None),
            ))
            .expect("fast lease");
        let lease_deep = sched
            .acquire_lease(AdmissionRequest::for_opportunity(
                OpportunitySource::StateStream,
                "titan-eu",
                ComputeStage::Settlement,
                sched.new_scope(None),
            ))
            .expect("deep lease");

        let hint_fast =
            sched.flat_exec_hint_for_lease(&lease_fast, ComputeStage::R2, EXEC_LANE_FAST_PATH);
        let hint_deep = sched.flat_exec_hint_for_lease(
            &lease_deep,
            ComputeStage::Settlement,
            EXEC_LANE_DEEP_TAIL,
        );
        assert_eq!(hint_fast.exec_lane_priority, EXEC_LANE_FAST_PATH);
        assert_eq!(hint_deep.exec_lane_priority, EXEC_LANE_DEEP_TAIL);

        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(AtomicBool::new(false));
        let log = Arc::new(Mutex::new(Vec::<(&'static str, usize)>::new()));

        let s_deep = Arc::clone(&sched);
        let e_deep = Arc::clone(&entered);
        let r_deep = Arc::clone(&release);
        let l_deep = Arc::clone(&log);
        let h_deep = thread::spawn(move || {
            s_deep
                .run_flat_range_worker_scoped_with_lane(
                    &lease_deep,
                    EXEC_LANE_DEEP_TAIL,
                    ComputeStage::Settlement,
                    "deep-tail-4-6hop",
                    8,
                    1,
                    move |scope| {
                        while let Some((s, e)) = scope.claim_next_chunk() {
                            for i in s..e {
                                l_deep.lock().unwrap().push(("deep", i));
                                if i == 0 {
                                    e_deep.wait();
                                    while !r_deep.load(Ordering::Acquire) {
                                        thread::sleep(Duration::from_micros(100));
                                    }
                                }
                            }
                        }
                    },
                )
                .expect("deep summary")
        });

        entered.wait();

        let s_fast = Arc::clone(&sched);
        let l_fast = Arc::clone(&log);
        let h_fast = thread::spawn(move || {
            s_fast
                .run_flat_range_with_lane(
                    &lease_fast,
                    EXEC_LANE_FAST_PATH,
                    ComputeStage::R2,
                    "fast-path-r2",
                    3,
                    1,
                    move |s, e| {
                        for i in s..e {
                            l_fast.lock().unwrap().push(("fast", i));
                        }
                    },
                )
                .expect("fast summary")
        });

        let wait_q = Instant::now() + Duration::from_secs(2);
        while !sched.hot_pool().has_higher_priority_pending_for_hint(hint_deep)
            && Instant::now() < wait_q
        {
            thread::sleep(Duration::from_micros(100));
        }
        assert!(sched.hot_pool().has_higher_priority_pending_for_hint(hint_deep));
        release.store(true, Ordering::Release);

        let fast_sum = h_fast.join().unwrap();
        let deep_sum = h_deep.join().unwrap();
        assert_eq!(fast_sum.completed_units, 3);
        assert_eq!(deep_sum.completed_units, 8);
        assert!(!deep_sum.cancelled);
        assert!(deep_sum.tier_yield_count >= 1);

        let seq = log.lock().unwrap().clone();
        assert_eq!(seq[0], ("deep", 0));
        assert_eq!(&seq[1..4], &[("fast", 0), ("fast", 1), ("fast", 2)]);
        assert_eq!(seq.len(), 11);

        sched.shutdown();
    }
}
