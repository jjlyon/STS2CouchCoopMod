# Agent couch playtests

Select the `couch-playtest` OpenCode agent, or ask your current agent to coordinate a run and delegate one `couch-player` per slot. Give each player its zero-based slot, desired character ID, ordered test goals, and a stopping point. Example: slot 1 / `SILENT` / resolve one private choice, play a legal card, and verify a private reward / stop at the first post-combat map. Use the normal [development loop](codex-dev-loop.md) to build, install, and launch the game on a **persistent, isolated test profile**; wait for the actual main menu, not just the health check. Only the broker's run directory should be new for each test.

## Run a test

In the examples below, `harness` means `dotnet run --no-build --project tools/CouchCoopHarness --` (build the harness once with `dotnet build tools/CouchCoopHarness`). Use a fresh local directory per test, for example `tmp/playtest-001`; the harness refuses to reuse its run lock. Start the first command as a background process and use the rest from separate calls:

```text
harness playtest --run tmp/playtest-001 --op host --characters IRONCLAD,SILENT
harness playtest --run tmp/playtest-001 --op status
# Each worker preflights its own lobby slot. Repeat for all slots.
harness playtest --run tmp/playtest-001 --slot 0 --op observe
harness playtest --run tmp/playtest-001 --slot 0 --op ready --revision 0
harness playtest --run tmp/playtest-001 --slot 1 --op observe
harness playtest --run tmp/playtest-001 --slot 1 --op ready --revision 0
harness playtest --run tmp/playtest-001 --op start --timeout 25
harness playtest --run tmp/playtest-001 --slot 1 --op observe
harness playtest --run tmp/playtest-001 --slot 1 --op act --revision 42 --json '{"action":"end_turn"}'
harness playtest --run tmp/playtest-001 --slot 1 --op wait_for_actionable_state --team --revision 43 --timeout 45
harness playtest --run tmp/playtest-001 --slot 1 --op report --json '{"goals":[{"goal":"End a combat turn","status":"passed"}],"observed":"Slot marked ready"}'
harness playtest --run tmp/playtest-001 --op stop
```

Replace example revisions with those from `observe`. The broker requires every slot to acknowledge its lobby observation before accepting `start`. Only the coordinator sends `start` and `stop`; stopping does not reset or quit STS2. `observe` includes suggested `action_hints` for common screens. Submit one payload at a time and verify its effect in a fresh snapshot. The bridge still decides legality.

In OpenCode these are shell commands, not dedicated tools. Give each worker one assignment for the whole run. A worker can acknowledge the lobby and wait for play to start without returning to the coordinator. During play, `wait_for_actionable_state` returns a fresh `observation` on `ok`, `waiting` on a normal timeout, `done` on game over, or `blocked` on a frozen slot or stopped broker. Use `--team --revision N` after a shared vote or turn if still waiting for teammates; unchanged decision controls alone won't wake that worker. Use `--change --revision N` instead for a newer snapshot when verifying an accepted action. That snapshot still needs to show the expected effect. Each wait is bounded; workers continue until the assignment ends, not just until the first wait.

A worker that cannot use shell should report `tool_unavailable`. The coordinator can replace it or supply that slot's snapshot and relay the worker's proposed action through the same phone connection. Report relayed slots separately from independent ones. Missing optional content is `not_encountered`. For a broad playtest, the first post-combat map is a checkpoint, not the stop condition.

### Optional fast combat

For a comparison run, explicitly enable fast combat in each worker's assignment. The worker can run `python3 tools/couch-combat-fast.py --run DIR --slot N` from the repo root using the same broker connection. The helper handles only allowlisted moves in ordinary fights: attacks first, then block, then other playable cards, left to right. It yields for low health, decisions it cannot handle, and between turns. The agent still owns its slot and handles shops, events, rewards, pickers, and tactical exceptions. Use the helper only once the last action is verified; do not operate the slot concurrently.

Record `snapshot_to_dispatch_ms`, `dispatch_to_ack_ms`, and `ack_to_verified_ms` from the helper's output. Compare like-for-like ordinary combat decisions with a baseline; report team waits separately, not as decision time. Keep the bridge and game unchanged for the comparison. Never start another pass after `unverified` or `outcome_unknown` until the action is accounted for.

### Attach to a live run

```text
harness playtest --run tmp/playtest-attach-001 --op attach --characters IRONCLAD,SILENT,DEFECT,NECROBINDER --seed 8PT90TXJQGQX
```

Use a fresh directory after a clean broker stop or a manual checkpoint with no outstanding actions. If an earlier action had an unknown outcome, resolve that incident from evidence before continuing; attaching is not a reason to retry it. Close other phone connections that still claim these slots. Attach claims phone slots and checks the live roster against the supplied order (English character titles); it does not initialize, start, or reset the game. The seed is an optional evidence label, not verified in attach mode. Once `phase: playing` appears, workers can observe and play without lobby preflight or `start`.

## Browser-only playtest

Use this mode to test what end users can see and click, not the raw phone protocol. It runs the deployed frontend in independent Playwright Chromium contexts at a phone-sized touch viewport. No screenshots or mod rebuild are needed. On Linux, install the browser tooling once:

```sh
npm ci --prefix tools/CouchBrowserHarness
tools/CouchBrowserHarness/node_modules/.bin/playwright install chromium
npm test --prefix tools/CouchBrowserHarness
```

The test uses the real HTML, JavaScript and CSS with a scripted socket fixture. It is not a live STS2 result. For live testing, start the isolated profile and verify the game is at the main menu with no old phone broker or competing browsers claiming slots. Never reset a preserved run just to start this test. Use a fresh, short artifact directory:

```sh
node tools/CouchBrowserHarness/cli.mjs serve --run /tmp/opencode/couch-dom-001 --players 2 --budget 1800
```

After `status: ready`, assign `couch-browser-player` once per context, using zero-based `--slot`. Only the host initializes co-op, sets the count, and clicks Start after the intended slots and characters are visible. Example worker commands (use the revision and ref from your own view):

```sh
node tools/CouchBrowserHarness/cli.mjs observe --run /tmp/opencode/couch-dom-001 --slot 1
node tools/CouchBrowserHarness/cli.mjs tap --run /tmp/opencode/couch-dom-001 --slot 1 --revision 4 --ref 7
node tools/CouchBrowserHarness/cli.mjs wait --run /tmp/opencode/couch-dom-001 --slot 1 --revision 4 --timeout 15
```

`observe` returns visible text, enabled/selected controls and JavaScript page errors. `click` and `tap` use Playwright's normal actionability checks and scroll targets into view. `fill` edits a visible input; native dialogs are dismissed unless a click specifies `--dialog accept`. A sent input is not verification: check the rendered effect. Stop the harness by ending its process or letting the budget expire; that closes browser sessions, not the game. Per-slot `phone-N.jsonl` files hold observations and input results. Don't use them to read another slot during play.

**Live smoke target:** two players claim distinct slots, start from the host phone, vote on a map node, play a targeted card, finish a fight, both claim private rewards, and return to the map. Then try four browser slots for shop, event, and picker coverage: verify descriptions, selectable options, confirm/exit gates, and that only the owner sees private choices or rewards. Report HTTP/bridge diagnostics separately from browser evidence; never send game actions outside the UI to advance a browser test.

## Diagnose and report

- An action result confirms bridge acceptance or rejection; verify its gameplay effect in a later observation. Only one action can be in flight per slot. Re-observe on a stale revision. Never retry `outcome_unknown`; the broker freezes that slot.
- By default the broker flags a slot with no state change after 30 seconds (`--decision-timeout`) and freezes the group after 90 seconds without observed progress (`--stall`). A declared wait suppresses the per-slot warning, not the group timeout. `--action-timeout` defaults to 10 seconds and `--budget` to 30 minutes. These are elapsed seconds. The broker attempts one automatic reconnect for a broken connection and preserves evidence without restarting the game.
- The coordinator reads `status.json`, each slot's last snapshot, `timeline.jsonl`, and the `report-*.json` files. Correlate them into one report: roster and seed, game and mod revisions, result per goal, and first unexpected transition. A watchdog incident appears in status and broker stderr; OpenCode child summaries reach the parent when the child returns. There is no direct developer notification from the broker.
- Keep artifacts local. They contain player snapshots but not rejoin credentials. The broker directory is a coordination mechanism for trusted local test agents, not a security boundary. This test covers the phone protocol, not browser rendering or physical Wi-Fi. Direct MCP diagnostics can supplement evidence but must not be used to advance a player's run.

## Targeted card and relic regressions

Use separate scenarios for content that the seeded run may not offer. Observe the resolved effect, not just the action acknowledgment.

| Scenario | Verify |
| --- | --- |
| Guest lands the final blow in combat | The card belongs to the guest; local victory progress still belongs to the host. The host sees their own rewards, guests resolve theirs privately, and the team returns to the map. Repeat with a choice-triggering finisher to cover the queue resume path. |
| Concurrent combat card rewards | Open every player's card reward before anyone picks. Check that each phone only sees its own offer. Pick or skip in mixed order, confirm other phones remain enabled, and reconnect one phone while its choice is open. Verify stale or duplicated inputs do not grant a card twice. Repeat at the last boss of an act: finish one player's rewards and Proceed while another picker remains open; only the final ready player should trigger the act change. |
| Combat turn setup and same-round wake | Before the native play phase, End Turn is absent from hints, disabled in the phone UI, and rejected by the bridge. Once setup completes, even an empty hand can end the turn. A team wait returns control for a playable slot even if the round or snapshot revision has not changed; an already-ready slot does not wake just to undo. |
| Fight ends with a private discard pending | Check both an open discard and a submitted discard waiting for its action to resume. The prompt disappears at combat end, does not apply a discard after victory, and the player can claim their own rewards and proceed. A stale choice ID is rejected; out-of-combat shop and reward pickers are unaffected. |
| Two slots attack a nearly defeated enemy | If the second play is acknowledged and then canceled, only its owner receives the matching `state.card_play_cancellation.request_id`. The worker chooses a fresh legal move without replaying the canceled request or ending its assignment. A different request ID or lack of confirmation must not clear an unknown outcome. |
| Driftwood / Pael’s Wing | The owning phone lists the named alternatives separately from Skip. Reroll refreshes the same offer and removes Reroll; Sacrifice completes the reward without adding a card and increments the relic counter. |
| Shop removal or Lord’s Parasol, host and guest | Leave one owner's private removal picker open. The other phone can buy or mark itself ready to leave, but the map does not open. Confirm or cancel where allowed; verify stock and deck changes affect only the owner, and both players must leave before the map opens. Repeat with both players opening removal simultaneously. |
| Tutor, guest→host, host→guest, guest→guest | Only the target sees their draw-pile picker. Confirming moves the selected card to the target's hand and unblocks the caster's action. |
| Pandora’s Box, host and guest | The transformed cards appear only on the recipient's phone. Continue dismisses that result and returns to the underlying screen. |
| Smith / Astrolabe or Claws / Royal Stamp or Kifuda | The preview is visible before confirmation. Random transforms show no rolled result; verify the actual deck change after confirmation. |
| Survivor or Gambling Chip with a Sly card | The picker marks cards eligible for Sly using the game's current eligibility rule. Discard one and verify whether it plays. |
| Knowledge Demon, Curse of Knowledge (including Dread Dominion) | Each living player's private choice shows the actual offered Status cards and their distinct immediate debuff text (for example Sloth vs. Amnesia); selecting one applies that card's `OnChosen` effect to the choosing player and resumes the demon's action. Verify the choice is private and that one player's selection does not block the others. |
| Event card transformations and enchantments | For a deterministic or random transform, verify the preview is honest about randomness and the applied deck change; for every enchantment, compare the selected-card preview's dynamic values with the resulting card. Do not expect a rolled result for random transformations. |
