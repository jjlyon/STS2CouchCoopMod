using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;

internal static class PhonePlaytest
{
    private static readonly HashSet<string> GameplayActions = (
        "play_card use_potion discard_potion end_turn undo_end_turn choose_map_node claim_treasure_relic proceed " +
        "choose_event_option advance_dialogue choose_rest_option shop_purchase claim_reward select_card_reward " +
        "skip_card_reward select_card_reward_alternative dismiss_card_results select_card confirm_selection cancel_selection select_bundle confirm_bundle_selection " +
        "cancel_bundle_selection combat_select_card combat_confirm_selection select_relic skip_relic_selection " +
        "select_player crystal_sphere_set_tool crystal_sphere_click_cell crystal_sphere_proceed").Split(' ').ToHashSet();

    public static async Task<int> RunAsync(ProgramMain.Args args)
    {
        if (args.Has("help"))
        {
            Console.WriteLine("playtest --run DIR --op host --characters IRONCLAD,SILENT [--seed SEED] [--budget 1800] [--stall 90] [--action-timeout 10] [--decision-timeout 30]");
            Console.WriteLine("playtest --run NEW_DIR --op attach --characters IRONCLAD,SILENT [--seed LABEL] [--budget 1800] [--stall 90]");
            Console.WriteLine("playtest --run DIR --op start|stop|status [--slot N]");
            Console.WriteLine("playtest --run DIR --slot N --op observe|ready|act|reconnect|waiting|report [--revision N] [--json JSON]");
            Console.WriteLine("Use ready --revision N after a lobby observation; waiting --revision N records a resumable checkpoint.");
            Console.WriteLine("playtest --run DIR --slot N --op wait_for_actionable_state [--revision N] [--timeout 45] [--change] [--team]");
            return 0;
        }

        var dir = Path.GetFullPath(args.TryGet("run") ?? throw new ArgumentException("--run is required"));
        var op = args.TryGet("op") ?? throw new ArgumentException("--op is required");
        if (op is "host" or "attach")
            return await HostAsync(dir, args, attach: op == "attach");
        var slot = args.GetInt("slot", 0);
        if (slot is < 0 or > 3)
            throw new ArgumentException("--slot must be 0–3");
        if (op is "status" or "observe")
        {
            var path = Path.Combine(dir, op == "status" ? "status.json" : $"slot-{slot}.json");
            Console.WriteLine(await File.ReadAllTextAsync(path));
            return 0;
        }
        if (op is not ("start" or "stop" or "ready" or "act" or "reconnect" or "waiting" or "wait_for_actionable_state" or "report"))
            throw new ArgumentException("Unknown playtest operation");
        var id = Guid.NewGuid().ToString("N");
        var request = new JsonObject
        {
            ["id"] = id, ["op"] = op, ["slot"] = slot, ["revision"] = args.GetInt("revision", -1),
            ["data"] = JsonNode.Parse(args.TryGet("json") ?? "{}")
        };
        bool wait = op == "wait_for_actionable_state";
        if (wait)
        {
            if (args.Has("change") && args.Has("team")) throw new ArgumentException("Choose --change or --team, not both");
            if (args.Has("team") && args.GetInt("revision", -1) < 0) throw new ArgumentException("--team requires --revision from observe");
            request["change"] = args.Has("change");
            request["team"] = args.Has("team");
        }
        var deadline = DateTimeOffset.UtcNow + args.GetTimeout("timeout", TimeSpan.FromSeconds(wait ? 45 : 15));
        request["expires"] = deadline.ToUnixTimeMilliseconds();
        Write(Path.Combine(dir, $"request-{id}.json"), request);
        var responsePath = Path.Combine(dir, $"response-{id}.json");
        while (!File.Exists(responsePath) && DateTimeOffset.UtcNow < deadline.AddSeconds(wait ? 2 : 0))
            await Task.Delay(100);
        if (!File.Exists(responsePath))
            throw new TimeoutException(wait ? "Broker did not answer the read-only wait; check its status."
                : "No harness reply; outcome unknown. Observe before doing anything else.");
        var reply = JsonNode.Parse(await File.ReadAllTextAsync(responsePath))!;
        File.Delete(responsePath);
        Console.WriteLine(reply.ToJsonString());
        return Text(reply, "status") is "ok" or "waiting" or "done" ? 0 : 1;
    }

    private sealed record PendingWait(string Id, int AfterRevision, long Expires, bool Change, string? TeamDecision);

    private static async Task<int> HostAsync(string dir, ProgramMain.Args args, bool attach)
    {
        var characters = (args.TryGet("characters") ?? "").Split(',', StringSplitOptions.TrimEntries);
        if (characters.Length is < 2 or > 4 || characters.Any(string.IsNullOrWhiteSpace))
            throw new ArgumentException("Supply 2–4 characters in slot order");
        Directory.CreateDirectory(dir);
        using var lease = new FileStream(Path.Combine(dir, "run.lock"), FileMode.CreateNew, FileAccess.Write);
        using var lifetime = new CancellationTokenSource(args.GetTimeout("budget", TimeSpan.FromMinutes(30)));
        var ct = lifetime.Token;
        var actionTimeout = args.GetTimeout("action-timeout", TimeSpan.FromSeconds(10));
        var decisionTimeout = args.GetTimeout("decision-timeout", TimeSpan.FromSeconds(30));
        var stallTimeout = args.GetTimeout("stall", TimeSpan.FromSeconds(90));
        var port = args.GetInt("port", 8080);
        if (port is < 1 or > 65535) throw new ArgumentException("--port must be 1–65535");
        var endpoint = new Uri($"ws://localhost:{port}/ws");
        var phones = characters.Select((character, slot) => new Phone(slot, character, endpoint, !attach && slot == 0)).ToArray();
        var phase = "connecting";
        var reason = "";
        var started = false;
        string? seed = attach ? args.TryGet("seed") : null;
        var lastProgress = DateTimeOffset.UtcNow;
        var actions = new Dictionary<int, (string Id, Task<object> Task)>();
        var waits = new Dictionary<int, PendingWait>();
        void Respond(string id, int slot, string? operation, object result, JsonNode? action = null)
        {
            Write(Path.Combine(dir, $"response-{id}.json"), result);
            File.AppendAllText(Path.Combine(dir, "timeline.jsonl"), JsonSerializer.Serialize(new { at = DateTimeOffset.UtcNow, slot, operation, action, result }) + Environment.NewLine);
        }
        void Status() => Write(Path.Combine(dir, "status.json"), new {
            phase, reason, seed, attached = attach, seed_verified = started && !attach, characters, last_progress = lastProgress, updated_at = DateTimeOffset.UtcNow,
            players = phones.Select(p => new { p.Slot, p.Character, p.Revision, p.Connected, p.Ready, p.Waiting, p.WaitingRevision, p.Frozen, p.LastAction, p.Issue })
        });
        object Snapshot(Phone phone) => new {
            phone.Slot, phone.Character, phone.Revision, phone.Connected, phone.Ready, phone.Waiting, phone.WaitingRevision, phone.Frozen, phone.Issue,
            phase, state = phone.State, last_action = phone.LastAction,
            action_hints = phase == "playing" && phone.Connected && !phone.Frozen ? PhoneActionHints.For(phone.State) : Array.Empty<object>()
        };
        void FinishWait(int slot, PendingWait parked, object result)
        {
            waits.Remove(slot);
            var phone = phones[slot];
            phone.Waiting = null;
            phone.LastProgress = DateTimeOffset.UtcNow;
            Respond(parked.Id, slot, "wait_for_actionable_state", result);
        }
        try
        {
            Status();
            foreach (var phone in phones)
            {
                await phone.ConnectAsync(ct);
                await phone.SendAsync(new { type = "join", name = $"Playtest P{phone.Slot + 1}", character_id = phone.Character }, ct);
                await phone.ExpectAsync("session", ct);
                if (phone.Slot == 0 && !attach)
                    await phone.SendAsync(new { type = "init_couch", player_count = phones.Length }, ct);
                else
                    await phone.SendAsync(new { type = "claim_slot", slot = phone.Slot, character_id = phone.Character }, ct);
                await phone.ExpectAsync("session", ct);
                phone.VerifyAssignment();
                if (attach)
                {
                    if (phone.State == null) await phone.ExpectAsync("state", ct);
                    phone.VerifyLiveRoster(characters);
                }
            }
            started = attach;
            phase = attach ? "playing" : "lobby";
            lastProgress = DateTimeOffset.UtcNow;
            Status();
            while (!ct.IsCancellationRequested)
            {
                var now = DateTimeOffset.UtcNow;
                foreach (var phone in phones)
                {
                    if (actions.TryGetValue(phone.Slot, out var pending))
                    {
                        if (!pending.Task.IsCompleted) continue;
                        Respond(pending.Id, phone.Slot, "act", await pending.Task, phone.LastAction);
                        actions.Remove(phone.Slot);
                    }
                    var before = phone.Revision;
                    phone.Drain();
                    if (phone.Revision != before)
                    {
                        if (!waits.ContainsKey(phone.Slot)) phone.Waiting = null; // Legacy checkpoint mode.
                        lastProgress = now;
                        phone.LastProgress = now;
                        if (phone.Issue?.StartsWith("No new player state", StringComparison.Ordinal) == true)
                            phone.Issue = null;
                        File.AppendAllText(Path.Combine(dir, "timeline.jsonl"), JsonSerializer.Serialize(new {
                            at = now, slot = phone.Slot, operation = "state", revision = phone.Revision,
                            state_type = Text(phone.State, "state_type"),
                            floor = phone.State?["floor"], turn = (phone.State?["battle"] as JsonObject)?["turn"]
                        }) + Environment.NewLine);
                    }
                    if (!phone.Connected && !phone.ReconnectTried)
                    {
                        try { await phone.ReconnectAsync(ct); }
                        catch (Exception ex) when (!ct.IsCancellationRequested) { phone.Frozen = true; phone.Issue = $"Reconnect failed: {ex.Message}"; }
                    }
                    if (started && !phone.Frozen && phone.Waiting == null && now - phone.LastProgress >= decisionTimeout)
                        phone.Issue ??= "No new player state; inspect the expected action or report what this slot is waiting for.";
                }
                if (phase == "playing" && now - lastProgress >= stallTimeout)
                {
                    reason = "No meaningful phone state change within the stall budget. Preserve the game for inspection.";
                    phase = "blocked";
                    foreach (var phone in phones) phone.Frozen = true;
                    Console.Error.WriteLine(reason);
                }
                foreach (var phone in phones.Where(p => !actions.ContainsKey(p.Slot)))
                    Write(Path.Combine(dir, $"slot-{phone.Slot}.json"), Snapshot(phone));
                foreach (var (slot, parked) in waits.ToArray())
                {
                    var phone = phones[slot];
                    if (phase is not ("lobby" or "playing") || phone.Frozen)
                        FinishWait(slot, parked, new { status = "blocked", message = phone.Issue ?? reason });
                    else if (phase == "playing" && phone.Connected && Text(phone.State, "state_type") == "game_over")
                        FinishWait(slot, parked, new { status = "done", observation = Snapshot(phone) });
                    else if (phase == "playing" && !actions.ContainsKey(slot) && phone.Connected && phone.State != null
                        && (phone.Revision > parked.AfterRevision && (parked.Change || PhoneActionHints.HasDecision(phone.State)
                            && parked.TeamDecision != PhoneActionHints.DecisionKey(phone.State))
                            || parked.TeamDecision != null && PhoneActionHints.HasCombatDecision(phone.State)))
                        FinishWait(slot, parked, new { status = "ok", observation = Snapshot(phone) });
                    else if (now.ToUnixTimeMilliseconds() >= parked.Expires)
                        FinishWait(slot, parked, new { status = "waiting", revision = phone.Revision, observation = Snapshot(phone) });
                }
                Status();
                foreach (var file in Directory.EnumerateFiles(dir, "request-*.json"))
                {
                    var req = JsonNode.Parse(File.ReadAllText(file))!;
                    File.Delete(file);
                    var id = Path.GetFileNameWithoutExtension(file)[8..];
                    var operation = Text(req, "op");
                    var slot = req["slot"]!.GetValue<int>();
                    var phone = phones.ElementAtOrDefault(slot);
                    object result;
                    try
                    {
                        if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= req["expires"]!.GetValue<long>())
                            throw new InvalidOperationException("Expired before dispatch");
                        if (phone == null) throw new ArgumentException("Slot is not in this roster");
                        switch (operation)
                        {
                            case "stop" when slot == 0:
                                if (actions.Count != 0) throw new InvalidOperationException("Wait for in-flight actions to finish before stopping");
                                phase = "stopped";
                                foreach (var (waitingSlot, parked) in waits.ToArray())
                                    FinishWait(waitingSlot, parked, new { status = "blocked", message = "Broker stopped" });
                                Status();
                                Write(Path.Combine(dir, $"response-{id}.json"), new { status = "ok" });
                                return 0;
                            case "start" when slot == 0 && phase == "lobby":
                                var unready = phones.Where(p => !p.Ready).Select(p => p.Slot).ToArray();
                                if (unready.Length != 0)
                                    throw new InvalidOperationException($"Worker preflight missing for slots: {string.Join(", ", unready)}");
                                foreach (var member in phones) member.VerifyAssignment();
                                await phone.SendAsync(new { type = "start_couch", player_count = phones.Length, characters, seed = args.TryGet("seed") }, ct);
                                var notice = await phone.ExpectAsync("notice", ct, "Started couch run");
                                var actual = notice["result"]?["players"]?.AsArray();
                                if (actual == null || phones.Any(p => !actual.Any(player => player?["slot"]?.GetValue<int>() == p.Slot &&
                                    string.Equals(Text(player, "character"), p.Character, StringComparison.OrdinalIgnoreCase))))
                                {
                                    phase = "blocked";
                                    reason = "Game launched with an unexpected roster; inspect before playing.";
                                    throw new InvalidOperationException(reason);
                                }
                                seed = Text(notice["result"], "seed");
                                started = true;
                                phase = "playing";
                                lastProgress = DateTimeOffset.UtcNow;
                                foreach (var member in phones) member.LastProgress = lastProgress;
                                result = new { status = "ok", seed };
                                break;
                            case "ready" when phase == "lobby":
                                if (req["revision"]!.GetValue<int>() != phone.Revision)
                                    throw new InvalidOperationException("Stale lobby revision; observe again");
                                phone.VerifyAssignment();
                                phone.Ready = true;
                                result = new { status = "ok", slot, character = phone.Character };
                                break;
                            case "act" when phase == "playing":
                                if (actions.ContainsKey(slot)) throw new InvalidOperationException("Action already in flight for this slot");
                                if (waits.ContainsKey(slot)) throw new InvalidOperationException("A worker is already waiting for this slot");
                                phone.Drain();
                                if (phone.Frozen) throw new InvalidOperationException("Slot is frozen; report to the coordinator");
                                if (req["revision"]!.GetValue<int>() != phone.Revision || phone.State == null)
                                    throw new InvalidOperationException("Stale observation; observe again");
                                var action = req["data"]!.AsObject();
                                var name = Text(action, "action");
                                if (!GameplayActions.Contains(name ?? "") && !(name == "menu_select" && Text(phone.State, "menu_screen") == "tutorial" && Text(action, "option") == "advance"))
                                    throw new ArgumentException($"Unsupported player action '{name}'; consult action_hints in observe.");
                                actions.Add(slot, (id, ActAsync(phone, action, id, actionTimeout, ct)));
                                continue;
                            case "reconnect" when phase == "playing":
                                if (actions.ContainsKey(slot)) throw new InvalidOperationException("Action already in flight for this slot");
                                await phone.ReconnectAsync(ct);
                                result = new { status = "ok" };
                                break;
                            case "waiting" when phase == "playing":
                                if (actions.ContainsKey(slot)) throw new InvalidOperationException("Action already in flight for this slot");
                                phone.Drain();
                                if (req["revision"]!.GetValue<int>() != phone.Revision || phone.State == null)
                                    throw new InvalidOperationException("Stale wait checkpoint; observe again");
                                if (phone.Frozen) throw new InvalidOperationException("Slot is frozen; report to the coordinator");
                                phone.Waiting = Text(req["data"], "reason") ?? throw new ArgumentException("Provide a reason");
                                phone.WaitingRevision = phone.Revision;
                                result = new { status = "ok", resume_after_revision = phone.Revision };
                                break;
                            case "wait_for_actionable_state" when phase is "lobby" or "playing":
                                if (waits.ContainsKey(slot) || actions.ContainsKey(slot)) throw new InvalidOperationException("Slot already has a pending wait or action");
                                phone.Drain();
                                bool team = req["team"]?.GetValue<bool>() == true;
                                int after = req["revision"]!.GetValue<int>();
                                if (team && (phone.State == null || after != phone.Revision))
                                    throw new InvalidOperationException("Stale wait checkpoint; observe again");
                                if (phone.Frozen) throw new InvalidOperationException(phone.Issue ?? "Slot is frozen");
                                phone.Waiting = team ? "Waiting for the team" : "Waiting for a playable snapshot";
                                phone.WaitingRevision = phone.Revision;
                                waits.Add(slot, new PendingWait(id, after, req["expires"]!.GetValue<long>(), req["change"]?.GetValue<bool>() == true,
                                    team ? PhoneActionHints.DecisionKey(phone.State) : null));
                                continue;
                            case "report":
                                Write(Path.Combine(dir, $"report-{slot}-{id}.json"), new { slot, phone.Character, at = DateTimeOffset.UtcNow, report = req["data"] });
                                result = new { status = "ok" };
                                break;
                            default: throw new ArgumentException("Operation is not available in this phase or slot");
                        }
                    }
                    catch (Exception ex) when (!ct.IsCancellationRequested) { result = new { status = "error", message = ex.Message }; }
                    Respond(id, slot, operation, result);
                }
                await Task.Delay(200, ct);
            }
        }
        catch (Exception ex)
        {
            phase = "blocked";
            reason = ct.IsCancellationRequested ? "Overall playtest budget expired" : ex.Message;
            foreach (var phone in phones) phone.Frozen = true;
            foreach (var (slot, parked) in waits.ToArray())
                FinishWait(slot, parked, new { status = "blocked", message = reason });
            Status();
            Console.Error.WriteLine(reason);
        }
        finally
        {
            await lifetime.CancelAsync();
            foreach (var phone in phones) phone.Dispose();
            try { await Task.WhenAll(actions.Values.Select(a => a.Task)); }
            catch (Exception) { /* In-flight actions are undefined after shutdown. */ }
        }
        return 1;
    }

    private static async Task<object> ActAsync(Phone phone, JsonObject action, string id, TimeSpan timeout, CancellationToken ct)
    {
        var sent = (JsonObject)action.DeepClone();
        if (Text(sent, "action") == "play_card" && !sent.ContainsKey("card_instance_id")
            && sent["card_index"] is JsonValue cardIndex && cardIndex.TryGetValue<int>(out var index)
            && phone.State?["player"]?["hand"] is JsonArray hand && index >= 0 && index < hand.Count
            && hand[index]?["card_instance_id"] is { } cardInstanceId)
            sent["card_instance_id"] = cardInstanceId.DeepClone();
        if (!sent.ContainsKey("choice_id") && PhoneActionHints.RemoteChoiceId(phone.State) is { } choiceId)
            sent["choice_id"] = choiceId.DeepClone();
        sent["type"] = "action";
        sent["request_id"] = id;
        phone.LastAction = action.DeepClone();
        try
        {
            await phone.SendAsync(sent, ct);
            var ack = await phone.ExpectAsync("action_result", ct, id, timeout);
            var bridge = ack["result"];
            var status = Text(bridge, "status");
            if (status == "ok" && ack["transport_ok"]?.GetValue<bool>() == true)
            {
                phone.LastProgress = DateTimeOffset.UtcNow;
                phone.Waiting = null;
                phone.Issue = null;
            }
            else if (status != "error")
                throw new InvalidOperationException("Bridge did not confirm the action outcome");
            phone.Invalidate();
            return new { status, request_id = id, result = bridge };
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            phone.Frozen = true;
            phone.Issue = $"Action outcome unknown: {ex.Message}. Do not replay.";
            return new { status = "outcome_unknown", message = phone.Issue };
        }
    }

    private static string? Text(JsonNode? obj, string key) => obj is JsonObject o && o[key] is JsonValue v && v.TryGetValue<string>(out var text) ? text : null;

    private static void Write(string path, object value)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(value));
        File.Move(temp, path, overwrite: true);
    }

    private sealed class Phone(int slot, string character, Uri endpoint, bool requireHost) : IDisposable
    {
        private ClientWebSocket? _socket;
        private System.Threading.Channels.Channel<JsonNode>? _inbox;
        private string? _sessionId;
        private JsonNode? _assignment;
        private string? _fingerprint;
        public int Slot => slot;
        public string Character => character;
        public bool Connected => _socket?.State == WebSocketState.Open && _inbox?.Reader.Completion.IsCompleted == false;
        public JsonNode? State { get; private set; }
        public int Revision { get; private set; }
        public DateTimeOffset LastProgress { get; set; } = DateTimeOffset.UtcNow;
        public bool ReconnectTried { get; private set; }
        public bool Ready { get; set; }
        public bool Frozen { get; set; }
        public string? Waiting { get; set; }
        private int? _waitingRevision;
        public int? WaitingRevision { get => Waiting == null ? null : _waitingRevision; set => _waitingRevision = value; }
        public string? Issue { get; set; }
        public JsonNode? LastAction { get; set; }

        public async Task ConnectAsync(CancellationToken ct)
        {
            var socket = new ClientWebSocket();
            _socket = socket;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            await socket.ConnectAsync(endpoint, timeout.Token);
            var inbox = System.Threading.Channels.Channel.CreateUnbounded<JsonNode>();
            _inbox = inbox;
            _ = ReceiveAsync(socket, inbox.Writer, ct);
        }

        public async Task ReconnectAsync(CancellationToken ct)
        {
            if (_sessionId == null) throw new InvalidOperationException("No session to rejoin");
            ReconnectTried = true;
            var previous = _sessionId;
            Dispose();
            Invalidate();
            await ConnectAsync(ct);
            await SendAsync(new { type = "rejoin", session_id = previous }, ct);
            await ExpectAsync("session", ct);
            if (_sessionId != previous) throw new InvalidOperationException("Server did not restore the previous session");
            VerifyAssignment();
        }

        public void VerifyAssignment()
        {
            if (!Connected || _assignment?["player_slot"]?.GetValue<int>() != Slot ||
                !string.Equals(Text(_assignment, "character_id"), Character, StringComparison.OrdinalIgnoreCase) ||
                (requireHost && _assignment?["is_host"]?.GetValue<bool>() != true))
                throw new InvalidOperationException($"Phone slot {Slot} did not confirm its role and character ({Character})");
        }

        public void VerifyLiveRoster(string[] characters)
        {
            static string Normalize(string? title) => new((title ?? "").Where(char.IsLetterOrDigit).Select(char.ToUpperInvariant).ToArray());
            static bool Matches(string? title, string id)
            {
                var actual = Normalize(title);
                var expected = Normalize(id);
                return actual == expected || actual == $"THE{expected}";
            }
            if (State?["couch"]?["mode"]?.GetValue<string>() != "host" || State?["couch"]?["player_count"]?.GetValue<int>() != characters.Length
                || State?["players"] is not JsonArray players || players.Count != characters.Length
                || !characters.Select((id, index) => players.Any(p => p?["slot"]?.GetValue<int>() == index && Matches(Text(p, "character"), id))).All(match => match)
                || !Matches(Text(State?["player"], "character"), Character))
                throw new InvalidOperationException($"Live couch roster did not match the requested slot order (slot {Slot}); no run commands were sent");
        }

        public async Task SendAsync(object value, CancellationToken ct)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            await _socket!.SendAsync(JsonSerializer.SerializeToUtf8Bytes(value), WebSocketMessageType.Text, true, timeout.Token);
        }

        public async Task<JsonNode> ExpectAsync(string type, CancellationToken ct, string? match = null, TimeSpan? wait = null)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(wait ?? TimeSpan.FromSeconds(15));
            try
            {
                while (true)
                {
                    var msg = await _inbox!.Reader.ReadAsync(timeout.Token);
                    Apply(msg);
                    if (Text(msg, "type") == "error") throw new InvalidOperationException(Text(msg, "message"));
                    if (Text(msg, "type") == type && (match == null || Text(msg, "request_id") == match || Text(msg, "message")?.Contains(match, StringComparison.Ordinal) == true))
                        return msg;
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new TimeoutException($"Phone {Slot} timed out waiting for {type}"); }
        }

        public void Drain()
        {
            while (_inbox?.Reader.TryRead(out var msg) == true) Apply(msg);
        }

        public void Invalidate() { State = null; Revision++; }

        private void Apply(JsonNode msg)
        {
            if (Text(msg, "type") == "session") { _assignment = msg; _sessionId = Text(msg, "session_id"); }
            if (Text(msg, "type") != "state" || msg["player_slot"]?.GetValue<int>() != Slot || msg["state"] is not JsonObject state)
                return;
            if (state["couch"]?["assigned_slot"]?.GetValue<int>() != Slot) return;
            // Persist only the assigned phone's snapshot, never the session or lobby envelope.
            State = state;
            var fingerprint = state.ToJsonString();
            if (fingerprint != _fingerprint) { Revision++; _fingerprint = fingerprint; }
        }

        private static async Task ReceiveAsync(ClientWebSocket socket, System.Threading.Channels.ChannelWriter<JsonNode> writer, CancellationToken ct)
        {
            try
            {
                var bytes = new byte[16384];
                while (socket.State == WebSocketState.Open)
                {
                    using var stream = new MemoryStream();
                    WebSocketReceiveResult result;
                    do
                    {
                        result = await socket.ReceiveAsync(new ArraySegment<byte>(bytes), ct);
                        if (result.MessageType == WebSocketMessageType.Close) return;
                        stream.Write(bytes, 0, result.Count);
                    } while (!result.EndOfMessage && stream.Length < 4 * 1024 * 1024);
                    if (!result.EndOfMessage) return;
                    if (JsonNode.Parse(stream.ToArray()) is { } node) await writer.WriteAsync(node, ct);
                }
            }
            catch (Exception ex) when (ex is WebSocketException or JsonException or OperationCanceledException or ObjectDisposedException) { }
            finally { writer.TryComplete(); }
        }

        public void Dispose() => _socket?.Dispose();
    }
}
