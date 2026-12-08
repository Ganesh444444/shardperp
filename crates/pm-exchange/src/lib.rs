pub mod clob;
pub mod factory_oracle_compliance;
pub mod math;
pub mod position_manager;

#[cfg(test)]
mod tests {
    use super::clob::*;
    use super::factory_oracle_compliance::*;
    use super::math::*;
    use super::position_manager::*;

    #[test]
    fn test_bitpacked_token_id_and_three_modules() {
        let mut pm = PositionManager::default();
        pm.deposit_usdc("alice", 100.0);
        pm.deposit_usdc("bob", 100.0);

        // 1. Binary module
        pm.create_market(1, MarketSpec::Binary).unwrap();
        let (yes_t, no_t) = pm.split_binary_or_scalar("alice", 1, 10.0).unwrap();
        assert_eq!(yes_t.unpack(), (1, Some(ModuleType::Binary), 0));
        assert_eq!(no_t.unpack(), (1, Some(ModuleType::Binary), 1));
        pm.resolve_market(1, 1.0).unwrap();
        assert_eq!(pm.redeem("alice", yes_t).unwrap(), 10.0);
        assert_eq!(pm.redeem("alice", no_t).unwrap(), 0.0);

        // 2. NegRisk module (10 candidates, convert 10 NO_0 -> 10 YES on candidates 1..=9)
        pm.create_market(2, MarketSpec::NegRisk { outcome_count: 10 })
            .unwrap();
        let (_y0, _n0) = pm.split_negrisk_pair("bob", 2, 0, 10.0).unwrap();
        let converted = pm.convert_negrisk_no_to_yes("bob", 2, 0, 10.0).unwrap();
        assert_eq!(converted.len(), 9);
        pm.resolve_market(2, 5.0).unwrap(); // Candidate 5 wins
        let yes_5 = TokenId::pack(2, ModuleType::NegRisk, 5 * 2);
        assert_eq!(pm.redeem("bob", yes_5).unwrap(), 10.0);

        // 3. Scalar module: [50_000, 100_000], settles at 75_000 -> 0.50 LONG / 0.50 SHORT
        pm.create_market(
            3,
            MarketSpec::Scalar {
                lower_bound: 50_000.0,
                upper_bound: 100_000.0,
            },
        )
        .unwrap();
        let (long_t, short_t) = pm.split_binary_or_scalar("alice", 3, 20.0).unwrap();
        pm.resolve_market(3, 75_000.0).unwrap();
        assert_eq!(pm.redeem("alice", long_t).unwrap(), 10.0);
        assert_eq!(pm.redeem("alice", short_t).unwrap(), 10.0);
    }

    #[test]
    fn test_three_path_settlement_speed_bump_and_dead_mans_switch() {
        let mut pm = PositionManager::default();
        pm.create_market(10, MarketSpec::Binary).unwrap();
        pm.deposit_usdc("mm1", 1000.0);
        pm.deposit_usdc("taker1", 1000.0);
        pm.deposit_usdc("seller1", 1000.0);

        let mut clob = ClobEngine::new(100, 0.03, 0.30, 50.0);

        // Path 2: MINT (mm1 buys YES @ 0.60, taker1 buys NO @ 0.40 -> $1.00 locked)
        clob.submit_order(
            &mut pm,
            10,
            "mm1",
            OutcomeSide::Yes,
            OrderSide::Buy,
            0.60,
            100.0,
            true,
            true,
            1_000,
        )
        .unwrap();
        clob.submit_order(
            &mut pm,
            10,
            "taker1",
            OutcomeSide::No,
            OrderSide::Buy,
            0.40,
            100.0,
            false,
            false,
            1_020,
        )
        .unwrap();

        // Speed bump active at 1050ms (< 1020 + 100ms), so no fill yet
        assert_eq!(clob.process_pending_takers(&mut pm, 1_050), 0);
        assert_eq!(clob.fills.len(), 0);

        // At 1120ms, taker executes -> MINT fill!
        assert_eq!(clob.process_pending_takers(&mut pm, 1_120), 1);
        assert_eq!(clob.fills[0].path, SettlementPath::Mint);
        assert_eq!(pm.markets[&10].vault_usdc, 100.0);

        // Path 1: COMPLEMENTARY (mm1 sells YES @ 0.62, seller1 buys YES @ 0.62)
        clob.submit_order(
            &mut pm,
            10,
            "mm1",
            OutcomeSide::Yes,
            OrderSide::Sell,
            0.62,
            40.0,
            true,
            true,
            2_000,
        )
        .unwrap();
        clob.submit_order(
            &mut pm,
            10,
            "seller1",
            OutcomeSide::Yes,
            OrderSide::Buy,
            0.62,
            40.0,
            false,
            false,
            2_010,
        )
        .unwrap();
        clob.process_pending_takers(&mut pm, 2_110);
        assert_eq!(clob.fills[1].path, SettlementPath::Complementary);

        // Path 3: MERGE (mm1 sells remaining 60 YES @ 0.60, taker1 sells 60 NO @ 0.40)
        clob.submit_order(
            &mut pm,
            10,
            "mm1",
            OutcomeSide::Yes,
            OrderSide::Sell,
            0.60,
            60.0,
            true,
            true,
            3_000,
        )
        .unwrap();
        clob.submit_order(
            &mut pm,
            10,
            "taker1",
            OutcomeSide::No,
            OrderSide::Sell,
            0.40,
            60.0,
            false,
            false,
            3_010,
        )
        .unwrap();
        clob.process_pending_takers(&mut pm, 3_110);
        assert_eq!(clob.fills[2].path, SettlementPath::Merge);
        assert!((pm.markets[&10].vault_usdc - 40.0).abs() < 1e-6);

        // Dead-Man's Switch cancels stale MM quote after > 5000ms
        clob.submit_order(
            &mut pm,
            10,
            "mm1",
            OutcomeSide::Yes,
            OrderSide::Buy,
            0.55,
            50.0,
            true,
            true,
            4_000,
        )
        .unwrap();
        assert_eq!(clob.enforce_dead_mans_switch(9_500), 1);
    }

    #[test]
    fn test_dynamic_pm_amm_invariant_and_black_scholes_digital() {
        let mut amm = DynamicPmAmm::new_balanced(1000.0, 1.0);
        assert!((amm.yes_price() - 0.5).abs() < 1e-6);
        assert!(amm.invariant_residual().abs() < 1e-9);

        let (cost, avg_px, new_p) = amm.buy_yes(100.0).unwrap();
        assert!(cost > 50.0 && cost < 60.0);
        assert!(avg_px > 0.5 && new_p > 0.5);
        assert!(amm.invariant_residual().abs() < 1e-6);

        amm.advance_time(0.25);
        assert!(amm.invariant_residual().abs() < 1e-6);

        // Black-Scholes digital option: spot == strike => 0.50
        let p_eq = black_scholes_digital_up(90_000.0, 90_000.0, 0.60, 300.0 / 31_536_000.0);
        assert!((p_eq - 0.5).abs() < 1e-6);

        // Quadratic fee peaks at p=0.50 and tapers near $0.01
        let f_mid = compute_quadratic_fee(100.0, 0.04, 0.50, 0.30, 50.0);
        let f_edge = compute_quadratic_fee(100.0, 0.04, 0.99, 0.30, 50.0);
        assert!((f_mid.taker_fee_usdc - 1.0).abs() < 1e-9);
        assert!(f_edge.taker_fee_usdc < 0.05);
    }

    #[test]
    fn test_rolling_factory_twap_oracle_rules_linter_and_compliance() {
        let mut pm = PositionManager::default();
        let mut factory = RollingCryptoFactory::new(100);
        let created = factory.ensure_upcoming_rounds(&mut pm, CryptoAsset::Btc, RollingInterval::Min5, 3000, 3);
        assert_eq!(created.len(), 4); // current + 3 upcoming

        let samples = vec![
            (2_940_000, 90_000.0),
            (2_970_000, 90_020.0),
            (3_000_000, 90_020.0),
            (3_240_000, 90_100.0),
            (3_295_000, 90_200.0),
        ];
        assert!(factory.settle_round_twap(&mut pm, 100, &samples).unwrap());

        // Conflict-checked arbitration rejects arbiter holding open position
        let mut oracle = OracleAggregator::default();
        oracle.register_market(200, MarketCategory::PoliticsSubjective);
        pm.create_market(200, MarketSpec::Binary).unwrap();
        oracle.trusted_committee.insert("arbiter_1".into());
        oracle.record_position_holder(200, "arbiter_1");

        let err = oracle
            .verify_and_resolve(
                &mut pm,
                200,
                OracleProof::CommitteeVote {
                    arbiter: "arbiter_1".into(),
                    outcome_value: 1.0,
                    appeals_window_closed: true,
                },
            )
            .unwrap_err();
        assert!(err.contains("conflict"));

        assert!(!lint_market_rules("Bad title", "probably settles soon", "http://bad").passed);
        assert!(lint_market_rules(
            "Will BTC exceed $100k by Dec 31?",
            "Resolves YES if Pyth BTC/USD 60s TWAP exceeds 100000 at 2026-12-31 23:59:59 UTC.",
            "https://pyth.network"
        )
        .passed);

        let mut guard = ComplianceGuard::new_global_crypto_native();
        assert!(guard.check_access("US", "0xabc").is_err());
        assert!(guard.check_access("CH", "0xabc").is_ok());
        let unlock = guard.request_whitelist("alice", "0xdest", 1_000);
        assert!(!guard.can_withdraw("alice", "0xdest", 1_000 + 3600));
        assert!(guard.can_withdraw("alice", "0xdest", unlock));
    }
}
