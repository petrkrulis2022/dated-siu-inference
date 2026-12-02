# Anchoring on Base and Arc mainnet

Every published print is signed, and its body hash is anchored on chain so anyone can check that the
file they hold is the one that was published, and when. Mainnet anchoring adds Base and Arc to the
Base Sepolia and Arc Testnet anchors the daily run already makes. This is integrity of publication:
the contract stores a hash and a timestamp and computes nothing.

This document describes the code in `packages/print/src/anchor/` and the daily run. The contract is
`packages/contracts/src/TouchstoneAttestationV2.sol`.

## How a mainnet anchor is made

`TouchstoneAttestationV2` splits the two jobs that the first contract left to one key.

- The **publisher** key signs an EIP-712 attestation of the print: `{ bodyHash, version, printDate,
  methodologyVersion }`, in the domain `TouchstoneAttestationV2` / `1` / chain id / contract address.
  It holds no gas and sends nothing.
- A separate **relayer** key submits the signed call and pays gas. It cannot change what is anchored:
  every field the contract stores or emits is inside the signed struct.
- The **admin** address can replace the publisher (`rotatePublisher`) and can do nothing else. It is
  fixed at deployment and has no rotation of its own. The contract has no pause, upgrade, fee or
  token.

The domain separator includes the chain id and the contract address, so the same print needs its own
signature for each chain. The pipeline signs once per chain.

| Role | Address | Where its key lives |
|---|---|---|
| admin | `0x9778A011F40704E2cDc3b22c3b2484Ce110EC472` | the owner's wallet; never on a server |
| spare publisher key | `0x4806FaC1AEECb4Ff14330104bC27Af2d0a364bC1` | GitHub secret `TOUCHSTONE_MAINNET_PUBLISHER_KEY` |
| relayer | `0xf1c6F71F7AB35a8BeDBe0e38c389e56C58DFaa04` | GitHub secret `TOUCHSTONE_MAINNET_RELAYER_KEY` |
| print-signing key, and the publisher on mainnet | `0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a` | GitHub secret `TOUCHSTONE_PUBLISHER_KEY` |

The print-signing key signs the print file itself (the secp256k1 signature in the print). It is the
key whose address the first contract was deployed with, and the one the mainnet contracts are
deployed with as publisher.

### Which key is the contract's publisher

**Decision (owner, 2026-11-28): the print-signing key (`0x284f…845a`, secret `TOUCHSTONE_PUBLISHER_KEY`)
is the publisher on both mainnet contracts.** A reader can recover the signer from a print's own
signature and compare it with the contract's `publisher()`, as for the first contract: one key, one
story.

The client does not depend on this: it is given every candidate key and signs with the one whose
address equals the contract's live `publisher()`. The separate mainnet key (`0x4806…4bC1`) therefore
stays configured as a spare. Moving to a dedicated publisher later means the admin rotating the
publisher on each chain and, separately, changing the key that signs prints; until then the print-signing
key is the one key that can authorise a mainnet anchor, so its compromise is answered by the admin
rotating it, as described below.

## What the daily run does

The unattended publisher (`cli/publish-unattended.ts`) plans each mainnet from `data/deployments/<chain>.json`
and the environment (`anchor/mainnet.ts`). Each chain is in one of three states:

| State | Meaning | What the run does |
|---|---|---|
| not deployed | no deployment record for that chain | logs it; the print records nothing about it |
| misconfigured | deployed, but a key is missing or malformed, the record's chain id is wrong, or the relayer is also a publisher key | the print records the chain as `skipped` with the reason, and the run prints `MAINNET_ANCHOR_SKIPPED` |
| ready | deployed and configured | anchors through one client per endpoint, in order, behind a fallback |

Before it signs or sends anything, a ready chain checks, and skips (never fails) if any check does not hold:

1. the contract's EIP-712 domain separator equals the one computed from the configured chain id and address;
2. one of the configured publisher keys is the contract's current `publisher()`;
3. the relayer holds at least the floor below.

A send that is attempted and fails is handled by the existing idempotent anchoring: it re-reads
`postedAt` to decide whether the hash landed anyway, so a retry never posts twice.

A mainnet anchor that does not land never stops the print or its Base Sepolia anchor. It is recorded
in `anchor.additional_anchors` (outside the signed body, like the Arc Testnet anchor) with status
`anchored`, `already-anchored`, `failed` or `skipped`.

### The switch

`TOUCHSTONE_MAINNET_ANCHORING` in the publish workflow is `"best-effort"` (it was `"off"` until the
contracts were deployed; adding deployment records alone starts nothing). `"required"` (a
failed mainnet anchor fails the run) does not exist and is refused by the code: it is to be proposed
only after the clean streak below has reached 14. Any other value stops the run before anything is
spent. There is no backfill: earlier prints stay anchored where they are.

### Secrets

| Name | Purpose |
|---|---|
| `TOUCHSTONE_PUBLISHER_KEY` | the print-signing key, which is the mainnet publisher |
| `TOUCHSTONE_MAINNET_PUBLISHER_KEY` | the spare key, tried as a candidate first; used only if the contract's publisher is ever rotated to it |
| `TOUCHSTONE_MAINNET_RELAYER_KEY` | the relayer |
| `BASE_MAINNET_RPC_URL`, `BASE_MAINNET_RPC_URL_2`, `ARC_MAINNET_RPC_URL`, `ARC_MAINNET_RPC_URL_2` | optional; a provider URL embeds an access key, so it is a secret and is never logged. A public endpoint is always tried last. |

Keys are never printed. A malformed key is reported by variable name only.

### Relayer floors

The relayer must hold at least 0.0001 ETH on Base and 0.01 USDC on Arc (Arc's gas currency is USDC)
to attempt a post. These are floors set with a wide margin over a day's three posts, not measured
costs; they are to be set from the real cost once there are live days to measure.

The first live posts (2026-12-01) cost 0.000000358 ETH each on Base and 0.00148655 USDC each on
Arc, read from the relayer's balance before and after the run. A batch (below) is checked against a
per-post ceiling set well above those: 0.000005 ETH on Base and 0.003 USDC on Arc. The ceilings
are a guard, not a cost to report.

## Corrections

The corrections publisher (`cli/publish-corrections.ts`, the revision policy's error procedure)
anchors each correction on the same mainnets as the daily print, behind the same switch, through
the same V2 clients: a correction is a print, and the daily cross-chain check counts a correction
file (`DATE[letter][-series].json`) under its own date. A correction left without its mainnet
anchors would end the clean streak, and once `required` exists, fail it.

So a real corrections run checks, after every correction is computed and before the first is
signed, that each ready mainnet's relayer holds the floor plus one per-post ceiling for every
correction in the batch. If not, it publishes nothing and says which relayer to top up: a
correction cannot be anchored later (there is no backfill). A balance no endpoint returns does
not stop the run; each post's own floor check still applies. Each post itself is best-effort, as
for the daily print. A scratch run anchors nowhere, and prints the mainnet plan a real run would use.

## The daily cross-chain check

`pnpm --filter @touchstone/print run verify-anchors -- --days 30` (a workflow step after the commit)
reads each chain's contract for every print of the last N dates and asks `postedAt(bodyHash)`. It
trusts nothing a print says about itself and needs no key. The same read serves the first and second
contract, since `postedAt(bytes32)` is the same on both.

- A print that **claims** an anchor the chain does not have is a problem: the run prints
  `ANCHOR_CHECK_PROBLEM`, exits 1, and the workflow raises a warning. The step never fails the run.
- A mainnet anchor nobody claimed that is simply missing only ends the streak.
- The **clean streak** is the number of consecutive printed days, newest back, on which every print
  is anchored on every mainnet. A day with no print is not counted and does not break it. A chain
  that could not be read makes the day `unknown`, which also ends the streak, and it is recomputed
  the next run. Once either mainnet is deployed the streak is judged on both, so an undeployed one
  cannot pass as complete. With no mainnet deployed the streak does not apply.

The streak is recomputed from the prints and the chains each run; there is no state file.

## Rotating the publisher

Only the admin can: `rotatePublisher(newPublisher)` on each chain. Every signature the old publisher
ever produced stops verifying at once, because the contract reads `publisher` live. Add the new key
to the secrets first (the client picks the matching candidate), then rotate. Anchors already posted
are unaffected.

## Deployed contracts (Phase 2, 2026-11-28)

`TouchstoneAttestationV2` is deployed at the same address on both chains, because the same deployer
sent it as its first transaction on each: `0x7dBd481380f4375d1Ed92310c00B4D17E31Caa0A`. The publisher is
the print-signing key and the admin is the address in the table above. The domain separator differs by
chain, so each print is signed once per chain.

| Chain | Chain id | Deployment transaction | Block | Domain separator |
|---|---|---|---|---|
| Base | 8453 | `0xef6ce5a902712fde5662913a71cf503a2a0d2c975a381edc220174f682a0e3bd` | 63460813 | `0xcf4d4157df0ae64b34529ddcca3c7a8f26e0f085a22ff2e2b316b81c57af2e1c` |
| Arc | 5042 | `0x843fba61f72fcf9d44f61e67a3d986ec8c66094722703eb3078d3425d002a09a` | 33613169 | `0xb2a33a937154bf50ea605084ef9053b2dd0480699bec9e09f6ffb1425ecfcd35` |

The full records are `data/deployments/base-mainnet.json` and `data/deployments/arc-mainnet.json`. After
deploying, each contract was read back from the chain: code present, `publisher()` and `admin()` as
intended, and the domain separator equal to the value computed independently from the chain id and
address. The source is verified on Sourcify for both chains (a full match of creation and runtime
code). It was also submitted to Basescan, whose queue had not completed when this was written. Neither
Blockscout nor Arc's explorer could be reached from the deploying machine (a browser challenge), so
verification on those is still to do by hand.

Deploying cost the relayer about 0.0000035 ETH on Base and 0.0149 USDC on Arc.

## Phases

1. **Code only.** Done (PR #12): the client, the planner, the workflow wiring with the switch off, the
   daily check, and a rehearsal on the testnet contracts.
2. **Deploy.** Done, see above.
3. **Best-effort in the daily run.** Switched on 2026-11-30 (PR #14 merged at 12:08 UTC):
   `TOUCHSTONE_MAINNET_ANCHORING` is `"best-effort"` in the publish workflow, so the first mainnet
   anchors are made by the run of 2026-12-01 (the prints of 2026-11-29 and 2026-11-30 were published
   before this and are not backfilled). After 14 consecutive clean days on the cross-chain check,
   propose `required`.

## How a reader checks a mainnet anchor

- **The print page** has a section per chain, so Base and Arc each show their contract, the publisher
  it was deployed with, the admin that can replace it, and the anchor transaction once there is one.
  Until a print carries an anchor on a chain the page says anchoring there has not started.
- **`verify.json`** (spec version 2) says per chain which contract it is, how to look an anchor up and
  which event to read. The test chains are looked up through an explorer's logs. Base and Arc are looked
  up over the chain's own JSON-RPC: the transaction receipt, the log from the contract with the event's
  first topic and the print's body hash, decoded as the entry's ABI says. This needs no explorer, which
  matters because Base's and Arc's explorers are behind a browser challenge that scripts cannot pass.
- **`verify-print.mjs`** does that lookup, decoding the event with no library, and checks an entry
  recorded as `already-anchored` with `postedAt(bodyHash)`. It still does not check the signature.
- **`verify-onchain <print> base-mainnet`** does check it: it recovers the signer from the print's own
  signature and compares it with the contract's live `publisher()`. With the print-signing key as the
  publisher this matches. If the admin ever replaces the publisher, prints signed by the old key stop
  matching the live value, and the page's wording says to compare with `publisher()`.

Not covered here: the operator console, whose verifier checks each print's first chain and so is
unaffected. (The corrections publisher anchors on mainnet too, see Corrections above; the console's
wallet labels for the addresses above were synced on 2026-11-30.)

## Testnet rehearsal (Phase 1, 2026-11-28)

Run against the deployed V2 testnet contracts, with the testnet publisher key and the testnet
deployer as relayer, posting clearly labelled rehearsal strings rather than prints:

- The typed data and domain separator computed here equal what the deployed bytecode computes, on
  Base Sepolia and Arc Testnet.
- A signature from any other key is rejected by the contract (`InvalidPublisherSignature`).
- A post is sent by the relayer, not the publisher, and its `PrintPosted` event carries the four
  signed fields.
- Posting the same hash again sends nothing (`already-anchored`).
- With a dead first endpoint the fallback anchors through the second.
- An under-funded relayer is a skip with a top-up message, and nothing is sent.

Transactions: Base Sepolia `0x0732eb6544ed5ff0545e60e873ca7c0b52a478be8730010905f21b985d833deb`,
`0x7a430b2ad8c64b79603d4705d850c6d3ddbbfde704410830bf9922287f50af8f`; Arc Testnet
`0xbab9763833d6791f576f5885ea247cc347a6155680481d27b673148258c078c8`,
`0xd94f0868f686ed12d4e138ddc40b9267b7ce95fe9b76558764c443215a3109ea`.
