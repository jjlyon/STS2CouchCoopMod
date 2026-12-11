#!/usr/bin/env python3
"""Optional routine-combat policy for one couch worker; the broker still owns transport."""

import argparse
import json
import subprocess
import time
from pathlib import Path


# Start conservatively: these cards don't open pickers or require tactical sequencing.
ROUTINE = {
    *(f"{card}_{character}" for card in ("STRIKE", "DEFEND")
      for character in ("IRONCLAD", "SILENT", "DEFECT", "NECROBINDER", "REGENT")),
    "BASH", "NEUTRALIZE", "BEAM_CELL", "COLD_SNAP", "DAGGER_SPRAY", "THUNDERCLAP",
}


def choose(observation):
    state = observation.get("state") or {}
    player = state.get("player") or {}
    if (state.get("state_type") != "monster" or state.get("battle", {}).get("is_play_phase") is not True
            or player.get("turn_setup_complete") is not True or player.get("is_ready_to_end_turn") is not False):
        return None
    # Leave urgent survival decisions and potion usage to the agent.
    if player.get("hp", 0) * 4 <= player.get("max_hp", 0):
        return None
    hints = observation.get("action_hints", [])
    hand = player.get("hand", [])
    by_index = {}
    for hint in hints:
        if hint.get("action") == "play_card":
            by_index.setdefault(hint["card_index"], hint)  # first legal target in broker order
    if not by_index:
        if any(card.get("can_play") is True for card in hand) or any(h.get("action") == "use_potion" for h in hints):
            return None
        return next((hint for hint in hints if hint.get("action") == "end_turn"), None)
    if any(index not in by_index for index, card in enumerate(hand) if card.get("can_play") is True):
        return None

    def priority(index):
        card = hand[index]
        block = str(card.get("description") or "").startswith("Gain ") and " Block" in card["description"]
        return (0 if card.get("type") == "Attack" else 1 if block else 2, index)

    index = min(by_index, key=priority)
    hint = by_index[index]
    card = hand[index]
    token = hint.get("card_instance_id")
    if card.get("id") not in ROUTINE or token is None or token != card.get("card_instance_id"):
        return None
    return hint


def transition(observation):
    state = observation.get("state") or {}
    run = state.get("run") or {}
    return state.get("state_type"), run.get("act"), run.get("floor"), (state.get("battle") or {}).get("round")


def verified(before, after, action):
    if after.get("Revision", -1) <= before["Revision"]:
        return False
    player = after["state"].get("player") or {}
    if action["action"] == "end_turn":
        return player.get("is_ready_to_end_turn") is True or transition(before) != transition(after)
    old = before["state"]["player"]
    token = action["card_instance_id"]
    gone = all(card.get("card_instance_id") != token for card in player.get("hand", []))
    reached_pile = any(player.get(pile, 0) > old.get(pile, 0) for pile in ("discard_pile_count", "exhaust_pile_count"))
    # The card can leave the hand before resolution. Wait for a pile change or hand off at a prompt/transition.
    return gone and (reached_pile or transition(before) != transition(after))


def play(call, slot, limit):
    observation = call("observe")
    received = time.monotonic()
    metrics = []

    def finish(status, reason, **details):
        return dict(status=status, reason=reason, slot=slot, revision=observation.get("Revision"),
                    timing=metrics, **details)

    for _ in range(limit):
        if observation.get("Frozen") or observation.get("phase") != "playing" or not observation.get("Connected"):
            return finish("blocked", "Broker or slot is not playable")
        if observation.get("Slot") != slot:
            return finish("blocked", "Observation belongs to the wrong slot")
        action = choose(observation)
        if action is None:
            return finish("handoff", "Not a routine combat decision")
        revision = observation["Revision"]
        sent = time.monotonic()
        try:
            reply = call("act", "--revision", str(revision), "--json", json.dumps(action), "--timeout", "15")
        except (OSError, ValueError, subprocess.SubprocessError):
            return finish("outcome_unknown", "No usable action reply; do not retry", action=action)
        ack = time.monotonic()
        if reply.get("status") == "outcome_unknown":
            return finish("outcome_unknown", "Broker could not verify the action outcome", action=action)
        if reply.get("status") == "error":
            return finish("handoff", "Action rejected; observe again before deciding", action=action, reply=reply)
        if reply.get("status") != "ok" or (reply.get("result") or {}).get("status") != "ok":
            return finish("outcome_unknown", "Unexpected action reply; do not retry", action=action)
        deadline = ack + 12
        after = revision
        while True:
            if time.monotonic() >= deadline:
                return finish("unverified", "Accepted action has no verified effect; do not replay", action=action)
            try:
                update = call("wait_for_actionable_state", "--change", "--revision", str(after), "--timeout", "2")
            except (OSError, ValueError, subprocess.SubprocessError):
                return finish("unverified", "Could not observe the accepted action; do not replay", action=action)
            newer = update.get("observation") or {}
            if update.get("status") == "blocked" or newer.get("Frozen"):
                return finish("unverified", "Broker blocked while verifying accepted action; do not replay", action=action)
            if newer.get("Slot") != slot or not newer.get("state"):
                continue
            observed = time.monotonic()
            after = max(after, newer["Revision"])
            cancellation = newer["state"].get("card_play_cancellation") or {}
            request_id = reply.get("request_id")
            if (action["action"] == "play_card" and request_id and newer["Revision"] > revision
                    and cancellation.get("request_id") == request_id):
                observation = newer
                return finish("handoff", "Game canceled the queued play; choose a fresh move, do not replay",
                              outcome="canceled", action=action, request_id=request_id)
            if verified(observation, newer, action):
                metrics.append(dict(action=action["action"], revision=revision,
                                    snapshot_to_dispatch_ms=round((sent - received) * 1000),
                                    dispatch_to_ack_ms=round((ack - sent) * 1000),
                                    ack_to_verified_ms=round((observed - ack) * 1000)))
                observation, received = newer, observed
                break
        if action["action"] == "end_turn":
            return finish("handoff", "Turn ended; inspect the latest state before parking")
    return finish("handoff", "Routine action limit reached")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", required=True)
    parser.add_argument("--slot", required=True, type=int, choices=range(4))
    parser.add_argument("--limit", type=int, default=8, choices=range(1, 17))
    args = parser.parse_args()
    harness = Path(__file__).resolve().parent / "CouchCoopHarness/bin/Debug/net9.0/CouchCoopHarness.dll"
    prefix = ["dotnet", str(harness), "playtest", "--run", args.run, "--slot", str(args.slot)]

    def call(operation, *options):
        result = subprocess.run([*prefix, "--op", operation, *options], capture_output=True, text=True, timeout=20)
        return json.loads(result.stdout)

    print(json.dumps(play(call, args.slot, args.limit)))


if __name__ == "__main__":
    main()
