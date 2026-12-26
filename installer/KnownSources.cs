namespace GameAccessPluginInstaller;

public record CommunitySource(string Id, string Name, string Url, string Description, string Type);

public static class KnownSources
{
    public static readonly IReadOnlyList<CommunitySource> List = new List<CommunitySource>
    {
        // The same lists as sources_config.json.
        new("steamrip", "SteamRIP", "https://hydralinks.cloud/sources/steamrip.json", "Pre-installed games with direct downloads", "Direct Download"),
        new("onlinefix", "Online-Fix", "https://hydralinks.cloud/sources/onlinefix.json", "Multiplayer fixes & online co-op releases", "Online Fixes / Torrent"),
        new("steamgg", "SteamGG", "https://wkeynhk.online/steamgg.json", "Clean Steam files & pre-installed releases", "Direct Download"),
        new("gog", "GOG Games", "https://hydralinks.cloud/sources/gog.json", "DRM-free GOG installers & extras", "DRM-Free / Direct"),
        new("pcgames", "PC Games", "https://stupidlysimpletextshare.quest/77ae94fb09/pcgames.json", "Community list of PC games", "Direct Download"),
        new("rutracker", "RuTracker portable", "https://raw.githubusercontent.com/blaidq-a/rutracker-only-portable/refs/heads/main/source.json", "Portable releases from RuTracker", "Torrent"),
        new("skidrow", "Skidrow", "https://raw.githubusercontent.com/Merabet4mine/merabet4mine.github.io/refs/heads/master/assets/skidrow.json", "Skidrow releases", "Community list"),
        new("rutor", "Rutor", "https://wkeynhk.online/rutor.json", "Releases indexed from Rutor", "Torrent"),
        new("kazumi", "Kazumi", "https://davidkazumisource.com/fontekazumi.json", "Community list by David Kazumi", "Community list"),
    };
}
