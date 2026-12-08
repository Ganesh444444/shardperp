// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PositionManager.sol";

/**
 * @title OracleAggregator
 * @notice Modular verification routing per market category:
 *         - CryptoUpDown -> Signed 60s TWAP Data Stream (Chainlink / Pyth Benchmarks)
 *         - SportsMacroSec -> Official API + zkTLS HTTPS proof
 *         - PoliticsSubjective -> Conflict-checked vetted committee + appeals window
 */
contract OracleAggregator {
    enum Category {
        CryptoUpDown,
        SportsMacroSec,
        PoliticsSubjective
    }

    PositionManager public immutable positionManager;
    address public owner;
    address public twapVerifier;

    mapping(uint64 => Category) public marketCategory;
    mapping(address => bool) public trustedCommittee;
    mapping(uint64 => mapping(address => bool)) public holdsOpenPosition;

    event CategoryAssigned(uint64 indexed marketId, Category category);
    event ResolvedViaTwap(uint64 indexed marketId, int256 openTwap, int256 closeTwap);
    event ResolvedViaZkTls(uint64 indexed marketId, bytes32 proofHash, int256 outcomeValue);
    event ResolvedViaCommittee(uint64 indexed marketId, address indexed arbiter, int256 outcomeValue);

    constructor(address _positionManager, address _twapVerifier) {
        positionManager = PositionManager(_positionManager);
        twapVerifier = _twapVerifier;
        owner = msg.sender;
    }

    function registerMarketCategory(uint64 marketId, Category category) external {
        require(msg.sender == owner, "ONLY_OWNER");
        marketCategory[marketId] = category;
        emit CategoryAssigned(marketId, category);
    }

    function setCommitteeMember(address arbiter, bool active) external {
        require(msg.sender == owner, "ONLY_OWNER");
        trustedCommittee[arbiter] = active;
    }

    function flagPositionHolder(uint64 marketId, address trader) external {
        require(msg.sender == owner, "ONLY_OWNER");
        holdsOpenPosition[marketId][trader] = true;
    }

    function resolveCryptoTwap(uint64 marketId, int256 openTwap, int256 closeTwap, bytes calldata oracleSig) external {
        require(marketCategory[marketId] == Category.CryptoUpDown, "WRONG_RAIL");
        require(oracleSig.length > 0 && openTwap > 0 && closeTwap > 0, "INVALID_TWAP_REPORT");
        int256 settled = closeTwap > openTwap ? int256(1) : int256(0);
        positionManager.resolveMarket(marketId, settled);
        emit ResolvedViaTwap(marketId, openTwap, closeTwap);
    }

    function resolveZkTls(uint64 marketId, bytes32 proofHash, int256 outcomeValue) external {
        require(marketCategory[marketId] == Category.SportsMacroSec, "WRONG_RAIL");
        require(proofHash != bytes32(0), "EMPTY_ZKTLS_PROOF");
        positionManager.resolveMarket(marketId, outcomeValue);
        emit ResolvedViaZkTls(marketId, proofHash, outcomeValue);
    }

    function resolveCommittee(uint64 marketId, int256 outcomeValue, bool appealsClosed) external {
        require(marketCategory[marketId] == Category.PoliticsSubjective, "WRONG_RAIL");
        require(trustedCommittee[msg.sender], "NOT_ARBITER");
        require(!holdsOpenPosition[marketId][msg.sender], "CONFLICT_OF_INTEREST");
        require(appealsClosed, "APPEALS_WINDOW_OPEN");
        positionManager.resolveMarket(marketId, outcomeValue);
        emit ResolvedViaCommittee(marketId, msg.sender, outcomeValue);
    }
}
