'use strict';

const APP_VERSION = '1.2.0';

const COLLECTOR_PS1 = String.raw`
[CmdletBinding()]
param(
    [string]$ConfigPath = ".\collector-config.json",
    [string]$OutputRoot = ".\Veeam_Report_Output"
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"

$script:Warnings = New-Object System.Collections.Generic.List[object]
$script:LogLines = New-Object System.Collections.Generic.List[string]

function Write-CollectorLog {
    param([string]$Message, [string]$Level = "INFO")
    $line = "{0:s} [{1}] {2}" -f (Get-Date), $Level, $Message
    $script:LogLines.Add($line) | Out-Null
    Write-Host $line
}

function Add-CollectorWarning {
    param([string]$Section, [string]$Message)
    $script:Warnings.Add([pscustomobject]@{
        Section = $Section
        Message = $Message
    }) | Out-Null
    Write-CollectorLog "$Section - $Message" "WARN"
}

function Test-CmdletExists {
    param([string]$Name)
    return [bool](Get-Command -Name $Name -ErrorAction SilentlyContinue)
}

function Get-ConfigValue {
    param($Config, [string]$Name, $Default)
    if ($Config -and ($Config.PSObject.Properties.Name -contains $Name) -and $null -ne $Config.$Name) {
        return $Config.$Name
    }
    return $Default
}

function Initialize-VeeamPowerShell {
    if (Get-Module -ListAvailable -Name "Veeam.Backup.PowerShell") {
        Import-Module "Veeam.Backup.PowerShell" -ErrorAction Stop
        return "Veeam.Backup.PowerShell"
    }

    if (Get-PSSnapin -Name "VeeamPSSnapin" -ErrorAction SilentlyContinue) {
        return "VeeamPSSnapin"
    }

    Add-PSSnapin "VeeamPSSnapin" -ErrorAction Stop
    return "VeeamPSSnapin"
}

function ConvertTo-ExportValue {
    param($Value, [int]$Depth = 0)

    if ($null -eq $Value) { return $null }
    if ($Depth -gt 2) { return $Value.ToString() }

    if ($Value -is [string] -or $Value -is [bool] -or $Value -is [datetime] -or $Value -is [guid]) {
        return $Value
    }

    if ($Value -is [byte] -or $Value -is [int16] -or $Value -is [int32] -or $Value -is [int64] -or
        $Value -is [single] -or $Value -is [double] -or $Value -is [decimal]) {
        return $Value
    }

    if ($Value.GetType().IsEnum) { return $Value.ToString() }

    if ($Value -is [System.Collections.IDictionary]) {
        $h = [ordered]@{}
        foreach ($k in $Value.Keys) {
            $h["$k"] = ConvertTo-ExportValue -Value $Value[$k] -Depth ($Depth + 1)
        }
        return [pscustomobject]$h
    }

    if (($Value -is [System.Collections.IEnumerable]) -and -not ($Value -is [string])) {
        $items = @()
        foreach ($i in $Value) {
            $items += ConvertTo-ExportValue -Value $i -Depth ($Depth + 1)
            if ($items.Count -ge 100) { break }
        }
        return $items
    }

    if ($Value.PSObject.Properties.Name -contains "Name") { return $Value.Name }
    if ($Value.PSObject.Properties.Name -contains "Id") { return $Value.Id.ToString() }
    return $Value.ToString()
}

function ConvertTo-Array {
    param($Value)
    if ($null -eq $Value) { return @() }
    try {
        if ($Value -is [System.Array]) { return $Value }
        $toArray = $Value.GetType().GetMethod("ToArray", [Type[]]@())
        if ($toArray) { return $toArray.Invoke($Value, @()) }
    }
    catch {}
    return @($Value)
}

function ConvertTo-ScalarText {
    param($Value)
    if ($null -eq $Value) { return "" }
    if ($Value -is [datetime]) { return $Value.ToString("s") }
    if ($Value -is [bool]) { return $Value.ToString() }
    if ($Value -is [string] -or $Value -is [int] -or $Value -is [long] -or $Value -is [double] -or $Value -is [decimal]) {
        return "$Value"
    }
    if ($Value.GetType().IsEnum) { return $Value.ToString() }
    return (ConvertTo-ExportValue -Value $Value)
}

function ConvertTo-FlatObject {
    param($InputObject)

    if ($null -eq $InputObject) { return $null }
    $out = [ordered]@{}
    foreach ($p in $InputObject.PSObject.Properties) {
        if ($p.Name -match "Password|Secret|Token|KeyValue|PrivateKey|KeyMaterial|Credential") { continue }
        try {
            $out[$p.Name] = ConvertTo-ExportValue -Value $p.Value
        }
        catch {
            $out[$p.Name] = "<unavailable>"
        }
    }
    [pscustomobject]$out
}

function ConvertTo-FlatList {
    param($Items, [int]$Limit = 1000)
    $arr = @()
    foreach ($item in (ConvertTo-Array $Items)) {
        if ($null -eq $item) { continue }
        $arr += ConvertTo-FlatObject -InputObject $item
        if ($arr.Count -ge $Limit) { break }
    }
    return $arr
}

function Format-DateTimeValue {
    param($Value)
    if ($null -eq $Value -or "$Value" -eq "") { return "" }
    try { return ([datetime]$Value).ToString("s") }
    catch { return "$Value" }
}

function ConvertTo-BytesValue {
    param($Value)
    if ($null -eq $Value) { return $null }
    foreach ($name in @("InBytesAsUInt64", "InBytes", "Value", "Bytes", "CachedValue")) {
        if ($Value.PSObject.Properties.Name -contains $name) {
            try { return [uint64]$Value.$name } catch {}
        }
    }
    try { return [uint64]$Value } catch { return $null }
}

function Get-KeyValueSummary {
    param($Object, [string[]]$PreferredNames = @(), [int]$MaxPairs = 6)
    if ($null -eq $Object) { return "" }

    $pairs = New-Object System.Collections.Generic.List[string]
    foreach ($name in $PreferredNames) {
        $value = Get-PropertyValue $Object @($name) $null
        if ($null -eq $value -or "$value" -eq "") { continue }
        $pairs.Add(("{0}={1}" -f $name, (ConvertTo-ScalarText $value))) | Out-Null
        if ($pairs.Count -ge $MaxPairs) { break }
    }

    if ($pairs.Count -lt $MaxPairs) {
        foreach ($prop in $Object.PSObject.Properties) {
            if ($pairs.Count -ge $MaxPairs) { break }
            if ($prop.Name -match "Password|Secret|Token|KeyValue|PrivateKey|Credential") { continue }
            if ($PreferredNames -contains $prop.Name) { continue }
            $value = $prop.Value
            if ($null -eq $value -or "$value" -eq "") { continue }
            if (($value -is [System.Collections.IEnumerable]) -and -not ($value -is [string])) { continue }
            $pairs.Add(("{0}={1}" -f $prop.Name, (ConvertTo-ScalarText $value))) | Out-Null
        }
    }

    return ($pairs.ToArray() -join "; ")
}

function Get-ScopedCmdletItems {
    param(
        [string]$Cmdlet,
        $Target,
        [string[]]$ParameterNames = @(),
        [string]$WarningSection = $Cmdlet,
        [int]$Limit = 1000
    )

    if (-not (Test-CmdletExists $Cmdlet)) { return @() }

    $command = Get-Command -Name $Cmdlet -ErrorAction SilentlyContinue
    if (-not $command) { return @() }

    foreach ($parameterName in $ParameterNames) {
        if (-not $command.Parameters.ContainsKey($parameterName)) { continue }
        try {
            $params = @{}
            $params[$parameterName] = $Target
            $params['ErrorAction'] = 'Stop'
            return @(ConvertTo-Array (& $Cmdlet @params) | Select-Object -First $Limit)
        }
        catch {
            Add-CollectorWarning $WarningSection ("{0} with -{1} failed: {2}" -f $Cmdlet, $parameterName, $_.Exception.Message)
            return @()
        }
    }

    try {
        return @(ConvertTo-Array (& $Cmdlet -ErrorAction Stop) | Select-Object -First $Limit)
    }
    catch {
        Add-CollectorWarning $WarningSection ("{0} failed: {1}" -f $Cmdlet, $_.Exception.Message)
        return @()
    }
}

function Get-RecentCmdletData {
    param([string]$Cmdlet, [scriptblock]$ScriptBlock, [datetime]$Cutoff, [int]$Limit = 100, [string]$WarningSection = $Cmdlet)
    if (-not (Test-CmdletExists $Cmdlet)) { return @() }
    try {
        $items = & $ScriptBlock | Where-Object { Test-WithinAuditWindow $_ $Cutoff } | Sort-Object EndTime -Descending | Select-Object -First $Limit
        return ConvertTo-FlatList -Items $items -Limit $Limit
    }
    catch {
        Add-CollectorWarning $WarningSection ("{0} failed: {1}" -f $Cmdlet, $_.Exception.Message)
        return @()
    }
}

function Get-ScheduleObject {
    param($Job)
    $scheduleOptions = $null
    if (Test-CmdletExists "Get-VBRJobScheduleOptions") {
        try { $scheduleOptions = Get-VBRJobScheduleOptions -Job $Job -ErrorAction Stop } catch { $scheduleOptions = $null }
    }
    if (-not $scheduleOptions) {
        $scheduleOptions = Get-PropertyValue $Job @("ScheduleOptions", "OptionsSchedule") $null
    }
    return $scheduleOptions
}

function Get-JobScheduleDetails {
    param($Job)

    $scheduleOptions = Get-ScheduleObject $Job
    $daily = Get-PropertyValue $scheduleOptions @("OptionsDaily", "DailyOptions", "DailySchedule", "Daily") $null
    $monthly = Get-PropertyValue $scheduleOptions @("OptionsMonthly", "MonthlyOptions", "MonthlySchedule", "Monthly") $null
    $periodic = Get-PropertyValue $scheduleOptions @("OptionsPeriodically", "PeriodicallyOptions", "PeriodicSchedule", "Periodically") $null
    $window = Get-PropertyValue $scheduleOptions @("BackupWindowOptions", "BackupWindow", "WindowOptions") $null
    $retry = Get-PropertyValue $scheduleOptions @("RetryOptions", "OptionsRetry", "Retries") $null

    $enabled = Get-PropertyValue $Job @("IsScheduleEnabled", "ScheduleEnabled", "IsEnabled") (Get-PropertyValue $scheduleOptions @("IsEnabled", "Enabled") $null)
    $scheduleType = Get-PropertyValue $scheduleOptions @("ScheduleType", "Type", "Kind", "OptionsPeriodicallyKind", "PeriodicallyKind") (Get-PropertyValue $Job @("ScheduleType", "ScheduleKind") "")
    $nextRun = Get-PropertyValue $Job @("NextRun", "NextRunTime", "NextRunLocal", "NextRunUtc") $null
    if (-not $nextRun -and $Job.PSObject.Properties.Name -contains "Info") {
        $nextRun = Get-PropertyValue $Job.Info @("NextRun", "NextRunTime", "NextRunLocal", "NextRunUtc") $null
    }

    $dailyText = Get-KeyValueSummary $daily @("Kind", "Type", "Time", "StartTime", "WeekDays", "Days", "DayOfWeek")
    $monthlyText = Get-KeyValueSummary $monthly @("DayNumberInMonth", "DayOfMonth", "Months", "Month", "WeekNumber", "WeekDays", "Time")
    $periodicText = Get-KeyValueSummary $periodic @("Kind", "FullPeriod", "Period", "Unit", "Hours", "Minutes", "StartTime")
    $windowText = Get-KeyValueSummary $window @("Enabled", "From", "To", "StartTime", "EndTime", "Options")
    $retryText = Get-KeyValueSummary $retry @("Enabled", "RetryTimes", "RetriesCount", "RetryTimeout", "RetryTimeoutMinutes", "WaitBeforeRetrySec")

    $parts = @()
    if ($enabled -ne $null) { $parts += ("Enabled={0}" -f $enabled) }
    if ($scheduleType) { $parts += ("Type={0}" -f $scheduleType) }
    if ($nextRun) { $parts += ("Next={0}" -f (Format-DateTimeValue $nextRun)) }
    if ($dailyText) { $parts += ("Daily[{0}]" -f $dailyText) }
    if ($monthlyText) { $parts += ("Monthly[{0}]" -f $monthlyText) }
    if ($periodicText) { $parts += ("Periodic[{0}]" -f $periodicText) }
    if ($windowText) { $parts += ("Window[{0}]" -f $windowText) }
    if ($retryText) { $parts += ("Retry[{0}]" -f $retryText) }

    [pscustomobject]@{
        Enabled = $enabled
        ScheduleType = $scheduleType
        NextRun = Format-DateTimeValue $nextRun
        DailySchedule = $dailyText
        MonthlySchedule = $monthlyText
        PeriodicSchedule = $periodicText
        BackupWindow = $windowText
        RetryPolicy = $retryText
        Summary = ($parts -join " | ")
        Raw = ConvertTo-FlatObject $scheduleOptions
    }
}

function Get-JobSummary {
    param($Job, [string]$Kind)

    $name = Get-PropertyValue $Job @("Name") ""
    $result = Get-PropertyValue $Job @("LatestStatus", "LastResult", "Result", "State") ""
    if (-not $result -and $Job.PSObject.Properties.Name -contains "Info") {
        $result = Get-PropertyValue $Job.Info @("LatestStatus", "LastResult", "Result") ""
    }
    $schedule = Get-JobScheduleDetails $Job

    [pscustomobject]@{
        Name = $name
        Kind = $Kind
        Type = Get-PropertyValue $Job @("TypeToString", "JobType", "Type") ""
        IsScheduleEnabled = $schedule.Enabled
        ScheduleType = $schedule.ScheduleType
        NextRun = $schedule.NextRun
        DailySchedule = $schedule.DailySchedule
        MonthlySchedule = $schedule.MonthlySchedule
        PeriodicSchedule = $schedule.PeriodicSchedule
        BackupWindow = $schedule.BackupWindow
        RetryPolicy = $schedule.RetryPolicy
        ScheduleSummary = $schedule.Summary
        LatestResult = $result
        Description = Get-PropertyValue $Job @("Description") ""
        Repository = Get-PropertyValue $Job @("TargetRepository", "Repository", "BackupRepository", "TargetBackupRepository") ""
    }
}

function Get-JobDetails {
    param($Job)

    $objects = @()
    if (Test-CmdletExists "Get-VBRJobObject") {
        try { $objects = @(Get-VBRJobObject -Job $Job -ErrorAction SilentlyContinue) } catch { $objects = @() }
    }

    $options = $null
    if (Test-CmdletExists "Get-VBRJobOptions") {
        try { $options = $Job | Get-VBRJobOptions -ErrorAction Stop } catch { $options = $null }
    }

    $schedule = Get-JobScheduleDetails $Job

    [pscustomobject]@{
        Name = Get-PropertyValue $Job @("Name") ""
        Summary = Get-JobSummary -Job $Job -Kind "VBRJob"
        Schedule = $schedule
        Options = ConvertTo-FlatObject $options
        Objects = ConvertTo-FlatList $objects 500
    }
}

function Get-RepositorySpace {
    param($Repository)
    $total = ConvertTo-BytesValue (Get-PropertyValue $Repository @("CachedTotalSpace", "TotalSpace", "TotalBytes") $null)
    $free = ConvertTo-BytesValue (Get-PropertyValue $Repository @("CachedFreeSpace", "FreeSpace", "FreeBytes") $null)

    if (($null -eq $total -or $null -eq $free) -and $Repository -and $Repository.PSObject.Methods.Name -contains "GetContainer") {
        try {
            $container = $Repository.GetContainer()
            if ($null -eq $total) { $total = ConvertTo-BytesValue (Get-PropertyValue $container @("CachedTotalSpace", "TotalSpace") $null) }
            if ($null -eq $free) { $free = ConvertTo-BytesValue (Get-PropertyValue $container @("CachedFreeSpace", "FreeSpace") $null) }
        }
        catch {}
    }

    $used = $null
    $freePct = $null
    if ($null -ne $total -and $null -ne $free -and [double]$total -gt 0) {
        $used = [double]$total - [double]$free
        $freePct = [math]::Round(([double]$free / [double]$total) * 100, 2)
    }

    [pscustomobject]@{
        TotalBytes = $total
        FreeBytes = $free
        UsedBytes = $used
        FreePercent = $freePct
    }
}

function Get-RepositorySummary {
    param($Repository, [string]$Tier = "Repository", [string]$Parent = "")
    $space = Get-RepositorySpace $Repository
    [pscustomobject]@{
        Name = Get-PropertyValue $Repository @("Name") ""
        Tier = $Tier
        Parent = $Parent
        Type = Get-PropertyValue $Repository @("Type", "TypeDisplay", "RepositoryType") ""
        Provider = Get-PropertyValue $Repository @("Provider", "StorageType", "ObjectStorageClass") ""
        Path = Get-PropertyValue $Repository @("FriendlyPath", "Path") ""
        Host = Get-PropertyValue (Get-PropertyValue $Repository @("Host", "Server") $null) @("Name") ""
        IsUnavailable = Get-PropertyValue $Repository @("IsUnavailable", "Unavailable") $null
        IsMaintenanceMode = Get-PropertyValue $Repository @("IsMaintenanceMode", "IsInMaintenanceMode") $null
        IsSealed = Get-PropertyValue $Repository @("IsSealed") $null
        IsImmutabilitySupported = Get-PropertyValue $Repository @("IsImmutabilitySupported") $null
        IsImmutabilityEnabled = Get-PropertyValue $Repository @("IsImmutabilityEnabled", "UseImmutability") $null
        TotalBytes = $space.TotalBytes
        FreeBytes = $space.FreeBytes
        UsedBytes = $space.UsedBytes
        FreePercent = $space.FreePercent
    }
}

function Add-HealthFinding {
    param($List, [string]$Severity, [string]$Area, [string]$Item, [string]$Message)
    $List.Add([pscustomobject]@{
        Severity = $Severity
        Area = $Area
        Item = $Item
        Message = $Message
    }) | Out-Null
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Config file not found: $ConfigPath"
}

$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$customer = Get-ConfigValue $config "customerName" "Customer"
$server = Get-ConfigValue $config "serverName" "localhost"
$jobFilter = Get-ConfigValue $config "jobFilter" "*"
$auditDays = [int](Get-ConfigValue $config "auditDays" 90)
$maxSessions = [int](Get-ConfigValue $config "maxSessions" 300)
$maxRestorePoints = [int](Get-ConfigValue $config "maxRestorePoints" 1000)
$scope = Get-ConfigValue $config "scope" ([pscustomobject]@{})
$auditCutoff = (Get-Date).AddDays(-1 * $auditDays)

$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$safeCustomer = ($customer -replace "[^A-Za-z0-9_.-]", "_")
$runRoot = Join-Path $OutputRoot ("Veeam_Report_{0}_{1}" -f $safeCustomer, $stamp)
New-Item -ItemType Directory -Force -Path $runRoot | Out-Null

try {
    $moduleName = Initialize-VeeamPowerShell
    Write-CollectorLog "Loaded $moduleName"

    $session = $null
    if (Test-CmdletExists "Get-VBRServerSession") {
        try { $session = Get-VBRServerSession -ErrorAction SilentlyContinue } catch { $session = $null }
    }

    if (-not $session -and (Test-CmdletExists "Connect-VBRServer")) {
        Write-CollectorLog "Connecting to VBR server $server"
        Connect-VBRServer -Server $server | Out-Null
        try { $session = Get-VBRServerSession -ErrorAction SilentlyContinue } catch { $session = $null }
    }

    $result = [ordered]@{
        Tool = "Veeam Report Builder"
        ToolVersion = "1.2.0"
        GeneratedAt = (Get-Date).ToString("o")
        CustomerName = $customer
        RequestedServer = $server
        JobFilter = $jobFilter
        AuditDays = $auditDays
        Machine = [pscustomobject]@{
            ComputerName = $env:COMPUTERNAME
            UserName = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
            PowerShellVersion = $PSVersionTable.PSVersion.ToString()
            PSEdition = $PSVersionTable.PSEdition
            VeeamPowerShell = $moduleName
        }
        Session = ConvertTo-FlatObject $session
        Sections = [ordered]@{}
        HealthFindings = @()
        Warnings = @()
    }

    if (Get-ConfigValue $scope "infrastructure" $true) {
        $result.Sections.BackupServerInfo = Invoke-Section "BackupServerInfo" {
            Get-SafeCmdletData "Get-VBRBackupServerInfo" { Get-VBRBackupServerInfo }
        }
        $result.Sections.Servers = Invoke-Section "Servers" {
            Get-SafeCmdletData "Get-VBRServer" { Get-VBRServer }
        }
        $result.Sections.Proxies = Invoke-Section "Proxies" {
            @(
                Get-SafeCmdletData "Get-VBRViProxy" { Get-VBRViProxy }
                Get-SafeCmdletData "Get-VBRHvProxy" { Get-VBRHvProxy }
                Get-SafeCmdletData "Get-VBRComputerFileProxyServer" { Get-VBRComputerFileProxyServer }
            )
        }
        $result.Sections.MountServers = Invoke-Section "MountServers" {
            Get-SafeCmdletData "Get-VBRMountServer" { Get-VBRMountServer }
        }
        $result.Sections.WANAccelerators = Invoke-Section "WANAccelerators" {
            Get-SafeCmdletData "Get-VBRWANAccelerator" { Get-VBRWANAccelerator }
        }
        $result.Sections.Clusters = Invoke-Section "Clusters" {
            Get-SafeCmdletData "Get-VBRServerHveClusterInfo" { Get-VBRServerHveClusterInfo }
        }
        $result.Sections.PreferredNetworks = Invoke-Section "PreferredNetworks" {
            Get-SafeCmdletData "Get-VBRPreferredNetwork" { Get-VBRPreferredNetwork }
        }
        $result.Sections.Locations = Invoke-Section "Locations" {
            Get-SafeCmdletData "Get-VBRLocation" { Get-VBRLocation }
        }
        $result.Sections.StorageLatencyOptions = Invoke-Section "StorageLatencyOptions" {
            Get-SafeCmdletData "Get-VBRStorageLatencyDetectionSettings" { Get-VBRStorageLatencyDetectionSettings }
        }
        $result.Sections.UploadStreamsConfiguration = Invoke-Section "UploadStreamsConfiguration" {
            Get-SafeCmdletData "Get-VBRUploadStream" { Get-VBRUploadStream }
        }
        $result.Sections.Credentials = Invoke-Section "Credentials" {
            if (-not (Test-CmdletExists "Get-VBRCredentials")) { return @() }
            $rows = @()
            foreach ($cred in @(Get-VBRCredentials -ErrorAction SilentlyContinue)) {
                $rows += [pscustomobject]@{
                    Name = Get-PropertyValue $cred @("Name") ""
                    Description = Get-PropertyValue $cred @("Description") ""
                    UserName = Get-PropertyValue $cred @("UserName") ""
                    Type = Get-PropertyValue $cred @("Type") ""
                }
            }
            $rows
        }
        $result.Sections.Licensing = Invoke-Section "Licensing" {
            Get-SafeCmdletData "Get-VBRInstalledLicense" { Get-VBRInstalledLicense }
        }
        $result.Sections.InstanceLicenseSummary = Invoke-Section "InstanceLicenseSummary" {
            Get-SafeCmdletData "Get-VBRInstanceLicenseSummary" { Get-VBRInstanceLicenseSummary }
        }
        $result.Sections.SocketLicenseSummary = Invoke-Section "SocketLicenseSummary" {
            Get-SafeCmdletData "Get-VBRSocketLicenseSummary" { Get-VBRSocketLicenseSummary }
        }
    }

    if (Get-ConfigValue $scope "jobs" $true) {
        $result.Sections.Jobs = Invoke-Section "Jobs" {
            $rows = @()
            $jobQueries = @(
                @{ Cmdlet = "Get-VBRJob"; Kind = "VBRJob" },
                @{ Cmdlet = "Get-VBRComputerBackupJob"; Kind = "ComputerBackupJob" },
                @{ Cmdlet = "Get-VBRBackupCopyJob"; Kind = "BackupCopyJob" },
                @{ Cmdlet = "Get-VBRSureBackupJob"; Kind = "SureBackupJob" },
                @{ Cmdlet = "Get-VBRTapeJob"; Kind = "TapeJob" },
                @{ Cmdlet = "Get-VBRUnstructuredBackupJob"; Kind = "UnstructuredBackupJob"; Fallback = "Get-VBRNASBackupJob" },
                @{ Cmdlet = "Get-VBREntraIDTenantBackupJob"; Kind = "EntraIDBackupJob" },
                @{ Cmdlet = "Get-VBRCDPPolicy"; Kind = "CDPPolicy" }
            )

            foreach ($query in $jobQueries) {
                $cmdletName = $query.Cmdlet
                if (-not (Test-CmdletExists $cmdletName) -and $query.ContainsKey('Fallback') -and (Test-CmdletExists $query.Fallback)) {
                    Add-CollectorWarning "Jobs" ("{0} unavailable; using compatibility fallback {1}." -f $cmdletName, $query.Fallback)
                    $cmdletName = $query.Fallback
                }
                if (-not (Test-CmdletExists $cmdletName)) { continue }
                try {
                    foreach ($job in @(& $cmdletName -WarningAction SilentlyContinue -ErrorAction SilentlyContinue | Where-Object { $_.Name -like $jobFilter } | Sort-Object Name)) {
                        $rows += Get-JobSummary -Job $job -Kind $query.Kind
                    }
                }
                catch {
                    Add-CollectorWarning $cmdletName $_.Exception.Message
                }
            }
            $rows
        }

        $result.Sections.JobDetails = Invoke-Section "JobDetails" {
            if (-not (Test-CmdletExists "Get-VBRJob")) { return @() }
            $details = @()
            foreach ($job in @(Get-VBRJob -WarningAction SilentlyContinue | Where-Object { $_.Name -like $jobFilter } | Sort-Object Name)) {
                $details += Get-JobDetails $job
            }
            $details
        }
        $result.Sections.UnstructuredJobs = @($result.Sections.Jobs | Where-Object { $_.Kind -eq 'UnstructuredBackupJob' })
    }

    if (Get-ConfigValue $scope "repositories" $true) {
        $sobrs = @()
        if (Test-CmdletExists "Get-VBRBackupRepository") {
            try { $sobrs = @(Get-VBRBackupRepository -ScaleOut -ErrorAction SilentlyContinue | Sort-Object Name) } catch { $sobrs = @() }
        }

        $result.Sections.StandardRepositories = Invoke-Section "StandardRepositories" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRBackupRepository") {
                foreach ($repo in @(Get-VBRBackupRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Standard"
                }
            }
            $rows
        }
        $result.Sections.ScaleOutRepositories = Invoke-Section "ScaleOutRepositories" {
            $rows = @()
            foreach ($sobr in $sobrs) {
                $rows += Get-RepositorySummary -Repository $sobr -Tier "Scale-out"
            }
            $rows
        }
        $result.Sections.RepositoryPerformanceExtents = Invoke-Section "RepositoryPerformanceExtents" {
            $rows = @()
            foreach ($sobr in $sobrs) {
                foreach ($extent in @(Get-ScopedCmdletItems -Cmdlet "Get-VBRRepositoryExtent" -Target $sobr -ParameterNames @("Repository", "ScaleOutBackupRepository", "BackupRepository") -WarningSection "RepositoryPerformanceExtents" -Limit 200)) {
                    $repo = Get-PropertyValue $extent @("Repository", "ExtentRepository") $extent
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Performance extent" -Parent $sobr.Name
                }
            }
            $rows
        }
        $result.Sections.RepositoryCapacityExtents = Invoke-Section "RepositoryCapacityExtents" {
            $rows = @()
            foreach ($sobr in $sobrs) {
                foreach ($extent in @(Get-ScopedCmdletItems -Cmdlet "Get-VBRCapacityExtent" -Target $sobr -ParameterNames @("Repository", "ScaleOutBackupRepository", "BackupRepository") -WarningSection "RepositoryCapacityExtents" -Limit 200)) {
                    $repo = Get-PropertyValue $extent @("Repository", "ObjectStorageRepository", "ExtentRepository") $extent
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Capacity extent" -Parent $sobr.Name
                }
            }
            $rows
        }
        $result.Sections.RepositoryArchiveExtents = Invoke-Section "RepositoryArchiveExtents" {
            $rows = @()
            foreach ($sobr in $sobrs) {
                foreach ($extent in @(Get-ScopedCmdletItems -Cmdlet "Get-VBRArchiveExtent" -Target $sobr -ParameterNames @("Repository", "ScaleOutBackupRepository", "BackupRepository") -WarningSection "RepositoryArchiveExtents" -Limit 200)) {
                    $repo = Get-PropertyValue $extent @("Repository", "ArchiveRepository", "ExtentRepository") $extent
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Archive extent" -Parent $sobr.Name
                }
            }
            $rows
        }
        $result.Sections.ObjectStorageRepositories = Invoke-Section "ObjectStorageRepositories" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRObjectStorageRepository") {
                foreach ($repo in @(Get-VBRObjectStorageRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Object storage"
                }
            }
            $rows
        }
        $result.Sections.ExternalRepositories = Invoke-Section "ExternalRepositories" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRExternalRepository") {
                foreach ($repo in @(Get-VBRExternalRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "External"
                }
            }
            $rows
        }
        $result.Sections.ApplicationBackupRepositories = Invoke-Section "ApplicationBackupRepositories" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRApplicationBackupRepository") {
                foreach ($repo in @(Get-VBRApplicationBackupRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Application backup"
                }
            }
            $rows
        }
        $result.Sections.RepositoryMountServerOptions = Invoke-Section "RepositoryMountServerOptions" {
            $rows = @()
            if ((Test-CmdletExists "Get-VBRRepositoryMountServerOptions") -and (Test-CmdletExists "Get-VBRBackupRepository")) {
                foreach ($repo in @(Get-VBRBackupRepository -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -First 200)) {
                    foreach ($option in @(Get-ScopedCmdletItems -Cmdlet "Get-VBRRepositoryMountServerOptions" -Target $repo -ParameterNames @("Repository", "BackupRepository") -WarningSection "RepositoryMountServerOptions" -Limit 20)) {
                        $rows += [pscustomobject]@{
                            Repository = Get-PropertyValue $repo @("Name") ""
                            MountServer = Get-PropertyValue (Get-PropertyValue $option @("MountServer", "Server") $null) @("Name") (Get-PropertyValue $option @("MountServerName") "")
                            TransportMode = Get-PropertyValue $option @("TransportMode") ""
                            IsEnabled = Get-PropertyValue $option @("IsEnabled", "Enabled") $null
                        }
                    }
                }
            }
            $rows
        }
        $result.Sections.Repositories = @(
            @($result.Sections.StandardRepositories)
            @($result.Sections.ScaleOutRepositories)
            @($result.Sections.RepositoryPerformanceExtents)
            @($result.Sections.RepositoryCapacityExtents)
            @($result.Sections.RepositoryArchiveExtents)
            @($result.Sections.ObjectStorageRepositories)
            @($result.Sections.ExternalRepositories)
            @($result.Sections.ApplicationBackupRepositories)
        )
    }

    if (Get-ConfigValue $scope "restorePoints" $true) {
        $result.Sections.Backups = Invoke-Section "Backups" {
            if (-not (Test-CmdletExists "Get-VBRBackup")) { return @() }
            $rows = @()
            foreach ($backup in @(Get-VBRBackup -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -First 300)) {
                $rows += [pscustomobject]@{
                    Name = Get-PropertyValue $backup @("Name") ""
                    Type = Get-PropertyValue $backup @("TypeToString", "JobType", "Type") ""
                    Repository = Get-PropertyValue $backup @("Repository", "TargetRepository") ""
                    ObjectCount = Get-PropertyValue $backup @("ObjectCount", "Count") $null
                    IsEncrypted = Get-PropertyValue $backup @("IsEncrypted", "Encrypted") $null
                    CreationTime = Format-DateTimeValue (Get-PropertyValue $backup @("CreationTime", "CreationTimeUtc") $null)
                }
            }
            $rows
        }
        $result.Sections.BackupFiles = Invoke-Section "BackupFiles" {
            if (-not (Test-CmdletExists "Get-VBRBackup") -or -not (Test-CmdletExists "Get-VBRBackupFile")) { return @() }
            $rows = @()
            foreach ($backup in @(Get-VBRBackup -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -First 80)) {
                foreach ($file in @(Get-VBRBackupFile -Backup $backup -ErrorAction SilentlyContinue | Select-Object -First 5)) {
                    $rows += [pscustomobject]@{
                        Backup = Get-PropertyValue $backup @("Name") ""
                        FileName = Get-PropertyValue $file @("FileName", "Name") ""
                        CreationTime = Format-DateTimeValue (Get-PropertyValue $file @("CreationTime", "CreationTimeUtc") $null)
                        Type = Get-PropertyValue $file @("Type") ""
                        IsEncrypted = Get-PropertyValue $file @("IsEncrypted", "Encrypted") $null
                    }
                    if ($rows.Count -ge 400) { break }
                }
                if ($rows.Count -ge 400) { break }
            }
            $rows
        }
        $result.Sections.EncryptedBackups = Invoke-Section "EncryptedBackups" {
            @($result.Sections.Backups | Where-Object { "$($_.IsEncrypted)" -match 'True' } | Select-Object -First 200)
        }
        $result.Sections.UnstructuredBackups = Invoke-Section "UnstructuredBackups" {
            Get-SafeCmdletData "Get-VBRUnstructuredBackup" { Get-VBRUnstructuredBackup } 200
        }
        $result.Sections.EntraIDBackups = Invoke-Section "EntraIDBackups" {
            Get-SafeCmdletData "Get-VBREntraIDBackup" { Get-VBREntraIDBackup } 200
        }
        $result.Sections.RestorePoints = Invoke-Section "RestorePoints" {
            if (-not (Test-CmdletExists "Get-VBRBackup") -or -not (Test-CmdletExists "Get-VBRRestorePoint")) { return @() }
            $rows = @()
            foreach ($backup in @(Get-VBRBackup -ErrorAction SilentlyContinue | Sort-Object Name)) {
                foreach ($rp in @(Get-VBRRestorePoint -Backup $backup -ErrorAction SilentlyContinue | Where-Object { Test-WithinAuditWindow $_ $auditCutoff } | Sort-Object CreationTime -Descending)) {
                    $rows += [pscustomobject]@{
                        Backup = Get-PropertyValue $backup @("Name") ""
                        Name = Get-PropertyValue $rp @("Name", "VmName") ""
                        CreationTime = Get-PropertyValue $rp @("CreationTime") $null
                        Type = Get-PropertyValue $rp @("Type", "Algorithm") ""
                    }
                    if ($rows.Count -ge $maxRestorePoints) { break }
                }
                if ($rows.Count -ge $maxRestorePoints) { break }
            }
            $rows
        }
    }

    if (Get-ConfigValue $scope "sessions" $true) {
        $result.Sections.BackupSessions = Invoke-Section "BackupSessions" {
            if (Test-CmdletExists "Get-VBRBackupSession") {
                return Get-RecentCmdletData "Get-VBRBackupSession" { Get-VBRBackupSession -ErrorAction SilentlyContinue } $auditCutoff $maxSessions
            }
            @()
        }
        $result.Sections.Sessions = if (@($result.Sections.BackupSessions).Count -gt 0) { @($result.Sections.BackupSessions) } else { Invoke-Section "Sessions" {
            if (Test-CmdletExists "Get-VBRSession") {
                return Get-RecentCmdletData "Get-VBRSession" { Get-VBRSession -ErrorAction SilentlyContinue } $auditCutoff $maxSessions
            }
            @()
        } }
        $result.Sections.RestoreSessions = Invoke-Section "RestoreSessions" {
            Get-RecentCmdletData "Get-VBRRestoreSession" { Get-VBRRestoreSession -ErrorAction SilentlyContinue } $auditCutoff $maxSessions
        }
        $result.Sections.SureBackupSessions = Invoke-Section "SureBackupSessions" {
            Get-RecentCmdletData "Get-VBRSureBackupSession" { Get-VBRSureBackupSession -ErrorAction SilentlyContinue } $auditCutoff 100
        }
        $result.Sections.CopySessions = Invoke-Section "CopySessions" {
            Get-RecentCmdletData "Get-VBRBackupCopySession" { Get-VBRBackupCopySession -ErrorAction SilentlyContinue } $auditCutoff 100
        }
        $result.Sections.CDPSessions = Invoke-Section "CDPSessions" {
            Get-RecentCmdletData "Get-VBRCDPSession" { Get-VBRCDPSession -ErrorAction SilentlyContinue } $auditCutoff 100
        }
        $result.Sections.PluginSessions = Invoke-Section "PluginSessions" {
            Get-RecentCmdletData "Get-VBRPluginBackupSession" { Get-VBRPluginBackupSession -ErrorAction SilentlyContinue } $auditCutoff 100
        }
        $result.Sections.TaskSessions = Invoke-Section "TaskSessions" {
            Get-RecentCmdletData "Get-VBRTaskSession" { Get-VBRTaskSession -ErrorAction SilentlyContinue } $auditCutoff 200
        }
        $result.Sections.ExportLogSessions = Invoke-Section "ExportLogSessions" {
            Get-RecentCmdletData "Get-VBRExportLogSession" { Get-VBRExportLogSession -ErrorAction SilentlyContinue } $auditCutoff 50
        }
    }

    if (Get-ConfigValue $scope "security" $true) {
        $result.Sections.SecurityComplianceResults = Invoke-Section "SecurityComplianceResults" {
            Get-SafeCmdletData "Get-VBRSecurityComplianceAnalyzerResults" { Get-VBRSecurityComplianceAnalyzerResults }
        }
        $result.Sections.SecurityOptions = Invoke-Section "SecurityOptions" {
            Get-SafeCmdletData "Get-VBRSecurityOptions" { Get-VBRSecurityOptions }
        }
        $result.Sections.ConfigurationBackupJob = Invoke-Section "ConfigurationBackupJob" {
            Get-SafeCmdletData "Get-VBRConfigurationBackupJob" { Get-VBRConfigurationBackupJob }
        }
        $result.Sections.BackupServerCertificates = Invoke-Section "BackupServerCertificates" {
            Get-SafeCmdletData "Get-VBRBackupServerCertificate" { Get-VBRBackupServerCertificate }
        }
        $result.Sections.NetworkTrafficRules = Invoke-Section "NetworkTrafficRules" {
            Get-SafeCmdletData "Get-VBRNetworkTrafficRule" { Get-VBRNetworkTrafficRule }
        }
        $result.Sections.MalwareDetectionOptions = Invoke-Section "MalwareDetectionOptions" {
            Get-SafeCmdletData "Get-VBRMalwareDetectionOptions" { Get-VBRMalwareDetectionOptions }
        }
        $result.Sections.HistoryOptions = Invoke-Section "HistoryOptions" {
            Get-SafeCmdletData "Get-VBRHistoryOptions" { Get-VBRHistoryOptions }
        }
        $result.Sections.LinuxTrustedHostPolicy = Invoke-Section "LinuxTrustedHostPolicy" {
            Get-SafeCmdletData "Get-VBRLinuxTrustedHostPolicy" { Get-VBRLinuxTrustedHostPolicy }
        }
        $result.Sections.SyslogServers = Invoke-Section "SyslogServers" {
            Get-SafeCmdletData "Get-VBRSyslogServer" { Get-VBRSyslogServer }
        }
        $result.Sections.SyslogEventFilters = Invoke-Section "SyslogEventFilters" {
            Get-SafeCmdletData "Get-VBRSyslogEventFilter" { Get-VBRSyslogEventFilter }
        }
        $result.Sections.GlobalNotificationOptions = Invoke-Section "GlobalNotificationOptions" {
            Get-SafeCmdletData "Get-VBRNotificationOptions" { Get-VBRNotificationOptions }
        }
        $result.Sections.Roles = Invoke-Section "Roles" {
            Get-SafeCmdletData "Get-VBRRole" { Get-VBRRole }
        }
        $result.Sections.RoleAssignments = Invoke-Section "RoleAssignments" {
            Get-SafeCmdletData "Get-VBRRoleAssignment" { Get-VBRRoleAssignment }
        }
        $result.Sections.Security = @(
            @($result.Sections.SecurityComplianceResults)
            @($result.Sections.SecurityOptions)
            @($result.Sections.ConfigurationBackupJob)
            @($result.Sections.BackupServerCertificates)
            @($result.Sections.NetworkTrafficRules)
            @($result.Sections.MalwareDetectionOptions)
        )
    }

    if (Get-ConfigValue $scope "tapeCloud" $true) {
        $result.Sections.TapeServers = Invoke-Section "TapeServers" {
            Get-SafeCmdletData "Get-VBRTapeServer" { Get-VBRTapeServer }
        }
        $result.Sections.TapeLibraries = Invoke-Section "TapeLibraries" {
            Get-SafeCmdletData "Get-VBRTapeLibrary" { Get-VBRTapeLibrary }
        }
        $result.Sections.TapeDrives = Invoke-Section "TapeDrives" {
            Get-SafeCmdletData "Get-VBRTapeDrive" { Get-VBRTapeDrive }
        }
        $result.Sections.TapeMediaPools = Invoke-Section "TapeMediaPools" {
            Get-SafeCmdletData "Get-VBRTapeMediaPool" { Get-VBRTapeMediaPool }
        }
        $result.Sections.TapeVaults = Invoke-Section "TapeVaults" {
            Get-SafeCmdletData "Get-VBRTapeVault" { Get-VBRTapeVault }
        }
        $result.Sections.TapeJobs = Invoke-Section "TapeJobs" {
            Get-SafeCmdletData "Get-VBRTapeJob" { Get-VBRTapeJob }
        }
        $result.Sections.CloudGateways = Invoke-Section "CloudGateways" {
            Get-SafeCmdletData "Get-VBRCloudGateway" { Get-VBRCloudGateway }
        }
        $result.Sections.CloudTenants = Invoke-Section "CloudTenants" {
            Get-SafeCmdletData "Get-VBRCloudTenant" { Get-VBRCloudTenant }
        }
        $result.Sections.CloudProviders = Invoke-Section "CloudProviders" {
            Get-SafeCmdletData "Get-VBRCloudProvider" { Get-VBRCloudProvider }
        }
        $result.Sections.EntraIDTenants = Invoke-Section "EntraIDTenants" {
            Get-SafeCmdletData "Get-VBREntraIDTenant" { Get-VBREntraIDTenant }
        }
        $result.Sections.EntraIDJobs = Invoke-Section "EntraIDJobs" {
            Get-SafeCmdletData "Get-VBREntraIDTenantBackupJob" { Get-VBREntraIDTenantBackupJob }
        }
        $result.Sections.TapeAndCloud = @(
            @($result.Sections.TapeServers)
            @($result.Sections.TapeLibraries)
            @($result.Sections.TapeMediaPools)
            @($result.Sections.CloudGateways)
            @($result.Sections.CloudTenants)
            @($result.Sections.CloudProviders)
        )
    }

    if (Get-ConfigValue $scope "commandInventory" $false) {
        $result.Sections.CmdletInventory = Invoke-Section "CmdletInventory" {
            @(Get-Command -Name "Get-VBR*" -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object Name, Source, Version)
        }
    }

    $findings = New-Object System.Collections.Generic.List[object]
    foreach ($job in @($result.Sections.Jobs)) {
        $status = "$($job.LatestResult)"
        if ($status -match "Failed") { Add-HealthFinding $findings "Critical" "Jobs" $job.Name "Latest result is Failed." }
        elseif ($status -match "Warning") { Add-HealthFinding $findings "Warning" "Jobs" $job.Name "Latest result is Warning." }
        if ("$($job.IsScheduleEnabled)" -match "False") { Add-HealthFinding $findings "Warning" "Jobs" $job.Name "Schedule is disabled." }
    }
    foreach ($repo in @($result.Sections.Repositories)) {
        if ($null -ne $repo.FreePercent -and [double]$repo.FreePercent -lt 10) {
            Add-HealthFinding $findings "Critical" "Repositories" $repo.Name ("Free space is {0}%." -f $repo.FreePercent)
        }
        elseif ($null -ne $repo.FreePercent -and [double]$repo.FreePercent -lt 20) {
            Add-HealthFinding $findings "Warning" "Repositories" $repo.Name ("Free space is {0}%." -f $repo.FreePercent)
        }
        if ("$($repo.IsUnavailable)" -match "True") {
            Add-HealthFinding $findings "Critical" "Repositories" $repo.Name "Repository is unavailable."
        }
    }

    $result.HealthFindings = if ($findings.Count -gt 0) { $findings.ToArray() } else { @() }
    $result.Warnings = if ($script:Warnings.Count -gt 0) { $script:Warnings.ToArray() } else { @() }

    $jsonPath = Join-Path $runRoot "veeam_report_data.json"
    $metadataPath = Join-Path $runRoot "collector_metadata.json"
    $logPath = Join-Path $runRoot "collector_log.txt"
    $result | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
    $script:LogLines | Set-Content -LiteralPath $logPath -Encoding UTF8
    [pscustomobject]@{
        CustomerName = $customer
        GeneratedAt = (Get-Date).ToString("o")
        OutputFolder = $runRoot
        JsonFile = "veeam_report_data.json"
        LogFile = "collector_log.txt"
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metadataPath -Encoding UTF8
}
catch {
    Add-CollectorWarning "Fatal" $_.Exception.Message
    $failure = [ordered]@{
        Tool = "Veeam Report Builder"
        ToolVersion = "1.2.0"
        GeneratedAt = (Get-Date).ToString("o")
        CustomerName = $customer
        RequestedServer = $server
        Failed = $true
        Error = $_.Exception.Message
        Warnings = if ($script:Warnings.Count -gt 0) { $script:Warnings.ToArray() } else { @() }
    }
    $jsonPath = Join-Path $runRoot "veeam_report_data.json"
    $logPath = Join-Path $runRoot "collector_log.txt"
    $failure | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
    $script:LogLines | Set-Content -LiteralPath $logPath -Encoding UTF8
}
finally {
    $zipPath = Join-Path (Split-Path -Parent $runRoot) ("Veeam_Report_Return_{0}_{1}.zip" -f $safeCustomer, $stamp)
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    try {
        Compress-Archive -Path (Join-Path $runRoot "*") -DestinationPath $zipPath -CompressionLevel NoCompression -Force
    }
    catch {
        try {
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::CreateFromDirectory($runRoot, $zipPath, [System.IO.Compression.CompressionLevel]::NoCompression, $false)
        }
        catch {
            Add-CollectorWarning "Zip" $_.Exception.Message
        }
    }
    Write-CollectorLog "Output folder: $runRoot"
    if (Test-Path -LiteralPath $zipPath) {
        Write-CollectorLog "Return ZIP: $zipPath"
    } else {
        Write-CollectorLog "Return ZIP: FAILED - no ZIP was created"
        exit 1
    }
}
`;

function qs(id) { return document.getElementById(id); }

const els = {
  versionBadge: qs('versionBadge'),
  customerName: qs('customerName'),
  serverName: qs('serverName'),
  jobFilter: qs('jobFilter'),
  auditDays: qs('auditDays'),
  maxSessions: qs('maxSessions'),
  maxRestorePoints: qs('maxRestorePoints'),
  downloadPackage: qs('downloadPackage'),
  downloadDocx: qs('downloadDocx'),
  fileInput: qs('fileInput'),
  jsonInput: qs('jsonInput'),
  loadSample: qs('loadSample'),
  clearData: qs('clearData'),
  packageStatus: qs('packageStatus'),
  importStatus: qs('importStatus'),
  summaryCards: qs('summaryCards'),
  findings: qs('findings'),
  sectionPreview: qs('sectionPreview')
};

els.versionBadge.textContent = `v${APP_VERSION}`;

let importedData = null;

const SAMPLE_DATA = {
  Tool: 'Veeam Report Builder',
  ToolVersion: APP_VERSION,
  GeneratedAt: new Date().toISOString(),
  CustomerName: 'Sample Customer',
  RequestedServer: 'vbr01',
  Machine: { ComputerName: 'VBR01', PowerShellVersion: '7.6.3', VeeamPowerShell: 'Veeam.Backup.PowerShell' },
  Sections: {
    Licensing: [
      { Type: 'Universal License', Status: 'Active', ExpirationDate: '2027-01-01T00:00:00Z', LicensedInstances: 250 }
    ],
    Jobs: [
      { Name: 'Daily VMware Backup', Kind: 'VBRJob', Type: 'VMware Backup', IsScheduleEnabled: true, ScheduleType: 'Daily', NextRun: '2026-08-24T01:00:00', DailySchedule: 'Time=01:00; WeekDays=Mon-Fri', BackupWindow: 'Enabled=True; From=20:00; To=06:00', RetryPolicy: 'Enabled=True; RetryTimes=3', LatestResult: 'Success', Repository: 'Repo01' },
      { Name: 'Critical SQL Backup', Kind: 'BackupCopyJob', Type: 'Backup Copy', IsScheduleEnabled: true, ScheduleType: 'Periodic', NextRun: '2026-08-23T09:00:00', PeriodicSchedule: 'Period=4; Unit=Hours', RetryPolicy: 'Enabled=True; RetryTimes=5', LatestResult: 'Warning', Repository: 'SOBR01' },
      { Name: 'Legacy File Backup', Kind: 'UnstructuredBackupJob', Type: 'File Share', IsScheduleEnabled: false, ScheduleType: 'Manual', NextRun: '', LatestResult: 'Failed', Repository: 'Repo02' }
    ],
    StandardRepositories: [
      { Name: 'Repo01', Tier: 'Standard', Type: 'WinLocal', Provider: 'Direct', Path: 'D:\\Backups', Host: 'vbr01', FreePercent: 41.2, TotalBytes: 10995116277760, FreeBytes: 4535485464576, UsedBytes: 6460 * 1024 * 1024 * 1024, IsUnavailable: false, IsImmutabilitySupported: false },
      { Name: 'Repo02', Tier: 'Standard', Type: 'LinuxLocal', Provider: 'XFS', Path: '/repo02', Host: 'repo02', FreePercent: 8.4, TotalBytes: 5497558138880, FreeBytes: 461794883584, UsedBytes: 5035763255296, IsUnavailable: false, IsImmutabilitySupported: true, IsImmutabilityEnabled: true }
    ],
    ScaleOutRepositories: [
      { Name: 'SOBR01', Tier: 'Scale-out', Type: 'ScaleOut', Provider: 'SOBR', Path: '', Host: 'vbr01', FreePercent: 27.5, TotalBytes: 21990232555520, FreeBytes: 6047313952768, UsedBytes: 159429185, IsUnavailable: false }
    ],
    RepositoryPerformanceExtents: [
      { Name: 'PerfExtent01', Tier: 'Performance extent', Parent: 'SOBR01', Type: 'LinuxLocal', Path: '/repo03', Host: 'repo03', FreePercent: 32.1, TotalBytes: 8796093022208, FreeBytes: 2825744887808 }
    ],
    RepositoryCapacityExtents: [
      { Name: 'CapacityExtent01', Tier: 'Capacity extent', Parent: 'SOBR01', Type: 'ObjectStorage', Provider: 'Azure Blob', FreePercent: '', TotalBytes: '', FreeBytes: '' }
    ],
    ObjectStorageRepositories: [
      { Name: 'AzureBlob01', Tier: 'Object storage', Type: 'AzureBlob', Provider: 'Azure Blob', Path: 'container://veeam-capacity', Host: 'Azure', IsUnavailable: false }
    ],
    Repositories: [
      { Name: 'Repo01', Tier: 'Standard', Type: 'WinLocal', FreePercent: 41.2, TotalBytes: 10995116277760, FreeBytes: 4535485464576 },
      { Name: 'Repo02', Tier: 'Standard', Type: 'LinuxLocal', FreePercent: 8.4, TotalBytes: 5497558138880, FreeBytes: 461794883584 },
      { Name: 'SOBR01', Tier: 'Scale-out', Type: 'ScaleOut', FreePercent: 27.5, TotalBytes: 21990232555520, FreeBytes: 6047313952768 }
    ],
    Backups: [
      { Name: 'Daily VMware Backup', Type: 'Forward Incremental', Repository: 'Repo01', ObjectCount: 24, IsEncrypted: false, CreationTime: new Date().toISOString() },
      { Name: 'Critical SQL Backup', Type: 'Backup Copy', Repository: 'SOBR01', ObjectCount: 8, IsEncrypted: true, CreationTime: new Date().toISOString() }
    ],
    BackupSessions: [
      { Name: 'Daily VMware Backup', Result: 'Success', EndTime: new Date().toISOString() },
      { Name: 'Critical SQL Backup', Result: 'Warning', EndTime: new Date().toISOString() }
    ],
    RestorePoints: [
      { Backup: 'Daily VMware Backup', Name: 'APP01', CreationTime: new Date().toISOString(), Type: 'Increment' }
    ],
    SecurityComplianceResults: [
      { Name: 'MFA on console', Status: 'Passed', Severity: 'Info', Message: 'Enabled' },
      { Name: 'Immutable Linux repository', Status: 'Warning', Severity: 'Warning', Message: 'Repo01 does not support immutability' }
    ]
  },
  HealthFindings: [
    { Severity: 'Warning', Area: 'Jobs', Item: 'Critical SQL Backup', Message: 'Latest result is Warning.' },
    { Severity: 'Critical', Area: 'Jobs', Item: 'Legacy File Backup', Message: 'Latest result is Failed.' },
    { Severity: 'Critical', Area: 'Repositories', Item: 'Repo02', Message: 'Free space is 8.4%.' }
  ],
  Warnings: [
    { Section: 'CloudGateways', Message: 'Get-VBRCloudGateway unavailable without Cloud Connect licensing.' }
  ]
};

function readConfig() {
  return {
    customerName: els.customerName.value.trim() || 'Customer',
    serverName: els.serverName.value.trim() || 'localhost',
    jobFilter: els.jobFilter.value.trim() || '*',
    auditDays: Number(els.auditDays.value || 90),
    maxSessions: Number(els.maxSessions.value || 300),
    maxRestorePoints: Number(els.maxRestorePoints.value || 1000),
    generatedBy: 'Veeam Report Builder',
    generatedAt: new Date().toISOString(),
    scope: {
      infrastructure: qs('collectInfrastructure').checked,
      jobs: qs('collectJobs').checked,
      repositories: qs('collectRepositories').checked,
      restorePoints: qs('collectRestorePoints').checked,
      sessions: qs('collectSessions').checked,
      security: qs('collectSecurity').checked,
      tapeCloud: qs('collectTapeCloud').checked,
      commandInventory: qs('collectCommandInventory').checked
    }
  };
}

function safeName(value) {
  const normalized = String(value || 'Customer')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  const cleaned = normalized
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_\-.]+|[_\-.]+$/g, '')
    .slice(0, 80);
  return cleaned || 'Customer';
}

function showStatus(el, message, ok) {
  const tone = ok === true ? 'ok' : ok === false ? 'bad' : ok || 'ok';
  el.textContent = message;
  el.className = `status show ${tone}`;
}

function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}

function bytesToText(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

function write16(view, offset, value) { view.setUint16(offset, value, true); }
function write32(view, offset, value) { view.setUint32(offset, value >>> 0, true); }

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function makeStoredZip(files) {
  const localParts = [];
  const centralParts = [];
  const now = dosDateTime();
  let offset = 0;

  for (const file of files) {
    const nameBytes = utf8Bytes(file.name.replace(/\\/g, '/'));
    const data = file.data instanceof Uint8Array ? file.data : utf8Bytes(String(file.data));
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    write32(lv, 0, 0x04034b50);
    write16(lv, 4, 20);
    write16(lv, 6, 0x0800);
    write16(lv, 8, 0);
    write16(lv, 10, now.dosTime);
    write16(lv, 12, now.dosDate);
    write32(lv, 14, crc);
    write32(lv, 18, data.length);
    write32(lv, 22, data.length);
    write16(lv, 26, nameBytes.length);
    write16(lv, 28, 0);
    local.set(nameBytes, 30);
    localParts.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    write32(cv, 0, 0x02014b50);
    write16(cv, 4, 20);
    write16(cv, 6, 20);
    write16(cv, 8, 0x0800);
    write16(cv, 10, 0);
    write16(cv, 12, now.dosTime);
    write16(cv, 14, now.dosDate);
    write32(cv, 16, crc);
    write32(cv, 20, data.length);
    write32(cv, 24, data.length);
    write16(cv, 28, nameBytes.length);
    write16(cv, 30, 0);
    write16(cv, 32, 0);
    write16(cv, 34, 0);
    write16(cv, 36, 0);
    write32(cv, 38, 0);
    write32(cv, 42, offset);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }

  const centralDir = concatBytes(centralParts);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  write32(ev, 0, 0x06054b50);
  write16(ev, 8, files.length);
  write16(ev, 10, files.length);
  write32(ev, 12, centralDir.length);
  write32(ev, 16, offset);
  write16(ev, 20, 0);

  return concatBytes([...localParts, centralDir, end]);
}

function parseStoredZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50) throw new Error('Not a readable ZIP file.');
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const fileNameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    if (flags & 0x0008) throw new Error('ZIP uses data descriptors. Import veeam_report_data.json directly.');
    if (method !== 0) throw new Error('ZIP is compressed. Import the generated NoCompression return ZIP or loose veeam_report_data.json.');
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLength + extraLength;
    const dataEnd = dataStart + compressedSize;
    const name = bytesToText(bytes.slice(nameStart, nameStart + fileNameLength));
    if (!name.endsWith('/')) files.set(name, bytes.slice(dataStart, dataEnd));
    offset = dataEnd;
  }
  return files;
}

function assertCollectorZip(zipBytes) {
  const required = [
    'Run-VeeamCollector.cmd',
    'Collect-VeeamInventory.ps1',
    'collector-config.json',
    'README.txt'
  ];
  const start = zipBytes.byteOffset || 0;
  const end = start + zipBytes.byteLength;
  const files = parseStoredZip(zipBytes.buffer.slice(start, end));
  for (const name of required) {
    const content = files.get(name);
    if (!content || !content.length) {
      throw new Error(`ZIP validation failed: missing or empty ${name}`);
    }
  }
}

function downloadBlob(data, name, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  if (typeof navigator !== 'undefined' && typeof navigator.msSaveOrOpenBlob === 'function') {
    navigator.msSaveOrOpenBlob(blob, name);
    return;
  }
  const a = document.createElement('a');
  const objectUrl = URL.createObjectURL(blob);
  if (!objectUrl.startsWith('blob:')) throw new Error('Unexpected download URL scheme.');
  a.href = objectUrl;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
    a.remove();
  }, 60000);
}

function buildCmd() {
  return String.raw`@echo off
setlocal EnableExtensions
set "SCRIPT_DIR=%~dp0"
set "CONFIG=%SCRIPT_DIR%collector-config.json"
set "OUTPUT_ROOT=%SCRIPT_DIR%Veeam_Report_Output"

if not exist "%CONFIG%" (
  echo [FATAL] collector-config.json not found next to this CMD.
  exit /b 1
)

where pwsh.exe >nul 2>nul
if %ERRORLEVEL%==0 (
  set "PS_EXE=pwsh.exe"
) else (
  set "PS_EXE=powershell.exe"
)

echo Using %PS_EXE%
echo Output root: %OUTPUT_ROOT%
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%Collect-VeeamInventory.ps1" -ConfigPath "%CONFIG%" -OutputRoot "%OUTPUT_ROOT%"
set "EXITCODE=%ERRORLEVEL%"
echo.
if "%EXITCODE%"=="0" (
  echo Collector finished. Send back the Veeam_Report_Return_*.zip file created under:
  echo %OUTPUT_ROOT%
) else (
  echo Collector exited with code %EXITCODE%. Send back the output folder/ZIP if one was created.
)
pause
exit /b %EXITCODE%
`;
}

function buildReadme(config) {
  return `Veeam Report Builder customer collector

Customer: ${config.customerName}
VBR server: ${config.serverName}
Generated: ${config.generatedAt}

Instructions
1. Extract this ZIP on the Veeam Backup & Replication server.
2. Right-click Run-VeeamCollector.cmd and run as Administrator if required by the Veeam install.
3. The collector loads Veeam.Backup.PowerShell, or the legacy VeeamPSSnapin if that is what the server exposes.
4. It runs read-only Veeam Get-* collection commands and writes output under Veeam_Report_Output.
5. Send back the generated Veeam_Report_Return_*.zip file.

Notes
- No third-party PowerShell modules are required.
- No base64 or EncodedCommand wrapper is used.
- If PowerShell 7 is installed, the wrapper prefers pwsh.exe. Otherwise it uses Windows PowerShell.
- VBR 13 requires PowerShell 7 for Veeam PowerShell.
- The report remains fully client-side; imported customer data stays in the browser unless you export it yourself.
`;
}

function setPackageButtonState(isBusy) {
  els.downloadPackage.disabled = isBusy;
  els.downloadPackage.setAttribute('aria-busy', isBusy ? 'true' : 'false');
  els.downloadPackage.textContent = isBusy ? 'Generating Collector ZIP…' : 'Download Collector ZIP';
}

async function downloadPackage() {
  if (els.downloadPackage.disabled) return;
  try {
    setPackageButtonState(true);
    showStatus(els.packageStatus, 'Generating collector ZIP…', 'info');
    const config = readConfig();
    const customer = safeName(config.customerName);
    const files = [
      { name: 'Run-VeeamCollector.cmd', data: buildCmd() },
      { name: 'Collect-VeeamInventory.ps1', data: COLLECTOR_PS1.trimStart() },
      { name: 'collector-config.json', data: JSON.stringify(config, null, 2) },
      { name: 'README.txt', data: buildReadme(config) }
    ];
    const zip = makeStoredZip(files);
    assertCollectorZip(zip);
    const fileName = `Veeam_Report_Collector_${customer}.zip`;
    downloadBlob(zip, fileName, 'application/zip');
    showStatus(els.packageStatus, `Collector ZIP ready: ${fileName}`, true);
  } catch (err) {
    showStatus(els.packageStatus, `Failed to generate ZIP. ${err.message}. Try reloading the page and downloading again.`, false);
  } finally {
    setPackageButtonState(false);
  }
}

function normalizeArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function getSections(data) {
  return data && data.Sections ? data.Sections : {};
}

function getSectionRows(sections, ...names) {
  for (const name of names.flat()) {
    const rows = normalizeArray(sections[name]);
    if (rows.length) return rows;
  }
  return [];
}

function importDataObject(data) {
  importedData = data;
  els.jsonInput.value = JSON.stringify(data, null, 2);
  render();
  showStatus(els.importStatus, 'Data imported.', true);
}

function importText(text) {
  const data = JSON.parse(text);
  importDataObject(data);
}

async function importFile(file) {
  try {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      const files = parseStoredZip(await file.arrayBuffer());
      let selected = null;
      for (const [name, bytes] of files.entries()) {
        if (name.toLowerCase().endsWith('veeam_report_data.json')) {
          selected = bytes;
          break;
        }
      }
      if (!selected) throw new Error('veeam_report_data.json was not found in the ZIP.');
      importText(bytesToText(selected));
    } else {
      importText(await file.text());
    }
  } catch (err) {
    showStatus(els.importStatus, `Import failed: ${err.message}`, false);
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function byteSize(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let size = n;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit ? 2 : 0)} ${units[unit]}`;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

function formatBoolean(value) {
  if (value === null || value === undefined || value === '') return '';
  return value === true || String(value).toLowerCase() === 'true' ? 'Yes' : value === false || String(value).toLowerCase() === 'false' ? 'No' : String(value);
}

function formatPercent(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(1)}%` : String(value);
}

function severityClass(sev) {
  const s = String(sev || '').toLowerCase();
  if (s.includes('critical') || s.includes('failed') || s.includes('error')) return 'bad';
  if (s.includes('warning')) return 'warn';
  return 'ok';
}

function getColumnValue(row, column) {
  return typeof column.value === 'function' ? column.value(row) : row?.[column.key];
}

function formatCellValue(row, column) {
  const raw = getColumnValue(row, column);
  switch (column.type) {
    case 'bytes': return byteSize(raw);
    case 'date': return formatDate(raw);
    case 'bool': return formatBoolean(raw);
    case 'percent': return formatPercent(raw);
    default: return raw ?? '';
  }
}

function inferColumns(rows, maxColumns = 6) {
  const sample = rows.find(row => row && typeof row === 'object') || {};
  return Object.keys(sample)
    .filter(key => !/password|secret|token|credential/i.test(key))
    .slice(0, maxColumns)
    .map(key => ({ label: key.replace(/([a-z])([A-Z])/g, '$1 $2'), key }));
}

const REPOSITORY_SECTION_SPECS = [
  ['StandardRepositories', 'Standard Backup Repositories'],
  ['ScaleOutRepositories', 'Scale-out Backup Repositories'],
  ['RepositoryPerformanceExtents', 'Performance Extents'],
  ['RepositoryCapacityExtents', 'Capacity Extents'],
  ['RepositoryArchiveExtents', 'Archive Extents'],
  ['ObjectStorageRepositories', 'Object-storage Repositories'],
  ['ExternalRepositories', 'External Repositories'],
  ['ApplicationBackupRepositories', 'Application Backup Repositories'],
  ['RepositoryMountServerOptions', 'Repository Mount-server Options']
];

const SECTION_METADATA = {
  Jobs: {
    title: 'Job Scheduling',
    columns: [
      { label: 'Name', key: 'Name' },
      { label: 'Kind', key: 'Kind' },
      { label: 'Type', key: 'Type' },
      { label: 'Enabled', key: 'IsScheduleEnabled', type: 'bool' },
      { label: 'Schedule Type', key: 'ScheduleType' },
      { label: 'Next Run', key: 'NextRun', type: 'date' },
      { label: 'Timing', value: row => row.DailySchedule || row.MonthlySchedule || row.PeriodicSchedule || row.ScheduleSummary || '' },
      { label: 'Backup Window', key: 'BackupWindow' },
      { label: 'Retry', key: 'RetryPolicy' },
      { label: 'Result', key: 'LatestResult', severity: true },
      { label: 'Repository', key: 'Repository' }
    ],
    limit: 200
  },
  Licensing: {
    title: 'Installed License',
    columns: [
      { label: 'Type', key: 'Type' },
      { label: 'Status', key: 'Status', severity: true },
      { label: 'Edition', key: 'Edition' },
      { label: 'Expiration', key: 'ExpirationDate', type: 'date' },
      { label: 'Instances', key: 'LicensedInstances' },
      { label: 'Sockets', key: 'LicensedSockets' }
    ]
  },
  InstanceLicenseSummary: { title: 'Instance License Summary' },
  SocketLicenseSummary: { title: 'Socket License Summary' },
  BackupServerInfo: { title: 'Backup Server Info' },
  Servers: { title: 'Managed Servers' },
  Proxies: { title: 'Proxies' },
  MountServers: { title: 'Mount Servers' },
  WANAccelerators: { title: 'WAN Accelerators' },
  Clusters: { title: 'High Availability Clusters' },
  PreferredNetworks: { title: 'Preferred Networks' },
  Locations: { title: 'Locations' },
  StorageLatencyOptions: { title: 'Storage Latency Options' },
  UploadStreamsConfiguration: { title: 'Upload Streams Configuration' },
  Backups: {
    title: 'Backups',
    columns: [
      { label: 'Name', key: 'Name' },
      { label: 'Type', key: 'Type' },
      { label: 'Repository', key: 'Repository' },
      { label: 'Objects', key: 'ObjectCount' },
      { label: 'Encrypted', key: 'IsEncrypted', type: 'bool' },
      { label: 'Created', key: 'CreationTime', type: 'date' }
    ],
    limit: 200
  },
  BackupFiles: {
    title: 'Backup Files',
    columns: [
      { label: 'Backup', key: 'Backup' },
      { label: 'File', key: 'FileName' },
      { label: 'Type', key: 'Type' },
      { label: 'Encrypted', key: 'IsEncrypted', type: 'bool' },
      { label: 'Created', key: 'CreationTime', type: 'date' }
    ]
  },
  EncryptedBackups: { title: 'Encrypted Backups' },
  UnstructuredBackups: { title: 'Unstructured Backups' },
  UnstructuredJobs: { title: 'Unstructured Backup Jobs' },
  BackupSessions: { title: 'Recent Backup Sessions' },
  Sessions: { title: 'Recent Sessions' },
  RestoreSessions: { title: 'Recent Restore Sessions' },
  SureBackupSessions: { title: 'SureBackup Sessions' },
  CopySessions: { title: 'Copy / Move Sessions' },
  CDPSessions: { title: 'CDP Sessions' },
  PluginSessions: { title: 'Plugin Sessions' },
  TaskSessions: { title: 'Task Sessions' },
  ExportLogSessions: { title: 'Export Log Sessions' },
  RestorePoints: {
    title: 'Restore Points',
    columns: [
      { label: 'Backup', key: 'Backup' },
      { label: 'Name', key: 'Name' },
      { label: 'Creation Time', key: 'CreationTime', type: 'date' },
      { label: 'Type', key: 'Type' }
    ],
    limit: 200
  },
  SecurityComplianceResults: { title: 'Security Compliance Results' },
  SecurityOptions: { title: 'Security Options' },
  ConfigurationBackupJob: { title: 'Configuration Backup Job' },
  BackupServerCertificates: { title: 'Certificates' },
  NetworkTrafficRules: { title: 'Traffic Rules' },
  MalwareDetectionOptions: { title: 'Malware Options' },
  HistoryOptions: { title: 'History Options' },
  LinuxTrustedHostPolicy: { title: 'Linux Trusted-host Policy' },
  SyslogServers: { title: 'Syslog Servers' },
  SyslogEventFilters: { title: 'Syslog Event Filters' },
  GlobalNotificationOptions: { title: 'Global Notification Options' },
  Roles: { title: 'Roles' },
  RoleAssignments: { title: 'Role Assignments' },
  TapeServers: { title: 'Tape Servers' },
  TapeLibraries: { title: 'Tape Libraries' },
  TapeDrives: { title: 'Tape Drives' },
  TapeMediaPools: { title: 'Tape Media Pools' },
  TapeVaults: { title: 'Tape Vaults' },
  TapeJobs: { title: 'Tape Jobs' },
  CloudGateways: { title: 'Cloud Gateways' },
  CloudTenants: { title: 'Cloud Tenants' },
  CloudProviders: { title: 'Cloud Providers' },
  EntraIDTenants: { title: 'Entra ID Tenants' },
  EntraIDJobs: { title: 'Entra ID Jobs' },
  EntraIDBackups: { title: 'Entra ID Backups' },
  Credentials: { title: 'Credentials' },
  CmdletInventory: { title: 'Cmdlet Inventory' }
};

const SECTION_ORDER = [
  'Licensing',
  'InstanceLicenseSummary',
  'SocketLicenseSummary',
  'BackupServerInfo',
  'Servers',
  'Proxies',
  'MountServers',
  'WANAccelerators',
  'Clusters',
  'PreferredNetworks',
  'Locations',
  'StorageLatencyOptions',
  'UploadStreamsConfiguration',
  'Backups',
  'BackupFiles',
  'EncryptedBackups',
  'UnstructuredBackups',
  'UnstructuredJobs',
  'BackupSessions',
  'Sessions',
  'RestoreSessions',
  'SureBackupSessions',
  'CopySessions',
  'CDPSessions',
  'PluginSessions',
  'TaskSessions',
  'ExportLogSessions',
  'RestorePoints',
  'SecurityComplianceResults',
  'SecurityOptions',
  'ConfigurationBackupJob',
  'BackupServerCertificates',
  'NetworkTrafficRules',
  'MalwareDetectionOptions',
  'HistoryOptions',
  'LinuxTrustedHostPolicy',
  'SyslogServers',
  'SyslogEventFilters',
  'GlobalNotificationOptions',
  'Roles',
  'RoleAssignments',
  'TapeServers',
  'TapeLibraries',
  'TapeDrives',
  'TapeMediaPools',
  'TapeVaults',
  'TapeJobs',
  'CloudGateways',
  'CloudTenants',
  'CloudProviders',
  'EntraIDTenants',
  'EntraIDJobs',
  'EntraIDBackups',
  'Credentials',
  'CmdletInventory'
];

function makeSectionSpec(key, rows, override = {}) {
  const metadata = SECTION_METADATA[key] || {};
  return {
    key,
    title: override.title || metadata.title || key.replace(/([a-z])([A-Z])/g, '$1 $2'),
    rows,
    columns: override.columns || metadata.columns || inferColumns(rows),
    limit: override.limit || metadata.limit || 60
  };
}

function getRepositorySectionSpecs(sections) {
  const specs = REPOSITORY_SECTION_SPECS
    .map(([key, title]) => {
      const rows = normalizeArray(sections[key]);
      if (!rows.length) return null;
      return makeSectionSpec(key, rows, {
        title,
        columns: key === 'RepositoryMountServerOptions'
          ? [
              { label: 'Repository', key: 'Repository' },
              { label: 'Mount Server', key: 'MountServer' },
              { label: 'Transport Mode', key: 'TransportMode' },
              { label: 'Enabled', key: 'IsEnabled', type: 'bool' }
            ]
          : [
              { label: 'Name', key: 'Name' },
              { label: 'Tier', key: 'Tier' },
              { label: 'Parent', key: 'Parent' },
              { label: 'Type', key: 'Type' },
              { label: 'Provider', key: 'Provider' },
              { label: 'Path', key: 'Path' },
              { label: 'Host', key: 'Host' },
              { label: 'Unavailable', key: 'IsUnavailable', type: 'bool' },
              { label: 'Maintenance', key: 'IsMaintenanceMode', type: 'bool' },
              { label: 'Immutable', key: 'IsImmutabilityEnabled', type: 'bool' },
              { label: 'Free %', key: 'FreePercent', type: 'percent' },
              { label: 'Free', key: 'FreeBytes', type: 'bytes' },
              { label: 'Used', key: 'UsedBytes', type: 'bytes' },
              { label: 'Total', key: 'TotalBytes', type: 'bytes' }
            ],
        limit: 200
      });
    })
    .filter(Boolean);

  if (specs.length) return specs;
  const legacyRows = normalizeArray(sections.Repositories);
  return legacyRows.length ? [makeSectionSpec('Repositories', legacyRows, {
    title: 'Repositories',
    columns: [
      { label: 'Name', key: 'Name' },
      { label: 'Tier', key: 'Tier' },
      { label: 'Parent', key: 'Parent' },
      { label: 'Type', key: 'Type' },
      { label: 'Free %', key: 'FreePercent', type: 'percent' },
      { label: 'Free', key: 'FreeBytes', type: 'bytes' },
      { label: 'Total', key: 'TotalBytes', type: 'bytes' }
    ],
    limit: 200
  })] : [];
}

function buildReportSectionSpecs(data) {
  const sections = getSections(data);
  const specs = [];
  const used = new Set();
  const jobs = normalizeArray(sections.Jobs);
  if (jobs.length) {
    specs.push(makeSectionSpec('Jobs', jobs));
    used.add('Jobs');
  }

  for (const spec of getRepositorySectionSpecs(sections)) {
    specs.push(spec);
    used.add(spec.key);
  }
  if (used.has('StandardRepositories')) used.add('Repositories');

  for (const key of SECTION_ORDER) {
    if (used.has(key)) continue;
    if (key === 'Sessions' && normalizeArray(sections.BackupSessions).length) continue;
    if ((key === 'UnstructuredJobs' || key === 'EntraIDJobs') && !normalizeArray(sections[key]).length) continue;
    const rows = normalizeArray(sections[key]);
    if (!rows.length) continue;
    specs.push(makeSectionSpec(key, rows));
    used.add(key);
  }

  for (const [key, value] of Object.entries(sections)) {
    if (used.has(key) || ['Repositories', 'Security', 'TapeAndCloud'].includes(key)) continue;
    const rows = normalizeArray(value);
    if (!rows.length) continue;
    specs.push(makeSectionSpec(key, rows));
  }

  return specs;
}

function deriveSummaryCards(data) {
  const sections = getSections(data);
  const jobs = normalizeArray(sections.Jobs);
  const findings = normalizeArray(data.HealthFindings);
  const warnings = normalizeArray(data.Warnings);
  const repositoryRows = getRepositorySectionSpecs(sections).flatMap(spec => spec.rows);
  const sessions = getSectionRows(sections, 'BackupSessions', 'Sessions');
  const backups = getSectionRows(sections, 'Backups', 'RestorePoints');
  const disabledSchedules = jobs.filter(job => String(job.IsScheduleEnabled).toLowerCase() === 'false').length;
  const repoAlerts = findings.filter(f => /repo/i.test(String(f.Area || ''))).length || repositoryRows.filter(repo => Number(repo.FreePercent) < 20).length;
  const sessionIssues = sessions.filter(session => /failed|warning/i.test(String(session.Result || session.State || session.Status || session.LatestResult || ''))).length;
  const critical = findings.filter(f => severityClass(f.Severity) === 'bad').length;
  return [
    { label: 'Jobs', value: jobs.length },
    { label: 'Schedules Disabled', value: disabledSchedules },
    { label: 'Repository Alerts', value: repoAlerts },
    { label: 'Session Issues', value: sessionIssues },
    { label: 'Backups Sampled', value: backups.length },
    { label: 'Critical Findings', value: critical },
    { label: 'Collector Warnings', value: warnings.length }
  ];
}

function renderCellHtml(row, column) {
  const display = formatCellValue(row, column);
  if (column.severity) {
    return `<span class="pill ${severityClass(display)}">${escapeHtml(display)}</span>`;
  }
  return escapeHtml(display);
}

function tableHtml(spec) {
  const rows = normalizeArray(spec.rows).slice(0, spec.limit || 25);
  if (!rows.length || !spec.columns?.length) return '';
  const body = rows.map(row => `<tr>${spec.columns.map(column => `<td>${renderCellHtml(row, column)}</td>`).join('')}</tr>`).join('');
  return `<div class="tableWrap"><h3>${escapeHtml(spec.title)}</h3><table><thead><tr>${spec.columns.map(column => `<th>${escapeHtml(column.label)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function render() {
  const data = importedData;
  els.downloadDocx.disabled = !data;
  if (!data) {
    els.summaryCards.innerHTML = '<div class="card"><div class="label">Status</div><div class="value">No data</div></div>';
    els.findings.innerHTML = '';
    els.sectionPreview.innerHTML = '';
    return;
  }

  const findings = normalizeArray(data.HealthFindings);
  const warnings = normalizeArray(data.Warnings);
  const reportSections = buildReportSectionSpecs(data);

  els.summaryCards.innerHTML = deriveSummaryCards(data)
    .map(({ label, value }) => `<div class="card"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div></div>`)
    .join('');

  els.findings.innerHTML = [
    tableHtml({
      title: 'Health Findings',
      rows: findings,
      columns: [
        { label: 'Severity', key: 'Severity', severity: true },
        { label: 'Area', key: 'Area' },
        { label: 'Item', key: 'Item' },
        { label: 'Message', key: 'Message' }
      ],
      limit: 80
    }),
    tableHtml({
      title: 'Collector Warnings',
      rows: warnings,
      columns: [
        { label: 'Section', key: 'Section' },
        { label: 'Message', key: 'Message' }
      ],
      limit: 80
    })
  ].join('');

  els.sectionPreview.innerHTML = reportSections.map(tableHtml).join('');
}

function xmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function docRun(text, options = {}) {
  const props = [];
  if (options.bold) props.push('<w:b/>');
  if (options.color) props.push(`<w:color w:val="${options.color}"/>`);
  if (options.size) props.push(`<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>`);
  const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
  return `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
}

function para(text, style = '', options = {}) {
  const pPr = [];
  if (style) pPr.push(`<w:pStyle w:val="${style}"/>`);
  if (options.center) pPr.push('<w:jc w:val="center"/>');
  if (options.keepNext) pPr.push('<w:keepNext/>');
  if (options.spacingBefore || options.spacingAfter) pPr.push(`<w:spacing w:before="${options.spacingBefore || 0}" w:after="${options.spacingAfter || 0}"/>`);
  return `<w:p>${pPr.length ? `<w:pPr>${pPr.join('')}</w:pPr>` : ''}${docRun(text, options)}</w:p>`;
}

function pageBreak() {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
}

function docCell(text, width, options = {}) {
  const fills = [];
  if (options.fill) fills.push(`<w:shd w:val="clear" w:color="auto" w:fill="${options.fill}"/>`);
  const tcPr = [
    `<w:tcW w:w="${width}" w:type="dxa"/>`,
    '<w:tcMar><w:top w:w="90" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>',
    '<w:vAlign w:val="top"/>',
    ...fills
  ].join('');
  return `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p>${docRun(text, { bold: options.bold, color: options.color, size: options.size })}</w:p></w:tc>`;
}

function docTable(rows, options = {}) {
  if (!rows.length) return '';
  const columnCount = Math.max(...rows.map(row => row.length));
  const totalWidth = 14400;
  const width = Math.floor(totalWidth / columnCount);
  const widths = Array.from({ length: columnCount }, () => width);
  const grid = widths.map(w => `<w:gridCol w:w="${w}"/>`).join('');
  const trs = rows.map((row, rowIndex) => {
    const cells = row.map((cell, cellIndex) => {
      const text = String(cell ?? '');
      let fill = rowIndex === 0 ? 'D9E8FB' : rowIndex % 2 ? 'F5F8FC' : 'FFFFFF';
      if (options.severityColumn === cellIndex && rowIndex > 0) {
        const sev = severityClass(text);
        if (sev === 'bad') fill = 'FAD7D7';
        else if (sev === 'warn') fill = 'FFF0C9';
      }
      return docCell(text, widths[cellIndex] || width, { fill, bold: rowIndex === 0, color: rowIndex === 0 ? '17324D' : '1C2A38', size: rowIndex === 0 ? 20 : 18 });
    }).join('');
    return `<w:tr>${cells}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="8" w:color="7E97B8"/><w:left w:val="single" w:sz="8" w:color="7E97B8"/><w:bottom w:val="single" w:sz="8" w:color="7E97B8"/><w:right w:val="single" w:sz="8" w:color="7E97B8"/><w:insideH w:val="single" w:sz="4" w:color="D6E1EF"/><w:insideV w:val="single" w:sz="4" w:color="D6E1EF"/></w:tblBorders><w:tblLook w:firstRow="1" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`;
}

function rowsFromObjects(objects, columns, limit = 80) {
  const rows = [columns.map(c => c.label)];
  for (const obj of normalizeArray(objects).slice(0, limit)) {
    rows.push(columns.map(c => String(formatCellValue(obj, c))));
  }
  return rows;
}

function buildDocumentXml(data) {
  const findings = normalizeArray(data.HealthFindings);
  const warnings = normalizeArray(data.Warnings);
  const sections = buildReportSectionSpecs(data);
  const summaryRows = deriveSummaryCards(data).map(card => [card.label, String(card.value)]);

  let body = '';
  body += para('Veeam Backup & Replication Report', 'CoverTitle', { center: true, color: '17324D' });
  body += para('Client-side inventory, scheduling, repository, and posture summary generated from read-only Veeam PowerShell queries.', 'CoverSubtitle', { center: true });
  body += para(`Customer: ${data.CustomerName || ''}`, 'CoverMeta');
  body += para(`Requested server: ${data.RequestedServer || ''}`, 'CoverMeta');
  body += para(`Generated: ${formatDate(data.GeneratedAt || '')}`, 'CoverMeta');
  body += para(`Tool version: ${data.ToolVersion || APP_VERSION}`, 'CoverMeta');

  body += pageBreak();
  body += para('Executive Summary', 'Heading1', { keepNext: true });
  body += docTable([['Metric', 'Value'], ...summaryRows], { severityColumn: -1 });

  body += pageBreak();
  body += para('Health Findings', 'Heading1', { keepNext: true });
  body += findings.length ? docTable(rowsFromObjects(findings, [
    { label: 'Severity', key: 'Severity' },
    { label: 'Area', key: 'Area' },
    { label: 'Item', key: 'Item' },
    { label: 'Message', key: 'Message' }
  ], 120), { severityColumn: 0 }) : para('No health findings were produced.', 'BodyText');

  body += pageBreak();
  body += para('Collection Warnings', 'Heading1', { keepNext: true });
  body += warnings.length ? docTable(rowsFromObjects(warnings, [
    { label: 'Section', key: 'Section' },
    { label: 'Message', key: 'Message' }
  ], 120)) : para('No collector warnings were logged.', 'BodyText');

  for (const spec of sections) {
    body += pageBreak();
    body += para(spec.title, 'Heading1', { keepNext: true });
    body += spec.rows.length ? docTable(rowsFromObjects(spec.rows, spec.columns, spec.limit || 80), {
      severityColumn: spec.columns.findIndex(column => column.severity)
    }) : para('No data was collected for this section.', 'BodyText');
  }

  body += `<w:sectPr><w:headerReference w:type="default" r:id="rId1"/><w:footerReference w:type="default" r:id="rId2"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="720" w:right="720" w:bottom="900" w:left="720" w:header="420" w:footer="420" w:gutter="0"/></w:sectPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}</w:body></w:document>`;
}

function buildDocx(data) {
  const headerText = `Veeam Report Builder • ${data.CustomerName || 'Customer'} • ${formatDate(data.GeneratedAt || new Date().toISOString())}`;
  const files = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>'
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>'
    },
    {
      name: 'word/styles.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:color w:val="1C2A38"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="CoverTitle"><w:name w:val="Cover Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="1200" w:after="180"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="CoverSubtitle"><w:name w:val="Cover Subtitle"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="360"/></w:pPr><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/><w:color w:val="54687F"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="CoverMeta"><w:name w:val="Cover Meta"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="90"/></w:pPr><w:rPr><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="180" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/><w:color w:val="17324D"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="BodyText"><w:name w:val="Body Text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="120"/></w:pPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style></w:styles>'
    },
    {
      name: 'word/header1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="17324D"/></w:rPr><w:t xml:space="preserve">${xmlEscape(headerText)}</w:t></w:r></w:p></w:hdr>`
    },
    {
      name: 'word/footer1.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "/></w:p></w:ftr>'
    },
    { name: 'word/document.xml', data: buildDocumentXml(data) }
  ];
  return makeStoredZip(files);
}

function downloadDocx() {
  if (!importedData) return;
  const customer = safeName(importedData.CustomerName || 'Customer');
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  downloadBlob(buildDocx(importedData), `Veeam_Report_${customer}_${date}.docx`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
}

els.downloadPackage.addEventListener('click', downloadPackage);
els.downloadDocx.addEventListener('click', downloadDocx);
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  if (file) importFile(file);
});
els.jsonInput.addEventListener('input', () => {
  const text = els.jsonInput.value.trim();
  if (!text) {
    importedData = null;
    render();
    return;
  }
  try {
    importedData = JSON.parse(text);
    render();
    showStatus(els.importStatus, 'Pasted JSON parsed.', true);
  } catch {
    showStatus(els.importStatus, 'Waiting for valid JSON.', false);
  }
});
els.loadSample.addEventListener('click', () => importDataObject(SAMPLE_DATA));
els.clearData.addEventListener('click', () => {
  importedData = null;
  els.jsonInput.value = '';
  els.fileInput.value = '';
  render();
  els.importStatus.className = 'status';
});

render();
