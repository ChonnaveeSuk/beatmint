// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ArcadeVault} from "../src/ArcadeVault.sol";
import {LevelNFT} from "../src/LevelNFT.sol";
import {PlainUSDT} from "./mocks/PlainUSDT.sol";

/// The mainnet set-up: a 6-decimal token without `permit`, a fee of 0.01, and a relayer that
/// pays the fee for guests who hold nothing.
contract SponsoredPlayTest is Test {
    uint256 constant FEE = 10_000; // 0.01 USDT
    uint256 constant MIN_ROUND = 60;
    uint256 constant SIGNER_KEY = 0xA11CE;
    uint256 constant GUEST_KEY = 0x6E57;
    uint256 constant OTHER_KEY = 0x07E2;

    PlainUSDT usdt;
    LevelNFT levels;
    ArcadeVault vault;
    address admin = makeAddr("admin");
    address creator = makeAddr("creator");
    address relayer = makeAddr("relayer");
    address stranger = makeAddr("stranger");
    address guest = vm.addr(GUEST_KEY);
    address other = vm.addr(OTHER_KEY);
    uint256 levelId;

    function setUp() public {
        usdt = new PlainUSDT();
        levels = new LevelNFT();
        vault = new ArcadeVault(IERC20(address(usdt)), levels, vm.addr(SIGNER_KEY), FEE, MIN_ROUND, admin);
        vm.prank(admin);
        vault.setRelayer(relayer);
        vm.prank(creator);
        levelId = levels.mint("https://beatmint.test/levels/1.json", keccak256("beatmap-1"));
        usdt.mint(relayer, 1e6); // 1 USDT
        vm.prank(relayer);
        usdt.approve(address(vault), type(uint256).max);
    }

    function _intent(uint256 key, address player) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(key, vault.hashPlay(player, levelId, vault.playNonces(player), block.timestamp + 10 minutes));
        return abi.encodePacked(r, s, v);
    }

    function _sponsored(uint256 key, address player) internal returns (uint256 playId) {
        bytes memory signature = _intent(key, player);
        vm.prank(relayer);
        playId = vault.playFor(player, levelId, block.timestamp + 10 minutes, signature);
    }

    function _score(uint256 playId, address player, uint256 score) internal {
        uint256 until = block.timestamp + 10 minutes;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, vault.hashScore(playId, player, levelId, score, until));
        vault.submitScoreFor(playId, score, until, abi.encodePacked(r, s, v));
    }

    function test_TheTokenHasSixDecimalsAndNoPermit() public {
        assertEq(usdt.decimals(), 6);
        (bool ok,) = address(usdt).staticcall(abi.encodeWithSignature("DOMAIN_SEPARATOR()"));
        assertFalse(ok, "no permit");
        (ok,) = address(usdt).staticcall(abi.encodeWithSignature("nonces(address)", guest));
        assertFalse(ok, "no permit nonces");
    }

    function test_RelayerPaysAndThePlayBelongsToThePlayer() public {
        uint256 playId = _sponsored(GUEST_KEY, guest);

        (address player, uint64 level, uint32 round, bool scored) = vault.plays(playId);
        assertEq(player, guest);
        assertEq(level, levelId);
        assertEq(round, 0);
        assertFalse(scored);
        assertEq(usdt.balanceOf(relayer), 1e6 - FEE, "the fee came from the relayer");
        assertEq(usdt.balanceOf(guest), 0, "the guest holds and pays nothing");
        assertEq(usdt.allowance(guest, address(vault)), 0, "the guest approved nothing");
        assertEq(usdt.balanceOf(address(vault)), FEE);
    }

    function test_TheFeeIsSplitSeventyThirty() public {
        _sponsored(GUEST_KEY, guest);
        assertEq(vault.withdrawable(creator), 7_000, "70% to the creator");
        assertEq(vault.roundInfo(levelId, 0).pool, 3_000, "30% to the prize pool");

        vm.prank(creator);
        vault.withdraw();
        assertEq(usdt.balanceOf(creator), 7_000);
    }

    function test_ThePrizeGoesToThePlayerNotTheRelayer() public {
        _score(_sponsored(GUEST_KEY, guest), guest, 900);
        _score(_sponsored(OTHER_KEY, other), other, 500);
        _score(_sponsored(GUEST_KEY, guest), guest, 100);

        vm.warp(block.timestamp + MIN_ROUND);
        vm.prank(creator);
        vault.closeRound(levelId);
        assertEq(vault.roundInfo(levelId, 0).winner, guest);

        uint256 relayerBefore = usdt.balanceOf(relayer);
        vm.prank(relayer);
        vault.claimPrizeFor(levelId, 0);
        assertEq(usdt.balanceOf(guest), 9_000, "three plays: 3 x 30% of 0.01 USDT");
        assertEq(usdt.balanceOf(relayer), relayerBefore, "claiming for the winner pays the relayer nothing");
        assertEq(usdt.balanceOf(address(vault)), vault.withdrawable(creator), "only the creator's share is left");
    }

    function test_OnlyTheRelayerCanCallIt() public {
        bytes memory signature = _intent(GUEST_KEY, guest);
        uint256 until = block.timestamp + 10 minutes;
        usdt.mint(stranger, 1e6);
        vm.startPrank(stranger);
        usdt.approve(address(vault), type(uint256).max);
        vm.expectRevert(ArcadeVault.NotRelayer.selector);
        vault.playFor(guest, levelId, until, signature);
        vm.stopPrank();

        vm.prank(guest);
        vm.expectRevert(ArcadeVault.NotRelayer.selector);
        vault.playFor(guest, levelId, until, signature);

        vm.prank(admin);
        vm.expectRevert(ArcadeVault.NotRelayer.selector);
        vault.playFor(guest, levelId, until, signature);
        assertEq(vault.totalPlays(), 0);
        assertEq(vault.playNonces(guest), 0, "a refused call uses up nothing");
    }

    function test_OnlyTheOwnerSetsTheRelayer_AndZeroSwitchesItOff() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vault.setRelayer(stranger);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, relayer));
        vault.setRelayer(stranger);

        vm.prank(admin);
        vault.setRelayer(address(0));
        bytes memory signature = _intent(GUEST_KEY, guest);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.NotRelayer.selector);
        vault.playFor(guest, levelId, block.timestamp + 10 minutes, signature);
    }

    function test_AFreshVaultHasNoRelayer() public {
        ArcadeVault fresh = new ArcadeVault(IERC20(address(usdt)), levels, vm.addr(SIGNER_KEY), FEE, MIN_ROUND, admin);
        assertEq(fresh.relayer(), address(0));
        vm.expectRevert(ArcadeVault.NotRelayer.selector);
        fresh.playFor(guest, levelId, block.timestamp + 10 minutes, hex"");
    }

    function test_ThePlayerMustHaveSignedForIt() public {
        uint256 until = block.timestamp + 10 minutes;
        // Signed by someone else for this player.
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OTHER_KEY, vault.hashPlay(guest, levelId, 0, until));
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.playFor(guest, levelId, until, abi.encodePacked(r, s, v));

        // A signature works once.
        bytes memory signature = _intent(GUEST_KEY, guest);
        vm.prank(relayer);
        vault.playFor(guest, levelId, until, signature);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.playFor(guest, levelId, until, signature);

        // And not after its deadline.
        signature = _intent(GUEST_KEY, guest);
        vm.warp(until + 1);
        vm.prank(relayer);
        vm.expectRevert(ArcadeVault.SignatureExpired.selector);
        vault.playFor(guest, levelId, until, signature);
    }

    function test_RevertsWhenTheRelayerHasNoAllowanceOrNoMoney() public {
        bytes memory signature = _intent(GUEST_KEY, guest);
        vm.prank(relayer);
        usdt.approve(address(vault), FEE - 1);
        vm.prank(relayer);
        vm.expectRevert();
        vault.playFor(guest, levelId, block.timestamp + 10 minutes, signature);

        vm.startPrank(relayer);
        usdt.approve(address(vault), type(uint256).max);
        usdt.transfer(stranger, usdt.balanceOf(relayer));
        vm.expectRevert();
        vault.playFor(guest, levelId, block.timestamp + 10 minutes, signature);
        vm.stopPrank();
        assertEq(vault.totalPlays(), 0);
    }

    function test_UnknownLevelIsRefused() public {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(GUEST_KEY, vault.hashPlay(guest, 99, 0, block.timestamp + 10 minutes));
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownLevel.selector, 99));
        vault.playFor(guest, 99, block.timestamp + 10 minutes, abi.encodePacked(r, s, v));
    }

    function test_PlayersWhoPayThemselvesStillCan() public {
        // payToPlay: the player's own money, with this token's plain approve.
        usdt.mint(other, FEE * 2);
        vm.startPrank(other);
        usdt.approve(address(vault), FEE * 2);
        uint256 own = vault.payToPlay(levelId);
        vm.stopPrank();
        (address player,,,) = vault.plays(own);
        assertEq(player, other);
        assertEq(usdt.balanceOf(other), FEE);

        // payToPlayFor: sent by anyone, still paid by the player.
        bytes memory signature = _intent(OTHER_KEY, other);
        vm.prank(stranger);
        vault.payToPlayFor(other, levelId, block.timestamp + 10 minutes, signature);
        assertEq(usdt.balanceOf(other), 0);
        assertEq(usdt.balanceOf(relayer), 1e6, "the relayer paid for neither");

        // Sponsored and self-paid plays share one round and one pool.
        _sponsored(GUEST_KEY, guest);
        assertEq(vault.roundInfo(levelId, 0).pool, 9_000);
        assertEq(vault.withdrawable(creator), 21_000);
    }
}
