param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$env:HOMEHUB_INSTALL = $InstallRoot
$env:HOMEHUB_DATA = $DataRoot
$env:HOMEHUB_WINDOWS_SID = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$env:HOMEHUB_REGISTRY = $null
$env:NODE_OPTIONS = $null
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($InstallRoot.ToLowerInvariant()))).Replace('-', '')
} finally { $sha.Dispose() }
$mutex = [Threading.Mutex]::new($false, "Local\HomeHub-supervisor-$key")
$held = $false
try {
    try { $held = $mutex.WaitOne(5000) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { exit 0 }
    # All descendants inherit this job. Closing the host ends its owned process tree.
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class HomeHubJob {
    [DllImport("kernel32.dll", SetLastError = true)]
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
    private struct BasicLimits {
        public long PerProcessTime;
        public long PerJobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet;
        public UIntPtr MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    public static void Contain() {
        const int ExtendedLimitInformation = 9;
        const uint KillOnJobClose = 0x2000;
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        ExtendedLimits limits = new ExtendedLimits();
        limits.Basic.Flags = KillOnJobClose;
        int size = Marshal.SizeOf(limits);
        IntPtr pointer = Marshal.AllocHGlobal(size);
        bool assigned = false;
        try {
            Marshal.StructureToPtr(limits, pointer, false);
            if (!SetInformationJobObject(job, ExtendedLimitInformation, pointer, (uint)size) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            assigned = true;
        } finally {
            Marshal.FreeHGlobal(pointer);
            if (!assigned) CloseHandle(job);
        }
    }
}
'@
    [HomeHubJob]::Contain()
    $launch = New-Object Diagnostics.ProcessStartInfo
    $launch.FileName = Join-Path $PSScriptRoot 'node.exe'
    $launch.Arguments = '--no-warnings "' + (Join-Path $PSScriptRoot 'supervisor.mjs') + '"'
    $launch.UseShellExecute = $false
    $launch.CreateNoWindow = $true
    $child = [Diagnostics.Process]::Start($launch)
    try {
        $child.WaitForExit()
        exit $child.ExitCode
    } finally { $child.Dispose() }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
