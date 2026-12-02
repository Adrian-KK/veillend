// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {LendingPool} from "./LendingPool.sol";
import {IPriceFeed} from "./interfaces/IPriceFeed.sol";

contract GhostGate is ZamaEthereumConfig, ReentrancyGuard {
    uint64 public constant MAX_TTL = 900;
    uint64 public constant MAX_REQUEST_TTL = MAX_TTL;

    address public immutable m0;
    address public immutable m1;
    address public immutable cWeth;
    address public immutable cUsdc;
    address public immutable priceFeed;

    struct NettingRequest {
        address owner;
        uint8 debtMarket;
        uint64 deadline;
        uint64 price;
        bytes32 sourceFingerprint;
        bytes32 debtFingerprint;
        bytes32 safetyHandle;
    }

    uint256 private _nextRequestId = 1;
    mapping(address => uint256) public activeRequestOf;
    mapping(uint256 => NettingRequest) private _requests;

    error InvalidConfiguration();
    error InvalidDebtMarket(uint8 debtMarket);
    error InvalidDeadline(uint64 deadline);
    error ActiveNettingExists(uint256 requestId);
    error InvalidNettingRequest(uint256 requestId);
    error NettingExpired(uint256 requestId);
    error NotRequestOwner(uint256 requestId, address caller);
    error OraclePriceOutOfRange(uint256 price);
    error OraclePriceChanged(uint64 expected, uint64 actual);
    error StaleNetting(uint256 requestId);
    error UnsafeNetting(uint256 requestId);

    event NettingRequested(
        uint256 indexed requestId,
        address indexed owner,
        uint8 indexed debtMarket,
        uint64 deadline,
        uint64 price,
        bytes32 safetyHandle
    );
    event NettingFinalized(uint256 indexed requestId, address indexed owner, uint8 indexed debtMarket, address submitter);
    event NettingCancelled(uint256 indexed requestId, address indexed owner);

    constructor(address m0_, address m1_, address cWeth_, address cUsdc_, address priceFeed_) {
        require(
            m0_ != m1_ && cWeth_ != cUsdc_ && m0_.code.length != 0 && m1_.code.length != 0
                && cWeth_.code.length != 0 && cUsdc_.code.length != 0 && priceFeed_.code.length != 0,
            InvalidConfiguration()
        );
        require(
            IERC7984(cWeth_).decimals() == 6 && IERC7984(cUsdc_).decimals() == 6
                && IPriceFeed(priceFeed_).decimals() == 8,
            InvalidConfiguration()
        );
        LendingPool pool0 = LendingPool(m0_);
        LendingPool pool1 = LendingPool(m1_);
        require(
            _validPool(pool0, cWeth_, cUsdc_, priceFeed_, true)
                && _validPool(pool1, cUsdc_, cWeth_, priceFeed_, false)
                && pool0.rateEpoch() != pool1.rateEpoch(),
            InvalidConfiguration()
        );
        m0 = m0_;
        m1 = m1_;
        cWeth = cWeth_;
        cUsdc = cUsdc_;
        priceFeed = priceFeed_;
    }

    function getRequest(uint256 requestId) external view returns (NettingRequest memory) {
        return _requests[requestId];
    }

    function requestNetting(uint8 debtMarket, uint64 deadline) external nonReentrant returns (uint256 requestId) {
        (LendingPool source, LendingPool debt) = _route(debtMarket);
        require(deadline > block.timestamp && deadline - block.timestamp <= MAX_TTL, InvalidDeadline(deadline));
        address owner = msg.sender;
        uint256 previousId = activeRequestOf[owner];
        if (previousId != 0) {
            require(block.timestamp > _requests[previousId].deadline, ActiveNettingExists(previousId));
            _cancel(previousId, owner);
        }

        uint64 price = _readPrice();
        bytes32 sourceFingerprint = source.ghostGateFingerprint(owner, true);
        bytes32 debtFingerprint = debt.ghostGateFingerprint(owner, false);
        requestId = _nextRequestId++;
        ebool safe = _prepareSafety(source, debt, owner, price, deadline, requestId);
        FHE.allowThis(safe);
        FHE.makePubliclyDecryptable(safe);

        bytes32 safetyHandle = ebool.unwrap(safe);
        _requests[requestId] = NettingRequest(
            owner, debtMarket, deadline, price, sourceFingerprint, debtFingerprint, safetyHandle
        );
        activeRequestOf[owner] = requestId;
        emit NettingRequested(requestId, owner, debtMarket, deadline, price, safetyHandle);
    }

    function finalizeNetting(uint256 requestId, bool safe, bytes calldata decryptionProof) external nonReentrant {
        NettingRequest memory request = _requests[requestId];
        address owner = request.owner;
        require(owner != address(0) && activeRequestOf[owner] == requestId, InvalidNettingRequest(requestId));
        require(block.timestamp <= request.deadline, NettingExpired(requestId));

        uint64 price = _readPrice();
        require(price == request.price, OraclePriceChanged(request.price, price));
        (LendingPool source, LendingPool debt) = _route(request.debtMarket);
        require(
            source.ghostGateFingerprint(owner, true) == request.sourceFingerprint
                && debt.ghostGateFingerprint(owner, false) == request.debtFingerprint,
            StaleNetting(requestId)
        );

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = request.safetyHandle;
        FHE.checkSignatures(handles, abi.encode(safe), decryptionProof);
        require(safe, UnsafeNetting(requestId));

        _clear(requestId, owner);
        euint64 accruedDebt = debt.ghostGateAccrueDebt(owner);
        FHE.allowTransient(accruedDebt, address(source));
        euint64 credited = source.ghostGateRelease(owner, address(debt), accruedDebt);
        FHE.allowTransient(credited, address(debt));
        debt.ghostGateCredit(owner, credited);
        emit NettingFinalized(requestId, owner, request.debtMarket, msg.sender);
    }

    function cancelNetting(uint256 requestId) external nonReentrant {
        address owner = _requests[requestId].owner;
        require(owner != address(0) && activeRequestOf[owner] == requestId, InvalidNettingRequest(requestId));
        require(owner == msg.sender, NotRequestOwner(requestId, msg.sender));
        _cancel(requestId, owner);
    }

    function _validPool(LendingPool pool, address collateral, address debt, address feed, bool priced)
        private view returns (bool)
    {
        return pool.ghostGate() == address(this) && address(pool.collateralToken()) == collateral
            && address(pool.debtToken()) == debt && address(pool.priceFeed()) == feed
            && pool.collateralIsPriced() == priced && pool.lltv() == 80 && address(pool.rateEpoch()).code.length != 0;
    }

    function _readPrice() private view returns (uint64) {
        uint256 price = IPriceFeed(priceFeed).latestPrice();
        require(price != 0 && price <= type(uint64).max, OraclePriceOutOfRange(price));
        return uint64(price);
    }

    function _route(uint8 debtMarket) private view returns (LendingPool source, LendingPool debt) {
        if (debtMarket == 0) return (LendingPool(m1), LendingPool(m0));
        if (debtMarket == 1) return (LendingPool(m0), LendingPool(m1));
        revert InvalidDebtMarket(debtMarket);
    }

    function _prepareSafety(
        LendingPool source, LendingPool debt, address owner, uint64 price, uint64 deadline, uint256 requestId
    ) private returns (ebool) {
        (euint64 debtUpper, ebool targetInterestInRange) = debt.ghostGatePreviewDebt(owner, deadline);
        FHE.allowTransient(debtUpper, address(source));
        (euint64 matchUpper, ebool sourceSafe) = source.ghostGatePlanSource(owner, price, deadline, debtUpper);
        FHE.allowTransient(matchUpper, address(debt));
        ebool debtSafe = debt.ghostGateCheckDebt(owner, price, debtUpper, matchUpper);
        return _bindSafety(FHE.and(FHE.and(targetInterestInRange, sourceSafe), debtSafe), requestId);
    }

    function _bindSafety(ebool candidate, uint256 requestId) private returns (ebool) {
        uint256 domain = uint256(keccak256(abi.encode(block.chainid, address(this), requestId)));
        uint128 high = uint128(domain >> 128);
        uint128 low = uint128(domain);
        ebool bound = FHE.and(candidate, FHE.eq(FHE.asEuint128(high), high));
        return FHE.and(bound, FHE.eq(FHE.asEuint128(low), low));
    }

    function _cancel(uint256 requestId, address owner) private {
        _clear(requestId, owner);
        emit NettingCancelled(requestId, owner);
    }

    function _clear(uint256 requestId, address owner) private {
        delete activeRequestOf[owner];
        delete _requests[requestId];
    }
}
