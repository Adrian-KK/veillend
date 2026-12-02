// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface IRateEpoch {
    function currentRate() external view returns (uint256);
}
