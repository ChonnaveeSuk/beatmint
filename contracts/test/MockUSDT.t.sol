// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDT} from "../src/MockUSDT.sol";

contract MockUSDTTest is Test {
    MockUSDT usdt;
    address alice = makeAddr("alice");

    function setUp() public {
        usdt = new MockUSDT();
    }

    function test_HasSixDecimals() public view {
        assertEq(usdt.decimals(), 6);
        assertEq(usdt.symbol(), "USDT");
    }

    function test_FaucetMintsToCaller() public {
        vm.prank(alice);
        usdt.faucet();
        assertEq(usdt.balanceOf(alice), 100e6);
    }

    function test_FaucetRespectsCooldown() public {
        vm.startPrank(alice);
        usdt.faucet();
        vm.expectRevert(abi.encodeWithSelector(MockUSDT.FaucetCooldown.selector, block.timestamp + 1 hours));
        usdt.faucet();

        vm.warp(block.timestamp + 1 hours);
        usdt.faucet();
        assertEq(usdt.balanceOf(alice), 200e6);
    }
}
