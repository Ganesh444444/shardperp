// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PositionManager.sol";

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4 magicValue);
}

/**
 * @title HybridExchange
 * @notice Non-custodial batched settlement for off-chain EIP-712 / EIP-1271 signed limit orders
 *         via three atomic paths: COMPLEMENTARY, MINT, and MERGE, plus quadratic fees.
 */
contract HybridExchange {
    enum SettlementPath {
        Complementary,
        Mint,
        Merge
    }

    struct Order {
        address maker;
        uint64 marketId;
        uint16 outcomeIndex; // 0 = YES, 1 = NO
        bool isBuy;
        uint256 priceMicro;  // in [1, 999_999]
        uint256 shares;      // 6-decimal unit
        uint256 nonce;
        uint256 expiry;
    }

    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "Order(address maker,uint64 marketId,uint16 outcomeIndex,bool isBuy,uint256 priceMicro,uint256 shares,uint256 nonce,uint256 expiry)"
    );
    bytes4 internal constant EIP1271_MAGIC = 0x1626ba7e;
    uint256 public constant SCALE = 1e6;

    PositionManager public immutable positionManager;
    IERC20NativeUSDC public immutable usdc;
    address public operator;
    address public feeTreasury;
    uint256 public categoryRateBps = 300; // e.g. 3.00% peak quadratic category rate
    uint256 public rebateShareBps = 3000; // 30% of taker fee recycled to makers

    mapping(bytes32 => uint256) public filledAmount;

    event BatchSettled(uint256 fillCount);
    event OrderFilled(
        bytes32 indexed orderHash,
        SettlementPath path,
        uint64 indexed marketId,
        uint256 shares,
        uint256 priceMicro,
        uint256 takerFee,
        uint256 makerRebate
    );

    constructor(address _positionManager, address _usdc, address _feeTreasury) {
        positionManager = PositionManager(_positionManager);
        usdc = IERC20NativeUSDC(_usdc);
        operator = msg.sender;
        feeTreasury = _feeTreasury;
    }

    /// @notice Quadratic probability-weighted fee: Fee = C * r * p * (1 - p)
    function computeQuadraticFee(uint256 shares, uint256 priceMicro)
        public
        view
        returns (uint256 takerFee, uint256 makerRebate)
    {
        uint256 pOneMinusP = (priceMicro * (SCALE - priceMicro)) / SCALE;
        takerFee = (shares * categoryRateBps * pOneMinusP) / (10_000 * SCALE);
        makerRebate = (takerFee * rebateShareBps) / 10_000;
    }

    function verifyOrderSignature(address signer, bytes32 digest, bytes calldata sig) public view returns (bool) {
        if (signer.code.length > 0) {
            return IERC1271(signer).isValidSignature(digest, sig) == EIP1271_MAGIC;
        }
        require(sig.length == 65, "BAD_SIG_LEN");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        return ecrecover(digest, v, r, s) == signer;
    }

    /// @notice Execute atomic 3-path fill between a maker and taker order.
    function settleFill(
        Order calldata makerOrder,
        bytes calldata makerSig,
        Order calldata takerOrder,
        bytes calldata takerSig,
        SettlementPath path,
        uint256 fillShares
    ) external {
        require(msg.sender == operator, "ONLY_OPERATOR");
        require(block.timestamp <= makerOrder.expiry && block.timestamp <= takerOrder.expiry, "EXPIRED");
        require(makerOrder.marketId == takerOrder.marketId, "MARKET_MISMATCH");

        bytes32 makerDigest = keccak256(abi.encode(ORDER_TYPEHASH, makerOrder));
        bytes32 takerDigest = keccak256(abi.encode(ORDER_TYPEHASH, takerOrder));
        require(verifyOrderSignature(makerOrder.maker, makerDigest, makerSig), "BAD_MAKER_SIG");
        require(verifyOrderSignature(takerOrder.maker, takerDigest, takerSig), "BAD_TAKER_SIG");

        uint256 yesToken = positionManager.packTokenId(makerOrder.marketId, PositionManager.ModuleType.Binary, 0);
        uint256 noToken = positionManager.packTokenId(makerOrder.marketId, PositionManager.ModuleType.Binary, 1);
        uint256 execPrice = makerOrder.priceMicro;

        if (path == SettlementPath.Complementary) {
            uint256 tok = makerOrder.outcomeIndex == 0 ? yesToken : noToken;
            address seller = makerOrder.isBuy ? takerOrder.maker : makerOrder.maker;
            address buyer = makerOrder.isBuy ? makerOrder.maker : takerOrder.maker;
            uint256 cost = (fillShares * execPrice) / SCALE;
            require(usdc.transferFrom(buyer, seller, cost), "COMPLEMENTARY_USDC_FAIL");
            positionManager.exchangeTransfer(seller, buyer, tok, fillShares);
        } else if (path == SettlementPath.Mint) {
            address yesBuyer = makerOrder.outcomeIndex == 0 ? makerOrder.maker : takerOrder.maker;
            address noBuyer = makerOrder.outcomeIndex == 0 ? takerOrder.maker : makerOrder.maker;
            uint256 yesCost = (fillShares * execPrice) / SCALE;
            uint256 noCost = fillShares - yesCost;
            require(usdc.transferFrom(yesBuyer, address(positionManager), yesCost), "MINT_YES_FAIL");
            require(usdc.transferFrom(noBuyer, address(positionManager), noCost), "MINT_NO_FAIL");
            positionManager.exchangeMint(yesBuyer, yesToken, fillShares);
            positionManager.exchangeMint(noBuyer, noToken, fillShares);
        } else {
            address yesSeller = makerOrder.outcomeIndex == 0 ? makerOrder.maker : takerOrder.maker;
            address noSeller = makerOrder.outcomeIndex == 0 ? takerOrder.maker : makerOrder.maker;
            positionManager.exchangeBurn(yesSeller, yesToken, fillShares);
            positionManager.exchangeBurn(noSeller, noToken, fillShares);
            uint256 yesOut = (fillShares * execPrice) / SCALE;
            uint256 noOut = fillShares - yesOut;
            require(usdc.transferFrom(address(positionManager), yesSeller, yesOut), "MERGE_YES_FAIL");
            require(usdc.transferFrom(address(positionManager), noSeller, noOut), "MERGE_NO_FAIL");
        }

        (uint256 takerFee, uint256 makerRebate) = computeQuadraticFee(fillShares, execPrice);
        if (makerRebate > 0) {
            require(usdc.transferFrom(takerOrder.maker, makerOrder.maker, makerRebate), "REBATE_FAIL");
        }
        if (takerFee > makerRebate) {
            require(usdc.transferFrom(takerOrder.maker, feeTreasury, takerFee - makerRebate), "FEE_FAIL");
        }

        filledAmount[makerDigest] += fillShares;
        filledAmount[takerDigest] += fillShares;

        emit OrderFilled(makerDigest, path, makerOrder.marketId, fillShares, execPrice, takerFee, makerRebate);
    }
}
