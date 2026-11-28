using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class JobHost
{
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr info, uint length);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        internal long PerProcessTime, PerJobTime;
        internal uint Flags;
        internal UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        internal ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        internal BasicLimits Basic;
        internal IoCounters Io;
        internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    private static void Contain()
    {
        const int extendedLimitInformation = 9;
        const uint killOnJobClose = 0x2000;
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        var limits = new ExtendedLimits();
        limits.Basic.Flags = killOnJobClose;
        var size = Marshal.SizeOf(limits);
        var buffer = Marshal.AllocHGlobal(size);
        var assigned = false;
        try
        {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!SetInformationJobObject(job, extendedLimitInformation, buffer, (uint)size) ||
                !AssignProcessToJobObject(job, GetCurrentProcess()))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            assigned = true;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            // Windows closes the handle when this host exits, which terminates remaining children.
            if (!assigned) CloseHandle(job);
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "--ports") { PortOwners.Write(); return 0; }
            if (args.Length == 1 && args[0] == "--backup-lock") return HoldBackupLock();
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
                    Contain();
                    string sid;
                    using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
                    var directory = AppDomain.CurrentDomain.BaseDirectory;
                    Runtime.VerifyPlatformFiles(directory);
                    var node = Runtime.Hidden(Path.Combine(directory, "node.exe"), directory,
                        "--no-warnings", Path.Combine(directory, "supervisor.mjs"));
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
                Console.WriteLine("ready");
                Console.OpenStandardInput().ReadByte();
                return 0;
            }
            finally { mutex.ReleaseMutex(); }
        }
    }
}
