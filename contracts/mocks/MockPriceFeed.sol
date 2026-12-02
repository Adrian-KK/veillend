// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IPriceFeed} from "../interfaces/IPriceFeed.sol";

contract MockPriceFeed is IPriceFeed {
    uint256 public override latestPrice;
    uint8 public constant override decimals = 8;

    constructor(uint256 initialPrice) {
        latestPrice = initialPrice;
    }

    function setPrice(uint256 newPrice) external {
        latestPrice = newPrice;
    }
}
