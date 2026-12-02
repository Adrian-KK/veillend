// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IPriceFeed} from "./interfaces/IPriceFeed.sol";
import {IRateEpoch} from "./interfaces/IRateEpoch.sol";

interface IGhostGateMarkets {
    function m0() external view returns (address);
    function m1() external view returns (address);
}

contract LendingPool is ZamaEthereumConfig {
    uint64 private constant PRICE_SCALE = 1e8;
    uint64 private constant PERCENT_SCALE = 100;
    uint64 private constant BPS_SCALE = 10_000;
    uint256 private constant RATE_EPOCH_DURATION = 300;
    uint64 public constant lltv = 80;
    uint64 public constant CLOSE_FACTOR = 50;
    uint64 public constant LIQUIDATION_BONUS = 5;

    IERC7984 public immutable collateralToken;
    IERC7984 public immutable debtToken;
    IPriceFeed public immutable priceFeed;
    IRateEpoch public immutable rateEpoch;
    bool public immutable collateralIsPriced;
    address public immutable ghostGate;

    mapping(address => euint64) private _collateral;
    mapping(address => euint64) private _debt;
    mapping(address => euint64) private _liquidity;
    mapping(address => uint256) private _lastAccrual;
    struct LiquidationRequest {
        address borrower;
        uint64 price;
        euint64 collateral;
        euint64 debt;
    }

    mapping(bytes32 => LiquidationRequest) private _liquidationRequests;
    euint64 private _totalLent;

    error UnauthorizedRepayment(address payer, address borrower);
    error InvalidLiquidationRequest(bytes32 requestId);
    error NotLiquidatable(address borrower);
    error InvalidGhostGate();
    error GhostGateOnly(address caller);
    error InvalidGhostGatePeer(address peer);
    error AccrualOutOfRange(address pool);

    event CollateralDeposited(address indexed to, bytes32 amount);
    event Borrowed(address indexed borrower, address indexed to, bytes32 amount);
    event Repaid(address indexed from, bytes32 amount);
    event CollateralWithdrawn(address indexed from, address indexed to, bytes32 amount);
    event LiquidityDeposited(address indexed to, bytes32 amount);
    event LiquidityWithdrawn(address indexed from, address indexed to, bytes32 amount);
    event LiquidationRequested(address indexed borrower, bytes32 requestId);
    event LiquidationFinalized(
        address indexed borrower, address indexed liquidator, bytes32 requestId, bytes32 repaid, bytes32 seized
    );
    event GhostGateCollateralReleased(address indexed owner, address indexed debtPool, bytes32 credited);
    event GhostGateDebtCredited(address indexed owner, bytes32 credited);

    constructor(
        address collateralToken_,
        address debtToken_,
        address priceFeed_,
        address rateEpoch_,
        bool collateralIsPriced_,
        address ghostGate_
    ) {
        require(ghostGate_ != address(0), InvalidGhostGate());
        collateralToken = IERC7984(collateralToken_);
        debtToken = IERC7984(debtToken_);
        priceFeed = IPriceFeed(priceFeed_);
        rateEpoch = IRateEpoch(rateEpoch_);
        collateralIsPriced = collateralIsPriced_;
        ghostGate = ghostGate_;
        _totalLent = FHE.allowThis(FHE.asEuint64(0));
    }

    modifier onlyGhostGate() {
        require(msg.sender == ghostGate, GhostGateOnly(msg.sender));
        _;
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
        external
        returns (euint64 credited)
    {
        _initPositions(to);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        credited = _pull(collateralToken, requested);
        _collateral[to] = _allowPosition(FHE.add(_collateral[to], credited), to);

        FHE.allowTransient(credited, msg.sender);
        emit CollateralDeposited(to, euint64.unwrap(credited));
    }

    function borrow(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 actual)
    {
        _initPositions(msg.sender);
        _accrue(msg.sender, false);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 debt = _debt[msg.sender];
        euint64 headroom = _subOrZero(_maxBorrow(_collateral[msg.sender], _price()), debt);
        euint64 available = _min(_availableLiquidity(), FHE.sub(type(uint64).max, _totalLent));
        actual = _send(debtToken, to, FHE.min(FHE.min(requested, headroom), available));

        _debt[msg.sender] = _allowPosition(FHE.add(debt, actual), msg.sender);
        _totalLent = FHE.allowThis(FHE.add(_totalLent, actual));
        FHE.allowTransient(actual, msg.sender);
        emit Borrowed(msg.sender, to, euint64.unwrap(actual));
    }

    function repay(address from, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 actual)
    {
        require(from == msg.sender, UnauthorizedRepayment(msg.sender, from));
        _initPositions(from);
        _accrue(from, false);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 debt = _debt[from];
        actual = _pull(debtToken, _min(requested, debt));

        _debt[from] = _allowPosition(FHE.sub(debt, actual), from);
        _totalLent = FHE.allowThis(FHE.sub(_totalLent, actual));
        FHE.allowTransient(actual, msg.sender);
        emit Repaid(from, euint64.unwrap(actual));
    }

    function withdrawCollateral(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 actual)
    {
        _initPositions(msg.sender);
        _accrue(msg.sender, false);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 collateral = _collateral[msg.sender];
        euint64 requiredCollateral = _requiredCollateral(_debt[msg.sender]);
        actual = _send(collateralToken, to, _min(requested, _subOrZero(collateral, requiredCollateral)));

        _collateral[msg.sender] = _allowPosition(FHE.sub(collateral, actual), msg.sender);
        FHE.allowTransient(actual, msg.sender);
        emit CollateralWithdrawn(msg.sender, to, euint64.unwrap(actual));
    }

    function depositLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        _initPositions(to);
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 credited = _pull(debtToken, requested);
        _liquidity[to] = _allowPosition(FHE.add(_liquidity[to], credited), to);
        emit LiquidityDeposited(to, euint64.unwrap(credited));
    }

    function withdrawLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 actual)
    {
        _initPositions(msg.sender);
        euint64 liquidity = _liquidity[msg.sender];
        euint64 requested = FHE.fromExternal(encryptedAmount, inputProof);
        actual = _send(debtToken, to, _min(_min(requested, liquidity), _availableLiquidity()));

        _liquidity[msg.sender] = _allowPosition(FHE.sub(liquidity, actual), msg.sender);
        FHE.allowTransient(actual, msg.sender);
        emit LiquidityWithdrawn(msg.sender, to, euint64.unwrap(actual));
    }

    function requestLiquidation(address borrower) external returns (bytes32 requestId) {
        _initPositions(borrower);
        _accrue(borrower, true);
        euint64 collateral = _collateral[borrower];
        euint64 debt = _debt[borrower];
        uint64 price = _price();
        ebool unhealthy = FHE.not(_isHealthy(collateral, debt, price));
        requestId = ebool.unwrap(unhealthy);
        address previousBorrower = _liquidationRequests[requestId].borrower;
        require(
            borrower != address(0) && (previousBorrower == address(0) || previousBorrower == borrower),
            InvalidLiquidationRequest(requestId)
        );
        FHE.makePubliclyDecryptable(unhealthy);
        _liquidationRequests[requestId] = LiquidationRequest(borrower, price, collateral, debt);
        emit LiquidationRequested(borrower, requestId);
    }

    function finalizeLiquidation(
        address borrower,
        bytes32 requestId,
        bool unhealthy,
        bytes calldata decryptionProof,
        externalEuint64 repayAmount,
        bytes calldata repayProof
    ) external returns (euint64 repaid, euint64 seized) {
        LiquidationRequest storage request = _liquidationRequests[requestId];
        require(
            borrower != address(0) && request.borrower == borrower &&
                euint64.unwrap(request.collateral) == euint64.unwrap(_collateral[borrower]) &&
                euint64.unwrap(request.debt) == euint64.unwrap(_debt[borrower]),
            InvalidLiquidationRequest(requestId)
        );
        uint64 price = _price();
        require(price != 0, NotLiquidatable(borrower));
        require(price == request.price, InvalidLiquidationRequest(requestId));
        // Accrual can only increase the matched debt, so it preserves an unhealthy result.
        _accrue(borrower, false);
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = requestId;
        FHE.checkSignatures(handles, abi.encode(unhealthy), decryptionProof);
        require(unhealthy, NotLiquidatable(borrower));
        delete _liquidationRequests[requestId];

        euint64 requested = FHE.fromExternal(repayAmount, repayProof);
        euint64 debt = _debt[borrower];
        // The 50% close factor is integer division by two.
        euint64 maxRepay = FHE.shr(debt, 1);
        repaid = _pull(debtToken, _min(requested, maxRepay));

        euint64 collateral = _collateral[borrower];
        // Use the amount actually transferred so an unfunded repayment cannot seize collateral.
        seized = _min(_liquidationCollateral(repaid, price), collateral);
        _debt[borrower] = _allowPosition(FHE.sub(debt, repaid), borrower);
        _totalLent = FHE.allowThis(FHE.sub(_totalLent, repaid));
        _collateral[borrower] = _allowPosition(FHE.sub(collateral, seized), borrower);
        _send(collateralToken, msg.sender, seized);

        FHE.allowTransient(repaid, msg.sender);
        FHE.allowTransient(seized, msg.sender);
        emit LiquidationFinalized(borrower, msg.sender, requestId, euint64.unwrap(repaid), euint64.unwrap(seized));
    }

    function ghostGateFingerprint(address owner, bool source) external view onlyGhostGate returns (bytes32) {
        bytes32 custody = source ? euint64.unwrap(collateralToken.confidentialBalanceOf(address(this))) : bytes32(0);
        return keccak256(abi.encode(
            address(this), owner, source, euint64.unwrap(_collateral[owner]), euint64.unwrap(_debt[owner]),
            _lastAccrual[owner], euint64.unwrap(_totalLent), _rateBps(), custody
        ));
    }

    function ghostGatePreviewDebt(address owner, uint64 at)
        external
        onlyGhostGate
        returns (euint64 debtUpper, ebool interestInRange)
    {
        (debtUpper, interestInRange) = _previewGhostGateDebt(owner, at);
        FHE.allowTransient(debtUpper, ghostGate);
        FHE.allowTransient(interestInRange, ghostGate);
    }

    function ghostGatePlanSource(address owner, uint64 price, uint64 at, euint64 debtUpper)
        external
        onlyGhostGate
        returns (euint64 matchUpper, ebool sourceSafe)
    {
        euint64 collateral = _zeroIfUninitialized(_collateral[owner]);
        matchUpper = _min(collateral, debtUpper);
        (euint64 sourceDebt, ebool interestInRange) = _previewGhostGateDebt(owner, at);
        euint64 custody = _zeroIfUninitialized(collateralToken.confidentialBalanceOf(address(this)));
        sourceSafe = FHE.and(interestInRange, FHE.ge(custody, matchUpper));
        sourceSafe = FHE.and(sourceSafe, _isHealthy(collateral, sourceDebt, price));
        sourceSafe = FHE.and(sourceSafe, _isHealthy(FHE.sub(collateral, matchUpper), sourceDebt, price));
        FHE.allowTransient(matchUpper, ghostGate);
        FHE.allowTransient(sourceSafe, ghostGate);
    }

    function ghostGateCheckDebt(address owner, uint64 price, euint64 debtUpper, euint64 matchUpper)
        external
        onlyGhostGate
        returns (ebool debtSafe)
    {
        euint64 collateral = _zeroIfUninitialized(_collateral[owner]);
        ebool matchInRange = FHE.or(FHE.eq(matchUpper, debtUpper), FHE.lt(matchUpper, debtUpper));
        debtSafe = FHE.and(matchInRange, _isHealthy(collateral, debtUpper, price));
        debtSafe = FHE.and(debtSafe, _isHealthy(collateral, _subOrZero(debtUpper, matchUpper), price));
        FHE.allowTransient(debtSafe, ghostGate);
    }

    function ghostGateAccrueDebt(address owner) external onlyGhostGate returns (euint64 accruedDebt) {
        _initPositions(owner);
        _accrue(owner, true);
        return FHE.allowTransient(_debt[owner], ghostGate);
    }

    function ghostGateRelease(address owner, address debtPool, euint64 accruedDebt)
        external
        onlyGhostGate
        returns (euint64 credited)
    {
        IGhostGateMarkets markets = IGhostGateMarkets(ghostGate);
        address peer = collateralIsPriced ? markets.m1() : markets.m0();
        require(
            debtPool == peer && address(LendingPool(debtPool).debtToken()) == address(collateralToken),
            InvalidGhostGatePeer(debtPool)
        );
        _initPositions(owner);
        _accrue(owner, true);
        euint64 collateral = _collateral[owner];
        credited = _send(collateralToken, debtPool, _min(collateral, accruedDebt));
        _collateral[owner] = _allowPosition(FHE.sub(collateral, credited), owner);
        FHE.allowTransient(credited, ghostGate);
        emit GhostGateCollateralReleased(owner, debtPool, euint64.unwrap(credited));
    }

    function ghostGateCredit(address owner, euint64 credited) external onlyGhostGate {
        _debt[owner] = _allowPosition(FHE.sub(_debt[owner], credited), owner);
        _totalLent = FHE.allowThis(FHE.sub(_totalLent, credited));
        emit GhostGateDebtCredited(owner, euint64.unwrap(credited));
    }

    function _initPositions(address account) private {
        _initPosition(_collateral, account);
        _initPosition(_debt, account);
        _initPosition(_liquidity, account);
    }

    function _initPosition(mapping(address => euint64) storage positions, address account) private {
        if (euint64.unwrap(positions[account]) == bytes32(0)) {
            positions[account] = _allowPosition(FHE.asEuint64(0), account);
        }
    }

    // Interest increases totalLent and is paid into the pool's debt token balance at repayment.
    // Liquidity withdrawals remain capped at recorded deposits, so surplus interest stays in the
    // pool until pro-rata lender yield distribution is implemented.
    function _accrue(address borrower, bool isHealthCheck) private {
        uint64 growthBps = _growthBps(borrower, block.timestamp);
        // Frequent health checks must preserve elapsed time until a full basis point has accrued.
        if (isHealthCheck && growthBps == 0 && _lastAccrual[borrower] != 0 && _rateBps() != 0) return;
        _lastAccrual[borrower] = block.timestamp;
        if (growthBps == 0) return;

        euint64 oldDebt = _debt[borrower];
        euint64 increase = _interestIncrease(oldDebt, growthBps);
        _debt[borrower] = _allowPosition(FHE.add(oldDebt, increase), borrower);
        _totalLent = FHE.allowThis(FHE.add(_totalLent, increase));
    }

    function _rateBps() private view returns (uint256) {
        return address(rateEpoch) == address(0) ? 0 : rateEpoch.currentRate();
    }

    function _growthBps(address owner, uint256 at) private view returns (uint64) {
        uint256 last = _lastAccrual[owner];
        if (last == 0) return 0;
        require(at >= last, AccrualOutOfRange(address(this)));
        uint256 elapsed = at - last;
        uint256 rate = _rateBps();
        require(elapsed == 0 || rate <= type(uint256).max / elapsed, AccrualOutOfRange(address(this)));
        uint256 growth = rate * elapsed / RATE_EPOCH_DURATION;
        require(growth <= type(uint64).max, AccrualOutOfRange(address(this)));
        return uint64(growth);
    }

    function _interestIncrease(euint64 debt, uint64 growthBps) private returns (euint64) {
        // Scale only the interest component so the principal is preserved if the product is capped.
        euint64 interestBase = FHE.min(debt, type(uint64).max / growthBps);
        euint64 interest = FHE.div(FHE.mul(interestBase, growthBps), BPS_SCALE);
        return _min(interest, FHE.sub(type(uint64).max, _zeroIfUninitialized(_totalLent)));
    }

    function _previewGhostGateDebt(address owner, uint64 at) private returns (euint64 debt, ebool interestInRange) {
        debt = _zeroIfUninitialized(_debt[owner]);
        uint64 growthBps = _growthBps(owner, at);
        if (growthBps == 0) return (debt, FHE.asEbool(true));

        euint128 product = FHE.mul(FHE.asEuint128(debt), uint128(growthBps));
        interestInRange = FHE.le(product, uint128(type(uint64).max));
        debt = FHE.add(debt, _interestIncrease(debt, growthBps));
    }

    function _zeroIfUninitialized(euint64 handle) private returns (euint64) {
        return FHE.isInitialized(handle) ? handle : FHE.asEuint64(0);
    }

    function _maxBorrow(euint64 collateral, uint64 price) private returns (euint64) {
        euint128 limit = _borrowLimit(collateral, price);
        if (!collateralIsPriced) limit = FHE.min(limit, uint128(type(uint64).max));
        return FHE.asEuint64(limit);
    }

    function _borrowLimit(euint64 collateral, uint64 price) private returns (euint128) {
        if (price == 0) return FHE.asEuint128(0);
        if (collateralIsPriced) return FHE.asEuint128(_pricedBorrowLimit(collateral, price));

        return FHE.div(_scaledUsdCapacity(collateral), price);
    }

    function _scaledUsdCapacity(euint64 collateral) private returns (euint128) {
        // At 80% LLTV, floor(C * 80 / 100) is exactly floor((C << 2) / 5).
        euint128 usdValue = FHE.div(FHE.shl(FHE.asEuint128(collateral), 2), 5);
        return FHE.mul(usdValue, uint128(PRICE_SCALE));
    }

    function _isHealthy(euint64 collateral, euint64 debt, uint64 price) private returns (ebool) {
        if (price == 0) return FHE.eq(debt, 0);
        if (collateralIsPriced) return FHE.le(debt, _pricedBorrowLimit(collateral, price));
        // For positive P, D <= floor(capacity / P) is exactly D * P <= capacity.
        return FHE.le(FHE.mul(FHE.asEuint128(debt), uint128(price)), _scaledUsdCapacity(collateral));
    }

    function _pricedBorrowLimit(euint64 collateral, uint64 price) private returns (euint64) {
        // The price product fits in 64 bits for 50 WETH at $3,000 (about 61 WETH at the limit).
        // Cap the collateral used for borrowing at the largest amount with a safe price product.
        euint64 pricedCollateral = _min(collateral, FHE.asEuint64(type(uint64).max / price));
        euint64 value = FHE.div(FHE.mul(pricedCollateral, price), PRICE_SCALE);
        return FHE.div(FHE.mul(value, lltv), PERCENT_SCALE);
    }

    function _requiredCollateral(euint64 debt) private returns (euint64) {
        uint64 price = _price();
        if (price == 0) {
            return FHE.select(FHE.lt(debt, 1), FHE.asEuint64(0), FHE.asEuint64(type(uint64).max));
        }

        if (!collateralIsPriced) {
            // 5 / (4 * 1e8) is 1 / 80,000,000. Round only after applying both factors.
            uint64 divisor = PRICE_SCALE * lltv / PERCENT_SCALE;
            euint64 pricedDebt = FHE.mul(debt, price);
            return FHE.div(FHE.add(pricedDebt, divisor - 1), divisor);
        }

        // At 80% LLTV, ceil(debt * 5 / 4) uses debt * 5 + 3, which fits
        // in uint64 only for debt <= (uint64.max - 3) / 5.
        euint64 requiredValue = FHE.shr(FHE.add(FHE.mul(debt, 5), 3), 2);
        return _ceilCollateral(requiredValue, price);
    }

    function _ceilCollateral(euint64 value, uint64 price) private returns (euint64) {
        if (!collateralIsPriced) return value; // USD value has already been rounded up.

        // The uint64 scaled product can wrap for value > uint64.max / PRICE_SCALE.
        euint64 scaledValue = FHE.mul(value, PRICE_SCALE);
        // Subtract before dividing to avoid overflow, and handle zero with an encrypted select.
        euint64 rounded = FHE.add(FHE.div(FHE.sub(scaledValue, 1), price), 1);
        return FHE.select(FHE.lt(value, 1), FHE.asEuint64(0), rounded);
    }

    function _liquidationCollateral(euint64 repaid, uint64 price) private returns (euint64) {
        uint64 bonusDivisor = PERCENT_SCALE / LIQUIDATION_BONUS;
        if (collateralIsPriced) {
            return _ceilCollateral(FHE.add(repaid, FHE.div(repaid, bonusDivisor)), price);
        }

        // Keep the price product and 5% bonus in uint64. Rounding the bonus in debt units
        // would lose up to one cWETH base unit of value before conversion to cUSDC.
        euint64 pricedRepayment = FHE.mul(repaid, price);
        euint64 adjusted = FHE.add(pricedRepayment, FHE.div(FHE.sub(pricedRepayment, 1), bonusDivisor));
        euint64 rounded = FHE.add(FHE.div(adjusted, PRICE_SCALE), 1);
        euint64 usdValue = FHE.select(FHE.lt(repaid, 1), FHE.asEuint64(0), rounded);
        return _ceilCollateral(usdValue, price);
    }

    function _price() private view returns (uint64) {
        uint256 price = priceFeed.latestPrice();
        return price <= type(uint64).max ? uint64(price) : 0;
    }

    function _availableLiquidity() private view returns (euint64) {
        // Loan transfers already reduce the pool's token balance.
        return debtToken.confidentialBalanceOf(address(this));
    }

    function _pull(IERC7984 token, euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransferFrom(msg.sender, address(this), amount);
    }

    function _send(IERC7984 token, address to, euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(token));
        return token.confidentialTransfer(to, amount);
    }

    function _allowPosition(euint64 amount, address owner) private returns (euint64) {
        FHE.allowThis(amount);
        return FHE.allow(amount, owner);
    }

    function _min(euint64 a, euint64 b) private returns (euint64) {
        return FHE.select(FHE.lt(a, b), a, b);
    }

    function _subOrZero(euint64 a, euint64 b) private returns (euint64) {
        return FHE.select(FHE.lt(b, a), FHE.sub(a, b), FHE.asEuint64(0));
    }
}
