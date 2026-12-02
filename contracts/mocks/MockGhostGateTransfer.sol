// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

contract MockGhostGateTransfer is ZamaEthereumConfig {
    event Incremented(bytes32 result);

    function send(IERC7984 token, address recipient, uint64 amount) external {
        euint64 encrypted = FHE.asEuint64(amount);
        FHE.allowTransient(encrypted, address(token));
        _increment(token.confidentialTransfer(recipient, encrypted));
    }

    function receiveHandle(euint64 transferred) external {
        _increment(transferred);
    }

    function _increment(euint64 transferred) private {
        require(FHE.isAllowed(transferred, address(this)));
        emit Incremented(euint64.unwrap(FHE.add(transferred, 1)));
    }
}
