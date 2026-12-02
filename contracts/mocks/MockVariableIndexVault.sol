// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {MockYieldVault} from "../MockYieldVault.sol";

contract MockVariableIndexVault is MockYieldVault {
    uint64 private _testIndex;

    constructor(address asset_, uint64 activationTime_) MockYieldVault(asset_, activationTime_) {}

    function setIndex(uint64 index) external {
        _testIndex = index;
    }

    function shareIndex() public view override returns (uint64) {
        return _testIndex == 0 ? super.shareIndex() : _testIndex;
    }
}
