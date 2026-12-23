using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class JobHost
{
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "--ports") { PortOwners.Write(); return 0; }
            if (args.Length == 1 && args[0] == "--ports-serve") return PortOwners.Serve();
            if (args.Length == 1 && args[0] == "--backup-lock") return HoldBackupLock();
            if (args.Length == 1 && args[0] == "--platform-lock") return HoldPlatformLock();
            if (args.Length == 3 && (args[0] == "--replace-directory" || args[0] == "--recover-directory"))
            {
                var destination = Path.GetFullPath(args[1]);
                var parent = Path.GetDirectoryName(destination);
                var releaseRoot = Path.Combine(Runtime.Install, "releases");
                var switcherRoot = Path.Combine(Runtime.Install, "tools", "switcher", "current");
                if (!String.Equals(destination, switcherRoot, StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(Path.GetDirectoryName(parent), releaseRoot, StringComparison.OrdinalIgnoreCase)) return 2;
                if (args[0] == "--replace-directory") DirectoryReplacement.Replace(destination, Path.GetFullPath(args[2]));
                else DirectoryReplacement.Recover(destination, args[2] == "verified");
                return 0;
            }
            if (args.Length == 3 && args[0] == "--verify-release")
            {
                DistributionTrust.VerifyRelease(args[1], args[2], Runtime.Data, null);
                return 0;
            }
            if (args.Length != 0) return 2;
            using (var mutex = Runtime.GlobalMutex("job"))
            {
                if (!Runtime.WaitMutex(mutex, 10000)) return 0;
                try
                {
                    WindowsProcess.Contain();
                    string sid;
                    using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
                    var directory = AppDomain.CurrentDomain.BaseDirectory;
                    Runtime.VerifyPlatformFiles(directory);
                    var node = Runtime.Hidden(Path.Combine(directory, "node.exe"), directory,
                        "--no-warnings", Path.Combine(directory, "supervisor.mts"));
                    node.EnvironmentVariables.Remove("HOMEHUB_REGISTRY");
                    node.EnvironmentVariables["HOMEHUB_WINDOWS_SID"] = sid;
                    using (var child = Process.Start(node))
                    {
                        child.WaitForExit();
                        return child.ExitCode;
                    }
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
        catch (Win32Exception error) { Runtime.WriteHostEvent("Job host Windows error " + error.NativeErrorCode); return 1; }
        catch (Exception error) { Runtime.WriteHostEvent("Job host " + error.GetType().Name); return 1; }
    }

    private static int HoldBackupLock()
    {
        using (var mutex = Runtime.GlobalMutex("backups", Runtime.Data))
        {
            if (!Runtime.WaitMutex(mutex, 10000)) return 3;
            try
            {
                var folder = Directory.CreateDirectory(Path.Combine(Runtime.Data, "backups"));
                if ((folder.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("Backup storage must be a regular directory.");
                var access = new DirectorySecurity();
                access.SetAccessRuleProtection(true, false);
                using (var identity = WindowsIdentity.GetCurrent())
                    foreach (var sid in new[] { identity.User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null) })
                        access.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
                folder.SetAccessControl(access);
                WaitForRelease();
                return 0;
            }
            finally { mutex.ReleaseMutex(); }
        }
    }

    // The same lock that installation, update and repair hold for their whole run.
    private static int HoldPlatformLock()
    {
        using (var mutex = Runtime.GlobalMutex("platform-install"))
        {
            if (!Runtime.WaitMutex(mutex, 0)) return 3;
            try { WaitForRelease(); return 0; }
            finally { mutex.ReleaseMutex(); }
        }
    }

    private static void WaitForRelease()
    {
        Console.WriteLine("ready");
        using (var input = Console.OpenStandardInput()) input.ReadByte();
    }
}
