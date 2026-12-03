$ErrorActionPreference = 'Stop'
$pnpm = (Get-Command pnpm -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Invoke-Skills {
    $output = & $pnpm run --silent skills @args
    if ($LASTEXITCODE -ne 0) {
        throw "Skills CLI failed for: $args. $($output -join [Environment]::NewLine)"
    }
    ($output -join "`n") | ConvertFrom-Json
}

Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $activeById = @{}
    foreach ($item in (Invoke-Skills list --json)) {
        if ($item.status -ceq 'active') {
            $activeById[$item.id] = $item
        }
    }

    $pinFiles = Get-ChildItem -LiteralPath 'skills', 'optional-skills' -Recurse -File -Filter pin.json |
        Sort-Object FullName
    foreach ($pinFile in $pinFiles) {
        $pin = Get-Content -Raw -Encoding UTF8 -LiteralPath $pinFile.FullName | ConvertFrom-Json
        $profilePath = Join-Path $pinFile.DirectoryName 'profile.json'
        $skillProfile = Get-Content -Raw -Encoding UTF8 -LiteralPath $profilePath | ConvertFrom-Json
        $active = $activeById[$pin.canonicalId]
        if ($active -and $active.sha256 -ceq $pin.rawManifestSha256 -and $active.commit -ceq $pin.commit -and
            $active.version -ceq $pin.version -and $active.alias -ceq $skillProfile.alias -and
            $active.category -ceq $skillProfile.category -and $active.intentProfile -ceq $skillProfile.intentProfile -and
            (@($active.allowedCapabilities | Sort-Object) -join ',') -ceq (@($skillProfile.allowedCapabilities | Sort-Object) -join ',')) {
            Write-Output "Already active $($pin.canonicalId)"
            continue
        }

        $operation = if ($active) { 'update' } else { 'install' }
        $revision = if ($pin.commit) { @('--commit', $pin.commit) } else { @('--version', $pin.version) }
        $installArgs = @($operation, $pin.canonicalId) + $revision + @('--profile', $profilePath)
        $staged = Invoke-Skills @installArgs
        if ($staged.status -cne 'staged' -or $staged.verdict -cne 'clean' -or
            $staged.sha256 -cne $pin.rawManifestSha256 -or $staged.commit -cne $pin.commit -or
            $staged.version -cne $pin.version) {
            throw "Staged package did not match the approved pin for $($pin.canonicalId)"
        }
        $activated = Invoke-Skills @installArgs --activate --expect-sha256 $pin.rawManifestSha256
        Write-Output "Active $($activated.id) $($activated.sha256)"
    }
} finally {
    Pop-Location
}
