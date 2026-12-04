[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('Init', 'Install', 'Start', 'Stop', 'Status', 'Update', 'AutoUpdate', 'Logs', 'Rollback', 'Pause', 'Resume', 'Uninstall', 'Cli')]
    [string]$Action,
    [string]$ProviderEnv,
    [string]$Sha,
    [ValidateSet('bot', 'update')][string]$Log = 'bot',
    [switch]$Follow,
    [ValidateSet('skills', 'check:router', 'harness:lab')][string]$Tool,
    [string[]]$CliArgs,
    [string]$NodePath,
    [string]$PnpmPath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$expectedRoot = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE 'Alya-staging'))
if ($root -ne $expectedRoot) { throw 'Run this script inside %USERPROFILE%\Alya-staging.' }

$runtime = Join-Path $PSScriptRoot 'staging-runtime.mjs'
$state = Join-Path $root '.alya-staging'
$releases = Join-Path $state 'releases'
$logs = Join-Path $root 'logs'
$paused = Join-Path $state 'paused'
$stopped = Join-Path $state 'stopped'
$releaseFile = Join-Path $state 'release.json'
$runningFile = Join-Path $state 'running.json'
$supervisorTask = 'Alya-Staging-Supervisor'
$updateTask = 'Alya-Staging-Update'

if (!$NodePath) { $NodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }
$originalPath = $env:Path
$env:Path = "$(Split-Path -Parent $NodePath);$env:Path"

function Invoke-Runtime {
    param([string]$Command, [string]$Argument)
    if ($Argument) { & $NodePath $runtime $Command $Argument }
    else { & $NodePath $runtime $Command }
    if ($LASTEXITCODE -ne 0) { throw "Staging runtime failed ($Command)." }
}

function Assert-RegularFile {
    param([string]$Path)
    $file = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($file -and ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw "Invalid staging file: $Path"
    }
}

function Read-State {
    param([string]$Path)
    Assert-RegularFile $Path
    # Allow the supervisor or updater to atomically replace this file while it is read.
    try {
        $file = [IO.File]::Open($Path, 'Open', 'Read', [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    } catch [IO.FileNotFoundException] { return $null }
    try {
        $reader = [IO.StreamReader]::new($file)
        return ($reader.ReadToEnd() | ConvertFrom-Json)
    } finally { $file.Dispose() }
}

function Read-LaunchFailure {
    param([string]$Commit)
    if ($Commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid staging release SHA.' }
    Read-State (Join-Path $state "failed-$Commit.json")
}

function Read-Selection {
    $request = Read-State $releaseFile
    if (!$request) { return }
    $failure = Read-LaunchFailure $request.current
    if ($failure -and $failure.attempt -eq $request.attempt) {
        return [pscustomobject]@{ current = $failure.fallback; previous = $failure.previous; failed = $request.current }
    }
    return $request
}

function Write-UpdateLog {
    param([string]$Message)
    $path = Join-Path $logs "update-$(Get-Date -Format 'yyyy-MM-dd').log"
    Assert-RegularFile $path
    Add-Content -LiteralPath $path -Encoding UTF8 -Value "[$([DateTimeOffset]::Now.ToString('o'))] $Message"
}

function Invoke-Git {
    $result = & git.exe "--git-dir=$(Join-Path $root '.git')" "--work-tree=$root" @args
    if ($LASTEXITCODE -ne 0) { throw "Git $($args[0]) failed (exit $LASTEXITCODE)." }
    return $result
}

function Invoke-BuildTool {
    param([string]$File, [string[]]$Arguments, [string]$Step)
    # PowerShell 5.1 represents native stderr as ErrorRecords. Use the exit code for success.
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>&1 | ForEach-Object { Write-UpdateLog $_.ToString() }
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)." }
}

function Assert-Clone {
    if (Test-Path -LiteralPath (Join-Path $root '.git\commondir')) { throw 'Staging requires its own Git database.' }
    if ((Invoke-Git remote get-url origin) -ne 'https://github.com/KhoaDayy/Alya.git') {
        throw 'Expected a fresh clone of https://github.com/KhoaDayy/Alya.git.'
    }
    $gitDir = [IO.Path]::GetFullPath((Invoke-Git rev-parse --git-common-dir))
    if ($gitDir -ne (Join-Path $root '.git')) { throw 'Staging requires its own Git database.' }
}

function Build-Release {
    param([string]$Commit)
    if ($Commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid staging release SHA.' }
    $destination = Join-Path $releases $Commit
    $complete = Join-Path $destination 'build.ok'
    Assert-RegularFile $complete
    if (Test-Path -LiteralPath $complete) {
        Invoke-Runtime validate-build $Commit
        return
    }

    Invoke-Runtime discard-build $Commit
    if (!$script:PnpmPath) { $script:PnpmPath = (Get-Command pnpm.cmd -CommandType Application | Select-Object -First 1).Source }
    $archive = Join-Path $state 'source.tar'
    Assert-RegularFile $archive
    New-Item -ItemType Directory -Path $destination | Out-Null
    try {
        Write-UpdateLog "Building $Commit."
        Invoke-Git archive --format=tar "--output=$archive" $Commit
        Invoke-BuildTool tar.exe @('-xf', $archive, '-C', $destination) 'Extract sources'
        Push-Location -LiteralPath $destination
        try {
            $env:ALYA_BUILD_SHA = $Commit
            Invoke-BuildTool $PnpmPath @('install', '--frozen-lockfile', '--store-dir', (Join-Path $state 'pnpm-store')) 'pnpm install'
            Invoke-BuildTool $PnpmPath @('run', 'build') 'pnpm build'
        } finally {
            Remove-Item Env:ALYA_BUILD_SHA -ErrorAction SilentlyContinue
            Pop-Location
        }
        Invoke-Runtime validate-build $Commit
        [IO.File]::WriteAllText($complete, $Commit)
    } finally {
        if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
    }
}

function Select-Release {
    param([string]$Commit, $Current)
    if ($Commit -eq $Current.current) { return }
    Build-Release $Commit
    $Current = Read-Selection
    $pending = Join-Path $state 'release.tmp'
    Assert-RegularFile $pending
    $json = @{ current = $Commit; previous = $Current.current; attempt = [Guid]::NewGuid().ToString('N') } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($pending, $json)
    if (Test-Path -LiteralPath $releaseFile) { [IO.File]::Replace($pending, $releaseFile, [NullString]::Value) }
    else { [IO.File]::Move($pending, $releaseFile) }
    Write-UpdateLog "Selected $Commit (previous $($Current.current))."
    Write-Output "Selected $Commit. Use Status to see the running SHA."
}

function Update-Staging {
    if ((Invoke-Git branch --show-current) -ne 'main' -or (Invoke-Git status --porcelain --untracked-files=no)) {
        throw 'Update requires a clean staging checkout on main.'
    }
    $current = Read-Selection
    Invoke-Git fetch --no-tags origin main
    $target = Invoke-Git rev-parse --verify 'refs/remotes/origin/main^{commit}'
    $oldHead = Invoke-Git rev-parse HEAD
    if ($oldHead -ne $target) {
        Write-UpdateLog "Fast-forward main $oldHead -> $target; deployed SHA $($current.current)."
        # merge --ff-only also accepts a target behind HEAD, so explicitly require ancestry.
        Invoke-Git merge-base --is-ancestor $oldHead $target
        Invoke-Git merge --ff-only $target
    }
    if ($Action -eq 'AutoUpdate' -and (Read-LaunchFailure $target)) {
        Write-UpdateLog "Skipping $target after startup failure. Use Update to retry manually."
        return
    }
    Select-Release $target $current
}

function Get-StagingTask {
    param([string]$Name)
    $task = Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue
    if (!$task) { return }
    $expected = if ($Name -eq $supervisorTask) { '"' + $runtime + '" supervise' }
        else { '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $PSCommandPath + '" AutoUpdate ' }
    if (@($task.Actions).Count -ne 1 -or $task.Actions[0].WorkingDirectory -ne $root -or
        !$task.Actions[0].Arguments.StartsWith($expected)) {
        throw "Task $Name does not belong to this staging clone."
    }
    return $task
}

function Install-StagingTasks {
    $pnpm = (Get-Command pnpm.cmd -CommandType Application | Select-Object -First 1).Source
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $supervisor = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$runtime`" supervise" -WorkingDirectory $root
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
    $supervisorSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $powerShell = Join-Path $PSHOME 'powershell.exe'
    if (!(Test-Path -LiteralPath $powerShell)) { $powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    $arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File `"$PSCommandPath`" AutoUpdate -NodePath `"$NodePath`" -PnpmPath `"$pnpm`""
    $update = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $root
    $interval = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $updateSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    if (!(Get-StagingTask $supervisorTask)) {
        Register-ScheduledTask -TaskName $supervisorTask -Action $supervisor -Trigger $logon -Principal $principal -Settings $supervisorSettings | Out-Null
    }
    if (!(Get-StagingTask $updateTask)) {
        Register-ScheduledTask -TaskName $updateTask -Action $update -Trigger $interval -Principal $principal -Settings $updateSettings | Out-Null
    }
}

function Stop-Staging {
    Assert-RegularFile $stopped
    [IO.File]::WriteAllText($stopped, '')
    $running = Read-State $runningFile
    if ($running) {
        $child = Get-Process -Id $running.pid -ErrorAction SilentlyContinue
        if ($child) { Wait-Process -InputObject $child -Timeout 15 }
    }
}

$inherited = @(Get-ChildItem Env: | Where-Object Name -Match '^(GIT_|DISCORD_|ALYA_|AI_|JEV_|MEM0_|NODE_OPTIONS$|NODE_PATH$|OPENAI_API_KEY$)')
Push-Location -LiteralPath $root
try {
    # Ignore inherited Git redirectors and bot configuration. Staging reads only its own .env at launch.
    $inherited | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
    Invoke-Runtime check
    Assert-Clone
    New-Item -ItemType Directory -Force -Path $state, $logs, $releases | Out-Null
    if ($Action -eq 'Status') {
        $task = Get-StagingTask $supervisorTask
        $release = Read-Selection
        $running = Read-State $runningFile
        $runningSha = $null
        $runningPid = $null
        if ($task.State -eq 'Running' -and $running -and (Get-Process -Id $running.pid -ErrorAction SilentlyContinue)) {
            $runningPid = $running.pid
            if ($running.ready) { $runningSha = $running.sha }
        }
        [pscustomobject]@{
            Supervisor = $task.State
            Stopped = Test-Path -LiteralPath $stopped
            AutoUpdatePaused = Test-Path -LiteralPath $paused
            RunningPid = $runningPid
            RunningSha = $runningSha
            SelectedSha = $release.current
            PreviousSha = $release.previous
            FailedSha = $release.failed
        }
        return
    }
    if ($Action -eq 'Logs') {
        $path = Join-Path $logs "$Log-$(Get-Date -Format 'yyyy-MM-dd').log"
        Assert-RegularFile $path
        if (!(Test-Path -LiteralPath $path)) { throw "No log for today. Previous logs are under $logs." }
        Get-Content -LiteralPath $path -Encoding UTF8 -Tail 80 -Wait:$Follow
        return
    }
    if ($Action -eq 'Cli') {
        if (!$Tool) { throw 'Choose -Tool skills, check:router, or harness:lab.' }
        & $NodePath $runtime cli $Tool @CliArgs
        if ($LASTEXITCODE -ne 0) { throw "Staging CLI failed (exit $LASTEXITCODE)." }
        return
    }

    $lockPath = Join-Path $state 'maintenance.lock'
    Assert-RegularFile $lockPath
    try { $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', [IO.FileShare]::None) }
    catch [IO.IOException] {
        if ($Action -eq 'AutoUpdate') { return }
        throw 'Another staging command is running. Try again after it finishes.'
    }
    try {
        switch ($Action) {
            Init {
                Invoke-Runtime init $ProviderEnv
                Stop-Staging
            }
            Install {
                if (!(Test-Path -LiteralPath (Join-Path $root '.env'))) { throw 'Run Init first.' }
                Install-StagingTasks
            }
            Start {
                $task = Get-StagingTask $supervisorTask
                if (!$task) { throw 'Run Install first.' }
                if (!(Read-State $releaseFile)) { Update-Staging }
                if (Test-Path -LiteralPath $stopped) { Remove-Item -LiteralPath $stopped }
                if ($task.State -ne 'Running') { Start-ScheduledTask -InputObject $task }
            }
            Stop { Stop-Staging }
            AutoUpdate {
                if (!(Test-Path -LiteralPath $paused)) { Update-Staging }
            }
            Update { Update-Staging }
            Rollback {
                $release = Read-Selection
                if (!$release) { throw 'No staging release to roll back.' }
                $target = $release.previous
                if ($Sha) {
                    if ($Sha -cnotmatch '^[a-f0-9]{7,40}$') { throw 'Enter a Git SHA of 7 to 40 lowercase hex digits.' }
                    $target = Invoke-Git rev-parse --verify --end-of-options "$Sha^{commit}"
                    Invoke-Git merge-base --is-ancestor $target refs/remotes/origin/main
                }
                if (!$target) { throw 'No previous staging release is available.' }
                Assert-RegularFile $paused
                [IO.File]::WriteAllText($paused, '')
                Select-Release $target $release
            }
            Pause {
                Assert-RegularFile $paused
                [IO.File]::WriteAllText($paused, '')
            }
            Resume { if (Test-Path -LiteralPath $paused) { Remove-Item -LiteralPath $paused } }
            Uninstall {
                Stop-Staging
                foreach ($name in @($updateTask, $supervisorTask)) {
                    $task = Get-StagingTask $name
                    if ($task) {
                        if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
                        Unregister-ScheduledTask -InputObject $task -Confirm:$false
                    }
                }
            }
        }
    } catch {
        Write-UpdateLog "$Action failed: $($_.Exception.Message)"
        throw
    } finally { $lock.Dispose() }
} finally {
    Pop-Location
    $env:Path = $originalPath
    foreach ($variable in $inherited) {
        [Environment]::SetEnvironmentVariable($variable.Name, $variable.Value, 'Process')
    }
}
