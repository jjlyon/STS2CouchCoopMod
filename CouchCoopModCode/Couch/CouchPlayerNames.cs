using System.Collections.Concurrent;
using HarmonyLib;
using MegaCrit.Sts2.Core.Platform;

namespace CouchCoopMod.CouchCoopModCode.Couch;

[HarmonyPatch(typeof(PlatformUtil), nameof(PlatformUtil.GetPlayerNameRaw))]
internal static class CouchPlayerNames
{
    private static readonly ConcurrentDictionary<ulong, string> Names = new();

    public static void Remember(int slot, string name) => Names[(ulong)slot + 1] = name;

    public static void Clear() => Names.Clear();

    private static void Postfix(PlatformType platformType, ulong playerId, ref string __result)
    {
        if (platformType == PlatformType.None && playerId is >= 1 and <= 4
            && CouchRunBootstrapper.Instance?.OwnsActiveRun == true)
            __result = Names.TryGetValue(playerId, out var name) ? name : $"Player {playerId}";
    }
}
