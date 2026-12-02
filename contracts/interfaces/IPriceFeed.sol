// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface IPriceFeed {
    /// @notice USD price of one WETH, scaled to eight decimals.
    function latestPrice() external view returns (uint256);

    function decimals() external view returns (uint8);
}
