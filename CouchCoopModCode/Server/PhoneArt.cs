using Godot;
using MegaCrit.Sts2.Core.Helpers;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Saves;

namespace CouchCoopMod.CouchCoopModCode.Server;

// A catalog of public presentation assets, not a general res:// or disk file server.
internal sealed class PhoneArt
{
    public sealed record Asset(byte[] Bytes, string ContentType);
    private sealed record Source(string Path, int MaxSize, string? MaterialPath = null);

    private const int CacheLimit = 24 * 1024 * 1024;
    private readonly Dictionary<string, Source> _catalog = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Asset?> _cache = new(StringComparer.Ordinal);
    private readonly Queue<string> _cacheOrder = new();
    private readonly Dictionary<string, TaskCompletionSource<Asset?>> _pending = new(StringComparer.Ordinal);
    private readonly Queue<string> _queue = new();
    private readonly object _gate = new();
    private int _cachedBytes;
    private Dictionary<string, MonsterModel>? _monsters;
    private (string Key, SubViewport Viewport, ulong Frame, bool IsPortrait)? _render;
    private volatile bool _hidePortraits = true;

    // Build once on the game thread. ListDirectory sees imported/remapped resources in exported games.
    public PhoneArt()
    {
        const string ui = "images/packed/common_ui/";
        Add("font/body.ttf", "fonts/kreon_regular.ttf");
        Add("font/display.ttf", "fonts/spectral_bold.ttf");
        Add("ui/event-choice", ui + "event_button.png", 512);
        Add("ui/heart", ui + "top_bar/top_bar_heart.png");
        Add("ui/gold", ui + "top_bar/top_bar_gold.png");
        Add("ui/deck", ui + "top_bar/top_bar_deck.png");
        Add("ui/floor", ui + "top_bar/top_bar_floor.png");
        Add("ui/energy", ui + "card/energy_colorless.png");
        Add("ui/star", "images/packed/sprite_fonts/star_icon.png");
        Add("ui/star-cost", "images/ui/combat/energy_star.png");
        foreach (var color in new[] { "colorless", "ironclad", "silent", "regent", "necrobinder", "defect", "fool", "watcher" })
        {
            _catalog.TryAdd($"energy/{color}", new Source(EnergyIconHelper.GetPath(color), 96));
            Add($"energy-inline/{color}", $"images/packed/sprite_fonts/{color}_energy_icon.png", 64);
        }
        Add("ui/block", "images/ui/combat/block.png");
        const string intents = "images/packed/intents/";
        for (var tier = 1; tier <= 5; tier++)
            Add($"intent/attack-{tier}", intents + $"attack/intent_attack_{tier}.png");
        foreach (var (key, file) in new (string, string)[]
        {
            ("buff", "buff/intent_buff_05"), ("debuff", "debuff/intent_megadebuff_05"),
            ("defend", "defend/intent_defend_05"), ("escape", "escape/intent_escape_05"),
            ("heal", "heal/intent_heal_05"), ("sleep", "sleep/intent_sleep_05"),
            ("summon", "summon/intent_summon_05"), ("stun", "stun/intent_stunned_05"),
            ("statuscard", "status/intent_statuscard_05"), ("carddebuff", "card_debuff/intent_carddebuff_05"),
            ("unknown", "unknown/intent_unknown_05")
        }) Add($"intent/{key}", intents + file + ".png");
        Add("frame/ancient", "images/compressed_ui/ancient_card_border.png", 512);
        Add("card-banner/ancient", ui + "card/ancient_banner.png", 280);
        foreach (var rarity in new[] { "common", "uncommon", "rare", "curse", "status", "event", "quest" })
        {
            var material = $"res://materials/cards/banners/card_banner_{rarity}_mat.tres";
            _catalog.Add($"card-banner/{rarity}", new Source($"res://{ui}card/card_banner.png", 360, material));
            foreach (var type in new[] { "attack", "skill", "power" })
                _catalog.Add($"portrait-border/{type}/{rarity}", new Source($"res://{ui}card/card_portrait_border_{type}_s.png", 280, material));
        }
        foreach (var type in new[] { "attack", "skill", "power", "quest" })
        {
            var texturePath = $"res://{ui}card/card_frame_{type}_s.png";
            foreach (var palette in new[] { "colorless", "red", "green", "blue", "pink", "orange", "yellow", "curse", "quest" })
                _catalog.Add($"frame/{type}/{palette}", new Source(texturePath, 512,
                    $"res://materials/cards/frames/card_frame_{palette}_mat.tres"));
        }
        foreach (var id in new[] { "ironclad", "silent", "regent", "necrobinder", "defect", "random" })
            Add($"character/{id}", $"images/packed/character_select/char_select_{id}.png", 160);
        foreach (var id in new[] { "monster", "elite", "rest", "shop", "unknown", "chest" })
            Add($"map/{id}", ui + $"map/icons/map_{id}.png");
        Add("map/ancient", ui + "map/ancients/ancient_node_neow.png");

        Add("scene/lobby", "images/rooms/overgrowth/overgrowth_00.png", 800);
        Add("scene/map", "images/packed/map/map_bgs/overgrowth/map_middle_overgrowth.png", 800);
        Add("scene/rest", "images/rooms/rest_sites/overgrowth/overgrowth_rest_site_bg.png", 800);
        Add("scene/shop", "images/rooms/merchant_room/shop_rug.png", 640);

        const string cards = "res://images/packed/card_portraits/";
        var pools = ResourceLoader.ListDirectory(cards).Where(name => name.EndsWith('/')).Order(StringComparer.Ordinal).ToArray();
        foreach (var pool in pools) AddImages("card", cards + pool, ".png", 280);
        foreach (var pool in pools) AddImages("card", cards + pool + "beta/", ".png", 280);
        Add("card/placeholder", "images/packed/card_portraits/beta.png", 280);
        AddImages("relic", "res://images/atlases/relic_atlas.sprites/", ".tres", 112);
        AddImages("potion", "res://images/atlases/potion_atlas.sprites/", ".tres", 112);
        AddImages("power", "res://images/atlases/power_atlas.sprites/", ".tres", 96);
        AddImages("event", "res://images/events/", ".png", 640);
        Add("event/neow", "images/timeline/epoch_portraits/neow_epoch.png", 640);
        AddImages("rest", "res://images/ui/rest_site/", ".png", 112, "option_");
    }

    private void Add(string key, string path, int maxSize = 112)
        => _catalog.TryAdd(key, new Source("res://" + path, maxSize));

    private void AddImages(string group, string folder, string extension, int maxSize, string prefix = "")
    {
        foreach (var name in ResourceLoader.ListDirectory(folder))
        {
            if (!name.StartsWith(prefix, StringComparison.Ordinal) || !name.EndsWith(extension, StringComparison.Ordinal)) continue;
            var id = name[prefix.Length..^extension.Length];
            if (id.Length > 0 && id.All(c => c is >= 'a' and <= 'z' or >= '0' and <= '9' or '_'))
                _catalog.TryAdd($"{group}/{id}", new Source(folder + name, maxSize));
        }
    }

    public Task<Asset?>? Request(string key)
    {
        if (!_catalog.ContainsKey(key) && (!IsPortraitKey(key) || _hidePortraits)) return Task.FromResult<Asset?>(null);
        lock (_gate)
        {
            if (_cache.TryGetValue(key, out var asset)) return Task.FromResult(asset);
            if (_pending.TryGetValue(key, out var existing)) return existing.Task;
            if (_pending.Count >= 64) return null;
            var pending = new TaskCompletionSource<Asset?>(TaskCreationOptions.RunContinuationsAsynchronously);
            _pending.Add(key, pending);
            _queue.Enqueue(key);
            return pending.Task;
        }
    }

    private static bool IsPortraitKey(string key) => key.StartsWith("enemy/", StringComparison.Ordinal)
        && key.Length is > 6 and <= 86 && key[6..].All(c => c is >= 'a' and <= 'z' or >= '0' and <= '9' or '_');

    // Only one uncached conversion at a time; HTTP threads never touch Godot textures.
    public void Process(Node owner)
    {
        _hidePortraits = SaveManager.Instance.PrefsSave?.PhobiaMode != false;
        if (_render is { } render)
        {
            if (Engine.GetProcessFrames() < render.Frame + 2) return;
            _render = null;
            Asset? result = null;
            try
            {
                using var image = render.Viewport.GetTexture().GetImage();
                if ((!render.IsPortrait || !_hidePortraits) && image != null && !image.IsEmpty() && image.GetUsedRect().HasArea())
                    result = new Asset(image.SaveWebpToBuffer(lossy: true, quality: .88f), "image/webp");
            }
            catch (Exception ex) { MainFile.Logger.Warn($"Phone art render unavailable ({render.Key}): {ex.Message}", 0); }
            finally { render.Viewport.QueueFree(); }
            Complete(render.Key, result);
            return;
        }

        string key;
        lock (_gate)
        {
            if (!_queue.TryDequeue(out var next)) return;
            key = next;
        }

        Asset? asset = null;
        try
        {
            if (_catalog.TryGetValue(key, out var source))
            {
                if (source.MaterialPath == null) asset = Load(source);
                else if (StartMaterialRender(owner, key, source)) return;
            }
            else if (StartPortrait(owner, key)) return;
        }
        catch (Exception ex) { MainFile.Logger.Warn($"Phone art unavailable ({key}): {ex.Message}", 0); }
        Complete(key, asset);
    }

    private bool StartMaterialRender(Node owner, string key, Source source)
    {
        if (!ResourceLoader.Exists(source.Path) || !ResourceLoader.Exists(source.MaterialPath!)) return false;
        var texture = ResourceLoader.Load<Texture2D>(source.Path);
        var material = ResourceLoader.Load<Material>(source.MaterialPath!);
        if (texture == null || material == null) return false;

        var size = texture.GetSize();
        if (size.X <= 0 || size.Y <= 0) return false;
        size *= source.MaxSize / Math.Max(size.X, size.Y);
        var viewport = CreateArtViewport((Vector2I)size.Round());
        try
        {
            viewport.AddChild(new TextureRect
            {
                Texture = texture, Material = material,
                // Disable the texture's native minimum size before setting the render size.
                ExpandMode = TextureRect.ExpandModeEnum.IgnoreSize,
                StretchMode = TextureRect.StretchModeEnum.Scale,
                Size = viewport.Size
            });
            owner.AddChild(viewport);
            _render = (key, viewport, Engine.GetProcessFrames(), false);
            return true;
        }
        catch
        {
            viewport.QueueFree();
            throw;
        }
    }

    private static SubViewport CreateArtViewport(Vector2I size) => new()
    {
        Size = size, TransparentBg = true, Disable3D = true,
        CanvasItemDefaultTextureFilter = Viewport.DefaultCanvasItemTextureFilter.Linear,
        RenderTargetUpdateMode = SubViewport.UpdateMode.Always,
        GuiDisableInput = true
    };

    private bool StartPortrait(Node owner, string key)
    {
        // Resolve only official model IDs. Never turn a phone-supplied key into a scene path.
        _monsters ??= ModelDb.Monsters.GroupBy(model => model.Id.Entry.ToLowerInvariant())
            .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);
        // Do not serve or cache default art in phobia mode; some variants need combat state to render correctly.
        if (_hidePortraits || !_monsters.TryGetValue(key[6..], out var monster)) return false;

        const int size = 300;
        var viewport = CreateArtViewport(new Vector2I(size, size));
        try
        {
            owner.AddChild(viewport);
            var visuals = monster.CreateVisuals();
            viewport.AddChild(visuals);
            if (visuals.SpineBody != null) monster.GenerateAnimator(visuals.SpineBody);
            var bounds = visuals.Bounds;
            var rect = bounds.GetGlobalRect();
            if (!rect.HasArea()) { viewport.QueueFree(); return false; }
            var scale = (size * .83f) / Math.Max(rect.Size.X, rect.Size.Y);
            visuals.Scale *= scale;
            visuals.Position += Vector2.One * (size / 2f) - bounds.GetGlobalRect().GetCenter();
            _render = (key, viewport, Engine.GetProcessFrames(), true);
            return true;
        }
        catch
        {
            viewport.QueueFree();
            throw;
        }
    }

    private void Complete(string key, Asset? asset)
    {
        lock (_gate)
        {
            var size = asset?.Bytes.Length ?? 0;
            // Unknown requests must not grow the cache; failures for known static assets are finite.
            if (size <= CacheLimit && (asset != null || _catalog.ContainsKey(key)))
            {
                while (_cachedBytes + size > CacheLimit && _cacheOrder.TryDequeue(out var oldest))
                {
                    _cachedBytes -= _cache[oldest]?.Bytes.Length ?? 0;
                    _cache.Remove(oldest);
                }
                _cache[key] = asset;
                _cacheOrder.Enqueue(key);
                _cachedBytes += size;
            }
            _pending.Remove(key, out var pending);
            pending!.SetResult(asset);
        }
    }

    private static Asset? Load(Source source)
    {
        if (!ResourceLoader.Exists(source.Path)) return null;
        if (source.Path.EndsWith(".ttf", StringComparison.Ordinal))
        {
            var data = ResourceLoader.Load<FontFile>(source.Path)?.Data;
            return data is { Length: > 0 } ? new Asset(data, "font/ttf") : null;
        }

        var texture = ResourceLoader.Load<Texture2D>(source.Path);
        if (texture == null) return null;
        var sprite = texture as AtlasTexture;
        using var full = (sprite?.Atlas ?? texture).GetImage();
        if (full == null || full.IsEmpty()) return null;
        if (full.IsCompressed() && full.Decompress() != Error.Ok) return null;
        using var region = sprite != null && sprite.Region.HasArea() ? full.GetRegion((Rect2I)sprite.Region) : null;
        var image = region ?? full;
        var longest = Math.Max(image.GetWidth(), image.GetHeight());
        if (longest > source.MaxSize)
            image.Resize(Math.Max(1, image.GetWidth() * source.MaxSize / longest),
                Math.Max(1, image.GetHeight() * source.MaxSize / longest), Image.Interpolation.Lanczos);

        var bytes = source.MaxSize >= 280 ? image.SaveWebpToBuffer(lossy: true, quality: 0.86f) : image.SavePngToBuffer();
        return bytes.Length > 0 ? new Asset(bytes, source.MaxSize >= 280 ? "image/webp" : "image/png") : null;
    }
}
