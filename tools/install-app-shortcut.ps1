# Keep the old portable shortcut only if the user pointed it at another app.
function Install-AppShortcut([string]$Target, [string]$OldTarget, [string]$Description) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $links = New-Object -ComObject WScript.Shell
    $name = [IO.Path]::GetFileNameWithoutExtension($Target)
    $oldName = [IO.Path]::GetFileNameWithoutExtension($OldTarget)
    $oldLink = Join-Path $desktop "$oldName.lnk"
    $shortcut = $links.CreateShortcut((Join-Path $desktop "$name.lnk"))
    $shortcut.TargetPath = $Target
    $shortcut.WorkingDirectory = Split-Path -Parent $Target
    $shortcut.IconLocation = "$Target,0"
    $shortcut.Description = $Description
    $shortcut.Save()
    if ((Test-Path -LiteralPath $oldLink) -and $links.CreateShortcut($oldLink).TargetPath -eq $OldTarget) {
        Remove-Item -LiteralPath $oldLink
    }
}
