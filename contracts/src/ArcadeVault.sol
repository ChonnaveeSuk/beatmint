// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {LevelNFT} from "./LevelNFT.sol";

/// @notice Takes the pay-to-play fee, splits it between the level's creator and the level's
///         prize pool, and keeps a signed leaderboard per level and round.
///
///         Money only ever sits in two places: `withdrawable` (creator earnings, pulled with
///         `withdraw`) and a round's `pool` (paid to that round's winner by `claimPrize`).
contract ArcadeVault is Ownable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant CREATOR_BPS = 7000;
    uint256 public constant BPS = 10_000;
    uint256 public constant LEADERBOARD_SIZE = 10;

    bytes32 public constant SCORE_TYPEHASH =
        keccak256("Score(uint256 playId,address player,uint256 levelId,uint256 score,uint256 deadline)");
    bytes32 public constant PLAY_TYPEHASH =
        keccak256("Play(address player,uint256 levelId,uint256 nonce,uint256 deadline)");

    struct Play {
        address player;
        uint64 levelId;
        uint32 round;
        bool scored;
    }

    struct Entry {
        address player;
        uint256 score;
    }

    struct Round {
        uint256 pool;
        uint64 startedAt;
        bool closed;
        bool claimed;
        address winner;
    }

    IERC20 public immutable usdt;
    LevelNFT public immutable levels;
    /// @notice Price of one play, in USDT base units.
    uint256 public immutable playFee;
    /// @notice A round cannot be closed sooner than this after its first paid play.
    uint256 public immutable minRoundDuration;

    /// @notice Server key whose signature makes a score valid.
    address public scoreSigner;
    /// @notice The one address that may pay play fees for others with `playFor`. Zero: nobody.
    address public relayer;
    uint256 public totalPlays;

    mapping(uint256 playId => Play) public plays;
    mapping(uint256 levelId => uint256) public currentRound;
    mapping(address => uint256) public withdrawable;
    /// @notice Next nonce a player must sign for `payToPlayFor`; each signature works once.
    mapping(address player => uint256) public playNonces;
    mapping(uint256 levelId => mapping(uint256 round => Round)) private _rounds;
    mapping(uint256 levelId => mapping(uint256 round => Entry[])) private _boards;

    event Played(
        uint256 indexed playId,
        uint256 indexed levelId,
        address indexed player,
        uint256 round,
        uint256 creatorShare,
        uint256 poolShare
    );
    event ScoreSubmitted(
        uint256 indexed playId, uint256 indexed levelId, address indexed player, uint256 round, uint256 score
    );
    event RoundClosed(uint256 indexed levelId, uint256 indexed round, address indexed winner, uint256 prize);
    event PrizeClaimed(uint256 indexed levelId, uint256 indexed round, address indexed winner, uint256 prize);
    event Withdrawn(address indexed account, uint256 amount);
    event ScoreSignerChanged(address indexed previous, address indexed current);
    event RelayerChanged(address indexed previous, address indexed current);

    error ZeroAddress();
    error ZeroFee();
    error UnknownLevel(uint256 levelId);
    error NothingReceived();
    error UnknownPlay(uint256 playId);
    error NotYourPlay();
    error ScoreAlreadySubmitted();
    error SignatureExpired();
    error RoundOver();
    error BadSignature();
    error NotLevelOwner();
    error RoundTooYoung(uint256 closableAt);
    error RoundEmpty();
    error RoundNotClosed();
    error NotWinner();
    error PrizeAlreadyClaimed();
    error NothingToWithdraw();
    error NotRelayer();

    constructor(
        IERC20 usdt_,
        LevelNFT levels_,
        address scoreSigner_,
        uint256 playFee_,
        uint256 minRoundDuration_,
        address owner_
    ) Ownable(owner_) EIP712("BeatMint", "1") {
        if (address(usdt_) == address(0) || address(levels_) == address(0) || scoreSigner_ == address(0)) revert ZeroAddress();
        if (playFee_ == 0) revert ZeroFee();
        usdt = usdt_;
        levels = levels_;
        scoreSigner = scoreSigner_;
        playFee = playFee_;
        minRoundDuration = minRoundDuration_;
        emit ScoreSignerChanged(address(0), scoreSigner_);
    }

    // ---------------------------------------------------------------- play

    /// @notice Pay the fee for one play of `levelId`. Needs a USDT allowance of `playFee`.
    /// @return playId Pass this to the score server and to `submitScore`.
    function payToPlay(uint256 levelId) external nonReentrant returns (uint256 playId) {
        return _pay(msg.sender, msg.sender, levelId);
    }

    /// @notice Pay for one play on behalf of `player`, who signed for it (EIP-712 `Play`).
    ///         Anyone may send this; the fee still comes from `player`, who must have given
    ///         the vault an allowance. The signature names the level, expires at `deadline`
    ///         and is tied to `playNonces[player]`, so it cannot be reused or redirected.
    function payToPlayFor(address player, uint256 levelId, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 playId)
    {
        _checkPlaySignature(player, levelId, deadline, signature);
        return _pay(player, player, levelId);
    }

    /// @notice One play for `player`, paid for by the relayer: the fee comes from the
    ///         sender, who must be `relayer` and must have given the vault an allowance. The
    ///         play, its score and any prize belong to `player`, who signed for it (the same
    ///         EIP-712 `Play` as `payToPlayFor`), so the relayer cannot enter anyone who did
    ///         not ask. For players who hold neither the token nor the gas coin.
    function playFor(address player, uint256 levelId, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
        returns (uint256 playId)
    {
        if (msg.sender != relayer) revert NotRelayer();
        _checkPlaySignature(player, levelId, deadline, signature);
        return _pay(msg.sender, player, levelId);
    }

    function _checkPlaySignature(address player, uint256 levelId, uint256 deadline, bytes calldata signature) private {
        if (block.timestamp > deadline) revert SignatureExpired();
        uint256 nonce = playNonces[player]++;
        (address recovered, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(hashPlay(player, levelId, nonce, deadline), signature);
        if (err != ECDSA.RecoverError.NoError || recovered != player || player == address(0)) revert BadSignature();
    }

    /// @notice EIP-712 digest a player signs to let someone else send their `payToPlay`.
    function hashPlay(address player, uint256 levelId, uint256 nonce, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(PLAY_TYPEHASH, player, levelId, nonce, deadline)));
    }

    /// @dev `payer` pays the fee; the play belongs to `player`.
    function _pay(address payer, address player, uint256 levelId) private returns (uint256 playId) {
        address creator = levels.creatorOf(levelId);
        if (creator == address(0)) revert UnknownLevel(levelId);

        // Split what actually arrived, so a token that charges a transfer fee cannot
        // leave the vault owing more than it holds.
        uint256 before = usdt.balanceOf(address(this));
        usdt.safeTransferFrom(payer, address(this), playFee);
        uint256 received = usdt.balanceOf(address(this)) - before;
        if (received == 0) revert NothingReceived();

        // The pool takes the remainder, so the two shares always add up to `received`.
        uint256 creatorShare = received * CREATOR_BPS / BPS;
        uint256 poolShare = received - creatorShare;

        uint256 round = currentRound[levelId];
        Round storage r = _rounds[levelId][round];
        if (r.startedAt == 0) r.startedAt = uint64(block.timestamp);
        r.pool += poolShare;
        withdrawable[creator] += creatorShare;

        playId = ++totalPlays;
        plays[playId] = Play({player: player, levelId: uint64(levelId), round: uint32(round), scored: false});

        emit Played(playId, levelId, player, round, creatorShare, poolShare);
    }

    /// @notice Record the score of a paid play. `signature` comes from the score server,
    ///         which replays the player's inputs and signs the result.
    function submitScore(uint256 playId, uint256 score, uint256 deadline, bytes calldata signature) external {
        if (plays[playId].player != address(0) && plays[playId].player != msg.sender) revert NotYourPlay();
        _submit(playId, score, deadline, signature);
    }

    /// @notice Same as `submitScore`, sent by anyone on the player's behalf. The score goes
    ///         to the player who paid for the play, never to the sender. No signature from
    ///         the player is needed: the score server's signature already names the play,
    ///         the player and the score, and nothing of the player's is spent.
    function submitScoreFor(uint256 playId, uint256 score, uint256 deadline, bytes calldata signature) external {
        _submit(playId, score, deadline, signature);
    }

    function _submit(uint256 playId, uint256 score, uint256 deadline, bytes calldata signature) private {
        Play storage play = plays[playId];
        if (play.player == address(0)) revert UnknownPlay(playId);
        if (play.scored) revert ScoreAlreadySubmitted();
        if (block.timestamp > deadline) revert SignatureExpired();
        uint256 levelId = play.levelId;
        uint256 round = play.round;
        if (round != currentRound[levelId]) revert RoundOver();

        // The player and level are taken from the paid play, not from the caller, so a
        // signature only ever works for the play it was issued for.
        (address recovered, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(hashScore(playId, play.player, levelId, score, deadline), signature);
        if (err != ECDSA.RecoverError.NoError || recovered != scoreSigner) revert BadSignature();

        play.scored = true;
        _record(_boards[levelId][round], play.player, score);
        emit ScoreSubmitted(playId, levelId, play.player, round, score);
    }

    /// @notice EIP-712 digest the score server signs.
    function hashScore(uint256 playId, address player, uint256 levelId, uint256 score, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(SCORE_TYPEHASH, playId, player, levelId, score, deadline)));
    }

    /// @dev Keeps `board` sorted best-first with one entry per player (their best score).
    ///      Ties keep the earlier entry ahead. Zero scores are not listed.
    function _record(Entry[] storage board, address player, uint256 score) private {
        if (score == 0) return;
        uint256 length = board.length;
        uint256 index = length;
        for (uint256 i = 0; i < length; ++i) {
            if (board[i].player == player) {
                if (score <= board[i].score) return;
                index = i;
                break;
            }
        }
        if (index < length) {
            board[index].score = score;
        } else if (length < LEADERBOARD_SIZE) {
            board.push(Entry(player, score));
        } else {
            index = length - 1;
            if (score <= board[index].score) return;
            board[index] = Entry(player, score);
        }
        while (index > 0 && board[index - 1].score < score) {
            board[index] = board[index - 1];
            board[index - 1] = Entry(player, score);
            --index;
        }
    }

    // ---------------------------------------------------------------- rounds

    /// @notice The level's current owner ends the round. The top score wins its pool; if
    ///         nobody scored, the pool carries over to the next round.
    function closeRound(uint256 levelId) external {
        if (levels.creatorOf(levelId) == address(0)) revert UnknownLevel(levelId);
        if (levels.ownerOf(levelId) != msg.sender) revert NotLevelOwner();

        uint256 round = currentRound[levelId];
        Round storage r = _rounds[levelId][round];
        if (r.pool == 0) revert RoundEmpty();
        uint256 closableAt = uint256(r.startedAt) + minRoundDuration;
        if (block.timestamp < closableAt) revert RoundTooYoung(closableAt);

        Entry[] storage board = _boards[levelId][round];
        address winner = board.length == 0 ? address(0) : board[0].player;
        uint256 prize = r.pool;

        r.closed = true;
        r.winner = winner;
        currentRound[levelId] = round + 1;
        Round storage next = _rounds[levelId][round + 1];
        next.startedAt = uint64(block.timestamp);
        if (winner == address(0)) {
            r.pool = 0;
            next.pool = prize;
        }

        emit RoundClosed(levelId, round, winner, prize);
    }

    /// @notice The winner of a closed round collects its prize pool.
    function claimPrize(uint256 levelId, uint256 round) external nonReentrant {
        if (_rounds[levelId][round].closed && _rounds[levelId][round].winner != msg.sender) revert NotWinner();
        _claim(levelId, round);
    }

    /// @notice Sends a closed round's prize to its winner. Anyone may call it (a relayer
    ///         does, for winners with no gas coin); the money only ever goes to the winner.
    function claimPrizeFor(uint256 levelId, uint256 round) external nonReentrant {
        _claim(levelId, round);
    }

    function _claim(uint256 levelId, uint256 round) private {
        Round storage r = _rounds[levelId][round];
        if (!r.closed) revert RoundNotClosed();
        address winner = r.winner;
        if (winner == address(0)) revert NotWinner();
        if (r.claimed) revert PrizeAlreadyClaimed();

        uint256 prize = r.pool;
        r.claimed = true;
        r.pool = 0;
        usdt.safeTransfer(winner, prize);

        emit PrizeClaimed(levelId, round, winner, prize);
    }

    /// @notice Creators collect their share of the play fees.
    function withdraw() external nonReentrant {
        uint256 amount = withdrawable[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        withdrawable[msg.sender] = 0;
        usdt.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    // ---------------------------------------------------------------- admin and views

    function setScoreSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        emit ScoreSignerChanged(scoreSigner, signer);
        scoreSigner = signer;
    }

    /// @notice Sets who may call `playFor`. Zero switches it off.
    function setRelayer(address relayer_) external onlyOwner {
        emit RelayerChanged(relayer, relayer_);
        relayer = relayer_;
    }

    function roundInfo(uint256 levelId, uint256 round) external view returns (Round memory) {
        return _rounds[levelId][round];
    }

    /// @notice Best-first, at most `LEADERBOARD_SIZE` entries.
    function leaderboard(uint256 levelId, uint256 round) external view returns (Entry[] memory) {
        return _boards[levelId][round];
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
