param(
    [Parameter(Mandatory = $true)][string]$Day,
    [Parameter(Mandatory = $true)][string]$SignIso,
    [Parameter(Mandatory = $true)][string]$ShareIso
)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $dir 'run_hidden.vbs'
$compact = $Day -replace '-', ''
$baseSettings = @{
    AllowStartIfOnBatteries    = $true
    DontStopIfGoingOnBatteries = $true
    ExecutionTimeLimit         = (New-TimeSpan -Minutes 15)
    MultipleInstances          = 'IgnoreNew'
    StartWhenAvailable         = $true
}

$signAt = [datetime]::ParseExact($SignIso, 'yyyy-MM-ddTHH:mm:ss', $null)
$shareAt = [datetime]::ParseExact($ShareIso, 'yyyy-MM-ddTHH:mm:ss', $null)

$signName = 'HeyboxSign-' + $compact
$shareName = 'HeyboxShare-' + $compact

$signAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '" --mode=sign') -WorkingDirectory $dir
$signTrigger = New-ScheduledTaskTrigger -Once -At $signAt
$signSettings = New-ScheduledTaskSettingsSet @baseSettings
Register-ScheduledTask -TaskName $signName -Action $signAction -Trigger $signTrigger -Settings $signSettings -Description 'heybox sign (one-shot)' -Force | Out-Null
Write-Output ('ok ' + $signName + ' ' + $signAt.ToString('yyyy-MM-dd HH:mm:ss'))

$shareAction = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '" --mode=share') -WorkingDirectory $dir
$shareTrigger = New-ScheduledTaskTrigger -Once -At $shareAt
$shareSettings = New-ScheduledTaskSettingsSet @baseSettings
Register-ScheduledTask -TaskName $shareName -Action $shareAction -Trigger $shareTrigger -Settings $shareSettings -Description 'heybox share (one-shot)' -Force | Out-Null
Write-Output ('ok ' + $shareName + ' ' + $shareAt.ToString('yyyy-MM-dd HH:mm:ss'))

# 清掉 3 天前的一次性任务，避免堆积
$cutoff = (Get-Date).Date.AddDays(-3)
Get-ScheduledTask -TaskName 'HeyboxSign-*', 'HeyboxShare-*' -ErrorAction SilentlyContinue | ForEach-Object {
    $name = $_.TaskName
    if ($name -match '^Heybox(Sign|Share)-(\d{8})$') {
        $d = [datetime]::ParseExact($Matches[2], 'yyyyMMdd', $null)
        if ($d -lt $cutoff) {
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
            Write-Output ('removed ' + $name)
        }
    }
}
