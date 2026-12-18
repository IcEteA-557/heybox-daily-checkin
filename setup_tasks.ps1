$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $dir 'run_hidden.vbs'

# 旧的四窗口任务（进程内长睡眠）废弃
foreach ($n in 'HeyboxCheckIn-P1', 'HeyboxCheckIn-P2', 'HeyboxCheckIn-P3', 'HeyboxCheckIn-P4') {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if ($t) {
        Unregister-ScheduledTask -TaskName $n -Confirm:$false
        Write-Output ('removed {0}' -f $n)
    }
}

function New-DailyTask {
    param([string]$Name, [string]$Time, [string]$Mode, [string]$Desc)
    $at = [datetime]::ParseExact($Time, 'HH:mm', $null)
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"{0}" --mode={1}' -f $vbs, $Mode) -WorkingDirectory $dir
    $trigger = New-ScheduledTaskTrigger -Daily -At $at
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Description $Desc -Force | Out-Null
    $i = Get-ScheduledTaskInfo -TaskName $Name
    Write-Output ('ok {0} {1} next={2}' -f $Name, $Time, $i.NextRunTime)
}

# 每天 08:45 规划当天随机时刻并注册一次性任务
New-DailyTask -Name 'HeyboxPlan' -Time '08:45' -Mode 'plan' -Desc '小黑盒：规划今日随机打卡时刻'
# 兜底：前一轮失败/漏跑时补
New-DailyTask -Name 'HeyboxCatchup-1' -Time '13:00' -Mode 'catchup' -Desc '小黑盒：13:00 兜底补跑'
New-DailyTask -Name 'HeyboxCatchup-2' -Time '16:30' -Mode 'catchup' -Desc '小黑盒：16:30 兜底补跑'
New-DailyTask -Name 'HeyboxCatchup-3' -Time '19:30' -Mode 'catchup' -Desc '小黑盒：19:30 兜底补跑'

Write-Output 'setup done'
