# Alto one-line installer for Windows:
#   irm https://raw.githubusercontent.com/tareknahas85-star/alto-ai/master/scripts/install.ps1 | iex
# Runs inside a script block so `iex` leaves the caller's session settings untouched.
& {
    $ErrorActionPreference = 'Stop'
    # The Windows PowerShell 5.1 progress bar makes large downloads many times slower.
    $ProgressPreference = 'SilentlyContinue'

    if (Get-Process -Name 'alto' -ErrorAction SilentlyContinue) {
        throw 'Alto is running. Close it, then run this command again.'
    }

    $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/tareknahas85-star/alto-ai/releases/latest' -Headers @{ 'User-Agent' = 'alto-installer' }
    $asset = $release.assets | Where-Object { $_.name -like 'Alto-*-setup.exe' } | Select-Object -First 1
    if (-not $asset) { throw "Release $($release.tag_name) has no Windows installer." }
    if ($asset.digest -notlike 'sha256:*') { throw "No SHA-256 is published for $($asset.name); not installing." }

    $installer = Join-Path ([IO.Path]::GetTempPath()) $asset.name
    Write-Host "Downloading Alto $($release.tag_name)..."
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $installer -UseBasicParsing

    $actual = (Get-FileHash -Path $installer -Algorithm SHA256).Hash
    if ($actual -ne $asset.digest.Substring(7)) {
        Remove-Item -Path $installer
        throw 'The download does not match the published SHA-256; it was deleted.'
    }

    Write-Host 'Installing...'
    $setup = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
    Remove-Item -Path $installer
    if ($setup.ExitCode -ne 0) { throw "The installer failed with exit code $($setup.ExitCode)." }
    Write-Host 'Alto is installed. Open it from the Start menu or the desktop.'
}
