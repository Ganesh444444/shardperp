// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20NativeUSDC {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IYieldVault4626 {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares);
}

/**
 * @title PositionManager
 * @notice Unified single-contract ERC-1155-style position manager with bit-packed tokenId:
 *         (uint64 marketId << 64) | (uint8 moduleType << 56) | uint16(outcomeIndex)
 *         Handles Binary, NegRisk (1 NO -> (N-1) YES), and Scalar ([L, U] linear payoff) markets
 *         using native USDC collateral + optional T-bill yield routing.
 */
contract PositionManager {
    enum ModuleType {
        Binary,
        NegRisk,
        Scalar
    }

    struct Market {
        ModuleType moduleType;
        uint16 outcomeCount;
        int256 scalarLower;   // 6-decimal scaled price L
        int256 scalarUpper;   // 6-decimal scaled price U
        uint256 vaultUsdc;
        bool resolved;
        int256 settlementValue;
    }

    IERC20NativeUSDC public immutable usdc;
    address public exchange;
    address public oracleAggregator;
    address public owner;
    IYieldVault4626 public yieldVault;

    uint256 public constant COLLATERAL_UNIT = 1e6; // $1.00 native USDC (6 decimals)

    mapping(uint256 => Market) public markets;
    mapping(address => mapping(uint256 => uint256)) public balanceOf;
    mapping(address => bool) public isApprovedForAll;

    event MarketCreated(uint256 indexed marketId, ModuleType moduleType, uint16 outcomeCount);
    event NegRiskConverted(address indexed user, uint256 indexed marketId, uint16 outcomeIndex, uint256 amount);
    event MarketResolved(uint256 indexed marketId, int256 settlementValue);
    event Redeemed(address indexed user, uint256 indexed tokenId, uint256 shares, uint256 payout);

    modifier onlyOwnerOrExchange() {
        require(msg.sender == owner || msg.sender == exchange, "UNAUTHORIZED");
        _;
    }

    modifier onlyOracle() {
        require(msg.sender == oracleAggregator || msg.sender == owner, "ONLY_ORACLE");
        _;
    }

    constructor(address _usdc, address _yieldVault) {
        usdc = IERC20NativeUSDC(_usdc);
        yieldVault = IYieldVault4626(_yieldVault);
        owner = msg.sender;
    }

    function setProtocolContracts(address _exchange, address _oracle) external {
        require(msg.sender == owner, "ONLY_OWNER");
        exchange = _exchange;
        oracleAggregator = _oracle;
    }

    function packTokenId(uint64 marketId, ModuleType moduleType, uint16 outcomeIndex) public pure returns (uint256) {
        return (uint256(marketId) << 64) | (uint256(uint8(moduleType)) << 56) | uint256(outcomeIndex);
    }

    function unpackTokenId(uint256 tokenId) public pure returns (uint64 marketId, ModuleType moduleType, uint16 outcomeIndex) {
        marketId = uint64(tokenId >> 64);
        moduleType = ModuleType(uint8((tokenId >> 56) & 0xff));
        outcomeIndex = uint16(tokenId & 0xffff);
    }

    function createMarket(
        uint64 marketId,
        ModuleType moduleType,
        uint16 outcomeCount,
        int256 scalarLower,
        int256 scalarUpper
    ) external onlyOwnerOrExchange {
        require(markets[marketId].outcomeCount == 0, "EXISTS");
        if (moduleType == ModuleType.Scalar) {
            require(scalarUpper > scalarLower, "INVALID_BOUNDS");
        } else {
            require(outcomeCount >= 2, "MIN_2_OUTCOMES");
        }
        markets[marketId] = Market({
            moduleType: moduleType,
            outcomeCount: outcomeCount == 0 ? 2 : outcomeCount,
            scalarLower: scalarLower,
            scalarUpper: scalarUpper,
            vaultUsdc: 0,
            resolved: false,
            settlementValue: 0
        });
        emit MarketCreated(marketId, moduleType, outcomeCount);
    }

    /// @notice Mint complete YES+NO (or LONG+SHORT) sets against $1.00 native USDC per share.
    function mintPair(address to, uint64 marketId, uint16 outcomeIdx, uint256 shares) external onlyOwnerOrExchange {
        Market storage m = markets[marketId];
        require(!m.resolved, "RESOLVED");
        uint256 collateral = shares; // shares already in 6-decimal USDC units
        require(usdc.transferFrom(to, address(this), collateral), "USDC_PULL_FAIL");
        m.vaultUsdc += collateral;

        uint256 t0 = packTokenId(marketId, m.moduleType, outcomeIdx * 2);
        uint256 t1 = packTokenId(marketId, m.moduleType, outcomeIdx * 2 + 1);
        balanceOf[to][t0] += shares;
        balanceOf[to][t1] += shares;
    }

    /// @notice Exchange-authorized atomic mint/burn/transfer for 3-path settlement.
    function exchangeMint(address user, uint256 tokenId, uint256 amount) external onlyOwnerOrExchange {
        balanceOf[user][tokenId] += amount;
    }

    function exchangeBurn(address user, uint256 tokenId, uint256 amount) external onlyOwnerOrExchange {
        require(balanceOf[user][tokenId] >= amount, "INSUFFICIENT_POS");
        balanceOf[user][tokenId] -= amount;
    }

    function exchangeTransfer(address from, address to, uint256 tokenId, uint256 amount) external onlyOwnerOrExchange {
        require(balanceOf[from][tokenId] >= amount, "INSUFFICIENT_POS");
        balanceOf[from][tokenId] -= amount;
        balanceOf[to][tokenId] += amount;
    }

    /// @notice NegRisk capital efficiency: convert `amount` NO_k into `amount` YES_j for all j != k.
    function convertNegRiskNoToYes(uint64 marketId, uint16 outcomeIndex, uint256 amount) external {
        Market storage m = markets[marketId];
        require(m.moduleType == ModuleType.NegRisk, "NOT_NEGRISK");
        require(!m.resolved && outcomeIndex < m.outcomeCount, "INVALID");

        uint256 noToken = packTokenId(marketId, ModuleType.NegRisk, outcomeIndex * 2 + 1);
        require(balanceOf[msg.sender][noToken] >= amount, "INSUFFICIENT_NO");
        balanceOf[msg.sender][noToken] -= amount;

        for (uint16 j = 0; j < m.outcomeCount; j++) {
            if (j == outcomeIndex) continue;
            uint256 yesToken = packTokenId(marketId, ModuleType.NegRisk, j * 2);
            balanceOf[msg.sender][yesToken] += amount;
        }
        emit NegRiskConverted(msg.sender, marketId, outcomeIndex, amount);
    }

    function resolveMarket(uint64 marketId, int256 settlementValue) external onlyOracle {
        Market storage m = markets[marketId];
        require(!m.resolved, "ALREADY_RESOLVED");
        m.resolved = true;
        m.settlementValue = settlementValue;
        emit MarketResolved(marketId, settlementValue);
    }

    /// @notice Redeem settled position for native USDC (Binary, NegRisk, or Scalar linear payoff).
    function redeem(uint256 tokenId) external returns (uint256 payout) {
        (uint64 marketId, ModuleType moduleType, uint16 outcomeIdx) = unpackTokenId(tokenId);
        Market storage m = markets[marketId];
        require(m.resolved && m.moduleType == moduleType, "NOT_RESOLVED");

        uint256 shares = balanceOf[msg.sender][tokenId];
        require(shares > 0, "ZERO_BALANCE");
        balanceOf[msg.sender][tokenId] = 0;

        if (moduleType == ModuleType.Binary) {
            bool yesWon = m.settlementValue >= 1;
            payout = ((outcomeIdx == 0 && yesWon) || (outcomeIdx == 1 && !yesWon)) ? shares : 0;
        } else if (moduleType == ModuleType.NegRisk) {
            uint16 winner = uint16(uint256(m.settlementValue));
            uint16 cand = outcomeIdx / 2;
            bool isNo = (outcomeIdx % 2) == 1;
            payout = ((isNo && cand != winner) || (!isNo && cand == winner)) ? shares : 0;
        } else {
            // Scalar linear payout in [0, 1] scaled by 1e6
            int256 span = m.scalarUpper - m.scalarLower;
            int256 clamped = m.settlementValue < m.scalarLower
                ? m.scalarLower
                : (m.settlementValue > m.scalarUpper ? m.scalarUpper : m.settlementValue);
            uint256 longFrac = uint256(((clamped - m.scalarLower) * int256(COLLATERAL_UNIT)) / span);
            uint256 frac = outcomeIdx == 0 ? longFrac : (COLLATERAL_UNIT - longFrac);
            payout = (shares * frac) / COLLATERAL_UNIT;
        }

        if (payout > 0) {
            m.vaultUsdc = m.vaultUsdc > payout ? m.vaultUsdc - payout : 0;
            require(usdc.transfer(msg.sender, payout), "PAYOUT_FAIL");
        }
        emit Redeemed(msg.sender, tokenId, shares, payout);
    }
}
