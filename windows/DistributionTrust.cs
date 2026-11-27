using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;

internal static class DistributionTrust
{
    internal static bool IsConfigured(string data)
    {
        try { File.GetAttributes(Path.Combine(data, "release-publisher.sha256")); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    internal static void Verify(string archive, string digest, string data)
    {
        var policy = Path.Combine(data, "release-publisher.sha256");
        var signature = archive + ".p7s";
        var trusted = ReadOptional(policy, 256);
        var encoded = ReadOptional(signature, 65536);
        if (trusted == null && encoded == null) return;
        if (trusted == null) throw new InvalidOperationException("Configure the trusted HomeHub publisher before using a signed ZIP.");
        if (encoded == null) throw new InvalidOperationException("The trusted publisher signature is missing from the ZIP package.");
        var pin = Encoding.ASCII.GetString(trusted).Trim();
        if (!Regex.IsMatch(pin, @"\A[a-fA-F0-9]{64}\z")) throw new InvalidOperationException("The trusted HomeHub publisher pin is invalid.");
        try
        {
            var content = new ContentInfo(Encoding.ASCII.GetBytes(digest.ToLowerInvariant() + "\n"));
            var cms = new SignedCms(content, true);
            cms.Decode(encoded);
            if (cms.SignerInfos.Count != 1) throw new CryptographicException();
            var signer = cms.SignerInfos[0];
            var certificate = signer.Certificate;
            if (signer.DigestAlgorithm.Value != "2.16.840.1.101.3.4.2.1" ||
                certificate == null || certificate.NotBefore.ToUniversalTime() > DateTime.UtcNow || certificate.NotAfter.ToUniversalTime() < DateTime.UtcNow ||
                !certificate.Extensions.OfType<X509EnhancedKeyUsageExtension>().Any(extension =>
                    extension.EnhancedKeyUsages.Cast<Oid>().Any(oid => oid.Value == "1.3.6.1.5.5.7.3.3"))) throw new CryptographicException();
            using (var sha = SHA256.Create())
            {
                var fingerprint = BitConverter.ToString(sha.ComputeHash(certificate.RawData)).Replace("-", "");
                if (!String.Equals(pin, fingerprint, StringComparison.OrdinalIgnoreCase)) throw new CryptographicException();
            }
            cms.CheckSignature(true);
        }
        catch (CryptographicException) { throw new InvalidOperationException("The ZIP signature does not match the configured HomeHub publisher."); }
    }

    private static byte[] ReadOptional(string path, int limit)
    {
        try
        {
            using (var stream = File.OpenRead(path))
            {
                if (stream.Length <= 0 || stream.Length > limit) throw new InvalidOperationException("Invalid HomeHub publisher signature file.");
                using (var reader = new BinaryReader(stream)) return reader.ReadBytes((int)stream.Length);
            }
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }
}
