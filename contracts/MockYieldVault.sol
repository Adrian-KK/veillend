// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IVaultPool {
    function vault() external view returns (address);
    function debtToken() external view returns (address);
}

contract MockYieldVault is ERC7984, ZamaEthereumConfig, ReentrancyGuard {
    uint64 public constant SHARE_CAP = 10_000_000;
    uint64 public constant ASSET_CAP = 10_100_000;

    IERC7984 public immutable asset;
    address public immutable binder;
    uint64 public immutable activationTime;
    address public pool;

    error InvalidVaultConfig();
    error OnlyBinder(address caller);
    error PoolAlreadyBound(address pool);
    error InvalidPool(address pool);
    error OnlyPool(address caller);
    error AmountDisclosureDisabled();

    event PoolBound(address indexed pool);
    event YieldFunded(address indexed payer, bytes32 credited);
    event VaultDeposited(address indexed account, bytes32 credited, bytes32 minted);
    event VaultRedeemed(address indexed account, bytes32 burned, bytes32 paid);

    constructor(address asset_, uint64 activationTime_) ERC7984("VeilLend Demo Vault Share", "cvcUSDC", "") {
        require(asset_.code.length != 0 && activationTime_ > block.timestamp, InvalidVaultConfig());
        require(IERC7984(asset_).decimals() == 6, InvalidVaultConfig());
        asset = IERC7984(asset_);
        binder = msg.sender;
        activationTime = activationTime_;
    }

    modifier onlyPool() {
        require(msg.sender == pool, OnlyPool(msg.sender));
        _;
    }

    function bindPool(address pool_) external nonReentrant {
        require(msg.sender == binder, OnlyBinder(msg.sender));
        require(pool == address(0), PoolAlreadyBound(pool));
        require(pool_.code.length != 0 && _matchesPool(pool_), InvalidPool(pool_));
        require(asset.isOperator(pool_, address(this)), InvalidPool(pool_));
        pool = pool_;
        emit PoolBound(pool_);
    }

    function _matchesPool(address candidate) private view returns (bool) {
        try IVaultPool(candidate).vault() returns (address linkedVault) {
            if (linkedVault != address(this)) return false;
        } catch {
            return false;
        }
        try IVaultPool(candidate).debtToken() returns (address linkedAsset) {
            return linkedAsset == address(asset);
        } catch {
            return false;
        }
    }

    function shareIndex() public view virtual returns (uint64) {
        return block.timestamp < activationTime ? 100 : 101;
    }

    function fundYield(externalEuint64 assets, bytes calldata inputProof)
        external nonReentrant returns (euint64 credited)
    {
        credited = _pullAsset(msg.sender, FHE.fromExternal(assets, inputProof));
        emit YieldFunded(msg.sender, euint64.unwrap(credited));
    }

    function deposit(externalEuint64 assets, bytes calldata inputProof)
        external nonReentrant returns (euint64 credited, euint64 minted)
    {
        return _deposit(msg.sender, FHE.fromExternal(assets, inputProof), shareIndex(), false);
    }

    function redeem(externalEuint64 shares, bytes calldata inputProof)
        external nonReentrant returns (euint64 burned, euint64 paid)
    {
        euint64 requested = FHE.fromExternal(shares, inputProof);
        euint64 bounded = FHE.select(FHE.le(requested, SHARE_CAP), requested, FHE.asEuint64(0));
        return _redeem(msg.sender, bounded, shareIndex());
    }

    function canDepositFromPool(euint64 assets, euint64 shares)
        external onlyPool nonReentrant returns (ebool allowed)
    {
        uint64 index = shareIndex();
        euint64 boundedAssets = FHE.min(assets, ASSET_CAP);
        euint64 boundedShares = FHE.min(shares, SHARE_CAP);
        euint32 bounded = FHE.asEuint32(boundedShares);
        euint32 lots = FHE.div(bounded, 100);
        euint64 expectedAssets = index == 100 ? boundedShares
            : FHE.asEuint64(index == 101 ? FHE.add(bounded, lots) : FHE.mul(lots, uint32(index)));
        ebool assetsMatch = FHE.eq(assets, expectedAssets);
        ebool wholeLots = FHE.eq(bounded, FHE.mul(lots, 100));
        allowed = FHE.and(
            FHE.and(assetsMatch, wholeLots),
            FHE.and(FHE.and(FHE.le(assets, ASSET_CAP), FHE.le(shares, SHARE_CAP)), _covered(boundedAssets, boundedShares))
        );
        FHE.allowTransient(allowed, pool);
    }

    function depositFromPool(euint64 assets)
        external onlyPool nonReentrant returns (euint64 credited, euint64 minted)
    {
        (credited, minted) = _deposit(pool, assets, shareIndex(), true);
        FHE.allowTransient(credited, pool);
        FHE.allowTransient(minted, pool);
    }

    function redeemForPool(euint64 shares)
        external onlyPool nonReentrant returns (euint64 burned, euint64 paid)
    {
        // The bound pool already selects zero unless shares fit the owner's collateral and the supply cap.
        (burned, paid) = _redeem(pool, shares, shareIndex());
        FHE.allowTransient(burned, pool);
        FHE.allowTransient(paid, pool);
    }

    function requestDiscloseEncryptedAmount(euint64) public pure override {
        revert AmountDisclosureDisabled();
    }

    function discloseEncryptedAmount(euint64, uint64, bytes calldata) public pure override {
        revert AmountDisclosureDisabled();
    }

    function _deposit(address account, euint64 assets, uint64 index, bool wholeLots)
        private returns (euint64 credited, euint64 minted)
    {
        euint64 boundedAssets = FHE.min(assets, ASSET_CAP);
        ebool covered;
        if (wholeLots && index == 101) {
            covered = _coveredMatureBatches(boundedAssets);
        } else {
            euint64 shares = _sharesFor(boundedAssets, index, wholeLots);
            covered = FHE.and(FHE.ne(shares, 0), _covered(boundedAssets, shares));
        }
        ebool allowed = FHE.and(FHE.le(assets, ASSET_CAP), covered);
        credited = _pullAsset(account, FHE.select(allowed, assets, FHE.asEuint64(0)));
        euint64 mintAmount = _sharesFor(credited, index, wholeLots);
        if (!FHE.isInitialized(confidentialTotalSupply())) {
            // ERC-7984's first mint stores its input as supply. Keep that handle private.
            mintAmount = FHE.add(mintAmount, FHE.and(FHE.randEuint64(), uint64(0)));
        }
        minted = _mint(account, mintAmount);
        emit VaultDeposited(account, euint64.unwrap(credited), euint64.unwrap(minted));
    }

    function _sharesFor(euint64 assets, uint64 index, bool wholeLots) private returns (euint64) {
        if (index == 100) return assets;
        // All callers bound assets by ASSET_CAP. Even the scaled amount fits in 32 bits.
        euint32 bounded = FHE.asEuint32(assets);
        if (wholeLots) return FHE.asEuint64(FHE.mul(FHE.div(bounded, uint32(index)), 100));
        return FHE.asEuint64(FHE.div(FHE.mul(bounded, 100), uint32(index)));
    }

    function _covered(euint64 assets, euint64 newShares) private returns (ebool) {
        euint64 reserve = _initialized(asset.confidentialBalanceOf(address(this)));
        // R + A >= ceil(101*S'/100) iff 100*(R + A) >= 101*S'.
        // ASSET_CAP by itself covers any permitted supply, so the reserve clamp preserves this test.
        // All scaled sums are below 2^32 after the clamps and issuance bounds.
        euint32 supply = FHE.asEuint32(_initialized(confidentialTotalSupply()));
        euint32 nextSupply = FHE.add(supply, FHE.asEuint32(newShares));
        euint32 reserveBound = FHE.asEuint32(FHE.min(reserve, ASSET_CAP));
        euint32 coverage = FHE.mul(FHE.add(reserveBound, FHE.asEuint32(assets)), 100);
        return FHE.and(FHE.le(nextSupply, uint32(SHARE_CAP)), FHE.ge(coverage, FHE.mul(nextSupply, 101)));
    }

    function _coveredMatureBatches(euint64 assets) private returns (ebool) {
        euint64 supply = _initialized(confidentialTotalSupply());
        euint64 reserve = _initialized(asset.confidentialBalanceOf(address(this)));
        // The pool passes 101 asset units per 100 shares, or zero. New shares pay for
        // their full coverage, and comparing scaled headroom avoids another encrypted division.
        euint64 scaledAssets = FHE.mul(assets, 100);
        euint64 available = FHE.mul(FHE.sub(SHARE_CAP, supply), 101);
        euint64 coverage = FHE.mul(FHE.min(reserve, ASSET_CAP), 100);
        return FHE.and(
            FHE.and(FHE.ge(assets, 101), FHE.le(scaledAssets, available)),
            FHE.ge(coverage, FHE.mul(supply, 101))
        );
    }

    function _redeem(address account, euint64 shares, uint64 index) private returns (euint64 burned, euint64 paid) {
        burned = _burn(account, shares);
        euint64 payout = burned;
        if (index != 100) {
            euint32 bounded = FHE.asEuint32(burned);
            payout = FHE.asEuint64(index == 101
                ? FHE.add(bounded, FHE.div(bounded, 100))
                : FHE.div(FHE.mul(bounded, uint32(index)), 100));
        }
        FHE.allowTransient(payout, address(asset));
        paid = asset.confidentialTransfer(account, payout);
        emit VaultRedeemed(account, euint64.unwrap(burned), euint64.unwrap(paid));
    }

    function _pullAsset(address payer, euint64 amount) private returns (euint64) {
        FHE.allowTransient(amount, address(asset));
        return asset.confidentialTransferFrom(payer, address(this), amount);
    }

    function _initialized(euint64 value) private returns (euint64) {
        return FHE.isInitialized(value) ? value : FHE.asEuint64(0);
    }
}
