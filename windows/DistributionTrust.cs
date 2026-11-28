using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;

public static class DistributionTrust
{
    public static bool IsConfigured(string data)
    {
        return Present(Path.Combine(data, "release-publisher.sha256")) || Present(Path.Combine(data, "release-production"));
    }

    private static bool Present(string path)
    {
        try { File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    public static void Verify(string archive, string digest, string data)
    {
        VerifyDigest(archive + ".p7s", digest.ToLowerInvariant() + "\n", data, null);
    }

    public static void VerifyRelease(string manifest, string digest, string data, string buildPublisher)
    {
        VerifyDigest(manifest + ".p7s", "homehub-release-v1\n" + digest.ToLowerInvariant() + "\n", data, buildPublisher);
    }

    private static void VerifyDigest(string signature, string payload, string data, string buildPublisher)
    {
        var trusted = ReadOptional(Path.Combine(data, "release-publisher.sha256"), 1024);
        var encoded = ReadOptional(signature, 65536);
        var policy = !String.IsNullOrEmpty(buildPublisher) ? buildPublisher : trusted == null ? null : Encoding.ASCII.GetString(trusted);
        if (policy == null && encoded == null && !IsConfigured(data)) return;
        if (policy == null) throw new InvalidOperationException("Configure the trusted HomeHub publisher before using a signed package.");
        if (encoded == null) throw new InvalidOperationException("The trusted publisher signature is missing from the package.");
        var pins = policy.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)
            .Select(line => line.Trim()).Where(line => line.Length > 0).ToArray();
        if (pins.Length == 0 || pins.Length > 8 || pins.Distinct(StringComparer.OrdinalIgnoreCase).Count() != pins.Length ||
            pins.Any(pin => !Regex.IsMatch(pin, @"\A[a-fA-F0-9]{64}\z")))
            throw new InvalidOperationException("The trusted HomeHub publisher pin is invalid.");
        try
        {
            var content = new ContentInfo(Encoding.ASCII.GetBytes(payload));
            var cms = new SignedCms(content, true);
            cms.Decode(encoded);
            if (!cms.Detached || !cms.ContentInfo.Content.SequenceEqual(content.Content) || cms.SignerInfos.Count != 1) throw new CryptographicException();
            var signer = cms.SignerInfos[0];
            var certificate = signer.Certificate;
            if (signer.DigestAlgorithm.Value != "2.16.840.1.101.3.4.2.1" ||
                certificate == null || certificate.NotBefore.ToUniversalTime() > DateTime.UtcNow || certificate.NotAfter.ToUniversalTime() < DateTime.UtcNow ||
                !certificate.Extensions.OfType<X509EnhancedKeyUsageExtension>().Any(extension =>
                    extension.EnhancedKeyUsages.Cast<Oid>().Any(oid => oid.Value == "1.3.6.1.5.5.7.3.3"))) throw new CryptographicException();
            using (var sha = SHA256.Create())
            {
                var fingerprint = BitConverter.ToString(sha.ComputeHash(certificate.RawData)).Replace("-", "");
                if (!pins.Contains(fingerprint, StringComparer.OrdinalIgnoreCase)) throw new CryptographicException();
            }
            cms.CheckSignature(true);
        }
        catch (CryptographicException) { throw new InvalidOperationException("The signature does not match the configured HomeHub publisher."); }
    }

    private static byte[] ReadOptional(string path, int limit)
    {
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("Publisher policy and signatures must be regular files.");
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
