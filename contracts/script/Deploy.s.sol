// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {MockUSDT} from "../src/MockUSDT.sol";

/// @notice Deploys BeatMint contracts. Reuses MOCK_USDT_ADDRESS if it is set.
contract Deploy is Script {
    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address usdt = vm.envOr("MOCK_USDT_ADDRESS", address(0));

        vm.startBroadcast(deployerKey);
        if (usdt == address(0)) usdt = address(new MockUSDT());
        vm.stopBroadcast();

        console.log("MOCK_USDT_ADDRESS=%s", usdt);
    }
}
