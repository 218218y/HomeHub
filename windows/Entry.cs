using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

[assembly: AssemblyTitle("HomeHub Entry")]
[assembly: AssemblyFileVersion("1.1.0.0")]

internal static class Entry
{
    private static readonly string[] Names = { "HomeHub.exe", "HomeHub-Updater.exe" };

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var own = Assembly.GetExecutingAssembly().Location;
            var name = Path.GetFileName(own);
            if (name == "HomeHub-Entry.exe" && args.Length == 1 && args[0] == "--refresh-entries")
                return Refresh();
            if (name != Names[0] && name != Names[1]) return 2;
            if (name == Names[0] && args.Length == 3 && args[0] == "--supervise")
            {
                Environment.SetEnvironmentVariable("HOMEHUB_INSTALL", args[1]);
                Environment.SetEnvironmentVariable("HOMEHUB_DATA", args[2]);
            }
            var platform = Runtime.Platform();
            Runtime.VerifyPlatformFiles(platform, name);
            var real = Path.Combine(platform, name);
            if (String.Equals(own, real, StringComparison.OrdinalIgnoreCase) || !File.Exists(real))
                throw new InvalidOperationException("HomeHub needs repair using HomeHub-Setup.exe.");
            using (var child = Process.Start(Runtime.Hidden(real, platform, args)))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            if (args.Length == 0) Runtime.Report(error);
            else Runtime.WriteHostEvent("Entry point failure: " + error.GetType().Name);
            return 1;
        }
    }

    private static int Refresh()
    {
        using (var mutex = Runtime.GlobalMutex("entry-refresh"))
        {
            if (!Runtime.WaitMutex(mutex, 0)) return 0;
            try
            {
                var end = DateTime.UtcNow.AddMinutes(10);
                do
                {
                    var platform = Runtime.Platform();
                    Runtime.VerifyPlatformFiles(platform, "HomeHub-Entry.exe");
                    var source = Path.Combine(platform, "HomeHub-Entry.exe");
                    if (!File.Exists(source)) return 1;
                    var complete = true;
                    foreach (var name in Names)
                    {
                        var target = Path.Combine(Runtime.Install, name);
                        var stage = target + "." + Guid.NewGuid().ToString("N") + ".tmp";
                        try
                        {
                            if (File.Exists(target) && FileVersionInfo.GetVersionInfo(target).FileDescription == "HomeHub Entry" &&
                                FileVersionInfo.GetVersionInfo(target).FileVersion == FileVersionInfo.GetVersionInfo(source).FileVersion) continue;
                            File.Copy(source, stage);
                            if (File.Exists(target)) File.Replace(stage, target, null);
                            else File.Move(stage, target);
                        }
                        catch (IOException) { complete = false; }
                        finally { File.Delete(stage); }
                    }
                    if (complete) return 0;
                    Thread.Sleep(1000);
                } while (DateTime.UtcNow < end);
                return 1;
            }
            finally { mutex.ReleaseMutex(); }
        }
    }
}
