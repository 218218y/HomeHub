using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

public static class DirectoryReplacement
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string from, string to, int flags);

    public static string Pending(string destination) { return destination + ".replace-new"; }
    private static string Previous(string destination) { return destination + ".replace-old"; }

    public static bool Interrupted(string destination)
    {
        return IsDirectory(Pending(destination)) || IsDirectory(Previous(destination));
    }

    public static void Recover(string destination, bool acceptPending)
    {
        var next = Pending(destination);
        var old = Previous(destination);
        var hasNext = IsDirectory(next);
        var hasOld = IsDirectory(old);
        if (!hasNext && !hasOld) return;
        RequireParent(destination);
        if (!IsDirectory(destination))
        {
            if (hasNext && acceptPending) Move(next, destination);
            else if (hasOld) Move(old, destination);
            else throw new IOException("No verified directory available for replacement recovery.");
        }
        DeleteSafe(next);
        DeleteSafe(old);
    }

    public static void Replace(string destination, string prepared)
    {
        RequireParent(destination);
        var parent = Path.GetDirectoryName(destination);
        if (!String.Equals(Path.GetDirectoryName(prepared), parent, StringComparison.OrdinalIgnoreCase) ||
            !Regex.IsMatch(Path.GetFileName(prepared), @"\A\.(?:repair|stage)-[a-f0-9]{32}\z") || !IsDirectory(prepared))
            throw new IOException("Invalid prepared replacement directory.");
        if (Interrupted(destination)) throw new IOException("Complete the interrupted directory replacement first.");
        var next = Pending(destination);
        var old = Previous(destination);
        Move(prepared, next);
        try
        {
            if (IsDirectory(destination)) Move(destination, old);
            Move(next, destination);
        }
        catch
        {
            // Retain the prepared directory if even the immediate rollback fails.
            if (!IsDirectory(destination) && IsDirectory(old)) Move(old, destination);
            throw;
        }
        DeleteSafe(old);
    }

    private static void Move(string from, string to)
    {
        const int writeThrough = 8;
        if (!MoveFileEx(from, to, writeThrough)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void RequireParent(string destination)
    {
        if (!Path.IsPathRooted(destination) || Path.GetFullPath(destination) != destination ||
            !Regex.IsMatch(Path.GetFileName(destination), @"\A(?:[a-f0-9]{32}|current)\z") ||
            !IsDirectory(Path.GetDirectoryName(destination))) throw new IOException("Invalid replacement destination.");
    }

    private static bool IsDirectory(string path)
    {
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                throw new IOException("Directory replacement requires regular directories.");
            return true;
        }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private static bool ContainsLink(string path)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(path))
        {
            var attrs = File.GetAttributes(entry);
            if ((attrs & FileAttributes.ReparsePoint) != 0 ||
                ((attrs & FileAttributes.Directory) != 0 && ContainsLink(entry))) return true;
        }
        return false;
    }

    private static void DeleteSafe(string path)
    {
        try { if (IsDirectory(path) && !ContainsLink(path)) Directory.Delete(path, true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
