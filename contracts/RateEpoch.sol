// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IRateEpoch} from "./interfaces/IRateEpoch.sol";

contract RateEpoch is IRateEpoch {
    uint256 public constant EPOCH_DURATION = 300;

    address public immutable keeper;
    uint256 public immutable startTime;
    uint256 public currentEpoch;
    mapping(uint256 => uint256) public epochRate;
    uint256 public override currentRate;

    error NotKeeper();
    error EpochNotOver();

    event EpochClosed(uint256 indexed epoch, uint256 rateBps);

    constructor(uint256 initialRateBps) {
        keeper = msg.sender;
        startTime = block.timestamp;
        epochRate[0] = initialRateBps;
        currentRate = initialRateBps;
    }

    function closeEpoch(uint256 nextRateBps) external {
        if (msg.sender != keeper) revert NotKeeper();
        uint256 nextEpoch = currentEpoch + 1;
        if (block.timestamp < startTime + nextEpoch * EPOCH_DURATION) revert EpochNotOver();

        currentEpoch = nextEpoch;
        epochRate[nextEpoch] = nextRateBps;
        currentRate = nextRateBps;
        emit EpochClosed(nextEpoch, nextRateBps);
    }

    function epochOf(uint256 timestamp) public view returns (uint256) {
        return timestamp < startTime ? 0 : (timestamp - startTime) / EPOCH_DURATION;
    }
}
