// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ArcadeVault} from "../src/ArcadeVault.sol";
import {LevelNFT} from "../src/LevelNFT.sol";
import {MockUSDT} from "../src/MockUSDT.sol";
import {ReentrantToken} from "./mocks/ReentrantToken.sol";
import {FeeToken} from "./mocks/FeeToken.sol";

abstract contract VaultFixture is Test {
    uint256 constant FEE = 1e6; // 1 USDT
    uint256 constant MIN_ROUND = 1 hours;
    uint256 constant SIGNER_KEY = 0xA11CE;
    uint256 constant ATTACKER_KEY = 0xBAD;

    MockUSDT usdt;
    LevelNFT levels;
    ArcadeVault vault;

    address admin = makeAddr("admin");
    address creator = makeAddr("creator");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address signer = vm.addr(SIGNER_KEY);
    uint256 levelId;

    function setUp() public virtual {
        usdt = new MockUSDT();
        levels = new LevelNFT();
        vault = new ArcadeVault(IERC20(address(usdt)), levels, signer, FEE, MIN_ROUND, admin);
        vm.prank(creator);
        levelId = levels.mint("https://beatmint.test/levels/1.json", keccak256("beatmap-1"));
        _fund(alice, 100e6);
        _fund(bob, 100e6);
    }

    function _fund(address who, uint256 amount) internal {
        deal(address(usdt), who, amount);
        vm.prank(who);
        usdt.approve(address(vault), type(uint256).max);
    }

    function _play(address who) internal returns (uint256 playId) {
        vm.prank(who);
        playId = vault.payToPlay(levelId);
    }

    function _sign(
        uint256 key,
        ArcadeVault target,
        uint256 playId,
        address player,
        uint256 level,
        uint256 score,
        uint256 deadline
    ) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, target.hashScore(playId, player, level, score, deadline));
        return abi.encodePacked(r, s, v);
    }

    function _signed(uint256 playId, address player, uint256 score) internal view returns (bytes memory) {
        return _sign(SIGNER_KEY, vault, playId, player, levelId, score, block.timestamp + 10 minutes);
    }

    function _submit(address who, uint256 playId, uint256 score) internal {
        bytes memory signature = _signed(playId, who, score);
        vm.prank(who);
        vault.submitScore(playId, score, block.timestamp + 10 minutes, signature);
    }

    function _playAndScore(address who, uint256 score) internal returns (uint256 playId) {
        playId = _play(who);
        _submit(who, playId, score);
    }

    function _closeRound() internal {
        vm.warp(block.timestamp + MIN_ROUND);
        vm.prank(creator);
        vault.closeRound(levelId);
    }
}

contract ArcadeVaultFlowTest is VaultFixture {
    function test_FullFlow_MintPayScoreCloseClaim() public {
        uint256 alicePlay = _playAndScore(alice, 182_750);
        _playAndScore(bob, 120_000);
        assertEq(alicePlay, 1);

        // 2 plays × 1 USDT: 70% to the creator, 30% to the pool.
        assertEq(vault.withdrawable(creator), 1_400_000);
        assertEq(vault.roundInfo(levelId, 0).pool, 600_000);
        assertEq(usdt.balanceOf(address(vault)), 2e6);

        _closeRound();
        assertEq(vault.currentRound(levelId), 1);
        assertEq(vault.roundInfo(levelId, 0).winner, alice);

        uint256 aliceBefore = usdt.balanceOf(alice);
        vm.prank(alice);
        vault.claimPrize(levelId, 0);
        assertEq(usdt.balanceOf(alice) - aliceBefore, 600_000);

        vm.prank(creator);
        vault.withdraw();
        assertEq(usdt.balanceOf(creator), 1_400_000);

        // Every unit that came in has gone out.
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_PayToPlay_EmitsAndRecordsThePlay() public {
        vm.expectEmit(true, true, true, true);
        emit ArcadeVault.Played(1, levelId, alice, 0, 700_000, 300_000);
        uint256 playId = _play(alice);

        (address player, uint64 level, uint32 round, bool scored) = vault.plays(playId);
        assertEq(player, alice);
        assertEq(level, levelId);
        assertEq(round, 0);
        assertFalse(scored);
        assertEq(usdt.balanceOf(alice), 99e6);
        assertEq(_play(bob), 2);
    }

    function test_PayToPlay_RevertsForUnknownLevel() public {
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownLevel.selector, 99));
        vm.prank(alice);
        vault.payToPlay(99);
    }

    function test_PayToPlay_RevertsWithoutAllowanceOrBalance() public {
        address stranger = makeAddr("stranger");
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(vault), 0, FEE)
        );
        vm.prank(stranger);
        vault.payToPlay(levelId);

        vm.prank(stranger);
        usdt.approve(address(vault), FEE);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, stranger, 0, FEE));
        vm.prank(stranger);
        vault.payToPlay(levelId);
    }

    function test_CreatorIsPaidEvenAfterSellingTheLevel_NewOwnerClosesRounds() public {
        vm.prank(creator);
        levels.transferFrom(creator, bob, levelId);
        _playAndScore(alice, 500);

        assertEq(vault.withdrawable(creator), 700_000);
        assertEq(vault.withdrawable(bob), 0);

        vm.warp(block.timestamp + MIN_ROUND);
        vm.expectRevert(ArcadeVault.NotLevelOwner.selector);
        vm.prank(creator);
        vault.closeRound(levelId);
        vm.prank(bob);
        vault.closeRound(levelId);
        assertEq(vault.roundInfo(levelId, 0).winner, alice);
    }

    function test_Withdraw_RevertsWhenEmptyAndCannotBeRepeated() public {
        vm.expectRevert(ArcadeVault.NothingToWithdraw.selector);
        vm.prank(creator);
        vault.withdraw();

        _play(alice);
        vm.startPrank(creator);
        vault.withdraw();
        vm.expectRevert(ArcadeVault.NothingToWithdraw.selector);
        vault.withdraw();
    }
}

contract ArcadeVaultScoreTest is VaultFixture {
    uint256 playId;
    uint256 deadline;

    function setUp() public override {
        super.setUp();
        playId = _play(alice);
        deadline = block.timestamp + 10 minutes;
    }

    function test_HashScore_MatchesEip712Spec() public view {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("BeatMint"),
                keccak256("1"),
                block.chainid,
                address(vault)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Score(uint256 playId,address player,uint256 levelId,uint256 score,uint256 deadline)"),
                playId,
                alice,
                levelId,
                uint256(4242),
                deadline
            )
        );
        assertEq(vault.domainSeparator(), domain);
        assertEq(
            vault.hashScore(playId, alice, levelId, 4242, deadline),
            keccak256(abi.encodePacked("\x19\x01", domain, structHash))
        );
    }

    /// The server signs with its own EIP-712 code (crates/server/src/signer.rs). Both sides
    /// are pinned to this one vector, so neither can drift without a test failing.
    function test_HashScore_MatchesServerVector() public {
        address deployed = 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0;
        vm.etch(deployed, address(vault).code);
        vm.chainId(25925);
        bytes32 digest =
            ArcadeVault(deployed).hashScore(7, 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, 3, 182_750, 1_800_000_000);
        assertEq(digest, 0xa91e5333427aa0015ebde5f63486a84c9910dcb1cd9370b996201caec1bb15e3);
    }

    function test_ValidSignature_RecordsScore() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 4242, deadline);
        vm.expectEmit(true, true, true, true);
        emit ArcadeVault.ScoreSubmitted(playId, levelId, alice, 0, 4242);
        vm.prank(alice);
        vault.submitScore(playId, 4242, deadline, signature);

        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 1);
        assertEq(board[0].player, alice);
        assertEq(board[0].score, 4242);
    }

    function test_Cheat_SignedByWrongKey() public {
        bytes memory forged = _sign(ATTACKER_KEY, vault, playId, alice, levelId, 999_999, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 999_999, deadline, forged);
    }

    function test_Cheat_ScoreChangedAfterSigning() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 999_999, deadline, signature);
    }

    function test_Cheat_DeadlineExtendedAfterSigning() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline + 1 days, signature);
    }

    function test_Cheat_ExpiredSignature() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.warp(deadline);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, signature); // the deadline second itself is still valid

        uint256 second = _play(alice);
        bytes memory late = _sign(SIGNER_KEY, vault, second, alice, levelId, 100, deadline);
        vm.warp(deadline + 1);
        vm.expectRevert(ArcadeVault.SignatureExpired.selector);
        vm.prank(alice);
        vault.submitScore(second, 100, deadline, late);
    }

    function test_Cheat_SameScoreSubmittedTwice() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.startPrank(alice);
        vault.submitScore(playId, 100, deadline, signature);
        vm.expectRevert(ArcadeVault.ScoreAlreadySubmitted.selector);
        vault.submitScore(playId, 100, deadline, signature);
    }

    function test_Cheat_SecondSignatureForAnAlreadyScoredPlay() public {
        // Even a fresh, valid signature cannot re-score a play.
        vm.startPrank(alice);
        vault.submitScore(playId, 100, deadline, _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline));
        bytes memory better = _sign(SIGNER_KEY, vault, playId, alice, levelId, 900, deadline);
        vm.expectRevert(ArcadeVault.ScoreAlreadySubmitted.selector);
        vault.submitScore(playId, 900, deadline, better);
    }

    function test_Cheat_SignatureReusedForAnotherPlay() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        uint256 second = _play(alice);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(second, 100, deadline, signature);
    }

    function test_Cheat_SubmittingSomeoneElsesPlay() public {
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.expectRevert(ArcadeVault.NotYourPlay.selector);
        vm.prank(bob);
        vault.submitScore(playId, 100, deadline, signature);
    }

    function test_Cheat_UsingAnotherPlayersSignatureOnOwnPlay() public {
        // Bob gets hold of the signature issued for Alice's great run and tries it on his own play.
        bytes memory alices = _sign(SIGNER_KEY, vault, playId, alice, levelId, 900, deadline);
        uint256 bobs = _play(bob);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(bob);
        vault.submitScore(bobs, 900, deadline, alices);
    }

    function test_Cheat_ScoreSignedForADifferentLevel() public {
        vm.prank(creator);
        uint256 easyLevel = levels.mint("https://beatmint.test/levels/2.json", keccak256("beatmap-2"));
        // The server signed a score for the easy level; the play was paid on the hard one.
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, easyLevel, 900, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 900, deadline, signature);
    }

    function test_Cheat_SignatureFromAnotherVaultOrChain() public {
        ArcadeVault other = new ArcadeVault(IERC20(address(usdt)), levels, signer, FEE, MIN_ROUND, admin);
        bytes memory otherVault = _sign(SIGNER_KEY, other, playId, alice, levelId, 100, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, otherVault);

        bytes memory thisChain = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.chainId(block.chainid + 1); // same contract address on another chain (the test itself may run as chain 96)
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, thisChain);
    }

    function test_Cheat_MalformedAndMalleableSignatures() public {
        vm.startPrank(alice);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScore(playId, 100, deadline, hex"");
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScore(playId, 100, deadline, hex"deadbeef");
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vault.submitScore(playId, 100, deadline, new bytes(65));
        vm.stopPrank();

        // Flip a valid signature to its high-s twin: mathematically valid, must still be refused.
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, vault.hashScore(playId, alice, levelId, 100, deadline));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory twin = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, twin);
    }

    function test_Cheat_UnknownPlay() public {
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownPlay.selector, 777));
        vm.prank(alice);
        vault.submitScore(777, 100, deadline, hex"");
    }

    function test_Cheat_ScoreForARoundThatHasClosed() public {
        _playAndScore(bob, 50);
        bytes memory signature = _sign(SIGNER_KEY, vault, playId, alice, levelId, 900, block.timestamp + 1 days);
        _closeRound();
        vm.expectRevert(ArcadeVault.RoundOver.selector);
        vm.prank(alice);
        vault.submitScore(playId, 900, block.timestamp + 1 days, signature);
        assertEq(vault.roundInfo(levelId, 0).winner, bob);
    }

    function test_SignerRotation_OldKeyStopsWorking() public {
        uint256 newKey = 0xB0B;
        vm.prank(admin);
        vault.setScoreSigner(vm.addr(newKey));

        bytes memory oldSig = _sign(SIGNER_KEY, vault, playId, alice, levelId, 100, deadline);
        vm.expectRevert(ArcadeVault.BadSignature.selector);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, oldSig);

        bytes memory newSig = _sign(newKey, vault, playId, alice, levelId, 100, deadline);
        vm.prank(alice);
        vault.submitScore(playId, 100, deadline, newSig);
    }

    function test_OnlyOwnerSetsSigner_AndNotToZero() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vm.prank(alice);
        vault.setScoreSigner(alice);

        vm.expectRevert(ArcadeVault.ZeroAddress.selector);
        vm.prank(admin);
        vault.setScoreSigner(address(0));
    }
}

contract ArcadeVaultLeaderboardTest is VaultFixture {
    function _player(uint256 i) internal returns (address who) {
        who = makeAddr(string.concat("player", vm.toString(i)));
        _fund(who, 100e6);
    }

    function test_SortedBestFirst_OneEntryPerPlayer() public {
        _playAndScore(alice, 300);
        _playAndScore(bob, 500);
        _playAndScore(alice, 400); // improves, stays one entry
        _playAndScore(bob, 100); // worse than his best, ignored

        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 2);
        assertEq(board[0].player, bob);
        assertEq(board[0].score, 500);
        assertEq(board[1].player, alice);
        assertEq(board[1].score, 400);

        _playAndScore(alice, 900); // overtakes
        board = vault.leaderboard(levelId, 0);
        assertEq(board[0].player, alice);
        assertEq(board[0].score, 900);
        assertEq(board[1].player, bob);
    }

    function test_KeepsOnlyTopTen() public {
        for (uint256 i = 1; i <= 12; ++i) {
            _playAndScore(_player(i), i * 100);
        }
        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 10);
        for (uint256 rank = 0; rank < 10; ++rank) {
            assertEq(board[rank].score, (12 - rank) * 100);
            if (rank > 0) assertGt(board[rank - 1].score, board[rank].score);
        }

        // Below the 10th place: not listed. Above it: pushes the last one out.
        _playAndScore(_player(13), 250);
        assertEq(vault.leaderboard(levelId, 0)[9].score, 300);
        address newcomer = _player(14);
        _playAndScore(newcomer, 650);
        board = vault.leaderboard(levelId, 0);
        assertEq(board.length, 10);
        assertEq(board[6].player, newcomer);
        assertEq(board[9].score, 400);
    }

    function test_TieKeepsTheEarlierPlayerAhead() public {
        _playAndScore(alice, 500);
        _playAndScore(bob, 500);
        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertEq(board[0].player, alice);
        assertEq(board[1].player, bob);
    }

    function test_ZeroScoreIsNotListed() public {
        _playAndScore(alice, 0);
        assertEq(vault.leaderboard(levelId, 0).length, 0);
    }

    function testFuzz_BoardStaysSortedAndUnique(uint256[24] memory scores, uint8[24] memory who) public {
        address[6] memory players;
        for (uint256 i = 0; i < 6; ++i) {
            players[i] = _player(i);
        }
        for (uint256 i = 0; i < 24; ++i) {
            _playAndScore(players[who[i] % 6], bound(scores[i], 0, 1e9));
        }
        ArcadeVault.Entry[] memory board = vault.leaderboard(levelId, 0);
        assertLe(board.length, 6);
        for (uint256 i = 0; i < board.length; ++i) {
            assertGt(board[i].score, 0);
            if (i > 0) assertGe(board[i - 1].score, board[i].score);
            for (uint256 j = 0; j < i; ++j) {
                assertTrue(board[j].player != board[i].player);
            }
        }
    }
}

contract ArcadeVaultRoundTest is VaultFixture {
    function test_Close_OnlyLevelOwner() public {
        _playAndScore(alice, 100);
        vm.warp(block.timestamp + MIN_ROUND);
        vm.expectRevert(ArcadeVault.NotLevelOwner.selector);
        vm.prank(alice);
        vault.closeRound(levelId);
    }

    function test_Close_NotBeforeMinimumDuration() public {
        uint256 startedAt = block.timestamp;
        _playAndScore(alice, 100);
        vm.warp(startedAt + MIN_ROUND - 1);
        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.RoundTooYoung.selector, startedAt + MIN_ROUND));
        vm.prank(creator);
        vault.closeRound(levelId);

        vm.warp(startedAt + MIN_ROUND);
        vm.prank(creator);
        vault.closeRound(levelId);
    }

    function test_Close_EmptyRoundAndUnknownLevel() public {
        vm.expectRevert(ArcadeVault.RoundEmpty.selector);
        vm.prank(creator);
        vault.closeRound(levelId);

        vm.expectRevert(abi.encodeWithSelector(ArcadeVault.UnknownLevel.selector, 42));
        vm.prank(creator);
        vault.closeRound(42);
    }

    function test_Claim_BeforeRoundIsClosed() public {
        _playAndScore(alice, 100);
        vm.expectRevert(ArcadeVault.RoundNotClosed.selector);
        vm.prank(alice);
        vault.claimPrize(levelId, 0);
    }

    function test_Claim_OnlyTheWinner() public {
        _playAndScore(alice, 100);
        _playAndScore(bob, 90);
        _closeRound();
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vm.prank(bob);
        vault.claimPrize(levelId, 0);
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vm.prank(creator);
        vault.claimPrize(levelId, 0);
    }

    function test_Claim_Twice() public {
        _playAndScore(alice, 100);
        _closeRound();
        vm.startPrank(alice);
        vault.claimPrize(levelId, 0);
        vm.expectRevert(ArcadeVault.PrizeAlreadyClaimed.selector);
        vault.claimPrize(levelId, 0);
        vm.stopPrank();
        assertEq(usdt.balanceOf(alice), 99e6 + 300_000);
    }

    function test_Claim_FutureRoundIsNotClosed() public {
        _playAndScore(alice, 100);
        _closeRound();
        vm.expectRevert(ArcadeVault.RoundNotClosed.selector);
        vm.prank(alice);
        vault.claimPrize(levelId, 1);
    }

    function test_NoScores_PoolCarriesOverToTheNextRound() public {
        _play(alice); // paid, never submitted a score
        _closeRound();
        assertEq(vault.roundInfo(levelId, 0).winner, address(0));
        assertEq(vault.roundInfo(levelId, 0).pool, 0);
        assertEq(vault.roundInfo(levelId, 1).pool, 300_000);

        // Nobody can claim the empty round, including address(0)'s "win".
        vm.expectRevert(ArcadeVault.NotWinner.selector);
        vm.prank(alice);
        vault.claimPrize(levelId, 0);

        _playAndScore(bob, 10);
        _closeRound();
        vm.prank(bob);
        vault.claimPrize(levelId, 1);
        assertEq(usdt.balanceOf(bob), 99e6 + 600_000);
    }

    function test_RoundsAreIndependent() public {
        _playAndScore(alice, 100);
        _closeRound();
        assertEq(vault.leaderboard(levelId, 1).length, 0);

        _playAndScore(bob, 5);
        _playAndScore(bob, 7);
        _closeRound();
        assertEq(vault.roundInfo(levelId, 1).winner, bob);
        assertEq(vault.roundInfo(levelId, 1).pool, 600_000);
        assertEq(vault.roundInfo(levelId, 0).pool, 300_000);

        vm.prank(bob);
        vault.claimPrize(levelId, 1);
        vm.prank(alice);
        vault.claimPrize(levelId, 0);
        vm.prank(creator);
        vault.withdraw();
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_LevelsDoNotShareAPool() public {
        vm.prank(alice);
        uint256 second = levels.mint("https://beatmint.test/levels/2.json", keccak256("beatmap-2"));
        _playAndScore(bob, 100);
        vm.prank(bob);
        vault.payToPlay(second);

        assertEq(vault.roundInfo(levelId, 0).pool, 300_000);
        assertEq(vault.roundInfo(second, 0).pool, 300_000);
        assertEq(vault.withdrawable(creator), 700_000);
        assertEq(vault.withdrawable(alice), 700_000);
    }
}

contract ArcadeVaultConstructorTest is Test {
    function test_RejectsZeroAddressesAndZeroFee() public {
        IERC20 token = IERC20(address(new MockUSDT()));
        LevelNFT nft = new LevelNFT();
        address ok = address(0xBEEF);

        vm.expectRevert(ArcadeVault.ZeroAddress.selector);
        new ArcadeVault(IERC20(address(0)), nft, ok, 1, 0, ok);
        vm.expectRevert(ArcadeVault.ZeroAddress.selector);
        new ArcadeVault(token, LevelNFT(address(0)), ok, 1, 0, ok);
        vm.expectRevert(ArcadeVault.ZeroAddress.selector);
        new ArcadeVault(token, nft, address(0), 1, 0, ok);
        vm.expectRevert(ArcadeVault.ZeroFee.selector);
        new ArcadeVault(token, nft, ok, 0, 0, ok);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new ArcadeVault(token, nft, ok, 1, 0, address(0));
    }
}

/// Splitting the fee: nothing is lost to rounding and nothing is left stuck.
contract ArcadeVaultSplitTest is Test {
    uint256 constant SIGNER_KEY = 0xA11CE;
    LevelNFT levels;
    address creator = makeAddr("creator");
    address admin = makeAddr("admin");
    uint256 levelId;

    function setUp() public {
        levels = new LevelNFT();
        vm.prank(creator);
        levelId = levels.mint("uri", keccak256("beatmap"));
    }

    function _vault(IERC20 token, uint256 fee) internal returns (ArcadeVault) {
        return new ArcadeVault(token, levels, vm.addr(SIGNER_KEY), fee, 0, admin);
    }

    function _pay(ArcadeVault vault, address token, address who, uint256 amount) internal returns (uint256 playId) {
        deal(token, who, amount);
        vm.startPrank(who);
        IERC20(token).approve(address(vault), amount);
        playId = vault.payToPlay(levelId);
        vm.stopPrank();
    }

    function _score(ArcadeVault vault, address who, uint256 playId, uint256 score) internal {
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(SIGNER_KEY, vault.hashScore(playId, who, levelId, score, block.timestamp));
        vm.prank(who);
        vault.submitScore(playId, score, block.timestamp, abi.encodePacked(r, s, v));
    }

    function test_SmallestAmountsRoundTowardsThePool() public {
        uint256[5] memory fees = [uint256(1), 2, 3, 9, 10];
        uint256[5] memory creatorShares = [uint256(0), 1, 2, 6, 7];
        for (uint256 i = 0; i < fees.length; ++i) {
            MockUSDT token = new MockUSDT();
            ArcadeVault vault = _vault(IERC20(address(token)), fees[i]);
            _pay(vault, address(token), makeAddr("player"), fees[i]);
            assertEq(vault.withdrawable(creator), creatorShares[i], "creator share");
            assertEq(vault.roundInfo(levelId, 0).pool, fees[i] - creatorShares[i], "pool share");
        }
    }

    function testFuzz_SplitAddsUpExactly(uint256 fee) public {
        fee = bound(fee, 1, 1e30);
        MockUSDT token = new MockUSDT();
        ArcadeVault vault = _vault(IERC20(address(token)), fee);
        _pay(vault, address(token), makeAddr("player"), fee);

        uint256 creatorShare = vault.withdrawable(creator);
        uint256 poolShare = vault.roundInfo(levelId, 0).pool;
        assertEq(creatorShare + poolShare, fee, "shares must add up to the fee");
        assertEq(creatorShare, fee * 7000 / 10_000, "creator gets 70%, rounded down");
        assertLe(fee * 7000 - creatorShare * 10_000, 9999, "rounding error under one unit");
        assertEq(token.balanceOf(address(vault)), fee, "vault holds exactly what it owes");
    }

    function testFuzz_AfterEveryonePaysOutVaultIsEmpty(uint256 fee, uint8 playCount, uint256 seed) public {
        fee = bound(fee, 1, 1e24);
        uint256 count = bound(playCount, 1, 25);
        MockUSDT token = new MockUSDT();
        ArcadeVault vault = _vault(IERC20(address(token)), fee);

        address best;
        uint256 bestScore;
        for (uint256 i = 0; i < count; ++i) {
            address who = makeAddr(string.concat("p", vm.toString(i % 7)));
            uint256 playId = _pay(vault, address(token), who, fee);
            uint256 score = uint256(keccak256(abi.encode(seed, i))) % 1000 + 1;
            _score(vault, who, playId, score);
            if (score > bestScore) (best, bestScore) = (who, score);
        }
        assertEq(token.balanceOf(address(vault)), fee * count);
        assertEq(vault.withdrawable(creator) + vault.roundInfo(levelId, 0).pool, fee * count);

        vm.prank(creator);
        vault.closeRound(levelId);
        assertEq(vault.roundInfo(levelId, 0).winner, best);

        uint256 prize = vault.roundInfo(levelId, 0).pool;
        vm.prank(best);
        vault.claimPrize(levelId, 0);
        assertEq(token.balanceOf(best), prize);
        if (vault.withdrawable(creator) > 0) {
            vm.prank(creator);
            vault.withdraw();
        }
        assertEq(token.balanceOf(creator) + prize, fee * count, "all fees paid out");
        assertEq(token.balanceOf(address(vault)), 0, "no dust left behind");
    }

    function test_FeeOnTransferToken_SplitsWhatArrived() public {
        FeeToken token = new FeeToken();
        ArcadeVault vault = _vault(IERC20(address(token)), 1e6);
        address player = makeAddr("player");
        token.mint(player, 1e6);
        vm.startPrank(player);
        token.approve(address(vault), 1e6);
        uint256 playId = vault.payToPlay(levelId);
        vm.stopPrank();

        // 1% burned in transit: 990000 arrived.
        assertEq(token.balanceOf(address(vault)), 990_000);
        assertEq(vault.withdrawable(creator), 693_000);
        assertEq(vault.roundInfo(levelId, 0).pool, 297_000);

        _score(vault, player, playId, 10);
        vm.prank(creator);
        vault.closeRound(levelId);
        vm.prank(player);
        vault.claimPrize(levelId, 0);
        vm.prank(creator);
        vault.withdraw();
        assertEq(token.balanceOf(address(vault)), 0);
    }
}

contract ArcadeVaultReentrancyTest is Test {
    uint256 constant SIGNER_KEY = 0xA11CE;
    uint256 constant FEE = 1e6;
    ReentrantToken token;
    LevelNFT levels;
    ArcadeVault vault;
    address creator = makeAddr("creator");
    address alice = makeAddr("alice");
    uint256 levelId;

    function setUp() public {
        token = new ReentrantToken();
        levels = new LevelNFT();
        vault = new ArcadeVault(IERC20(address(token)), levels, vm.addr(SIGNER_KEY), FEE, 0, makeAddr("admin"));
        vm.prank(creator);
        levelId = levels.mint("uri", keccak256("beatmap"));
        token.mint(alice, 10 * FEE);
        vm.prank(alice);
        token.approve(address(vault), type(uint256).max);
    }

    function _assertBlocked() internal view {
        assertFalse(token.lastCallSucceeded(), "re-entrant call must fail");
        assertEq(bytes4(token.lastCallResult()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
    }

    function _aliceWinsRoundZero() internal {
        vm.prank(alice);
        uint256 playId = vault.payToPlay(levelId);
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(SIGNER_KEY, vault.hashScore(playId, alice, levelId, 5, block.timestamp));
        vm.prank(alice);
        vault.submitScore(playId, 5, block.timestamp, abi.encodePacked(r, s, v));
        vm.prank(creator);
        vault.closeRound(levelId);
    }

    function test_PayToPlay_CannotBeReentered() public {
        token.arm(address(vault), abi.encodeCall(ArcadeVault.payToPlay, (levelId)));
        vm.prank(alice);
        vault.payToPlay(levelId);
        _assertBlocked();
        assertEq(vault.totalPlays(), 1);
        assertEq(token.balanceOf(address(vault)), FEE);
    }

    function test_ClaimPrize_CannotBeReenteredOrCrossedIntoWithdraw() public {
        _aliceWinsRoundZero();

        token.arm(address(vault), abi.encodeCall(ArcadeVault.claimPrize, (levelId, 0)));
        vm.prank(alice);
        vault.claimPrize(levelId, 0);
        _assertBlocked();
        assertEq(token.balanceOf(alice), 10 * FEE - FEE + 300_000);

        // A second round: this time the hook tries the other payout function.
        vm.prank(alice);
        vault.payToPlay(levelId);
        token.arm(address(vault), abi.encodeCall(ArcadeVault.withdraw, ()));
        vm.prank(creator);
        vault.withdraw();
        _assertBlocked();
        assertEq(token.balanceOf(creator), 1_400_000);
        assertEq(vault.withdrawable(creator), 0);
    }

    function test_Withdraw_CannotBeReentered() public {
        vm.prank(alice);
        vault.payToPlay(levelId);
        token.arm(address(vault), abi.encodeCall(ArcadeVault.withdraw, ()));
        vm.prank(creator);
        vault.withdraw();
        _assertBlocked();
        assertEq(token.balanceOf(creator), 700_000);
        assertEq(token.balanceOf(address(vault)), 300_000);
    }

    function test_StateIsFinalBeforeTokensMove() public {
        // Even without the guard, a hook would find nothing left to take: check effects precede the transfer.
        _aliceWinsRoundZero();
        token.arm(address(this), abi.encodeCall(this.snapshotDuringTransfer, ()));
        vm.prank(alice);
        vault.claimPrize(levelId, 0);
        assertTrue(token.lastCallSucceeded());
        assertTrue(claimedDuringTransfer);
        assertEq(poolDuringTransfer, 0);
    }

    bool claimedDuringTransfer;
    uint256 poolDuringTransfer;

    function snapshotDuringTransfer() external {
        ArcadeVault.Round memory round = vault.roundInfo(levelId, 0);
        claimedDuringTransfer = round.claimed;
        poolDuringTransfer = round.pool;
    }
}
