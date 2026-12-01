// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LevelNFT} from "../src/LevelNFT.sol";

contract LevelNFTTest is Test {
    LevelNFT levels;
    address creator = makeAddr("creator");
    address buyer = makeAddr("buyer");
    bytes32 constant HASH = keccak256("beatmap");

    function setUp() public {
        levels = new LevelNFT();
    }

    function test_MintRecordsCreatorHashAndUri() public {
        vm.expectEmit(true, true, true, true);
        emit LevelNFT.LevelMinted(1, creator, HASH, "https://beatmint.test/levels/1.json");
        vm.prank(creator);
        uint256 id = levels.mint("https://beatmint.test/levels/1.json", HASH);

        assertEq(id, 1);
        assertEq(levels.ownerOf(1), creator);
        assertEq(levels.creatorOf(1), creator);
        assertEq(levels.beatmapHashOf(1), HASH);
        assertEq(levels.tokenURI(1), "https://beatmint.test/levels/1.json");
        assertEq(levels.totalMinted(), 1);
    }

    function test_IdsIncreaseFromOne() public {
        vm.startPrank(creator);
        assertEq(levels.mint("a", HASH), 1);
        assertEq(levels.mint("b", keccak256("other")), 2);
    }

    function test_CreatorStaysAfterTransfer() public {
        vm.prank(creator);
        levels.mint("a", HASH);
        vm.prank(creator);
        levels.transferFrom(creator, buyer, 1);

        assertEq(levels.ownerOf(1), buyer);
        assertEq(levels.creatorOf(1), creator);
    }

    function test_RejectsEmptyUriAndHash() public {
        vm.expectRevert(LevelNFT.EmptyURI.selector);
        levels.mint("", HASH);
        vm.expectRevert(LevelNFT.EmptyBeatmapHash.selector);
        levels.mint("a", bytes32(0));
    }

    function test_UnknownLevelHasNoCreator() public view {
        assertEq(levels.creatorOf(1), address(0));
        assertEq(levels.creatorOf(0), address(0));
    }

    function test_MintToContractWithoutReceiverHookDoesNotCallBack() public {
        // The test contract has no onERC721Received; _mint must still succeed and not call it.
        uint256 id = levels.mint("a", HASH);
        assertEq(levels.ownerOf(id), address(this));
    }
}
