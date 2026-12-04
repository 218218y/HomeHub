param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$folder = [IO.DirectoryInfo]::new([IO.Path]::GetFullPath($Directory))
if (!$folder.Exists -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'DEV profile staging requires a local regular directory.'
}
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    foreach ($sid in @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544')) {
        $principal = [Security.Principal.SecurityIdentifier]::new($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    $folder.SetAccessControl($acl)
} finally { $identity.Dispose() }
