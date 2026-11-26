# Installs only the preview build, leaving stable TesaWorks and cgui untouched.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repo 'src-tauri\target\release\tesaworks.exe'
$dest = Join-Path $env:USERPROFILE 'Apps\TesaWorks-Preview'
$target = Join-Path $dest 'TesaWorks Preview.exe'
if (-not (Test-Path -LiteralPath $source)) { throw 'Build first: npm run build:preview' }
if ((Get-Item -LiteralPath $source).VersionInfo.ProductName -ne 'TesaWorks Preview') {
    throw 'This binary is not TesaWorks Preview. Build with npm run build:preview first.'
}
# Refuse to overwrite an active preview; never stop the stable app by name.
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $target }
if ($running) { throw 'Close TesaWorks Preview, then run this script again.' }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -LiteralPath $source -Destination $target -Force
Get-ChildItem -LiteralPath (Split-Path -Parent $source) -Filter '*.dll' | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
}
. (Join-Path $PSScriptRoot 'copy-codex-terminal.ps1')
Copy-CodexTerminalRuntime (Split-Path -Parent $source) $dest
$desktop = [Environment]::GetFolderPath('Desktop')
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut((Join-Path $desktop 'TesaWorks Preview.lnk'))
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $dest
$shortcut.Description = 'TesaWorks preview with Claude and Codex; separate workspace and settings'
$shortcut.Save()
Write-Host "Installed: $target"
Write-Host 'Launch the TesaWorks Preview desktop shortcut.'
