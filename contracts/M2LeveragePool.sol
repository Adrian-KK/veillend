// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MockYieldVault} from "./MockYieldVault.sol";
import {RateEpoch} from "./RateEpoch.sol";
import {IPriceFeed} from "./interfaces/IPriceFeed.sol";
import {IRateEpoch} from "./interfaces/IRateEpoch.sol";

contract M2LeveragePool is ZamaEthereumConfig, ReentrancyGuard {
    uint64 public constant lltv = 90;
    uint64 public constant CLOSE_FACTOR = 50;
    uint64 public constant LIQUIDATION_BONUS = 5;
    uint64 public constant MAX_DEBT = 1_000_000_000;
    uint64 public constant MAX_TOTAL_DEBT = 1_000_000_000_000;
    uint64 public constant MAX_LIQUIDITY_RECORD = 1_000_000_000_000;
    uint64 public constant MAX_RATE_BPS = 100;
    uint64 public constant ACCRUAL_PERIOD = 300;
    uint64 public constant ACCRUAL_DENOM = 3_000_000;
    uint64 public constant MAX_ELAPSED = 365 days;
    uint64 public constant LIQUIDATION_TTL = 120;

    MockYieldVault public immutable vault;
    IERC7984 public immutable collateralToken;
    IERC7984 public immutable debtToken;
    IPriceFeed public immutable priceFeed;
    IRateEpoch public immutable rateEpoch;

    mapping(address => euint64) private _collateral;
    mapping(address => euint64) private _debt;
    mapping(address => euint64) private _liquidity;
    mapping(address => euint64) private _interestRemainder;
    mapping(address => uint64) private _lastAccrual;
    mapping(address => uint256) public positionNonce;
    euint64 private _totalLent;
    uint256 private _liquidationSequence;

    struct LiquidationRequest {
        address borrower;
        uint256 nonce;
        bytes32 totalLentHandle;
        uint64 rateBps;
        uint64 shareIndex;
        uint64 expiresAt;
    }

    mapping(bytes32 => LiquidationRequest) private _liquidationRequests;

    error InvalidPoolConfig();
    error ZeroAddress();
    error InvalidLeverage(uint8 leverage);
    error InvalidDeleverageTarget(uint8 target);
    error InvalidLeverageInput();
    error StalePositionNonce(uint256 expected, uint256 actual);
    error DeadlineExpired(uint64 deadline);
    error UnauthorizedCollateralDeposit(address payer, address owner);
    error UnauthorizedRepayment(address payer, address borrower);
    error InvalidLiquidationRequest(bytes32 requestId);
    error StaleLiquidation(bytes32 requestId);
    error LiquidationNotExpired(bytes32 requestId);
    error NotLiquidatable(address borrower);

    event CollateralDeposited(address indexed to, bytes32 amount);
    event CollateralWithdrawn(address indexed from, address indexed to, bytes32 amount);
    event Borrowed(address indexed borrower, address indexed to, bytes32 amount);
    event Repaid(address indexed from, bytes32 amount);
    event LiquidityDeposited(address indexed to, bytes32 amount);
    event LiquidityWithdrawn(address indexed from, address indexed to, bytes32 amount);
    event LeverageBorrowed(address indexed owner, uint8 leverage, uint256 nonce, bytes32 borrowed, bytes32 addedCollateral);
    event Deleveraged(address indexed owner, uint8 target, uint256 nonce, bytes32 burned, bytes32 repaid, bytes32 surplus);
    event LiquidationRequested(address indexed borrower, bytes32 requestId);
    event LiquidationFinalized(
        address indexed borrower, address indexed liquidator, bytes32 requestId, bytes32 repaid, bytes32 seized
    );
    event LiquidationPruned(bytes32 indexed requestId);

    constructor(address vault_, address priceFeed_, address rateEpoch_) {
        require(vault_.code.length != 0 && priceFeed_.code.length != 0 && rateEpoch_.code.length != 0, InvalidPoolConfig());
        vault = MockYieldVault(vault_);
        collateralToken = IERC7984(vault_);
        debtToken = vault.asset();
        priceFeed = IPriceFeed(priceFeed_);
        rateEpoch = IRateEpoch(rateEpoch_);
        require(
            address(debtToken).code.length != 0 && collateralToken.decimals() == 6 && debtToken.decimals() == 6
                && priceFeed.decimals() == 8 && RateEpoch(rateEpoch_).EPOCH_DURATION() == ACCRUAL_PERIOD,
            InvalidPoolConfig()
        );
        _totalLent = FHE.allowThis(_freshZero());
        debtToken.setOperator(vault_, type(uint48).max);
    }

    function collateralOf(address account) external view returns (euint64) {
        return _collateral[account];
    }

    function debtOf(address account) external view returns (euint64) {
        return _debt[account];
    }

    function liquidityOf(address account) external view returns (euint64) {
        return _liquidity[account];
    }

    function totalLent() external view returns (euint64) {
        return _totalLent;
    }

    function depositCollateral(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant returns (euint64 credited)
    {
        require(to != address(0), ZeroAddress());
        require(to == msg.sender, UnauthorizedCollateralDeposit(msg.sender, to));
        _accrue(to, _rateBps());
        credited = _pull(collateralToken, FHE.fromExternal(encryptedAmount, inputProof));
        _collateral[to] = _ownerAmount(FHE.add(_initialized(_collateral[to]), credited), to);
        ++positionNonce[to];
        emit CollateralDeposited(to, euint64.unwrap(credited));
    }

    function withdrawCollateral(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant returns (euint64 actual)
    {
        require(to != address(0), ZeroAddress());
        address owner = msg.sender;
        _accrue(owner, _rateBps());
        uint64 divisor = 9 * vault.shareIndex();
        euint64 required = _ceilDiv(FHE.mul(_debt[owner], 1000), divisor);
        euint64 collateral = _initialized(_collateral[owner]);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        actual = _send(collateralToken, to, FHE.min(
            _subFloor(collateral, required),
            FHE.min(requested, _custody(collateralToken))
        ));
        _collateral[owner] = _ownerAmount(FHE.sub(collateral, actual), owner);
        FHE.allowTransient(actual, owner);
        ++positionNonce[owner];
        emit CollateralWithdrawn(owner, to, euint64.unwrap(actual));
    }

    function borrow(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant returns (euint64 actual)
    {
        require(to != address(0), ZeroAddress());
        address owner = msg.sender;
        _accrue(owner, _rateBps());
        actual = _borrow(owner, to, FHE.fromExternal(encryptedAmount, inputProof));
        ++positionNonce[owner];
    }

    function repay(address from, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant returns (euint64 actual)
    {
        require(from != address(0), ZeroAddress());
        require(from == msg.sender, UnauthorizedRepayment(msg.sender, from));
        _accrue(from, _rateBps());
        actual = _pull(debtToken, FHE.min(FHE.fromExternal(encryptedAmount, inputProof), _debt[from]));
        _recordRepayment(from, actual);
        ++positionNonce[from];
        emit Repaid(from, euint64.unwrap(actual));
    }

    function depositLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant
    {
        require(to != address(0), ZeroAddress());
        euint64 record = _initialized(_liquidity[to]);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 credited = _pull(debtToken, FHE.min(requested, FHE.sub(MAX_LIQUIDITY_RECORD, record)));
        _liquidity[to] = _ownerAmount(FHE.add(record, credited), to);
        emit LiquidityDeposited(to, euint64.unwrap(credited));
    }

    function withdrawLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external nonReentrant returns (euint64 actual)
    {
        require(to != address(0), ZeroAddress());
        address owner = msg.sender;
        euint64 record = _initialized(_liquidity[owner]);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        actual = _send(debtToken, to, FHE.min(requested, FHE.min(record, _custody(debtToken))));
        _liquidity[owner] = _ownerAmount(FHE.sub(record, actual), owner);
        FHE.allowTransient(actual, owner);
        emit LiquidityWithdrawn(owner, to, euint64.unwrap(actual));
    }

    function leveragedBorrow(
        uint8 leverage, externalEuint64 encryptedAmount, bytes calldata inputProof, uint256 expectedNonce, uint64 deadline
    ) external nonReentrant returns (euint64 borrowed, euint64 addedCollateral) {
        require(leverage >= 1 && leverage <= 4, InvalidLeverage(leverage));
        bool emptyInput = externalEuint64.unwrap(encryptedAmount) == bytes32(0);
        require(
            leverage == 1 ? !emptyInput && inputProof.length != 0 : emptyInput && inputProof.length == 0,
            InvalidLeverageInput()
        );
        address owner = msg.sender;
        _consumeNonce(owner, expectedNonce, deadline);
        _accrue(owner, _rateBps());
        if (leverage == 1) {
            borrowed = _borrow(owner, owner, FHE.fromExternal(encryptedAmount, inputProof));
            addedCollateral = _freshZero();
        } else {
            (borrowed, addedCollateral) = _reinvest(owner, leverage);
        }
        _ownerAmount(borrowed, owner);
        _ownerAmount(addedCollateral, owner);
        emit LeverageBorrowed(owner, leverage, expectedNonce, euint64.unwrap(borrowed), euint64.unwrap(addedCollateral));
    }

    function deleverage(uint8 target, uint256 expectedNonce, uint64 deadline)
        external nonReentrant returns (euint64 burned, euint64 repaid, euint64 surplus)
    {
        require(target >= 1 && target <= 3, InvalidDeleverageTarget(target));
        address owner = msg.sender;
        _consumeNonce(owner, expectedNonce, deadline);
        _accrue(owner, _rateBps());
        euint64 collateral = _initialized(_collateral[owner]);
        euint64 debt = _debt[owner];
        euint64 shares = _redemptionPlan(collateral, debt, vault.shareIndex(), target);
        euint64 paid;
        (burned, paid) = vault.redeemForPool(FHE.allowTransient(shares, address(vault)));
        // The vault caps the redemption at 10.1 million and the borrower's debt at one billion.
        euint32 received = FHE.asEuint32(paid);
        euint32 debtPayment = FHE.min(FHE.asEuint32(debt), received);
        repaid = FHE.asEuint64(debtPayment);
        surplus = _send(debtToken, owner, FHE.asEuint64(FHE.sub(received, debtPayment)));
        _collateral[owner] = _ownerAmount(FHE.sub(collateral, burned), owner);
        _recordRepayment(owner, repaid);
        _ownerAmount(burned, owner);
        _ownerAmount(repaid, owner);
        _ownerAmount(surplus, owner);
        emit Deleveraged(owner, target, expectedNonce, euint64.unwrap(burned), euint64.unwrap(repaid), euint64.unwrap(surplus));
    }

    function requestLiquidation(address borrower) external nonReentrant returns (bytes32 requestId) {
        require(borrower != address(0), ZeroAddress());
        uint64 rate = _rateBps();
        uint64 index = vault.shareIndex();
        euint64 debt = _initialized(_debt[borrower]);
        uint64 multiplier = _accrualMultiplier(borrower, rate);
        if (multiplier != 0) {
            (euint64 increase,) = _interest(borrower, debt, multiplier);
            debt = FHE.add(debt, increase);
        }
        ebool unhealthy = FHE.not(_healthy(_initialized(_collateral[borrower]), debt, index));
        uint256 domain = uint256(keccak256(abi.encode(address(this), block.chainid, ++_liquidationSequence)));
        uint128 high = uint128(domain >> 128);
        uint128 low = uint128(domain);
        ebool domainMatches = FHE.and(FHE.eq(FHE.asEuint128(high), high), FHE.eq(FHE.asEuint128(low), low));
        unhealthy = FHE.and(unhealthy, domainMatches);
        requestId = ebool.unwrap(unhealthy);
        require(_liquidationRequests[requestId].borrower == address(0), InvalidLiquidationRequest(requestId));
        FHE.makePubliclyDecryptable(unhealthy);
        _liquidationRequests[requestId] = LiquidationRequest(
            borrower, positionNonce[borrower], euint64.unwrap(_totalLent), rate, index, uint64(block.timestamp) + LIQUIDATION_TTL
        );
        emit LiquidationRequested(borrower, requestId);
    }

    function finalizeLiquidation(
        address borrower,
        bytes32 requestId,
        bool unhealthy,
        bytes calldata decryptionProof,
        externalEuint64 repayAmount,
        bytes calldata repayProof
    ) external nonReentrant returns (euint64 repaid, euint64 seized) {
        require(borrower != address(0), ZeroAddress());
        LiquidationRequest memory request = _liquidationRequests[requestId];
        require(request.borrower == borrower, InvalidLiquidationRequest(requestId));
        uint64 rate = _rateBps();
        uint64 index = vault.shareIndex();
        require(
            block.timestamp <= request.expiresAt && request.nonce == positionNonce[borrower]
                && request.totalLentHandle == euint64.unwrap(_totalLent) && request.rateBps == rate
                && request.shareIndex == index,
            StaleLiquidation(requestId)
        );
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = requestId;
        FHE.checkSignatures(handles, abi.encode(unhealthy), decryptionProof);
        require(unhealthy, NotLiquidatable(borrower));
        delete _liquidationRequests[requestId];

        _accrue(borrower, rate);
        euint64 collateral = _initialized(_collateral[borrower]);
        euint64 supported = FHE.div(FHE.mul(collateral, index), 100 + LIQUIDATION_BONUS);
        euint64 closeLimit = FHE.shr(_debt[borrower], 1);
        euint64 requested = FHE.fromExternal(repayAmount, repayProof);
        repaid = _pull(debtToken, FHE.min(requested, FHE.min(closeLimit, supported)));
        seized = _send(collateralToken, msg.sender, _ceilDiv(FHE.mul(repaid, 100 + LIQUIDATION_BONUS), index));
        _recordRepayment(borrower, repaid);
        _collateral[borrower] = _ownerAmount(FHE.sub(collateral, seized), borrower);
        ++positionNonce[borrower];
        emit LiquidationFinalized(borrower, msg.sender, requestId, euint64.unwrap(repaid), euint64.unwrap(seized));
    }

    function pruneLiquidation(bytes32 requestId) external nonReentrant {
        LiquidationRequest storage request = _liquidationRequests[requestId];
        require(request.borrower != address(0), InvalidLiquidationRequest(requestId));
        require(block.timestamp > request.expiresAt, LiquidationNotExpired(requestId));
        delete _liquidationRequests[requestId];
        emit LiquidationPruned(requestId);
    }

    function _borrow(address owner, address to, euint64 requested) private returns (euint64 actual) {
        euint64 debt = _debt[owner];
        euint64 limit = FHE.div(FHE.mul(_initialized(_collateral[owner]), 9 * vault.shareIndex()), 1000);
        euint64 headroom = FHE.min(_subFloor(limit, debt), FHE.sub(MAX_DEBT, debt));
        euint64 available = FHE.min(_custody(debtToken), FHE.sub(MAX_TOTAL_DEBT, _totalLent));
        actual = _send(debtToken, to, FHE.min(FHE.min(requested, headroom), available));
        _recordBorrow(owner, actual);
        FHE.allowTransient(actual, owner);
        emit Borrowed(owner, to, euint64.unwrap(actual));
    }

    function _reinvest(address owner, uint8 leverage) private returns (euint64 borrowed, euint64 addedCollateral) {
        euint64 collateral = _initialized(_collateral[owner]);
        // The vault's supply cap bounds both the batch count and every prefix product.
        euint32 bounded = FHE.asEuint32(collateral);
        euint32 seed = FHE.div(bounded, 100);
        euint32 finalLots = FHE.mul(seed, uint32(leverage - 1));
        euint64 assets = FHE.asEuint64(FHE.mul(seed, uint32(leverage - 1) * uint32(vault.shareIndex())));
        euint64 shares = FHE.asEuint64(FHE.mul(seed, uint32(leverage - 1) * 100));
        ebool eligible = FHE.and(
            FHE.and(FHE.eq(_debt[owner], 0), FHE.ge(bounded, 400)),
            FHE.eq(bounded, FHE.mul(seed, 100))
        );
        ebool funded = FHE.and(
            FHE.and(FHE.le(assets, _custody(debtToken)), FHE.le(assets, MAX_DEBT)),
            FHE.le(assets, FHE.sub(MAX_TOTAL_DEBT, _totalLent))
        );
        FHE.allowTransient(assets, address(vault));
        FHE.allowTransient(shares, address(vault));
        ebool vaultReady = vault.canDepositFromPool(assets, shares);
        ebool go = FHE.and(FHE.and(eligible, funded), FHE.and(_healthyPrefixes(seed, finalLots, leverage), vaultReady));
        euint64 payment = FHE.select(go, assets, FHE.asEuint64(0));
        (borrowed, addedCollateral) = vault.depositFromPool(FHE.allowTransient(payment, address(vault)));
        _recordBorrow(owner, borrowed);
        _collateral[owner] = _ownerAmount(FHE.add(collateral, addedCollateral), owner);
    }

    function _healthyPrefixes(euint32 seed, euint32 finalLots, uint8 leverage) private returns (ebool) {
        euint32 first;
        euint32 second;
        if (leverage == 2) {
            first = FHE.div(seed, 2);
            return FHE.and(_prefixHealthy(first, seed), _prefixHealthy(finalLots, FHE.add(seed, first)));
        }
        if (leverage == 3) {
            first = FHE.div(finalLots, 3);
            second = FHE.div(FHE.mul(seed, 4), 3);
            return FHE.and(
                FHE.and(_prefixHealthy(first, seed), _prefixHealthy(second, FHE.add(seed, first))),
                _prefixHealthy(finalLots, FHE.add(seed, second))
            );
        }
        first = FHE.div(FHE.mul(seed, 17), 20);
        second = FHE.div(FHE.mul(seed, 33), 20);
        euint32 third = FHE.div(FHE.mul(seed, 47), 20);
        return FHE.and(
            FHE.and(_prefixHealthy(first, seed), _prefixHealthy(second, FHE.add(seed, first))),
            FHE.and(_prefixHealthy(third, FHE.add(seed, second)), _prefixHealthy(finalLots, FHE.add(seed, third)))
        );
    }

    function _prefixHealthy(euint32 cumulativeDebt, euint32 priorCollateral) private returns (ebool) {
        return FHE.le(FHE.mul(cumulativeDebt, 10), FHE.mul(priorCollateral, 9));
    }

    function _redemptionPlan(euint64 collateral, euint64 debt, uint64 index, uint8 target)
        private returns (euint64)
    {
        // C is capped at 10 million; target * D is at most 3 billion before rounding.
        euint32 sharesHeld = FHE.asEuint32(collateral);
        euint32 debtHeld = FHE.asEuint32(debt);
        euint32 heldLots = FHE.div(sharesHeld, 100);
        euint32 value = index == 100 ? sharesHeld : index == 101
            ? FHE.add(sharesHeld, heldLots)
            : FHE.div(FHE.mul(sharesHeld, uint32(index)), 100);
        // Before rounding to batches, V - target * (V - D) = target * D - (target - 1) * V.
        euint32 debtAtTarget = target == 1 ? debtHeld : FHE.mul(debtHeld, uint32(target));
        euint32 valueAtTarget = target == 1 ? FHE.asEuint32(0) : target == 2 ? value : FHE.shl(value, 1);
        euint32 wanted = FHE.sub(debtAtTarget, FHE.min(debtAtTarget, valueAtTarget));
        euint32 maxRedemption = FHE.mul(heldLots, uint32(index));
        // ceil(X / I) <= floor(C / 100) iff X <= I * floor(C / 100).
        ebool inRange = FHE.and(FHE.lt(debtHeld, value), FHE.le(wanted, maxRedemption));
        euint32 lots = FHE.div(FHE.add(wanted, uint32(index - 1)), uint32(index));
        // If Q <= C, V' = V - R exactly. When D' > 0, the target inequality rearranges
        // to R >= target*D - (target-1)*V, which rounding R up guarantees. Otherwise D'=0.
        // Each target implies the LLTV test since its maximum LTV is at most 2/3.
        return FHE.asEuint64(FHE.mul(FHE.select(inRange, lots, FHE.asEuint32(0)), 100));
    }

    function _rateBps() private view returns (uint64) {
        uint256 rate = rateEpoch.currentRate();
        return rate > MAX_RATE_BPS ? MAX_RATE_BPS : uint64(rate);
    }

    function _accrualMultiplier(address owner, uint64 rate) private view returns (uint64) {
        uint64 last = _lastAccrual[owner];
        if (last == 0) return 0;
        uint256 elapsed = block.timestamp - last;
        return rate * (elapsed > MAX_ELAPSED ? MAX_ELAPSED : uint64(elapsed));
    }

    function _interest(address owner, euint64 debt, uint64 multiplier)
        private returns (euint64 increase, euint64 remainder)
    {
        euint64 numerator = FHE.add(FHE.mul(debt, multiplier), _initialized(_interestRemainder[owner]));
        euint64 wholeInterest = FHE.div(numerator, ACCRUAL_DENOM);
        increase = FHE.min(
            wholeInterest,
            FHE.min(FHE.sub(MAX_DEBT, debt), FHE.sub(MAX_TOTAL_DEBT, _totalLent))
        );
        remainder = FHE.sub(numerator, FHE.mul(wholeInterest, ACCRUAL_DENOM));
    }

    function _accrue(address owner, uint64 rate) private {
        uint64 multiplier = _accrualMultiplier(owner, rate);
        if (!FHE.isInitialized(_debt[owner])) {
            // Fresh encryptions keep equal starting balances out of other owners' ACLs.
            euint64 emptyPosition = _ownerAmount(_freshZero(), owner);
            _collateral[owner] = emptyPosition;
            _debt[owner] = emptyPosition;
            _interestRemainder[owner] = FHE.allowThis(_freshZero());
        }
        _lastAccrual[owner] = uint64(block.timestamp);
        if (multiplier == 0) return;
        (euint64 increase, euint64 remainder) = _interest(owner, _debt[owner], multiplier);
        _interestRemainder[owner] = FHE.allowThis(remainder);
        _recordBorrow(owner, increase);
    }

    function _recordBorrow(address owner, euint64 amount) private {
        _debt[owner] = _ownerAmount(FHE.add(_debt[owner], amount), owner);
        _totalLent = FHE.allowThis(FHE.add(_totalLent, amount));
    }

    function _recordRepayment(address owner, euint64 amount) private {
        euint64 remaining = FHE.sub(_debt[owner], amount);
        _debt[owner] = _ownerAmount(remaining, owner);
        _totalLent = FHE.allowThis(FHE.sub(_totalLent, amount));
        _interestRemainder[owner] = FHE.allowThis(
            FHE.select(FHE.eq(remaining, 0), FHE.asEuint64(0), _interestRemainder[owner])
        );
    }

    function _consumeNonce(address owner, uint256 expected, uint64 deadline) private {
        require(block.timestamp <= deadline, DeadlineExpired(deadline));
        uint256 nonce = positionNonce[owner];
        require(expected == nonce, StalePositionNonce(expected, nonce));
        positionNonce[owner] = nonce + 1;
    }

    function _healthy(euint64 collateral, euint64 debt, uint64 index) private returns (ebool) {
        return FHE.le(FHE.mul(debt, 1000), FHE.mul(collateral, 9 * index));
    }

    function _ceilDiv(euint64 amount, uint64 divisor) private returns (euint64) {
        return FHE.div(FHE.add(amount, divisor - 1), divisor);
    }

    function _subFloor(euint64 amount, euint64 deduction) private returns (euint64) {
        return FHE.sub(amount, FHE.min(amount, deduction));
    }

    function _initialized(euint64 amount) private returns (euint64) {
        return FHE.isInitialized(amount) ? amount : FHE.asEuint64(0);
    }

    function _freshZero() private returns (euint64) {
        return FHE.and(FHE.randEuint64(), uint64(0));
    }

    function _custody(IERC7984 token) private returns (euint64) {
        return _initialized(token.confidentialBalanceOf(address(this)));
    }

    function _pull(IERC7984 token, euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransferFrom(msg.sender, address(this), amount);
    }

    function _send(IERC7984 token, address to, euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransfer(to, amount);
    }

    function _ownerAmount(euint64 amount, address owner) private returns (euint64) {
        FHE.allowThis(amount);
        return FHE.allow(amount, owner);
    }
}
