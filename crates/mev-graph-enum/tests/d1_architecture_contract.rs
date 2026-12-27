//! D1 / C9 Part 2 Architecture Contract Tests for `mev-graph-enum`:
//! 1. `P1-1 ①` Cancel- and panic-safe single-flight for `FrozenClosureTable::get_or_build_base_deep_bounds`
//!    proving `base_deep_compute_count() == 1` & `Arc::ptr_eq == true` under 4-thread contention,
//!    clean follower takeover on leader cancel/panic, and non-disruptive follower cancel.
//! 2. Pure rebuild allocation cleanup parity proving `UnifiedEnumTable::from_block_snapshot` produces
//!    100% bit-exact `JointEdge`, `bigint_words`, `hub_ids`, `BaseDeepTargetBounds`, candidates,
//!    and 28-seat selection vs explicit `UnifiedEnumTable::build` (and vs naive `BigUint` math).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Barrier, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use alloy_primitives::{address, Address, B256, U256};
use mev_contracts::clock::RuntimeClock;
use mev_contracts::snapshot::{
    BlockSnapshot, EdgeQuoteEntry, QuoteOverlay, ShardedQuoteMap, StaticEdgeRecord, StaticTopology,
};
use mev_graph_enum::closure::FrozenClosureTable;
use mev_graph_enum::econ_rules::{EdgeQuote, TokenMarkRate};
use mev_graph_enum::joint_dfs::{fast_positive_ratio_float, JointEdge};
use mev_graph_enum::{
    FrameOverlayInput, UnifiedEdgeSpec, UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery,
    UnifiedEnumTable, UnifiedSeatSelectionRequest, UnifiedSeatSelector, UnifiedTableBuildInput,
    DEFAULT_UNIFIED_MAX_HOPS, DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP,
    DEFAULT_UNIFIED_SCAN_CAP,
};
use num_bigint::BigUint;
use rayon::prelude::*;

const WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");

fn tok(idx: u16) -> Address {
    let mut bytes = [0u8; 20];
    bytes[18] = (idx >> 8) as u8;
    bytes[19] = (idx & 0xff) as u8;
    Address::from(bytes)
}

fn pool_addr(idx: u32) -> Address {
    let mut bytes = [0u8; 20];
    bytes[0] = 0x55;
    bytes[16..20].copy_from_slice(&idx.to_be_bytes());
    Address::from(bytes)
}

fn u256_to_biguint_ref(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

/// Deterministic `RuntimeClock` test hook pausing (or panicking) inside `compute_base_ub3` /
/// `compute_base_ub4_from_ub3` on a chosen `now_unix_ms()` invocation so multi-thread single-flight
/// contention and cancel/panic interleavings are 100% deterministic with zero timing flake.
struct GateClock {
    calls: AtomicUsize,
    trigger_on_call: usize,
    panic_on_release: bool,
    entered: Arc<(Mutex<bool>, Condvar)>,
    release: Arc<(Mutex<bool>, Condvar)>,
    now_ms: u64,
}

impl GateClock {
    fn new(
        trigger_on_call: usize,
        panic_on_release: bool,
        entered: Arc<(Mutex<bool>, Condvar)>,
        release: Arc<(Mutex<bool>, Condvar)>,
    ) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            trigger_on_call,
            panic_on_release,
            entered,
            release,
            now_ms: 1_000,
        }
    }
}

impl RuntimeClock for GateClock {
    fn now_unix_ms(&self) -> u64 {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        if n == self.trigger_on_call {
            {
                let (lock, cvar) = &*self.entered;
                let mut g = lock.lock().unwrap();
                *g = true;
                cvar.notify_all();
            }
            {
                let (lock, cvar) = &*self.release;
                let mut g = lock.lock().unwrap();
                while !*g {
                    g = cvar.wait(g).unwrap();
                }
            }
            if self.panic_on_release {
                panic!("simulated leader panic during base_deep compute");
            }
        }
        self.now_ms
    }
}

fn wait_until_true(pair: &(Mutex<bool>, Condvar), timeout: Duration) -> bool {
    let (lock, cvar) = pair;
    let guard = lock.lock().unwrap();
    let (guard, _) = cvar.wait_timeout_while(guard, timeout, |v| !*v).unwrap();
    *guard
}

fn signal_true(pair: &(Mutex<bool>, Condvar)) {
    let (lock, cvar) = pair;
    let mut guard = lock.lock().unwrap();
    *guard = true;
    cvar.notify_all();
}

/// Builds a dense multi-hop synthetic `UnifiedEnumTable` large enough that `compute_base_ub3`
/// executes > 500 relaxation iterations (reliably invoking the `check_abort` clock hook).
fn build_dense_single_flight_closure() -> (Arc<FrozenClosureTable>, u32) {
    let n_tokens = 24usize;
    let tokens: Vec<Address> = (0..n_tokens)
        .map(|i| if i == 0 { WETH } else { tok(i as u16) })
        .collect();

    let mut edges = Vec::new();
    let mut base_quotes = HashMap::new();
    let mut public_ids = BTreeSet::new();
    let mut pool_counter = 1u32;

    // Create directed edges across many distinct pools so 2-Pool-Core keeps the whole graph live
    // and `compute_base_ub3` / `compute_base_ub4_from_ub3` perform thousands of relaxations.
    for i in 0..n_tokens {
        for step in 1..=8 {
            let j = (i + step) % n_tokens;
            let p_idx = pool_counter;
            pool_counter += 1;
            let ik = format!("sf-pool-{p_idx}");
            let eid = format!("sf-e-{i}-{j}-{p_idx}");
            edges.push(UnifiedEdgeSpec {
                edge_id: eid.clone(),
                pool_address: pool_addr(p_idx),
                instance_key: ik.clone(),
                token_in: tokens[i],
                token_out: tokens[j],
                state_resource_key: ik.clone(),
                resources: vec![ik.clone()],
                conflict_resources: vec![ik],
                is_protocol: false,
                is_standby: false,
                conversion: true,
                leaves_standing_position: false,
                depth_score: None,
            });
            let amt_in = U256::from(1_000_000_000_000_000_000u128);
            let amt_out = U256::from(999_000_000_000_000_000u128 + ((step as u128) * 100_000_000_000));
            base_quotes.insert(eid.clone(), (amt_in, amt_out));
            public_ids.insert(eid);
        }
    }

    let mut token_marks = BTreeMap::new();
    for &t in &tokens {
        token_marks.insert(t, TokenMarkRate::one());
    }

    let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
        static_topology: None,
        edges,
        base_quotes,
        token_marks,
        base_disabled_edge_ids: BTreeSet::new(),
        standby_edge_ids: BTreeSet::new(),
        public_quote_edge_ids: public_ids,
        weth_address: WETH,
        hop_tokens_per_step: 0,
        allow_protocol_repeats: true,
        initial_hub_tokens: vec![WETH],
    })
    .expect("build dense table");

    let closure = table.load_closure().expect("closure");
    let target_u = table.token_id(&WETH).expect("weth tid");
    (closure, target_u)
}

#[test]
fn p1_1_base_deep_bounds_single_flight_four_threads_compute_once_and_share_arc() {
    // Verify BOTH `need_ub4 = true` (cold) AND `need_ub4 = false` -> `need_ub4 = true` upgrade!
    for need_ub4 in [false, true] {
        let (closure, target_u) = build_dense_single_flight_closure();
        assert_eq!(closure.base_deep_compute_count(), 0);

        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));

        let leader_closure = Arc::clone(&closure);
        let leader_entered = Arc::clone(&entered);
        let leader_release = Arc::clone(&release);
        let leader = thread::spawn(move || {
            // Call 1 = pre-leadership `caller_aborted()` check, call 2 = inside `compute_base_ub3`.
            let clock = GateClock::new(2, false, leader_entered, leader_release);
            let deadline_hit = AtomicBool::new(false);
            let mem_hit = AtomicBool::new(false);
            leader_closure.get_or_build_base_deep_bounds(
                target_u,
                need_ub4,
                None,
                10_000.0,
                &deadline_hit,
                Some(&clock),
                &mem_hit,
            )
        });

        assert!(
            wait_until_true(&entered, Duration::from_secs(5)),
            "leader did not reach compute_base_ub3 in time"
        );
        assert_eq!(closure.base_deep_compute_count(), 1);

        let started_followers = Arc::new(AtomicUsize::new(0));
        let mut followers = Vec::with_capacity(3);
        for _ in 0..3 {
            let c = Arc::clone(&closure);
            let sf = Arc::clone(&started_followers);
            followers.push(thread::spawn(move || {
                sf.fetch_add(1, Ordering::SeqCst);
                let deadline_hit = AtomicBool::new(false);
                let mem_hit = AtomicBool::new(false);
                c.get_or_build_base_deep_bounds(
                    target_u,
                    need_ub4,
                    None,
                    f64::INFINITY,
                    &deadline_hit,
                    None,
                    &mem_hit,
                )
            }));
        }

        // Wait until all 3 followers are executing and parked on the single-flight Condvar.
        let deadline = Instant::now() + Duration::from_secs(5);
        while started_followers.load(Ordering::SeqCst) < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(10));

        // Still only 1 compute execution while 3 followers wait on the leader!
        assert_eq!(closure.base_deep_compute_count(), 1);

        signal_true(&release);

        let leader_res = leader
            .join()
            .expect("leader join")
            .expect("leader returned Some");
        let mut all_res = vec![leader_res];
        for f in followers {
            all_res.push(f.join().expect("follower join").expect("follower returned Some"));
        }

        assert_eq!(
            closure.base_deep_compute_count(),
            1,
            "expected exactly 1 compute for 4 concurrent threads (need_ub4={need_ub4})"
        );
        for (idx, res) in all_res.iter().enumerate().skip(1) {
            assert!(
                Arc::ptr_eq(&all_res[0], res),
                "follower {idx} must share exact same Arc<BaseDeepTargetBounds> (need_ub4={need_ub4})"
            );
        }
        assert!(all_res[0].max_base_ub3() > 0.0);
        assert_eq!(all_res[0].base_ub4().is_some(), need_ub4);
        if need_ub4 {
            assert!(all_res[0].max_base_ub4() > 0.0);
        }

        // If we started with `need_ub4 = false`, also verify 4 concurrent threads upgrading to
        // `need_ub4 = true` share ONE single-flight upgrade (`base_deep_compute_count == 2`).
        if !need_ub4 {
            let up_entered = Arc::new((Mutex::new(false), Condvar::new()));
            let up_release = Arc::new((Mutex::new(false), Condvar::new()));

            let up_leader_closure = Arc::clone(&closure);
            let up_leader_entered = Arc::clone(&up_entered);
            let up_leader_release = Arc::clone(&up_release);
            let up_leader = thread::spawn(move || {
                let clock = GateClock::new(2, false, up_leader_entered, up_leader_release);
                let deadline_hit = AtomicBool::new(false);
                let mem_hit = AtomicBool::new(false);
                up_leader_closure.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    10_000.0,
                    &deadline_hit,
                    Some(&clock),
                    &mem_hit,
                )
            });

            assert!(
                wait_until_true(&up_entered, Duration::from_secs(5)),
                "upgrade leader did not reach compute_base_ub4_from_ub3 in time"
            );

            let up_started = Arc::new(AtomicUsize::new(0));
            let mut up_followers = Vec::with_capacity(3);
            for _ in 0..3 {
                let c = Arc::clone(&closure);
                let sf = Arc::clone(&up_started);
                up_followers.push(thread::spawn(move || {
                    sf.fetch_add(1, Ordering::SeqCst);
                    let deadline_hit = AtomicBool::new(false);
                    let mem_hit = AtomicBool::new(false);
                    c.get_or_build_base_deep_bounds(
                        target_u,
                        true,
                        None,
                        f64::INFINITY,
                        &deadline_hit,
                        None,
                        &mem_hit,
                    )
                }));
            }
            while up_started.load(Ordering::SeqCst) < 3 {
                thread::sleep(Duration::from_millis(1));
            }
            thread::sleep(Duration::from_millis(10));
            assert_eq!(closure.base_deep_compute_count(), 2);

            signal_true(&up_release);

            let up_leader_res = up_leader
                .join()
                .expect("upgrade leader join")
                .expect("upgrade leader Some");
            for (idx, f) in up_followers.into_iter().enumerate() {
                let fres = f.join().expect("upgrade follower join").expect("upgrade follower Some");
                assert!(
                    Arc::ptr_eq(&up_leader_res, &fres),
                    "upgrade follower {idx} must share exact upgraded Arc"
                );
            }
            assert_eq!(closure.base_deep_compute_count(), 2);
            assert!(up_leader_res.base_ub4().is_some());
            assert!(up_leader_res.max_base_ub4() > 0.0);
        }
    }
}

#[test]
fn p1_1_base_deep_bounds_cancel_and_panic_safety() {
    // Reference ground-truth bounds on an uncontended fresh table.
    let (ref_closure, target_u) = build_dense_single_flight_closure();
    let ref_bounds = ref_closure
        .get_or_build_base_deep_bounds(
            target_u,
            true,
            None,
            f64::INFINITY,
            &AtomicBool::new(false),
            None,
            &AtomicBool::new(false),
        )
        .expect("reference bounds");

    // Case 1: Leader A cancels mid-build while Follower B waits -> Drop guard wakes B,
    // B cleanly takes over leadership and computes exact bounds with zero deadlock/poisoning.
    {
        let (closure, _) = build_dense_single_flight_closure();
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let leader_cancel = Arc::new(AtomicBool::new(false));

        let c_a = Arc::clone(&closure);
        let e_a = Arc::clone(&entered);
        let r_a = Arc::clone(&release);
        let cancel_a = Arc::clone(&leader_cancel);
        let leader = thread::spawn(move || {
            let clock = GateClock::new(2, false, e_a, r_a);
            c_a.get_or_build_base_deep_bounds(
                target_u,
                true,
                Some(&cancel_a),
                10_000.0,
                &AtomicBool::new(false),
                Some(&clock),
                &AtomicBool::new(false),
            )
        });

        assert!(wait_until_true(&entered, Duration::from_secs(5)));

        let c_b = Arc::clone(&closure);
        let follower_started = Arc::new(AtomicBool::new(false));
        let fs = Arc::clone(&follower_started);
        let follower = thread::spawn(move || {
            fs.store(true, Ordering::SeqCst);
            c_b.get_or_build_base_deep_bounds(
                target_u,
                true,
                None,
                f64::INFINITY,
                &AtomicBool::new(false),
                None,
                &AtomicBool::new(false),
            )
        });
        while !follower_started.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(10));

        // Cancel leader A and unblock its clock hook so it hits `cancel_flag` and returns `None`.
        leader_cancel.store(true, Ordering::SeqCst);
        signal_true(&release);

        assert!(
            leader.join().expect("leader join").is_none(),
            "cancelled leader must return None"
        );
        let b_bounds = follower
            .join()
            .expect("follower join")
            .expect("follower must take over cleanly and return Some");
        assert_eq!(b_bounds.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(b_bounds.base_ub4(), ref_bounds.base_ub4());
        assert_eq!(
            closure.base_deep_compute_count(),
            2,
            "1 cancelled leader + 1 completed follower takeover"
        );

        // Subsequent lookup must hit cache directly with `Arc::ptr_eq` and no extra compute.
        let cached = closure
            .get_or_build_base_deep_bounds(
                target_u,
                true,
                None,
                f64::INFINITY,
                &AtomicBool::new(false),
                None,
                &AtomicBool::new(false),
            )
            .expect("cached hit");
        assert!(Arc::ptr_eq(&b_bounds, &cached));
        assert_eq!(closure.base_deep_compute_count(), 2);
    }

    // Case 2: Leader A panics mid-build while Follower B waits -> Drop guard runs on unwind,
    // B wakes cleanly, takes over leadership, and returns exact bounds.
    {
        let (closure, _) = build_dense_single_flight_closure();
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));

        let c_a = Arc::clone(&closure);
        let e_a = Arc::clone(&entered);
        let r_a = Arc::clone(&release);
        let leader = thread::spawn(move || {
            let clock = GateClock::new(2, true, e_a, r_a);
            c_a.get_or_build_base_deep_bounds(
                target_u,
                true,
                None,
                10_000.0,
                &AtomicBool::new(false),
                Some(&clock),
                &AtomicBool::new(false),
            )
        });

        assert!(wait_until_true(&entered, Duration::from_secs(5)));

        let c_b = Arc::clone(&closure);
        let follower_started = Arc::new(AtomicBool::new(false));
        let fs = Arc::clone(&follower_started);
        let follower = thread::spawn(move || {
            fs.store(true, Ordering::SeqCst);
            c_b.get_or_build_base_deep_bounds(
                target_u,
                true,
                None,
                f64::INFINITY,
                &AtomicBool::new(false),
                None,
                &AtomicBool::new(false),
            )
        });
        while !follower_started.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(10));

        signal_true(&release);
        assert!(
            leader.join().is_err(),
            "simulated leader panic should unwind leader thread"
        );
        let b_bounds = follower
            .join()
            .expect("follower join after leader panic")
            .expect("follower must recover after leader panic");
        assert_eq!(b_bounds.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(b_bounds.base_ub4(), ref_bounds.base_ub4());
        assert_eq!(closure.base_deep_compute_count(), 2);
    }

    // Case 3: Follower B cancels while waiting on Leader A -> B returns `None` promptly without
    // aborting Leader A, and Leader A finishes with `base_deep_compute_count() == 1`.
    {
        let (closure, _) = build_dense_single_flight_closure();
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));

        let c_a = Arc::clone(&closure);
        let e_a = Arc::clone(&entered);
        let r_a = Arc::clone(&release);
        let leader = thread::spawn(move || {
            let clock = GateClock::new(2, false, e_a, r_a);
            c_a.get_or_build_base_deep_bounds(
                target_u,
                true,
                None,
                10_000.0,
                &AtomicBool::new(false),
                Some(&clock),
                &AtomicBool::new(false),
            )
        });

        assert!(wait_until_true(&entered, Duration::from_secs(5)));

        let follower_cancel = Arc::new(AtomicBool::new(false));
        let fc = Arc::clone(&follower_cancel);
        let c_b = Arc::clone(&closure);
        let follower_started = Arc::new(AtomicBool::new(false));
        let fs = Arc::clone(&follower_started);
        let follower = thread::spawn(move || {
            fs.store(true, Ordering::SeqCst);
            c_b.get_or_build_base_deep_bounds(
                target_u,
                true,
                Some(&fc),
                f64::INFINITY,
                &AtomicBool::new(false),
                None,
                &AtomicBool::new(false),
            )
        });
        while !follower_started.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(5));

        let t_cancel = Instant::now();
        follower_cancel.store(true, Ordering::SeqCst);
        let b_res = follower.join().expect("follower join");
        let cancel_ms = t_cancel.elapsed().as_secs_f64() * 1000.0;
        assert!(b_res.is_none(), "cancelled follower must return None");
        assert!(
            cancel_ms < 100.0,
            "cancelled follower should wake quickly while leader is still running (took {cancel_ms:.2}ms)"
        );

        // Now release Leader A; it must succeed cleanly with compute_count == 1.
        signal_true(&release);
        let a_bounds = leader
            .join()
            .expect("leader join")
            .expect("leader must succeed unaffected by follower cancel");
        assert_eq!(a_bounds.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(a_bounds.base_ub4(), ref_bounds.base_ub4());
        assert_eq!(closure.base_deep_compute_count(), 1);
    }
}

/// C10 P0-3 contract test: when 4 concurrent callers hit `get_or_build_base_deep_bounds` on the
/// same `(target_u, need_ub4)` across all 4 worker threads of a 4-thread `rayon::ThreadPool`,
/// waiting followers cooperatively yield via `rayon::yield_now()` so concurrent `par_iter` work
/// on the exact same 4-thread pool completes with ZERO starvation/deadlock while preserving
/// `base_deep_compute_count() == 1`, `Arc::ptr_eq == true`, fast cancel/abort wakeup, and clean
/// Rayon leader-cancel takeover.
#[test]
fn c10_p0_3_base_deep_single_flight_rayon_4_threads_no_starvation() {
    let pool = Arc::new(
        rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .thread_name(|i| format!("c10-p0-3-hot-{i}"))
            .build()
            .expect("build 4-thread rayon pool"),
    );

    // Reference ground-truth bounds on an uncontended fresh table.
    let (ref_closure, target_u) = build_dense_single_flight_closure();
    let ref_bounds = ref_closure
        .get_or_build_base_deep_bounds(
            target_u,
            true,
            None,
            f64::INFINITY,
            &AtomicBool::new(false),
            None,
            &AtomicBool::new(false),
        )
        .expect("reference bounds");

    // -------------------------------------------------------------------------
    // Phase 1: All 4 threads of the 4-thread pool enter `get_or_build_base_deep_bounds` on the
    // same `(target_u, true)` simultaneously (1 leader paused at `GateClock` + 3 waiting
    // followers). While the leader remains paused, a `par_iter` workload runs on the SAME
    // 4-thread pool — impossible to finish without cooperative `rayon::yield_now()`!
    // -------------------------------------------------------------------------
    {
        let (closure, _) = build_dense_single_flight_closure();
        assert_eq!(closure.base_deep_compute_count(), 0);

        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let leader_tid = Arc::new(AtomicUsize::new(usize::MAX));
        let worker_mask = Arc::new(AtomicUsize::new(0));
        let (caller_tx, caller_rx) = mpsc::channel();

        // Spawn leader on the 4-thread pool and wait until it enters `compute_base_ub3`.
        {
            let c = Arc::clone(&closure);
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            let lt = Arc::clone(&leader_tid);
            let wm = Arc::clone(&worker_mask);
            let tx = caller_tx.clone();
            pool.spawn(move || {
                let tid = rayon::current_thread_index().expect("leader must run in rayon pool");
                lt.store(tid, Ordering::SeqCst);
                wm.fetch_or(1 << tid, Ordering::SeqCst);
                let clock = GateClock::new(2, false, e, r);
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    10_000.0,
                    &AtomicBool::new(false),
                    Some(&clock),
                    &AtomicBool::new(false),
                );
                let _ = tx.send((0usize, res));
            });
        }

        assert!(
            wait_until_true(&entered, Duration::from_secs(5)),
            "leader did not reach compute_base_ub3 in time"
        );
        let paused_leader_tid = leader_tid.load(Ordering::SeqCst);
        assert!(paused_leader_tid < 4);
        assert_eq!(closure.base_deep_compute_count(), 1);

        // Pin all 3 remaining Rayon worker threads behind a 4-party barrier (3 followers + main
        // thread) so all 4 distinct worker threads enter `get_or_build_base_deep_bounds` together
        // without one worker stealing a sibling follower task before the barrier releases.
        let followers_barrier = Arc::new(Barrier::new(4));
        for idx in 1..=3usize {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&followers_barrier);
            let wm = Arc::clone(&worker_mask);
            let tx = caller_tx.clone();
            pool.spawn(move || {
                let tid = rayon::current_thread_index().expect("follower must run in rayon pool");
                wm.fetch_or(1 << tid, Ordering::SeqCst);
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    f64::INFINITY,
                    &AtomicBool::new(false),
                    None,
                    &AtomicBool::new(false),
                );
                let _ = tx.send((idx, res));
            });
        }

        followers_barrier.wait();
        assert_eq!(
            worker_mask.load(Ordering::SeqCst),
            0b1111,
            "all 4 distinct Rayon worker threads must be occupied by the 4 base_deep callers"
        );
        // Give the 3 followers a brief moment to enter the single-flight cooperative wait loop.
        thread::sleep(Duration::from_millis(10));
        assert_eq!(closure.base_deep_compute_count(), 1);

        // Submit a parallel `par_iter` workload onto the EXACT SAME 4-thread pool while the
        // leader is STILL paused and all 3 other pool workers are waiting in single-flight!
        let par_pool = Arc::clone(&pool);
        let par_worker_mask = Arc::new(AtomicUsize::new(0));
        let pwm = Arc::clone(&par_worker_mask);
        let (par_tx, par_rx) = mpsc::channel();
        let par_handle = thread::spawn(move || {
            let sum: u64 = par_pool.install(|| {
                (1usize..4097usize)
                    .into_par_iter()
                    .with_max_len(16)
                    .map(|x| {
                        let x = x as u64;
                        let tid =
                            rayon::current_thread_index().expect("par_iter must run in rayon pool");
                        pwm.fetch_or(1 << tid, Ordering::Relaxed);
                        let mut mix = x;
                        for _ in 0..64 {
                            mix = mix.wrapping_mul(6364136223846793005).wrapping_add(1);
                        }
                        std::hint::black_box(mix);
                        x
                    })
                    .sum()
            });
            let _ = par_tx.send(sum);
        });

        let par_sum = match par_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(sum) => sum,
            Err(_) => {
                // Unblock leader before panicking so test teardown exits cleanly.
                signal_true(&release);
                panic!(
                    "par_iter starved/deadlocked on 4-thread Rayon pool while 4 callers waited on \
                     get_or_build_base_deep_bounds single-flight"
                );
            }
        };
        par_handle.join().expect("par_iter helper thread join");

        assert_eq!(
            par_sum,
            4096u64 * 4097u64 / 2,
            "par_iter must compute exact result while single-flight followers yield cooperatively"
        );
        let par_mask = par_worker_mask.load(Ordering::SeqCst);
        assert_ne!(
            par_mask, 0,
            "par_iter must have executed on cooperatively yielding Rayon worker threads"
        );
        assert_eq!(
            par_mask & (1 << paused_leader_tid),
            0,
            "paused leader worker must still be blocked at GateClock while followers ran par_iter"
        );
        assert_eq!(
            closure.base_deep_compute_count(),
            1,
            "no follower may start a duplicate compute while leader is still in flight"
        );

        // Release the leader and verify all 4 callers share the exact same Arc with compute == 1.
        signal_true(&release);

        let mut results = vec![None; 4];
        for _ in 0..4 {
            let (idx, res) = caller_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("all 4 callers must finish promptly after leader release");
            results[idx] = Some(res.expect("caller must return Some(BaseDeepTargetBounds)"));
        }

        assert_eq!(
            closure.base_deep_compute_count(),
            1,
            "expected exactly 1 compute across 4 concurrent Rayon callers"
        );
        let leader_arc = results[0].as_ref().expect("leader arc");
        for (idx, res_opt) in results.iter().enumerate().skip(1) {
            let arc = res_opt.as_ref().expect("follower arc");
            assert!(
                Arc::ptr_eq(leader_arc, arc),
                "Rayon follower {idx} must share exact same Arc<BaseDeepTargetBounds> as leader"
            );
        }
        assert_eq!(leader_arc.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(leader_arc.base_ub4(), ref_bounds.base_ub4());
    }

    // -------------------------------------------------------------------------
    // Phase 2: Fast cancel & memory-limit abort wakeup on Rayon followers without aborting the
    // leader or surviving followers.
    // -------------------------------------------------------------------------
    {
        let (closure, _) = build_dense_single_flight_closure();
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let (leader_tx, leader_rx) = mpsc::channel();

        {
            let c = Arc::clone(&closure);
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            pool.spawn(move || {
                let clock = GateClock::new(2, false, e, r);
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    10_000.0,
                    &AtomicBool::new(false),
                    Some(&clock),
                    &AtomicBool::new(false),
                );
                let _ = leader_tx.send(res);
            });
        }
        assert!(wait_until_true(&entered, Duration::from_secs(5)));

        let followers_barrier = Arc::new(Barrier::new(4));
        let cancel_f1 = Arc::new(AtomicBool::new(false));
        let mem_hit_f2 = Arc::new(AtomicBool::new(false));
        let (f1_tx, f1_rx) = mpsc::channel();
        let (f2_tx, f2_rx) = mpsc::channel();
        let (f3_tx, f3_rx) = mpsc::channel();

        // Follower 1: cancelled via `cancel_flag`.
        {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&followers_barrier);
            let cf = Arc::clone(&cancel_f1);
            pool.spawn(move || {
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    Some(&cf),
                    f64::INFINITY,
                    &AtomicBool::new(false),
                    None,
                    &AtomicBool::new(false),
                );
                let _ = f1_tx.send(res);
            });
        }
        // Follower 2: aborted via `memory_limit_hit_flag`.
        {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&followers_barrier);
            let mf = Arc::clone(&mem_hit_f2);
            pool.spawn(move || {
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    f64::INFINITY,
                    &AtomicBool::new(false),
                    None,
                    &mf,
                );
                let _ = f2_tx.send(res);
            });
        }
        // Follower 3: remains alive and waits for leader completion.
        {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&followers_barrier);
            pool.spawn(move || {
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    f64::INFINITY,
                    &AtomicBool::new(false),
                    None,
                    &AtomicBool::new(false),
                );
                let _ = f3_tx.send(res);
            });
        }

        followers_barrier.wait();
        thread::sleep(Duration::from_millis(10));

        // Cancel Follower 1 -> must wake fast and return None without disturbing leader.
        let t_cancel = Instant::now();
        cancel_f1.store(true, Ordering::SeqCst);
        let f1_res = f1_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("cancelled Rayon follower must return promptly");
        let cancel_ms = t_cancel.elapsed().as_secs_f64() * 1000.0;
        assert!(f1_res.is_none(), "cancelled Rayon follower must return None");
        assert!(
            cancel_ms < 100.0,
            "cancelled Rayon follower should wake quickly (took {cancel_ms:.2}ms)"
        );

        // Trip `memory_limit_hit_flag` on Follower 2 -> must wake fast and return None.
        let t_mem = Instant::now();
        mem_hit_f2.store(true, Ordering::SeqCst);
        let f2_res = f2_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("memory-aborted Rayon follower must return promptly");
        let mem_ms = t_mem.elapsed().as_secs_f64() * 1000.0;
        assert!(
            f2_res.is_none(),
            "memory-aborted Rayon follower must return None"
        );
        assert!(
            mem_ms < 100.0,
            "memory-aborted Rayon follower should wake quickly (took {mem_ms:.2}ms)"
        );

        // Also verify `deadline_at_ms` expiry via `deadline_expired_with_clock` wakes a Rayon
        // follower promptly and sets `deadline_hit_flag` without disturbing the leader.
        struct AtomicClock(Arc<AtomicU64>);
        impl RuntimeClock for AtomicClock {
            fn now_unix_ms(&self) -> u64 {
                self.0.load(Ordering::SeqCst)
            }
        }
        let clock_ms = Arc::new(AtomicU64::new(1_000));
        let deadline_hit_f4 = Arc::new(AtomicBool::new(false));
        let f4_barrier = Arc::new(Barrier::new(2));
        let (f4_tx, f4_rx) = mpsc::channel();
        {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&f4_barrier);
            let cm = Arc::clone(&clock_ms);
            let dh = Arc::clone(&deadline_hit_f4);
            pool.spawn(move || {
                let clock = AtomicClock(cm);
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    5_000.0,
                    &dh,
                    Some(&clock),
                    &AtomicBool::new(false),
                );
                let _ = f4_tx.send(res);
            });
        }
        f4_barrier.wait();
        thread::sleep(Duration::from_millis(5));
        let t_dl = Instant::now();
        clock_ms.store(5_000, Ordering::SeqCst);
        let f4_res = f4_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("deadline-expired Rayon follower must return promptly");
        let dl_ms = t_dl.elapsed().as_secs_f64() * 1000.0;
        assert!(
            f4_res.is_none(),
            "deadline-expired Rayon follower must return None"
        );
        assert!(
            deadline_hit_f4.load(Ordering::SeqCst),
            "deadline_hit_flag must be set on deadline expiry"
        );
        assert!(
            dl_ms < 100.0,
            "deadline-expired Rayon follower should wake quickly (took {dl_ms:.2}ms)"
        );

        // Release leader -> leader and surviving Follower 3 both succeed with `Arc::ptr_eq` and
        // `base_deep_compute_count() == 1`.
        signal_true(&release);
        let leader_arc = leader_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("leader recv")
            .expect("leader must succeed unaffected by follower cancels");
        let f3_arc = f3_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("surviving follower recv")
            .expect("surviving follower must receive leader bounds");
        assert!(Arc::ptr_eq(&leader_arc, &f3_arc));
        assert_eq!(closure.base_deep_compute_count(), 1);
        assert_eq!(leader_arc.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(leader_arc.base_ub4(), ref_bounds.base_ub4());
    }

    // -------------------------------------------------------------------------
    // Phase 3: Leader cancels mid-build inside the 4-thread Rayon pool -> cooperatively waiting
    // Rayon follower wakes cleanly, takes over leadership, and computes bit-exact bounds.
    // -------------------------------------------------------------------------
    {
        let (closure, _) = build_dense_single_flight_closure();
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let leader_cancel = Arc::new(AtomicBool::new(false));
        let (leader_tx, leader_rx) = mpsc::channel();
        let (follower_tx, follower_rx) = mpsc::channel();

        {
            let c = Arc::clone(&closure);
            let e = Arc::clone(&entered);
            let r = Arc::clone(&release);
            let lc = Arc::clone(&leader_cancel);
            pool.spawn(move || {
                let clock = GateClock::new(2, false, e, r);
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    Some(&lc),
                    10_000.0,
                    &AtomicBool::new(false),
                    Some(&clock),
                    &AtomicBool::new(false),
                );
                let _ = leader_tx.send(res);
            });
        }
        assert!(wait_until_true(&entered, Duration::from_secs(5)));

        let barrier = Arc::new(Barrier::new(2));
        {
            let c = Arc::clone(&closure);
            let b = Arc::clone(&barrier);
            pool.spawn(move || {
                b.wait();
                let res = c.get_or_build_base_deep_bounds(
                    target_u,
                    true,
                    None,
                    f64::INFINITY,
                    &AtomicBool::new(false),
                    None,
                    &AtomicBool::new(false),
                );
                let _ = follower_tx.send(res);
            });
        }
        barrier.wait();
        thread::sleep(Duration::from_millis(10));

        leader_cancel.store(true, Ordering::SeqCst);
        signal_true(&release);

        assert!(
            leader_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("leader recv")
                .is_none(),
            "cancelled Rayon leader must return None"
        );
        let takeover_bounds = follower_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("follower takeover recv")
            .expect("Rayon follower must cleanly take over leadership after leader cancel");
        assert_eq!(takeover_bounds.base_ub3(), ref_bounds.base_ub3());
        assert_eq!(takeover_bounds.base_ub4(), ref_bounds.base_ub4());
        assert_eq!(closure.base_deep_compute_count(), 2);
    }
}

fn assert_joint_edge_bit_exact(slot: usize, a: &JointEdge, b: &JointEdge) {
    assert_eq!(a.from, b.from, "slot {slot} from");
    assert_eq!(a.to, b.to, "slot {slot} to");
    assert_eq!(a.pool, b.pool, "slot {slot} pool");
    assert_eq!(a.has_value, b.has_value, "slot {slot} has_value");
    assert_eq!(a.has_val, b.has_val, "slot {slot} has_val");
    assert_eq!(a.is_protocol, b.is_protocol, "slot {slot} is_protocol");
    assert_eq!(a.rate_n.start, b.rate_n.start, "slot {slot} rate_n.start");
    assert_eq!(a.rate_n.end, b.rate_n.end, "slot {slot} rate_n.end");
    assert_eq!(a.rate_d.start, b.rate_d.start, "slot {slot} rate_d.start");
    assert_eq!(a.rate_d.end, b.rate_d.end, "slot {slot} rate_d.end");
    assert_eq!(a.val_n.start, b.val_n.start, "slot {slot} val_n.start");
    assert_eq!(a.val_n.end, b.val_n.end, "slot {slot} val_n.end");
    assert_eq!(a.val_d.start, b.val_d.start, "slot {slot} val_d.start");
    assert_eq!(a.val_d.end, b.val_d.end, "slot {slot} val_d.end");
    assert_eq!(
        a.val_float.to_bits(),
        b.val_float.to_bits(),
        "slot {slot} val_float bits"
    );
    assert_eq!(a.val_exact_only, b.val_exact_only, "slot {slot} val_exact_only");
    assert_eq!(
        a.quote_float.to_bits(),
        b.quote_float.to_bits(),
        "slot {slot} quote_float bits"
    );
    assert_eq!(
        a.quote_exact_only, b.quote_exact_only,
        "slot {slot} quote_exact_only"
    );
}

#[test]
fn pure_rebuild_from_block_snapshot_bit_exact_parity_vs_build() {
    // Tokens: WETH, Address::ZERO (native ETH), 36 mid/hub tokens, plus unmarked & huge-mark tokens.
    let mut tokens = vec![WETH, Address::ZERO];
    for i in 1..=38u16 {
        tokens.push(tok(i));
    }

    let mut static_records: Vec<StaticEdgeRecord> = Vec::new();
    let mut explicit_specs: Vec<UnifiedEdgeSpec> = Vec::new();
    let mut sharded_quotes = ShardedQuoteMap::new();
    let mut explicit_quotes: HashMap<String, (U256, U256)> = HashMap::new();
    let mut disabled_edge_ids = BTreeSet::new();
    let mut standby_edge_ids = BTreeSet::new();
    let mut public_quote_edge_ids = BTreeSet::new();

    let mut pool_counter = 1u32;
    let mut push_edge = |token_in: Address,
                         token_out: Address,
                         amt_in: U256,
                         amt_out: U256,
                         is_protocol: bool,
                         is_standby: bool,
                         conversion: bool,
                         is_disabled: bool,
                         singleton_suffix: bool| {
        let p_idx = pool_counter;
        pool_counter += 1;
        let p_addr = pool_addr(p_idx);
        let instance_key = if singleton_suffix {
            format!("{p_addr:#x}:pool-{p_idx}")
        } else {
            format!("pool-{p_idx}")
        };
        let state_resource_key = format!("state-{p_idx}");
        let eid = format!("e-{p_idx}");

        let rec = StaticEdgeRecord {
            edge_id: eid.clone(),
            pool_address: p_addr,
            instance_key: instance_key.clone(),
            token_in,
            token_out,
            state_resource_key: state_resource_key.clone(),
            conflict_resources: vec![instance_key.clone()],
            is_standby,
            is_protocol,
            conversion,
            leaves_standing_position: false,
            slot_kind: String::new(),
            protocol_action: None,
            edge_kind: String::new(),
        };
        static_records.push(rec);

        let mut resources = vec![state_resource_key.clone()];
        if !resources.contains(&instance_key) {
            resources.push(instance_key.clone());
        }
        if !instance_key.contains(':') {
            let pool_hex = format!("{p_addr:#x}");
            if !resources.contains(&pool_hex) {
                resources.push(pool_hex);
            }
        }
        explicit_specs.push(UnifiedEdgeSpec {
            edge_id: eid.clone(),
            pool_address: p_addr,
            instance_key: instance_key.clone(),
            token_in,
            token_out,
            state_resource_key,
            resources,
            conflict_resources: vec![instance_key],
            is_protocol,
            is_standby,
            conversion,
            leaves_standing_position: false,
            depth_score: None,
        });

        sharded_quotes.insert(
            eid.clone(),
            EdgeQuoteEntry {
                amount_in_raw: amt_in,
                amount_out_raw: amt_out,
            },
        );
        explicit_quotes.insert(eid.clone(), (amt_in, amt_out));
        if is_disabled {
            disabled_edge_ids.insert(eid.clone());
        }
        if is_standby {
            standby_edge_ids.insert(eid.clone());
        } else {
            public_quote_edge_ids.insert(eid);
        }
    };

    // 1. Construct > 35 distinct profitable 2-hop, 3-hop, and 4-hop WETH cycles across varied
    //    U256 bit-widths (<= 60b, 61..64b, 65..128b, 129..256b) to exercise both stack arithmetic
    //    AND 28-seat R3a selection with 12/5 pure hop floors!
    let base_in = U256::from(1_000_000_000_000_000_000u128); // 1e18 (60 bits)
    for k in 0..20usize {
        let mid = tokens[2 + (k % 12)];
        // Leg 1: WETH -> mid (slightly varied rates so spreads are strictly ordered)
        let out1 = base_in + U256::from((k as u128 + 1) * 5_000_000_000_000_000u128);
        push_edge(WETH, mid, base_in, out1, false, false, true, false, false);
        // Leg 2: mid -> WETH
        let out2 = base_in + U256::from((k as u128 + 2) * 4_000_000_000_000_000u128);
        push_edge(mid, WETH, base_in, out2, false, false, true, false, k % 3 == 0);
    }

    // 3-hop and 4-hop profitable cycles (including native ETH Address::ZERO and protocol edge).
    for k in 0..16usize {
        let t1 = tokens[2 + (k % 10)];
        let t2 = tokens[12 + (k % 10)];
        let t3 = tokens[22 + (k % 8)];
        let out_a = base_in + U256::from((k as u128 + 3) * 3_000_000_000_000_000u128);
        push_edge(WETH, t1, base_in, out_a, false, false, true, false, false);
        push_edge(t1, t2, base_in, out_a, k == 0, false, true, false, false);
        push_edge(t2, WETH, base_in, out_a, false, false, true, false, false);
        push_edge(t2, t3, base_in, out_a, false, false, true, false, false);
        push_edge(t3, WETH, base_in, out_a, false, false, true, false, false);
    }

    // Native ETH (Address::ZERO) cycle
    push_edge(
        WETH,
        Address::ZERO,
        base_in,
        base_in + U256::from(20_000_000_000_000_000u128),
        false,
        false,
        true,
        false,
        false,
    );
    push_edge(
        Address::ZERO,
        WETH,
        base_in,
        base_in + U256::from(20_000_000_000_000_000u128),
        false,
        false,
        true,
        false,
        false,
    );

    // Edge-case U256 bit-widths: 1, 2^32-1, 2^32, 2^59, 2^60, 2^60+1, 2^64-1, 2^64, 2^65+99,
    // 2^128-1, 2^196+777, U256::MAX (testing bit-exact stack u256/limb extraction & ratio!).
    let boundary_amounts: &[(U256, U256)] = &[
        (U256::from(1u64), U256::from(2u64)),
        (U256::from(u32::MAX), U256::from(1u64 << 32)),
        (U256::from(1u64 << 59), U256::from((1u64 << 60) - 1)),
        (U256::from(1u64 << 60), U256::from((1u64 << 60) + 1)),
        (U256::from(u64::MAX), U256::from(1u128 << 64)),
        (
            (U256::from(1u64) << 65) + U256::from(99u64),
            (U256::from(1u64) << 128) - U256::from(1u64),
        ),
        (
            (U256::from(1u64) << 196) + U256::from(777u64),
            U256::MAX,
        ),
    ];
    for (idx, &(ai, ao)) in boundary_amounts.iter().enumerate() {
        let t_a = tokens[30 + (idx % 4)];
        let t_b = tokens[34 + (idx % 4)];
        push_edge(t_a, t_b, ai, ao, false, false, true, false, false);
        push_edge(t_b, t_a, ao, ai, false, false, true, false, false);
    }

    // Blocked edges: disabled, standby, non-conversion, and zero-quote edges.
    push_edge(WETH, tokens[2], base_in, base_in * U256::from(2u64), false, false, true, true, false);
    push_edge(WETH, tokens[3], base_in, base_in * U256::from(2u64), false, true, true, false, false);
    push_edge(WETH, tokens[4], base_in, base_in * U256::from(2u64), false, false, false, false, false);
    push_edge(WETH, tokens[5], U256::ZERO, base_in, false, false, true, false, false);
    push_edge(WETH, tokens[6], base_in, U256::ZERO, false, false, true, false, false);

    // Token marks: mix of 1:1, multi-limb (>128-bit), unmarked tokens (tokens[36..]),
    // an invalid mark (filtered out), and a >1024-bit giant mark exercising the fallback path!
    let mut token_marks: BTreeMap<Address, TokenMarkRate> = BTreeMap::new();
    token_marks.insert(WETH, TokenMarkRate::one());
    for (i, &t) in tokens.iter().enumerate().take(34).skip(2) {
        let num = BigUint::from(1_000_000_000_000_000_000u128 + (i as u128) * 123_456_789_012_345u128);
        let den = BigUint::from(1_000_000_000_000_000_000u128 + (i as u128) * 98_765_432_109_876u128);
        token_marks.insert(t, TokenMarkRate { num, den });
    }
    // Giant >512-bit marks on tokens[34] and tokens[35] so `rn * m_out.num * m_in.den` exceeds 1024 bits!
    let giant_num: BigUint = (BigUint::from(1u32) << 600u32) + BigUint::from(0xdead_beef_u64);
    let giant_den: BigUint = (BigUint::from(1u32) << 599u32) + BigUint::from(0xcafe_babe_u64);
    token_marks.insert(
        tokens[34],
        TokenMarkRate {
            num: giant_num.clone(),
            den: giant_den.clone(),
        },
    );
    token_marks.insert(
        tokens[35],
        TokenMarkRate {
            num: giant_den,
            den: giant_num,
        },
    );
    // tokens[36..40] intentionally left unmarked (`has_val == false`, `has_value == true`)!

    let topo = StaticTopology::build(
        1,
        "c9-parity-fp",
        B256::repeat_byte(0x42),
        static_records,
    );
    let quote_overlay = Arc::new(QuoteOverlay {
        block_number: 26_708_661,
        block_hash: B256::repeat_byte(0x99),
        quotes: sharded_quotes,
        changed_edge_ids: BTreeSet::new(),
        removed_edge_ids: BTreeSet::new(),
        disabled_edge_ids: disabled_edge_ids.clone(),
        token_to_weth_ratios: token_marks.clone(),
        force_refresh_edge_ids: BTreeSet::new(),
    });
    let snapshot = BlockSnapshot {
        execution_epoch: 1,
        graph_generation: 1,
        block_number: 26_708_661,
        block_hash: B256::repeat_byte(0x99),
        parent_hash: B256::repeat_byte(0x88),
        timestamp_sec: 1_750_000_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 30_000_000,
        gas_used: 15_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay,
    };

    // Build via optimized `UnifiedEnumTable::from_block_snapshot` vs explicit `UnifiedEnumTable::build`.
    let snap_tbl = UnifiedEnumTable::from_block_snapshot(&snapshot, WETH, true)
        .expect("from_block_snapshot");
    let build_tbl = UnifiedEnumTable::build(UnifiedTableBuildInput {
        static_topology: Some(Arc::clone(&topo)),
        edges: explicit_specs,
        base_quotes: explicit_quotes.clone(),
        token_marks: token_marks.clone(),
        base_disabled_edge_ids: disabled_edge_ids,
        standby_edge_ids,
        public_quote_edge_ids,
        weth_address: WETH,
        hop_tokens_per_step: 0,
        allow_protocol_repeats: true,
        initial_hub_tokens: vec![WETH],
    })
    .expect("explicit build");

    // 1. Bit-exact `base_quotes()` and `base_marks()` parity.
    assert_eq!(snap_tbl.base_quotes(), build_tbl.base_quotes());
    assert_eq!(snap_tbl.base_marks(), build_tbl.base_marks());
    assert_eq!(snap_tbl.edge_count(), build_tbl.edge_count());

    // 2. Bit-exact `JointEdge` + `bigint_words` parity AND verification against naive `BigUint` math!
    {
        let s_snap = snap_tbl.session().read().unwrap();
        let s_build = build_tbl.session().read().unwrap();
        assert_eq!(s_snap.bigint_words(), s_build.bigint_words());
        assert_eq!(s_snap.edges().len(), s_build.edges().len());
        let words = s_snap.bigint_words();
        for (slot, (ea, eb)) in s_snap.edges().iter().zip(s_build.edges().iter()).enumerate() {
            assert_joint_edge_bit_exact(slot, ea, eb);

            // Independently cross-check EVERY quoted edge's `rate_n`, `rate_d`, `val_n`, `val_d`,
            // `quote_float`, and `val_float` against naive reference `BigUint::from_bytes_be` +
            // `fast_positive_ratio_float`!
            if ea.has_value {
                let eid = snap_tbl.slot_edge_id(slot as u32).expect("eid");
                let (ai, ao) = snap_tbl.base_quote(eid).expect("base quote");
                let rn_ref = u256_to_biguint_ref(ao);
                let rd_ref = u256_to_biguint_ref(ai);
                assert_eq!(
                    &words[ea.rate_n.start as usize..ea.rate_n.end as usize],
                    rn_ref.to_u32_digits().as_slice(),
                    "slot {slot} rate_n words mismatch vs reference BigUint"
                );
                assert_eq!(
                    &words[ea.rate_d.start as usize..ea.rate_d.end as usize],
                    rd_ref.to_u32_digits().as_slice(),
                    "slot {slot} rate_d words mismatch vs reference BigUint"
                );
                let qf_raw = fast_positive_ratio_float(&rn_ref, &rd_ref);
                let qf_ref = if qf_raw.is_finite() && qf_raw > 0.0 {
                    qf_raw
                } else {
                    f64::NAN
                };
                assert_eq!(
                    ea.quote_float.to_bits(),
                    qf_ref.to_bits(),
                    "slot {slot} quote_float bits mismatch vs reference fast_positive_ratio_float"
                );

                let tin = snap_tbl.token_addr(ea.from).expect("tin");
                let tout = snap_tbl.token_addr(ea.to).expect("tout");
                match (snap_tbl.base_marks().get(&tin), snap_tbl.base_marks().get(&tout)) {
                    (Some(m_in), Some(m_out)) if m_in.is_valid() && m_out.is_valid() => {
                        let vn_ref = &rn_ref * &m_out.num * &m_in.den;
                        let vd_ref = &rd_ref * &m_out.den * &m_in.num;
                        assert_eq!(
                            &words[ea.val_n.start as usize..ea.val_n.end as usize],
                            vn_ref.to_u32_digits().as_slice(),
                            "slot {slot} val_n words mismatch vs reference BigUint"
                        );
                        assert_eq!(
                            &words[ea.val_d.start as usize..ea.val_d.end as usize],
                            vd_ref.to_u32_digits().as_slice(),
                            "slot {slot} val_d words mismatch vs reference BigUint"
                        );
                        let vf_raw = fast_positive_ratio_float(&vn_ref, &vd_ref);
                        let vf_ref = if vf_raw.is_finite() && vf_raw > 0.0 {
                            vf_raw
                        } else {
                            f64::NAN
                        };
                        assert!(ea.has_val);
                        assert_eq!(
                            ea.val_float.to_bits(),
                            vf_ref.to_bits(),
                            "slot {slot} val_float bits mismatch vs reference fast_positive_ratio_float"
                        );
                    }
                    _ => {
                        assert!(!ea.has_val);
                        assert_eq!(ea.val_float.to_bits(), 1.0_f64.to_bits());
                    }
                }
            }
        }
    }

    // 3. Bit-exact `hub_ids` and `BaseDeepTargetBounds` parity!
    let c_snap = snap_tbl.load_closure().expect("snap closure");
    let c_build = build_tbl.load_closure().expect("build closure");
    assert_eq!(
        c_snap.hub_tokens(),
        c_build.hub_tokens(),
        "hub_ids must be bit-exact identical between from_block_snapshot and build"
    );
    assert!(
        c_snap.hub_tokens().len() > 1,
        "expected hub ranking to populate top core liquidity hubs beyond WETH"
    );
    let weth_tid = snap_tbl.token_id(&WETH).expect("weth tid");
    let bd_snap = c_snap
        .get_or_build_base_deep_bounds(
            weth_tid,
            true,
            None,
            f64::INFINITY,
            &AtomicBool::new(false),
            None,
            &AtomicBool::new(false),
        )
        .expect("snap deep bounds");
    let bd_build = c_build
        .get_or_build_base_deep_bounds(
            weth_tid,
            true,
            None,
            f64::INFINITY,
            &AtomicBool::new(false),
            None,
            &AtomicBool::new(false),
        )
        .expect("build deep bounds");
    assert_eq!(bd_snap.base_ub3(), bd_build.base_ub3());
    assert_eq!(bd_snap.base_ub4(), bd_build.base_ub4());

    // 4. Bit-exact candidates (`BlockScan` AND `OverlayAnchored`) and 28-seat selection parity!
    let funding_ids = snap_tbl.funding_token_ids(&[WETH]);
    assert_eq!(funding_ids, build_tbl.funding_token_ids(&[WETH]));

    let ov_input = FrameOverlayInput {
        active_quotes: vec![EdgeQuote::new(
            "e-1",
            base_in,
            base_in + U256::from(80_000_000_000_000_000u128),
        )],
        ..Default::default()
    };
    let ov_snap = snap_tbl.build_frame_overlay(&ov_input).expect("snap ov");
    let ov_build = build_tbl.build_frame_overlay(&ov_input).expect("build ov");
    assert_eq!(ov_snap.admitted_edges, ov_build.admitted_edges);
    assert_eq!(ov_snap.disabled_slots, ov_build.disabled_slots);

    for use_overlay in [false, true] {
        let run = |tbl: &UnifiedEnumTable, ov: &mev_graph_enum::FrameOverlayLayer| {
            let mode = if use_overlay {
                UnifiedEnumMode::OverlayAnchored {
                    overlay: ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                }
            } else {
                UnifiedEnumMode::BlockScan { signal_pairs: None }
            };
            let enum_res = UnifiedEnumKernel::enumerate(
                tbl,
                UnifiedEnumQuery {
                    mode,
                    funding_tokens: &funding_ids,
                    funding_empty: false,
                    min_spread_bps: 1.0,
                    max_hops: DEFAULT_UNIFIED_MAX_HOPS,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: Some(DEFAULT_UNIFIED_RAW_SEARCH_CAP),
                    threads: 4,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    deadline_at_ms: f64::INFINITY,
                    cancel_flag: None,
                    clock: None,
                },
            )
            .expect("enumerate");

            let empty_rejected = HashSet::new();
            let seat_res = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
                cycles: &enum_res.cycles,
                index: tbl.topology_index(),
                active_quotes: &ov.active_quote_map,
                base_quotes: tbl.base_quotes(),
                token_marks: tbl.base_marks(),
                extra_marks: &ov.extra_marks,
                weth_address: WETH,
                disabled_edge_ids: &ov.effective_disabled,
                rejected_pool_instance_keys: &empty_rejected,
                touched_instance_keys: &ov.touched_instance_keys,
                incumbent_route_edge_ids: None,
                max_cycles: DEFAULT_UNIFIED_MAX_SEATS,
                distinct_scan_cap: DEFAULT_UNIFIED_SCAN_CAP,
                multi_cycle_packing_enabled: true,
                requested_fine_top_k: None,
                use_two_sided_capacity: false,
            });
            (enum_res, seat_res)
        };

        let (res_snap, seats_snap) = run(&snap_tbl, &ov_snap);
        let (res_build, seats_build) = run(&build_tbl, &ov_build);

        assert!(
            !res_snap.cycles.is_empty(),
            "expected non-empty cycles (use_overlay={use_overlay})"
        );
        assert_eq!(res_snap.cycles.len(), res_build.cycles.len());
        for (idx, (ca, cb)) in res_snap.cycles.iter().zip(res_build.cycles.iter()).enumerate() {
            assert_eq!(ca.edge_slots, cb.edge_slots, "cycle {idx} edge_slots");
            assert_eq!(ca.edge_ids, cb.edge_ids, "cycle {idx} edge_ids");
            assert_eq!(ca.hops, cb.hops, "cycle {idx} hops");
            assert_eq!(
                ca.spread_bps.to_bits(),
                cb.spread_bps.to_bits(),
                "cycle {idx} spread_bps"
            );
            assert_eq!(ca.spread_num, cb.spread_num, "cycle {idx} spread_num");
            assert_eq!(ca.spread_den, cb.spread_den, "cycle {idx} spread_den");
        }

        let sel_a = &seats_snap.finalized.selected_seats;
        let sel_b = &seats_build.finalized.selected_seats;
        assert!(
            !sel_a.is_empty(),
            "expected non-empty 28-seat selection (use_overlay={use_overlay})"
        );
        if !use_overlay {
            assert_eq!(
                sel_a.len(),
                DEFAULT_UNIFIED_MAX_SEATS,
                "BlockScan should saturate all 28 seats in parity graph"
            );
        }
        assert_eq!(sel_a.len(), sel_b.len());
        assert_eq!(
            seats_snap.distinct_pool_count,
            seats_build.distinct_pool_count
        );
        assert_eq!(
            seats_snap.incumbent_explicitly_invalidated,
            seats_build.incumbent_explicitly_invalidated
        );
        assert_eq!(seats_snap.recorded_facts, seats_build.recorded_facts);
        assert_eq!(
            seats_snap.ranked_candidates.len(),
            seats_build.ranked_candidates.len()
        );
        for (idx, (sa, sb)) in sel_a.iter().zip(sel_b.iter()).enumerate() {
            assert_eq!(sa.edge_ids, sb.edge_ids, "seat {idx} edge_ids");
            assert_eq!(
                sa.spread_bps.to_bits(),
                sb.spread_bps.to_bits(),
                "seat {idx} spread_bps"
            );
        }
    }
}
