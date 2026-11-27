using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

internal static class DistributionZip
{
    internal static bool IsLocal(string path)
    {
        if (String.IsNullOrWhiteSpace(path) || !Regex.IsMatch(path, @"\A[a-zA-Z]:[\\/]")) return false;
        var drive = new DriveInfo(Path.GetPathRoot(path));
        return drive.DriveType == DriveType.Fixed || drive.DriveType == DriveType.Removable;
    }

    internal static void Use(string archive, Action<string> action)
    {
        if (!IsLocal(archive) || !archive.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Choose a local HomeHub ZIP package.");
        var expected = Regex.Match(File.ReadAllText(archive + ".sha256"), @"\A([a-fA-F0-9]{64})(?:\s|\z)");
        if (!expected.Success) throw new InvalidOperationException("The ZIP checksum file is invalid.");
        var temp = Path.GetFullPath(Path.GetTempPath());
        var staging = Path.Combine(temp, "HomeHub-update-" + Guid.NewGuid().ToString("N"));
        try
        {
            using (var stream = File.OpenRead(archive))
            using (var sha = SHA256.Create())
            {
                if (stream.Length > 512L * 1024 * 1024) throw new InvalidOperationException("The ZIP package is too large.");
                var actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                if (!String.Equals(expected.Groups[1].Value, actual, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("The ZIP SHA-256 does not match its checksum file.");
                DistributionTrust.Verify(archive, actual, Runtime.Data);
                stream.Position = 0;
                Directory.CreateDirectory(staging);
                using (var zip = new ZipArchive(stream, ZipArchiveMode.Read, true)) Extract(zip, staging);
            }
            var root = Path.Combine(staging, "HomeHub");
            if (!File.Exists(Path.Combine(root, "scripts", "Update.ps1")) ||
                !File.Exists(Path.Combine(root, "artifacts", "platform.latest")))
                throw new InvalidOperationException("The ZIP does not contain a full HomeHub distribution.");
            action(root);
        }
        finally
        {
            if (Directory.Exists(staging) &&
                String.Equals(Path.GetDirectoryName(Path.GetFullPath(staging)), temp.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) &&
                (File.GetAttributes(staging) & FileAttributes.ReparsePoint) == 0)
                Directory.Delete(staging, true);
        }
    }

    private static void Extract(ZipArchive zip, string staging)
    {
        if (zip.Entries.Count > 20000) throw new InvalidOperationException("The ZIP contains too many files.");
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        foreach (var entry in zip.Entries)
        {
            if (!entry.FullName.StartsWith("HomeHub/", StringComparison.Ordinal) || entry.FullName.Length > 200 ||
                (entry.ExternalAttributes & (15 << 28)) == (10 << 28))
                throw new InvalidOperationException("The ZIP contains an unsupported entry.");
            var directory = entry.FullName.EndsWith("/", StringComparison.Ordinal);
            var names = entry.FullName.TrimEnd('/').Split('/');
            foreach (var name in names)
                if (name.Length == 0 || name.EndsWith(".", StringComparison.Ordinal) || name.EndsWith(" ", StringComparison.Ordinal) ||
                    name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                    throw new InvalidOperationException("The ZIP contains an invalid file name.");
            var target = Path.GetFullPath(Path.Combine(staging, Path.Combine(names)));
            if (!target.StartsWith(staging + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !seen.Add(target))
                throw new InvalidOperationException("The ZIP contains conflicting paths.");
            if (directory) { Directory.CreateDirectory(target); continue; }
            total = checked(total + entry.Length);
            if (total > 2L * 1024 * 1024 * 1024) throw new InvalidOperationException("The extracted package is too large.");
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            using (var source = entry.Open())
            using (var destination = new FileStream(target, FileMode.CreateNew))
            {
                var buffer = new byte[65536];
                long written = 0;
                int size;
                while ((size = source.Read(buffer, 0, buffer.Length)) != 0)
                {
                    written += size;
                    if (written > entry.Length) throw new InvalidOperationException("The ZIP entry length is invalid.");
                    destination.Write(buffer, 0, size);
                }
                if (written != entry.Length) throw new InvalidOperationException("The ZIP entry is incomplete.");
            }
        }
    }
}
