namespace WiiCompiled.Setup.Linux;

/// <summary>
/// freedesktop.org .desktop application-menu entries. Replaces ShellIntegration.cs's registry
/// uninstall entry (no Linux analogue for an unpackaged tool - Windows already skips that step for
/// portable installs, this just applies that same behavior universally) and .lnk shortcuts.
/// </summary>
internal static class DesktopEntry
{
    private static string ApplicationsDirectory =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "applications");

    private static string PathFor(string profile) =>
        Path.Combine(ApplicationsDirectory, $"wiicompiled-{profile}.desktop");

    public static void Create(string profile, string displayName, string exePath)
    {
        // exePath is the installed native runtime binary itself (e.g.
        // .../Install/Base/WiiCompiled) - each profile already gets its own .desktop file here,
        // so there is no need to route through the setup tool's own launch-base/launch-retro
        // subcommand dispatch first. --install-dir can put spaces or other reserved characters in
        // the path, so it is quoted for the Exec key, and Path matches `launch-*`'s working directory.
        Directory.CreateDirectory(ApplicationsDirectory);
        var contents =
            "[Desktop Entry]\n" +
            "Type=Application\n" +
            $"Name={displayName}\n" +
            $"Exec={QuoteExecArgument(exePath)}\n" +
            $"Path={EscapeString(Path.GetDirectoryName(exePath) ?? "")}\n" +
            "Categories=Game;\n" +
            "Terminal=false\n";
        File.WriteAllText(PathFor(profile), contents);
    }

    // Desktop Entry Specification, "The Exec key": inside double quotes, ", `, $ and \ are
    // backslash-escaped, a literal % is written %%, and the whole value is then escaped as a string
    // value (so each backslash is doubled again).
    internal static string QuoteExecArgument(string argument)
    {
        var quoted = new System.Text.StringBuilder("\"");
        foreach (var c in argument)
        {
            if (c is '"' or '`' or '$' or '\\') quoted.Append('\\');
            quoted.Append(c == '%' ? "%%" : c.ToString());
        }
        return EscapeString(quoted.Append('"').ToString());
    }

    // Desktop Entry Specification, "Possible value types": string values escape \ and control characters.
    internal static string EscapeString(string value) => value
        .Replace("\\", "\\\\").Replace("\n", "\\n").Replace("\t", "\\t").Replace("\r", "\\r");

    public static void Remove(string profile)
    {
        var path = PathFor(profile);
        if (File.Exists(path)) File.Delete(path);
    }
}
