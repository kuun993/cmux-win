# Unpack just the Windows Terminal native x64 control. The package digest is
# checked by build.ts and the same DLL digest is enforced by the Rust loader.
param([Parameter(Mandatory)][string]$Package, [Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($Package)
try {
    $entries = @($archive.Entries | Where-Object {
        $_.FullName.Replace('\','/') -ceq 'runtimes/win-x64/native/Microsoft.Terminal.Control.dll'
    })
    if ($entries.Count -ne 1) { throw 'Missing Windows Terminal x64 control' }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $Destination, $false)
} finally {
    $archive.Dispose()
}
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Destination).Hash -ne '37c26108dad75c1f73784184cb34e8b14de8aff8f1053319e40aa47453476e5f') {
    throw 'Windows Terminal DLL digest differs from the pinned control'
}
$signature = Get-AuthenticodeSignature -LiteralPath $Destination
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )CN=Microsoft Corporation(,|$)') {
    throw 'Expected the Microsoft-signed Windows Terminal control'
}
