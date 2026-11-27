using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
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
        return Path.Combine(Install, "runtime", id);
    }

    internal static string Quote(string argument)
    {
        // Match Windows argv escaping, including an argument ending in a backslash.
        return "\"" + Regex.Replace(argument, @"(\\*)(""|$)", match =>
            new string('\\', match.Groups[1].Length * 2 + match.Groups[2].Length) + match.Groups[2].Value) + "\"";
    }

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

    internal static string Run(ProcessStartInfo info)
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

internal static class Launcher
{
    [STAThread]
    private static int Main(string[] args)
    {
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
            var url = new Uri(Runtime.Call("wait-hub"));
            if (url.Scheme != "http" || url.Host != "127.0.0.1" || url.AbsolutePath != "/")
                throw new InvalidOperationException("Invalid HomeHub address.");
            if (args.Length == 0) using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
            return 0;
        }
        catch (Exception error) { if (args.Length == 0) Runtime.Report(error); return 1; }
    }

    private static int Supervise()
    {
        try
        {
            string key;
            using (var hash = SHA256.Create())
                key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Runtime.Install.ToLowerInvariant()))).Replace("-", "");
            using (var mutex = new Mutex(false, @"Local\HomeHub-host-" + key))
            {
                try { if (!mutex.WaitOne(TimeSpan.FromSeconds(4))) return 0; }
                catch (AbandonedMutexException) { }
                try
                {
                    var failures = 0;
                    while (failures < 5)
                    {
                        var platform = Runtime.Platform();
                        var clock = Stopwatch.StartNew();
                        var native = Path.Combine(platform, "HomeHub-Job.exe");
                        var start = File.Exists(native) ? Runtime.Hidden(native, platform) :
                            Runtime.Hidden(Runtime.PowerShell, platform, "-NoProfile", "-NonInteractive",
                            "-ExecutionPolicy", "Bypass", "-File", Path.Combine(platform, "Watch.ps1"),
                            "-InstallRoot", Runtime.Install, "-DataRoot", Runtime.Data);
                        using (var watch = Process.Start(start))
                        {
                            watch.WaitForExit();
                            if (watch.ExitCode == 0) return 0;
                            Runtime.WriteHostEvent("Supervisor host exit " + watch.ExitCode);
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
    }

}

internal static class Updater
{
    private static readonly string[] Components = { "all", "hub", "camera", "dreame", "climate", "lighting", "switcher", "platform" };

    [STAThread]
    private static int Main(string[] args)
    {
        var directory = AppDomain.CurrentDomain.BaseDirectory;
        if (args.Length > 0)
        {
            try
            {
                if (args.Length == 2 && args[0] == "--setup" &&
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
        using (var form = new Form { Text = "עדכון HomeHub", Width = 730, Height = 440,
            StartPosition = FormStartPosition.CenterScreen, RightToLeft = RightToLeft.Yes })
        {
            var controls = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 48, Padding = new Padding(10) };
            var select = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 100 };
            select.Items.AddRange(Components);
            select.SelectedIndex = 0;
            var browse = new Button { Text = "בחירת תיקיית מקור או חבילה", AutoSize = true };
            var update = new Button { Text = "הפעלת עדכון", AutoSize = true };
            controls.Controls.AddRange(new Control[] { select, browse, update });
            var location = new TextBox { Dock = DockStyle.Top, ReadOnly = true, RightToLeft = RightToLeft.No, Text = directory };
            var output = new TextBox { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true,
                WordWrap = false, ScrollBars = ScrollBars.Both, RightToLeft = RightToLeft.No };
            form.Controls.AddRange(new Control[] { output, location, controls });
            browse.Click += (sender, e) => {
                using (var dialog = new FolderBrowserDialog { SelectedPath = location.Text })
                    if (dialog.ShowDialog() == DialogResult.OK) location.Text = dialog.SelectedPath;
            };
            form.FormClosing += (sender, e) => { if (!update.Enabled) e.Cancel = true; };
            update.Click += async (sender, e) => {
                update.Enabled = browse.Enabled = select.Enabled = false;
                output.Text = "העדכון מתבצע…";
                var source = location.Text;
                var component = (string)select.SelectedItem;
                try
                {
                    var parameters = new List<string> { component };
                    if (!File.Exists(Path.Combine(source, "scripts", "Build.ps1"))) parameters.Add("-PackagesOnly");
                    output.Text = await Task.Run(() => Runtime.Run(Runtime.Script(source, "Update", parameters.ToArray())));
                    if (output.Text.Length == 0) output.Text = "העדכון הושלם.";
                }
                catch (Exception error) { output.Text = error.Message; }
                finally { update.Enabled = browse.Enabled = select.Enabled = true; }
            };
            Application.Run(form);
        }
        return 0;
    }
}
