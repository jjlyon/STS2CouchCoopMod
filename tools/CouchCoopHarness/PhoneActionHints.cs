using System.Text.Json;
using System.Text.Json.Nodes;

internal static class PhoneActionHints
{
    // These mirror common phone controls; they are suggestions, not server-side legality checks.
    public static object[] For(JsonNode? snapshot)
    {
        if (snapshot is not JsonObject state) return [];
        var hints = new List<object>();
        var screen = Text(state, "state_type");
        var panel = state[screen] as JsonObject;
        void Add(string action) => hints.Add(new { action });
        void Targets(string action, string type, int? cardIndex = null, int? slot = null, long? instanceId = null)
        {
            bool enemy = type is "anyenemy" or "singleenemy";
            bool player = type is "anyally" or "anyplayer";
            if (!enemy && !player)
            {
                hints.Add(cardIndex.HasValue ? new { action, card_index = cardIndex.Value, card_instance_id = instanceId } : new { action, slot });
                return;
            }
            var targets = enemy ? state["battle"]?["enemies"] : state["player_targets"];
            if (targets is not JsonArray items) return;
            foreach (var item in items)
            {
                if (Flag(item, "is_alive") == false || type == "anyally" && Flag(item, "is_self") == true) continue;
                var target = Text(item, "entity_id");
                if (target.Length == 0) continue;
                hints.Add(cardIndex.HasValue ? new { action, card_index = cardIndex.Value, card_instance_id = instanceId, target } : new { action, slot, target });
            }
        }
        string TargetType(JsonNode? item) => Text(item, "target_type").Replace("_", "").ToLowerInvariant();
        void Indexed(JsonNode? list, string action, Func<JsonObject, bool>? enabled = null, bool cardIndex = false)
        {
            if (list is not JsonArray items) return;
            for (var i = 0; i < items.Count; i++)
            {
                if (items[i] is not JsonObject item || enabled?.Invoke(item) == false) continue;
                var index = item["index"] is JsonValue indexValue && indexValue.TryGetValue<int>(out var number) ? number : i;
                if (cardIndex) hints.Add(new { action, card_index = index });
                else hints.Add(new { action, index });
            }
        }
        switch (screen)
        {
            case "map":
                Indexed(panel?["next_options"], "choose_map_node");
                break;
            case "monster" or "elite" or "boss" when Flag(state["battle"], "is_play_phase") == true:
                var player = state["player"];
                if (Flag(player, "turn_setup_complete") == false) break;
                if (Flag(player, "is_ready_to_end_turn") == true) { Add("undo_end_turn"); break; }
                if (Flag(player, "can_end_turn") != false) Add("end_turn");
                if (player?["hand"] is JsonArray hand)
                {
                    for (var i = 0; i < hand.Count; i++)
                    {
                        var card = hand[i];
                        if (Flag(card, "can_play") != true) continue;
                        long? instanceId = card?["card_instance_id"] is JsonValue token && token.TryGetValue<long>(out var id) ? id : null;
                        Targets("play_card", TargetType(card), cardIndex: i, instanceId: instanceId);
                    }
                }
                break;
            case "event":
                if (Flag(panel, "in_dialogue") == true) Add("advance_dialogue");
                else if (Flag(panel, "waiting_for_all_players") != true)
                {
                    Indexed(panel?["options"], "choose_event_option", item => Flag(item, "is_locked") != true);
                    if (Flag(panel, "can_proceed") == true) Add("proceed");
                }
                break;
            case "rest_site":
                Indexed(panel?["options"], "choose_rest_option", item => Flag(item, "is_enabled") != false);
                if (Flag(panel, "can_proceed") == true && Flag(panel, "waiting_for_all_players") != true) Add("proceed");
                break;
            case "rewards":
                if (Flag(panel, "is_resolving") != true) Indexed(panel?["items"], "claim_reward");
                if (Flag(panel, "can_proceed") != false) Add("proceed");
                break;
            case "card_reward":
                if (Flag(panel, "is_ready") != false) Indexed(panel?["cards"], "select_card_reward", cardIndex: true);
                if (panel?["alternatives"] is JsonArray alternatives)
                    foreach (var option in alternatives)
                        if (Flag(option, "is_enabled") == true)
                            hints.Add(new { action = "select_card_reward_alternative", option_id = Text(option, "option_id") });
                break;
            case "card_results":
                Add("dismiss_card_results");
                break;
            case "shop" or "fake_merchant":
                var shop = screen == "shop" ? panel : panel?["shop"];
                if (Flag(shop, "purchase_busy") != true)
                    Indexed(shop?["items"], "shop_purchase", item => Flag(item, "can_afford") != false && Flag(item, "is_stocked") != false);
                if (screen == "fake_merchant" || Flag(shop, "can_proceed") == true) Add("proceed");
                break;
            case "treasure":
                Indexed(panel?["relics"], "claim_treasure_relic");
                if (Flag(panel, "can_proceed") == true) Add("proceed");
                break;
            case "card_select" or "bundle_select":
                var bundle = screen == "bundle_select";
                Indexed(panel?[bundle ? "bundles" : "cards"], bundle ? "select_bundle" : "select_card");
                if (Flag(panel, "can_confirm") == true) Add(bundle ? "confirm_bundle_selection" : "confirm_selection");
                if (Flag(panel, "can_cancel") == true) Add(bundle ? "cancel_bundle_selection" : "cancel_selection");
                break;
            case "hand_select":
                bool remote = Flag(panel, "remote_choice") == true;
                Indexed(panel?["cards"], remote ? "select_card" : "combat_select_card", cardIndex: !remote);
                if (Flag(panel, "can_confirm") == true) Add(remote ? "confirm_selection" : "combat_confirm_selection");
                if (Flag(panel, "can_cancel") == true) Add("cancel_selection");
                break;
            case "relic_select":
                Indexed(panel?["relics"], "select_relic");
                if (Flag(panel, "can_skip") == true) Add("skip_relic_selection");
                break;
            case "player_select":
                Indexed(panel?["players"], "select_player");
                if (Flag(panel, "can_skip") == true) Add("cancel_selection");
                break;
            case "crystal_sphere":
                if (Flag(panel, "can_use_small_tool") == true && Text(panel, "tool") != "small")
                    hints.Add(new { action = "crystal_sphere_set_tool", tool = "small" });
                if (Flag(panel, "can_use_big_tool") == true && Text(panel, "tool") != "big")
                    hints.Add(new { action = "crystal_sphere_set_tool", tool = "big" });
                if (panel?["cells"] is JsonArray cells)
                    foreach (var cell in cells)
                        if (Flag(cell, "is_clickable") == true && cell?["x"] is JsonValue x && cell["y"] is JsonValue y)
                            hints.Add(new { action = "crystal_sphere_click_cell", x = x.GetValue<int>(), y = y.GetValue<int>() });
                if (Flag(panel, "can_proceed") == true) Add("crystal_sphere_proceed");
                break;
            case "menu" when Text(state, "menu_screen") == "tutorial":
                hints.Add(new { action = "menu_select", option = "advance" });
                break;
        }
        if (screen is "monster" or "elite" or "boss" or "map" or "event" or "rest_site" or "shop" or "fake_merchant" or "rewards"
            && Flag(state["player"], "is_ready_to_end_turn") != true && state["player"]?["potions"] is JsonArray potions)
        {
            foreach (var potion in potions)
            {
                if (potion?["slot"] is not JsonValue index || !index.TryGetValue<int>(out var slot)) continue;
                if (Flag(potion, "can_use") == true && Flag(state["player"], "turn_setup_complete") != false)
                    Targets("use_potion", TargetType(potion), slot: slot);
                hints.Add(new { action = "discard_potion", slot });
            }
        }
        return hints.ToArray();
    }

    public static JsonNode? RemoteChoiceId(JsonNode? snapshot)
    {
        var panel = snapshot?[Text(snapshot, "state_type")];
        return Flag(panel, "remote_choice") == true ? panel?["choice_id"] : null;
    }

    public static bool HasDecision(JsonNode? snapshot) => DecisionActions(snapshot).Length > 0;

    public static bool HasCombatDecision(JsonNode? snapshot) =>
        Text(snapshot, "state_type") is "monster" or "elite" or "boss" && HasDecision(snapshot);

    public static string DecisionKey(JsonNode? snapshot) => JsonSerializer.Serialize(new
    {
        screen = Text(snapshot, "state_type"),
        act = snapshot?["run"]?["act"],
        floor = snapshot?["run"]?["floor"],
        round = snapshot?["battle"]?["round"],
        choice = RemoteChoiceId(snapshot),
        actions = DecisionActions(snapshot)
    });

    private static JsonElement[] DecisionActions(JsonNode? snapshot)
    {
        // A player who already ended their turn shouldn't wake just to undo it.
        // Potion discard is always offered; it doesn't make a team-wait actionable.
        return For(snapshot).Select(hint => JsonSerializer.SerializeToElement(hint))
            .Where(hint => hint.GetProperty("action").GetString() is not ("undo_end_turn" or "discard_potion"))
            .ToArray();
    }

    private static string Text(JsonNode? node, string key) => node is JsonObject obj && obj[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : "";
    private static bool? Flag(JsonNode? node, string key) => node is JsonObject obj && obj[key] is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;
}
