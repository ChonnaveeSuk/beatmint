// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/// @notice One token per BeatMint level. Anyone can mint; the minter is recorded as the
///         level's creator forever, even if the token is later transferred.
contract LevelNFT is ERC721URIStorage {
    uint256 public totalMinted;

    /// @notice Address that minted the level. Zero for ids that do not exist.
    mapping(uint256 levelId => address) public creatorOf;
    /// @notice keccak256 of the level's beatmap, as computed by the BeatMint engine.
    mapping(uint256 levelId => bytes32) public beatmapHashOf;

    event LevelMinted(uint256 indexed levelId, address indexed creator, bytes32 indexed beatmapHash, string uri);

    error EmptyURI();
    error EmptyBeatmapHash();

    constructor() ERC721("BeatMint Level", "BEAT") {}

    /// @param uri Metadata URI (prompt, title, audio URL, beatmap hash, creator).
    /// @return levelId Ids start at 1.
    function mint(string calldata uri, bytes32 beatmapHash) external returns (uint256 levelId) {
        if (bytes(uri).length == 0) revert EmptyURI();
        if (beatmapHash == bytes32(0)) revert EmptyBeatmapHash();

        levelId = ++totalMinted;
        creatorOf[levelId] = msg.sender;
        beatmapHashOf[levelId] = beatmapHash;
        // _mint, not _safeMint: no callback into the minter, so nothing can re-enter here.
        _mint(msg.sender, levelId);
        _setTokenURI(levelId, uri);

        emit LevelMinted(levelId, msg.sender, beatmapHash, uri);
    }
}
