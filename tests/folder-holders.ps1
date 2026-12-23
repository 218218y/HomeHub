# Names the programs that hold a file open under a folder, through the Windows Restart Manager.
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class FolderHolders
{
    [StructLayout(LayoutKind.Sequential)]
    private struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Started; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessInfo
    {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
        public int Type;
        public uint Status, Session;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint session, uint files, string[] names, uint processes, IntPtr process, uint services, string[] service);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] found, ref uint reasons);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint session);
    public static string[] Find(string[] files)
    {
        uint session;
        var result = RmStartSession(out session, 0, new StringBuilder(33));
        if (result != 0) throw new System.ComponentModel.Win32Exception(result);
        try
        {
            result = RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, null);
            if (result != 0) throw new System.ComponentModel.Win32Exception(result);
            uint needed, count = 64, reasons = 0;
            var found = new ProcessInfo[count];
            result = RmGetList(session, out needed, ref count, found, ref reasons);
            if (result != 0) throw new System.ComponentModel.Win32Exception(result);
            var names = new List<string>();
            for (var index = 0; index < count; index++) names.Add(found[index].Name + " (" + found[index].Process.Id + ")");
            return names.ToArray();
        }
        finally { RmEndSession(session); }
    }
}
'@
$files = [string[]]@(Get-ChildItem -LiteralPath $Folder -Recurse -File -Force | ForEach-Object FullName)
if ($files.Length) { [FolderHolders]::Find($files) }
