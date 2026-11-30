using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Setup
{
    private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\HomeHub";
    private static readonly ComponentRegistry.Component[] Options = ComponentRegistry.Apps.Where(app => app.Id != "hub").ToArray();
    private static readonly string[] Apps = Options.Select(app => app.Id).ToArray();
    private static readonly string AppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static readonly string Maintenance = Path.Combine(AppData, "Programs", "HomeHubInstaller");
    private static readonly string Registration = Path.Combine(Maintenance, "HomeHub-Setup.exe");
    private static bool StandardInstall {
        get { return String.Equals(Runtime.Install, Path.Combine(AppData, "Programs", "HomeHub"), StringComparison.OrdinalIgnoreCase); }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0)
        {
            var uninstall = args.Contains("--uninstall");
            var repair = args.Contains("--repair");
            var quiet = args.Contains("--quiet");
            var selection = args.SingleOrDefault(arg => arg.StartsWith("--components=", StringComparison.Ordinal));
            var selected = selection == null ? Options.Where(app => app.DefaultInstall).Select(app => app.Id).ToArray() : selection.Substring("--components=".Length)
                .Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            if ((uninstall && repair) || selected.Any(app => !Apps.Contains(app)) || args.Any(arg => arg != "--uninstall" && arg != "--repair" &&
                arg != "--quiet" && arg != "--switcher-lan" && arg != "--autostart" && arg != selection)) return 2;
            if (!quiet && uninstall && MessageBox.Show("להסיר את HomeHub ולשמור את נתוני הבית?",
                "HomeHub", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return 0;
            try { Apply(selected, uninstall, repair, args.Contains("--switcher-lan"), args.Contains("--autostart")); return 0; }
            catch (Exception error) { LogSetupError(error); if (!quiet) Runtime.Report(error); return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new Form { Text = "התקנת HomeHub", Width = 450, Height = 380,
            StartPosition = FormStartPosition.CenterScreen, RightToLeft = RightToLeft.Yes,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false })
        {
            var controls = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown,
                Padding = new Padding(14), WrapContents = false };
            controls.Controls.Add(new Label { Text = "מרכז הבית והתשתית כלולים בכל התקנה.", AutoSize = true });
            var options = new CheckedListBox { Width = 370, Height = 105, CheckOnClick = true };
            foreach (var app in Options) options.Items.Add(app.Label, app.DefaultInstall);
            var network = new CheckBox { Text = "אישור גילוי Switcher ברשת הפרטית", Checked = true, AutoSize = true };
            var startup = new CheckBox { Text = "הפעלה בכניסה ל־Windows", AutoSize = true };
            var repair = new CheckBox { Text = "תיקון גרסה מותקנת מתוך החבילה הזו", AutoSize = true };
            var install = new Button { Text = "התקנה או עדכון", AutoSize = true };
            var status = new Label { AutoSize = true };
            controls.Controls.AddRange(new Control[] { options, network, startup, repair, install, status });
            form.Controls.Add(controls);
            form.FormClosing += (sender, e) => { if (!install.Enabled) e.Cancel = true; };
            install.Click += async (sender, e) => {
                install.Enabled = options.Enabled = network.Enabled = startup.Enabled = repair.Enabled = false;
                status.Text = "ההתקנה מתבצעת…";
                var selected = options.CheckedIndices.Cast<int>().Select(index => Apps[index]).ToArray();
                var allowNetwork = network.Checked;
                var enableStartup = startup.Checked;
                var repairInstalled = repair.Checked;
                try
                {
                    await Task.Run(() => Apply(selected, false, repairInstalled, allowNetwork, enableStartup));
                    status.Text = repairInstalled ? "התיקון הושלם." : "ההתקנה הושלמה. אפשר לפתוח את HomeHub משולחן העבודה.";
                }
                catch (Exception error) { LogSetupError(error); status.Text = "ההתקנה נכשלה."; Runtime.Report(error); }
                finally { install.Enabled = options.Enabled = network.Enabled = startup.Enabled = repair.Enabled = true; }
            };
            Application.Run(form);
        }
        return 0;
    }

    private static void Apply(IEnumerable<string> selected, bool uninstall, bool repair, bool network, bool autostart)
    {
        var stage = Path.Combine(Path.GetTempPath(), "HomeHub-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        try
        {
            using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("HomeHub.Payload"))
            using (var archive = new ZipArchive(payload, ZipArchiveMode.Read)) archive.ExtractToDirectory(stage);
            var bundle = Path.Combine(stage, "HomeHub");
            if (uninstall)
            {
                Runtime.Run(Runtime.Script(bundle, "Uninstall"));
                if (StandardInstall) {
                    Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
                    RemoveRegistration();
                }
                return;
            }
            var components = String.Join(",", new[] { "hub" }.Concat(selected));
            if (repair)
            {
                Runtime.Run(Runtime.Script(bundle, "Repair", components));
                return;
            }
            var options = new List<string> { components, "-PackagesOnly", "-RefreshPlatform" };
            if (network) options.Add("-ConfigureSwitcherNetwork");
            if (autostart) options.Add("-AutoStart");
            Runtime.Run(Runtime.Script(bundle, "Install", options.ToArray()));
            if (StandardInstall) Register();
        }
        finally
        {
            try { Directory.Delete(stage, true); }
            catch (IOException error) { LogSetupError(error); }
            catch (UnauthorizedAccessException error) { LogSetupError(error); }
        }
    }

    private static void LogSetupError(Exception error)
    {
        try { File.WriteAllText(Path.Combine(Runtime.Data, "setup-error.log"), error.Message); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static void Register()
    {
        Directory.CreateDirectory(Maintenance);
        var own = Assembly.GetExecutingAssembly().Location;
        if (!String.Equals(own, Registration, StringComparison.OrdinalIgnoreCase))
        {
            var stagedCopy = Path.Combine(Maintenance, Guid.NewGuid().ToString("N") + ".exe");
            try
            {
                File.Copy(own, stagedCopy);
                if (File.Exists(Registration)) File.Replace(stagedCopy, Registration, null);
                else File.Move(stagedCopy, Registration);
            }
            finally { File.Delete(stagedCopy); }
        }
        using (var key = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            key.SetValue("DisplayName", "HomeHub");
            key.SetValue("DisplayIcon", Path.Combine(Runtime.Install, "HomeHub.exe"));
            key.SetValue("InstallLocation", Runtime.Install);
            key.SetValue("UninstallString", Runtime.Quote(Registration) + " --uninstall");
            key.SetValue("QuietUninstallString", Runtime.Quote(Registration) + " --uninstall --quiet");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
        }
    }

    private static void RemoveRegistration()
    {
        if (String.Equals(Assembly.GetExecutingAssembly().Location, Registration, StringComparison.OrdinalIgnoreCase))
        {
            int pid;
            using (var current = System.Diagnostics.Process.GetCurrentProcess()) pid = current.Id;
            var start = Runtime.Hidden(Runtime.PowerShell, Path.GetTempPath(), "-NoProfile", "-NonInteractive", "-Command",
                "Wait-Process -Id " + pid + " -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $env:HOMEHUB_SETUP_FILE -Force");
            start.EnvironmentVariables["HOMEHUB_SETUP_FILE"] = Registration;
            using (System.Diagnostics.Process.Start(start)) { }
        }
        else File.Delete(Registration);
    }
}
