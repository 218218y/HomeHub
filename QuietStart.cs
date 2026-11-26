using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

internal static class QuietStart
{
    private static string Quote(string argument)
    {
        return "\"" + Regex.Replace(argument, @"(\\*)(""|$)", match =>
            new string('\\', 2 * match.Groups[1].Length) +
            (match.Groups[2].Length == 0 ? "" : "\\\"")) + "\"";
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0 || !Path.IsPathRooted(args[0]) || !File.Exists(args[0]))
            return 2;

        try
        {
            var start = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
                    @"WindowsPowerShell\v1.0\powershell.exe"),
                Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
                    string.Join(" ", args.Select(Quote)),
                WorkingDirectory = Path.GetDirectoryName(args[0]),
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (var child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return 3;
        }
    }
}
