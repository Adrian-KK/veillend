// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

contract MockAggregator {
    uint80 private _roundId = 1;
    int256 private _answer;
    uint256 private _updatedAt;

    constructor(int256 initialPrice) {
        _answer = initialPrice;
        _updatedAt = block.timestamp;
    }

    function setPrice(int256 price) external {
        ++_roundId;
        _answer = price;
        _updatedAt = block.timestamp;
    }

    function setUpdatedAt(uint256 timestamp) external {
        _updatedAt = timestamp;
    }

    function latestRoundData() external view returns (
        uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound
    ) {
        return (_roundId, _answer, _updatedAt, _updatedAt, _roundId);
    }
}
