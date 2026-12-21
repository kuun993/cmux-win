# Run only on the ephemeral Windows release runner, before signing SHA256SUMS.
$ErrorActionPreference = 'Stop'
$files = @(Get-ChildItem -File dist/cmux-win-*-windows-x64.exe)
if ($files.Count -ne 1) { throw 'Expected one Windows installer.' }
if (!$env:CMUX_AUTHENTICODE_PFX -or !$env:CMUX_AUTHENTICODE_PASSWORD) {
    throw 'Configure Windows signing in the windows-release environment.'
}
$cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    [Convert]::FromBase64String($env:CMUX_AUTHENTICODE_PFX),
    $env:CMUX_AUTHENTICODE_PASSWORD,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::UserKeySet
)
try {
    if (!$cert.HasPrivateKey) { throw 'The publisher certificate needs a signing key.' }
    $null = Set-AuthenticodeSignature -FilePath $files[0].FullName -Certificate $cert -HashAlgorithm SHA256 -TimestampServer 'http://timestamp.digicert.com'
    $result = Get-AuthenticodeSignature -LiteralPath $files[0].FullName
    if ($result.Status -ne 'Valid' -or !$result.TimeStamperCertificate -or
        $result.SignerCertificate.Thumbprint -ne $cert.Thumbprint) {
        throw 'Windows publisher or timestamp verification failed.'
    }
} finally {
    $cert.Dispose()
}
