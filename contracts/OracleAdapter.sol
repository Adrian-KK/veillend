// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AggregatorV3Interface} from "@chainlink/contracts/src/v0.8/shared/interfaces/AggregatorV3Interface.sol";
import {IPriceFeed} from "./interfaces/IPriceFeed.sol";

contract OracleAdapter is IPriceFeed {
    AggregatorV3Interface public immutable aggregator;
    uint256 public immutable stalenessWindow;
    uint8 public constant override decimals = 8;

    error StalePrice(uint256 updatedAt);
    error InvalidPrice(int256 answer);

    constructor(address aggregator_, uint256 stalenessWindow_) {
        aggregator = AggregatorV3Interface(aggregator_);
        stalenessWindow = stalenessWindow_;
    }

    function latestPrice() external view override returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = aggregator.latestRoundData();
        if (block.timestamp - updatedAt > stalenessWindow) revert StalePrice(updatedAt);
        if (answer <= 0) revert InvalidPrice(answer);
        return uint256(answer);
    }
}
