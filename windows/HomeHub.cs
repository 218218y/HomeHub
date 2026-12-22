using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Cache;
using System.Net.Security;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Runtime
{
    internal static readonly string Install = Root("HOMEHUB_INSTALL", @"Programs\HomeHub");
    internal static readonly string Data = Root("HOMEHUB_DATA", "HomeHub");
    internal static readonly string PowerShell = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.Windows), @"System32\WindowsPowerShell\v1.0\powershell.exe");

    private static string Root(string variable, string fallback)
    {
        return Path.GetFullPath(Environment.GetEnvironmentVariable(variable) ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), fallback));
    }

    internal static string Platform()
    {
        var pointer = Path.Combine(Install, "platform.active");
        if (!File.Exists(pointer)) return Path.Combine(Install, "platform");
        var id = File.ReadAllText(pointer).Trim();
        if (!Regex.IsMatch(id, @"\A[a-f0-9]{32}\z")) throw new InvalidOperationException("Invalid HomeHub platform pointer.");
        var directory = Path.Combine(Install, "runtime", id);
        if (!Directory.Exists(directory) && DirectoryReplacement.Interrupted(directory))
        {
            using (var mutex = GlobalMutex("platform-install"))
            {
                if (!WaitMutex(mutex, 1500)) throw new IOException("Platform directory recovery is in progress.");
                try
                {
                    bool verified;
                    try { VerifyPlatformFiles(DirectoryReplacement.Pending(directory), null, id); verified = true; }
                    catch { verified = false; }
                    DirectoryReplacement.Recover(directory, verified);
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
        return directory;
    }

    private static bool EnrollmentExists(string location)
    {
        try { File.GetAttributes(location); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    internal static void VerifyPlatformFiles(string directory, string requiredFile = null, string recoveryBuild = null)
    {
        var manifestPath = Path.Combine(directory, "release.json");
        bool signed = DistributionTrust.IsConfigured(Data) || File.Exists(manifestPath + ".p7s");
        var enrollmentRequired = EnrollmentExists(Path.Combine(Install, "cluster-enrollment.json")) ||
                                 EnrollmentExists(Path.Combine(Data, "state", "cluster-enrollment.json"));
        var shadowRequired = enrollmentRequired || EnrollmentExists(Path.Combine(Data, "state", "cluster-shadow.json"));
        if (!signed && recoveryBuild == null && !shadowRequired) return;
        if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0 ||
            (File.GetAttributes(manifestPath) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidOperationException("Invalid Platform manifest path.");
        Dictionary<string, object> manifest;
        using (var stream = File.OpenRead(manifestPath))
        using (var sha = SHA256.Create())
        {
            if (stream.Length > 1024 * 1024) throw new InvalidOperationException("Platform manifest is too large.");
            var digest = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
            DistributionTrust.VerifyRelease(manifestPath, digest, Data, null);
            stream.Position = 0;
            using (var reader = new StreamReader(stream))
                manifest = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
        }
        object id, build, contents;
        if (!manifest.TryGetValue("id", out id) || !Equals(id, "platform") ||
            !manifest.TryGetValue("buildId", out build) || !Equals(build, recoveryBuild ?? new DirectoryInfo(directory).Name) ||
            !manifest.TryGetValue("files", out contents) || !(contents is Dictionary<string, object>))
            throw new InvalidOperationException("Invalid Platform manifest.");
        var files = (Dictionary<string, object>)contents;
        var names = requiredFile == null ? files.Keys.ToArray() : new[] { requiredFile };
        object shadowCapability;
        var shadow = manifest.TryGetValue("clusterShadow", out shadowCapability) && Equals(shadowCapability, 1);
        if (shadowRequired && !shadow) throw new InvalidOperationException("The shadow installation requires a compatible Platform package.");
        object enrollmentCapability;
        if (enrollmentRequired && (!manifest.TryGetValue("clusterEnrollmentGuard", out enrollmentCapability) || !Equals(enrollmentCapability, 1)))
            throw new InvalidOperationException("The enrolled installation requires a Platform package with enrollment protection.");
        if (requiredFile == null)
        {
            var actual = new HashSet<string>(StringComparer.Ordinal);
            foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
            {
                var name = Path.GetFileName(entry);
                var attributes = File.GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException("Invalid Platform file path.");
                if ((attributes & FileAttributes.Directory) == 0)
                {
                    if (name != "release.json" && !(name == "release.json.p7s" && signed)) actual.Add(name);
                    continue;
                }
                if (!shadow || name != "cluster") throw new InvalidOperationException("Invalid Platform directory.");
                foreach (var module in Directory.EnumerateFileSystemEntries(entry))
                {
                    if ((File.GetAttributes(module) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                        throw new InvalidOperationException("Invalid Platform cluster file path.");
                    actual.Add("cluster/" + Path.GetFileName(module));
                }
            }
            if (!actual.SetEquals(files.Keys) || (shadow && !actual.Contains("cluster/agent.mts")))
                throw new InvalidOperationException("Platform file list mismatch.");
        }
        foreach (var name in names)
        {
            object expected;
            var clusterModule = shadow && Regex.IsMatch(name, @"\Acluster/[a-z][a-z0-9-]{0,47}\.mts\z");
            if ((!clusterModule && (!Regex.IsMatch(name, @"\A[\w.-]+\z") || name == "." || name == "..")) || !files.TryGetValue(name, out expected))
                throw new InvalidOperationException("Invalid Platform file name.");
            if (clusterModule && (File.GetAttributes(Path.Combine(directory, "cluster")) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("Invalid Platform cluster path.");
            var path = Path.Combine(directory, name);
            if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
                throw new InvalidOperationException("Invalid Platform file path.");
            using (var stream = File.OpenRead(path))
            using (var sha = SHA256.Create())
                if (!String.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", ""), expected as string,
                        StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Platform file digest failed.");
        }
    }

    internal static Mutex GlobalMutex(string purpose, string root = null)
    {
        string key;
        using (var hash = SHA256.Create())
            key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes((root ?? Install).TrimEnd('\\').ToLowerInvariant()))).Replace("-", "");
        var security = new MutexSecurity();
        security.SetAccessRuleProtection(true, false);
        using (var identity = WindowsIdentity.GetCurrent())
            foreach (var sid in new[] { identity.User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
                security.AddAccessRule(new MutexAccessRule(sid, MutexRights.FullControl, AccessControlType.Allow));
        bool created;
        return new Mutex(false, @"Global\HomeHub-" + purpose + "-" + key, out created, security);
    }

    internal static bool WaitMutex(Mutex mutex, int milliseconds)
    {
        try { return mutex.WaitOne(milliseconds); }
        catch (AbandonedMutexException) { return true; }
    }

    internal static string Quote(string argument) { return WindowsProcess.Quote(argument); }

    internal static ProcessStartInfo Hidden(string executable, string workingDirectory, params string[] args)
    {
        var info = new ProcessStartInfo(executable, string.Join(" ", args.Select(Quote)));
        info.WorkingDirectory = workingDirectory;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.EnvironmentVariables["HOMEHUB_INSTALL"] = Install;
        info.EnvironmentVariables["HOMEHUB_DATA"] = Data;
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        return info;
    }

    internal static ProcessStartInfo Script(string directory, string name, params string[] args)
    {
        var script = Path.Combine(directory, "scripts", name + ".ps1");
        return Hidden(PowerShell, directory, new[] {
            "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script
        }.Concat(args).ToArray());
    }

    internal static string Run(ProcessStartInfo info, IProgress<string> progress = null)
    {
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        using (var process = new Process { StartInfo = info })
        {
            var log = new StringBuilder();
            DataReceivedEventHandler append = (sender, e) => {
                if (e.Data == null) return;
                lock (log) {
                    log.AppendLine(e.Data);
                    if (log.Length > 24000) log.Remove(0, log.Length - 24000);
                }
                if (progress != null) progress.Report(e.Data);
            };
            process.OutputDataReceived += append;
            process.ErrorDataReceived += append;
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.WaitForExit();
            if (process.ExitCode != 0)
                throw new InvalidOperationException("HomeHub (" + process.ExitCode + ")\r\n" + log);
            return log.ToString().Trim();
        }
    }

    internal static string Call(string operation)
    {
        var platform = Platform();
        return Run(Hidden(Path.Combine(platform, "node.exe"), platform,
            "--no-warnings", Path.Combine(platform, "cli.mjs"), operation));
    }

    internal static void Report(Exception error)
    {
        var message = error.Message;
        if (message.Length > 2000) message = message.Substring(message.Length - 2000);
        MessageBox.Show(message, "HomeHub", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    internal static void WriteHostEvent(string entry)
    {
        try
        {
            var log = Path.Combine(Data, "host.log");
            if (File.Exists(log) && new FileInfo(log).Length > 64000)
            {
                File.Delete(log + ".1");
                File.Move(log, log + ".1");
            }
            File.AppendAllText(log, DateTime.UtcNow.ToString("O") + " " + entry + Environment.NewLine);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}

// What the shortcut and Start.cmd open. Platform names the cloud site or this computer's
// HomeHub (open-target.mts); only those two exact addresses ever reach the shell, and the
// site, unless pinned, only after it answers over HTTPS within three seconds.
internal static class OpenTarget
{
    private const int CheckMilliseconds = 3000;

    internal static Uri Choose(string reply)
    {
        Dictionary<string, object> fields;
        try { fields = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reply); }
        catch (ArgumentException) { throw Invalid(); }
        catch (InvalidOperationException) { throw Invalid(); }
        object url, local, site, check;
        if (fields == null || !fields.TryGetValue("url", out url) || !fields.TryGetValue("local", out local) ||
            !fields.TryGetValue("site", out site) || !fields.TryGetValue("check", out check) || !(check is bool)) throw Invalid();
        var home = Address(local, "http");
        if (home.Host != "127.0.0.1" || home.IsDefaultPort) throw Invalid();
        var cloud = site == null ? null : Address(site, "https");
        if (cloud != null && (cloud.HostNameType != UriHostNameType.Dns || !cloud.IsDefaultPort || cloud.Host.IndexOf('.') < 0))
            throw Invalid();
        if (Equals(url, home.AbsoluteUri)) return home;
        if (cloud == null || !Equals(url, cloud.AbsoluteUri)) throw Invalid();
        return (bool)check && !Answers(cloud) ? home : cloud;
    }

    // An origin and nothing else: the scheme asked for, no user name, path, query or fragment,
    // and written exactly as Windows reads it back.
    private static Uri Address(object value, string scheme)
    {
        var text = value as string;
        Uri uri;
        if (text == null || text.Length > 2048 || !Uri.TryCreate(text, UriKind.Absolute, out uri) || uri.Scheme != scheme ||
            uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            !String.Equals(uri.AbsoluteUri, text, StringComparison.Ordinal)) throw Invalid();
        return uri;
    }

    private static InvalidOperationException Invalid()
    {
        return new InvalidOperationException("Invalid HomeHub address.");
    }

    // Any answer in the 2xx range over a connection whose certificate chains to a root Windows
    // trusts and names the site. A redirect, an error page, a refused certificate, or no
    // answer within the time limit (name lookup included) means the site is not opened.
    private static bool Answers(Uri site)
    {
        // Built without a declared target framework, .NET keeps the TLS versions of 4.0 and refuses the
        // system default. These switches, set before the first connection, let Windows choose the
        // versions, as it does for the browser.
        AppContext.SetSwitch("Switch.System.Net.DontEnableSystemDefaultTlsVersions", false);
        AppContext.SetSwitch("Switch.System.Net.DontEnableSchUseStrongCrypto", false);
        ServicePointManager.SecurityProtocol = SecurityProtocolType.SystemDefault;
        var request = (HttpWebRequest)WebRequest.Create(site);
        request.Method = "HEAD";
        request.AllowAutoRedirect = false;
        request.Timeout = CheckMilliseconds;
        request.ReadWriteTimeout = CheckMilliseconds;
        request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
        request.UserAgent = "HomeHub";
        request.ServerCertificateValidationCallback = (sender, certificate, chain, errors) => errors == SslPolicyErrors.None;
        var answer = Task.Run(() =>
        {
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                    return (int)response.StatusCode >= 200 && (int)response.StatusCode < 300;
            }
            catch (WebException) { return false; }
        });
        try { if (answer.Wait(CheckMilliseconds)) return answer.Result; }
        catch (AggregateException) { return false; }
        request.Abort();
        return false;
    }
}

internal static class Launcher
{
    [STAThread]
    private static int Main(string[] args)
    {
        int ownerId;
        long ownerStart;
        if (args.Length == 3 && args[0] == "--trial" && int.TryParse(args[1], out ownerId) && long.TryParse(args[2], out ownerStart))
        {
            try
            {
                using (var owner = Process.GetProcessById(ownerId))
                    return owner.StartTime.ToUniversalTime().Ticks == ownerStart ? Supervise(owner) : 1;
            }
            catch (ArgumentException) { return 1; }
        }
        if (args.Length == 3 && args[0] == "--supervise")
        {
            Environment.SetEnvironmentVariable("HOMEHUB_INSTALL", args[1]);
            Environment.SetEnvironmentVariable("HOMEHUB_DATA", args[2]);
            return Supervise();
        }
        if (args.SequenceEqual(new[] { "--supervise" }))
            return Supervise();
        try
        {
            if (args.Length != 0 && !args.SequenceEqual(new[] { "--check" })) return 2;
            var platform = Runtime.Platform();
            var host = Path.Combine(platform, "HomeHub.exe");
            if (!File.Exists(host)) host = Path.Combine(Runtime.Install, "HomeHub.exe");
            try { Runtime.Call("ping"); }
            catch (InvalidOperationException) { using (Process.Start(Runtime.Hidden(host, platform, "--supervise"))) { } }
            var url = OpenTarget.Choose(Runtime.Call("open-target"));
            // --check names what the shortcut would open, without opening it.
            if (args.Length == 0) using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
            else Console.Out.Write(url.AbsoluteUri);
            return 0;
        }
        catch (Exception error)
        {
            if (args.Length == 0) Runtime.Report(error);
            else Console.Error.Write(error.Message);
            return 1;
        }
    }

    private static int Supervise(Process owner = null)
    {
        var restartCommitted = false;
        try
        {
            var candidate = owner == null ? null : AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            if (owner == null && File.Exists(Path.Combine(Runtime.Install, "platform.transaction")))
            {
                using (var maintenance = Runtime.GlobalMutex("platform-install"))
                {
                    if (!Runtime.WaitMutex(maintenance, 0)) return 0;
                    try { File.Delete(Path.Combine(Runtime.Install, "platform.transaction")); }
                    finally { maintenance.ReleaseMutex(); }
                }
            }
            using (var mutex = Runtime.GlobalMutex("host"))
            {
                if (!Runtime.WaitMutex(mutex, owner == null ? 4000 : 14000)) return 0;
                try
                {
                    var failures = 0;
                    while (failures < 5)
                    {
                        if (owner != null && String.Equals(Runtime.Platform(), candidate, StringComparison.OrdinalIgnoreCase)) owner = null;
                        if (owner != null && owner.HasExited) { restartCommitted = true; return 0; }
                        var platform = owner == null ? Runtime.Platform() : candidate;
                        var clock = Stopwatch.StartNew();
                        var native = Path.Combine(platform, "HomeHub-Job.exe");
                        Runtime.VerifyPlatformFiles(platform, "HomeHub-Job.exe");
                        var start = File.Exists(native) ? Runtime.Hidden(native, platform) :
                            Runtime.Hidden(Runtime.PowerShell, platform, "-NoProfile", "-NonInteractive",
                            "-ExecutionPolicy", "Bypass", "-File", Path.Combine(platform, "Watch.ps1"),
                            "-InstallRoot", Runtime.Install, "-DataRoot", Runtime.Data);
                        if (owner != null) start.EnvironmentVariables["HOMEHUB_PLATFORM_TRIAL"] = Path.GetFileName(candidate);
                        using (var watch = Process.Start(start))
                        {
                            while (owner != null && !watch.WaitForExit(250))
                            {
                                if (String.Equals(Runtime.Platform(), candidate, StringComparison.OrdinalIgnoreCase)) owner = null;
                                else if (owner.HasExited)
                                {
                                    // Terminating the native job owner releases its handle and stops the trial tree.
                                    try { watch.Kill(); } catch (InvalidOperationException) { }
                                    watch.WaitForExit();
                                    restartCommitted = true;
                                    return 0;
                                }
                            }
                            watch.WaitForExit();
                            if (watch.ExitCode == 0) return 0;
                            Runtime.WriteHostEvent("Supervisor host exit " + watch.ExitCode);
                            if (owner != null) return 1;
                        }
                        if (clock.Elapsed >= TimeSpan.FromMinutes(1)) failures = 0;
                        Thread.Sleep(1000 * (1 << ++failures));
                    }
                    return 1;
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
        catch (Exception error)
        {
            Runtime.WriteHostEvent(error.GetType().Name);
            return 1;
        }
        finally
        {
            if (restartCommitted)
            {
                try
                {
                    var platform = Runtime.Platform();
                    using (Process.Start(Runtime.Hidden(Path.Combine(platform, "HomeHub.exe"), platform, "--supervise"))) { }
                }
                catch (Exception error) { Runtime.WriteHostEvent("Interrupted update recovery: " + error.GetType().Name); }
            }
        }
    }

}

internal static class ComponentRegistry
{
    internal sealed class Component
    {
        internal string Id, Label;
        internal bool DefaultInstall;
    }

    internal static readonly Component[] Apps = Load();

    private static Component[] Load()
    {
        using (var reader = new StreamReader(System.Reflection.Assembly.GetExecutingAssembly().GetManifestResourceStream("HomeHub.Registry")))
        {
            var manifest = new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
            var apps = (Dictionary<string, object>)manifest["apps"];
            if (!apps.ContainsKey("hub") || apps.Keys.Any(id => !System.Text.RegularExpressions.Regex.IsMatch(id, @"\A[a-z][a-z0-9-]{0,31}\z")))
                throw new InvalidDataException("Invalid embedded component registry.");
            return apps.Select(app => {
                var spec = (Dictionary<string, object>)app.Value;
                object defaultInstall;
                // An uninstall keeps the state of each component, so a reinstall brings back what was in use.
                return new Component { Id = app.Key, Label = (string)spec["label"],
                    DefaultInstall = !spec.TryGetValue("installDefault", out defaultInstall) || (bool)defaultInstall ||
                        File.Exists(Path.Combine(Runtime.Data, "state", app.Key + ".json")) };
            }).ToArray();
        }
    }
}

internal static class Updater
{
    private static readonly string[] Components = new[] { "all" }.Concat(ComponentRegistry.Apps.Select(app => app.Id)).Concat(new[] { "platform" }).ToArray();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly string SourcePreference = Path.Combine(Runtime.Data, "updater-source.txt");

    private static bool Development(string source) { return Directory.Exists(source) && File.Exists(Path.Combine(source, "scripts", "Build.ps1")); }

    private static bool IsArchive(string source) { return source.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && File.Exists(source); }

    private static bool IsSource(string source)
    {
        return DistributionZip.IsLocal(source) && (IsArchive(source) ||
            (!DistributionTrust.IsConfigured(Runtime.Data) && File.Exists(Path.Combine(source, "scripts", "Update.ps1")) &&
            (Development(source) || Directory.Exists(Path.Combine(source, "artifacts")))));
    }

    private static string SavedSource(string fallback)
    {
        try
        {
            var saved = File.ReadAllText(SourcePreference).Trim();
            if (IsSource(saved)) return saved;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return IsSource(fallback) ? fallback : "";
    }

    private static string ReleaseLabel(string path)
    {
        var release = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(path, "release.json")));
        return release["version"] + "  " + release["buildId"];
    }

    private static string InstalledLabel(string id)
    {
        if (id == "platform") return ReleaseLabel(Runtime.Platform());
        var record = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(Path.Combine(Runtime.Data, "state", id + ".json")));
        var active = (Dictionary<string, object>)record["active"];
        var build = active["buildId"] as string;
        if (build == null || !Regex.IsMatch(build, @"\A[a-f0-9]{32}\z")) return "דורש תיקון";
        return ReleaseLabel(Path.Combine(Runtime.Install, "releases", id, build));
    }

    private static string AvailableLabel(string source, string id)
    {
        if (!IsSource(source) || IsArchive(source)) return "—";
        var artifacts = Path.Combine(source, "artifacts");
        var package = File.ReadAllText(Path.Combine(artifacts, id + ".latest")).Trim();
        if (!Regex.IsMatch(package, @"\A" + id + @"-[a-f0-9]{32}\z")) return "חבילה לא תקינה";
        return ReleaseLabel(Path.Combine(artifacts, package));
    }

    private static string DisplayLabel(Func<string> lookup, string fallback)
    {
        try { return lookup(); }
        catch (IOException) { return fallback; }
        catch (UnauthorizedAccessException) { return "אין גישה"; }
        catch (ArgumentException) { return "דורש בדיקה"; }
        catch (InvalidOperationException) { return "דורש בדיקה"; }
        catch (KeyNotFoundException) { return "דורש בדיקה"; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        var directory = AppDomain.CurrentDomain.BaseDirectory;
        if (args.Length > 0)
        {
            try
            {
                if (args.Length == 3 && args[0] == "--packages-zip" && Components.Contains(args[2]))
                    DistributionZip.Use(args[1], source => Runtime.Run(Runtime.Script(source, "Update", args[2], "-PackagesOnly")));
                else if (args.Length == 2 && args[0] == "--setup" &&
                    args[1].Split(',').All(item => Components.Contains(item) && item != "all" && item != "platform"))
                    Runtime.Run(Runtime.Script(directory, "Install", args[1], "-PackagesOnly", "-RefreshPlatform"));
                else if (args.SequenceEqual(new[] { "--uninstall" }))
                    Runtime.Run(Runtime.Script(directory, "Uninstall"));
                else return 2;
                return 0;
            }
            catch (Exception error)
            {
                try { File.WriteAllText(Path.Combine(Runtime.Data, "setup-error.log"), error.Message); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                return 1;
            }
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new Form { Text = "מרכז העדכונים של HomeHub", Width = 940, Height = 650,
            StartPosition = FormStartPosition.CenterScreen, RightToLeft = RightToLeft.Yes })
        {
            var controls = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 48, Padding = new Padding(10) };
            var select = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 180 };
            var browse = new Button { Text = "בחירת תיקיית מקור או חבילה", AutoSize = true };
            var zip = new Button { Text = "בחירת קובץ ZIP", AutoSize = true };
            var update = new Button { Text = "הפעלת עדכון", AutoSize = true };
            controls.Controls.AddRange(new Control[] { select, browse, zip, update });
            var location = new TextBox { Dock = DockStyle.Top, ReadOnly = true, RightToLeft = RightToLeft.No, Text = SavedSource(directory) };
            var versions = new DataGridView { Dock = DockStyle.Top, Height = 208, ReadOnly = true, AllowUserToAddRows = false,
                AllowUserToDeleteRows = false, AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill, RowHeadersVisible = false };
            versions.Columns.Add("component", "רכיב");
            versions.Columns.Add("installed", "גרסה מותקנת ומזהה בנייה");
            versions.Columns.Add("available", "חבילה זמינה ומזהה בנייה");
            versions.Columns[0].FillWeight = 32;
            var status = new Label { Dock = DockStyle.Bottom, Height = 29, Padding = new Padding(6) };
            var output = new TextBox { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true,
                WordWrap = false, ScrollBars = ScrollBars.Both, RightToLeft = RightToLeft.No };
            form.Controls.AddRange(new Control[] { output, status, versions, location, controls });
            Action refresh = () => {
                versions.Rows.Clear();
                foreach (var id in Components.Skip(1)) versions.Rows.Add(id, DisplayLabel(() => InstalledLabel(id), "לא מותקן"),
                    DisplayLabel(() => AvailableLabel(location.Text, id), "—"));
                var current = select.SelectedItem as string;
                select.Items.Clear();
                select.Items.AddRange(Components);
                if (Development(location.Text)) select.Items.Add("changed");
                select.SelectedIndex = current != null && select.Items.Contains(current) ? select.Items.IndexOf(current) : 0;
                update.Enabled = IsSource(location.Text);
            };
            refresh();
            if (!update.Enabled) status.Text = "בחרו תיקיית פיתוח, תיקיית הפצה מקומית או קובץ ZIP.";
            Action<string> setSource = path => {
                if (!IsSource(path)) { status.Text = "לא נמצאה חבילת HomeHub מקומית במיקום שנבחר."; return; }
                location.Text = path;
                try { File.WriteAllText(SourcePreference, location.Text, Encoding.UTF8); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                refresh();
                status.Text = Development(location.Text) ? "מצב פיתוח" : "חבילות הפצה מקומיות";
            };
            browse.Click += (sender, e) => {
                using (var dialog = new FolderBrowserDialog { SelectedPath = Directory.Exists(location.Text) ? location.Text : "" })
                    if (dialog.ShowDialog() == DialogResult.OK) setSource(dialog.SelectedPath);
            };
            zip.Click += (sender, e) => {
                using (var dialog = new OpenFileDialog { Filter = "HomeHub (*.zip)|*.zip" })
                    if (dialog.ShowDialog() == DialogResult.OK) setSource(dialog.FileName);
            };
            var applying = false;
            form.FormClosing += (sender, e) => { if (applying) e.Cancel = true; };
            update.Click += async (sender, e) => {
                var source = location.Text;
                if (!Development(source) && MessageBox.Show("יש להשתמש רק בחבילת הפצה שהתקבלה ממקור שאתם סומכים עליו. להתחיל בעדכון?",
                    "HomeHub", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
                applying = true;
                update.Enabled = browse.Enabled = zip.Enabled = select.Enabled = false;
                output.Clear();
                status.Text = "העדכון מתבצע…";
                var component = (string)select.SelectedItem;
                var progress = new Progress<string>(line => {
                    if (output.TextLength > 24000) output.Text = output.Text.Substring(output.TextLength - 18000);
                    output.AppendText(line + Environment.NewLine);
                });
                try
                {
                    await Task.Run(() => {
                        if (!IsSource(source)) throw new InvalidOperationException("Select a signed ZIP when a HomeHub publisher is configured.");
                        if (IsArchive(source)) DistributionZip.Use(source, folder =>
                            Runtime.Run(Runtime.Script(folder, "Update", component, "-PackagesOnly"), progress));
                        else Runtime.Run(Development(source) ? Runtime.Script(source, "Update", component) :
                            Runtime.Script(source, "Update", component, "-PackagesOnly"), progress);
                    });
                    status.Text = "העדכון הושלם.";
                }
                catch (Exception error) { output.AppendText(error.Message); status.Text = "העדכון נעצר. פרטי הרכיבים מופיעים ביומן."; }
                finally { applying = false; browse.Enabled = zip.Enabled = select.Enabled = true; refresh(); }
            };
            Application.Run(form);
        }
        return 0;
    }
}
