using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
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

    private static int Main()
    {
        try
        {
            string key;
            using (var hash = SHA256.Create())
                key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Runtime.Install.ToLowerInvariant()))).Replace("-", "");
            using (var mutex = new Mutex(false, @"Global\HomeHub-job-" + key))
            {
                try { if (!mutex.WaitOne(TimeSpan.FromSeconds(10))) return 0; }
                catch (AbandonedMutexException) { }
                try
                {
                    Contain();
                    string sid;
                    using (var identity = WindowsIdentity.GetCurrent()) sid = identity.User.Value;
                    var directory = AppDomain.CurrentDomain.BaseDirectory;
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
}
