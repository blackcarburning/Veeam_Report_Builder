'use strict';

const APP_VERSION = '1.1.0';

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

function ConvertTo-FlatObject {
    param($InputObject)

    if ($null -eq $InputObject) { return $null }
    $out = [ordered]@{}
    foreach ($p in $InputObject.PSObject.Properties) {
        if ($p.Name -match "Password|Secret|Token|KeyValue") { continue }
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
    foreach ($item in @($Items)) {
        if ($null -eq $item) { continue }
        $arr += ConvertTo-FlatObject -InputObject $item
        if ($arr.Count -ge $Limit) { break }
    }
    return $arr
}

function Get-PropertyValue {
    param($Object, [string[]]$Names, $Default = $null)
    foreach ($name in $Names) {
        if ($Object -and ($Object.PSObject.Properties.Name -contains $name)) {
            $v = $Object.$name
            if ($null -ne $v -and "$v" -ne "") { return $v }
        }
    }
    return $Default
}

function Test-WithinAuditWindow {
    param($Object, [datetime]$Cutoff)
    foreach ($name in @("EndTime", "EndTimeUtc", "CreationTime", "CreationTimeUtc", "StartTime", "StartTimeUtc")) {
        $value = Get-PropertyValue $Object @($name) $null
        if ($null -eq $value) { continue }
        try {
            return ([datetime]$value -ge $Cutoff)
        }
        catch {}
    }
    return $true
}

function Invoke-Section {
    param([string]$Name, [scriptblock]$ScriptBlock)
    Write-CollectorLog "Collecting $Name"
    try {
        & $ScriptBlock
    }
    catch {
        Add-CollectorWarning $Name $_.Exception.Message
        return @()
    }
}

function Get-SafeCmdletData {
    param([string]$Cmdlet, [scriptblock]$ScriptBlock, [int]$Limit = 1000)
    if (-not (Test-CmdletExists $Cmdlet)) { return @() }
    try {
        ConvertTo-FlatList -Items (& $ScriptBlock) -Limit $Limit
    }
    catch {
        Add-CollectorWarning $Cmdlet $_.Exception.Message
        return @()
    }
}

function Get-JobSummary {
    param($Job, [string]$Kind)

    $name = Get-PropertyValue $Job @("Name") ""
    $result = Get-PropertyValue $Job @("LatestStatus", "LastResult", "Result") ""
    if (-not $result -and $Job.PSObject.Properties.Name -contains "Info") {
        $result = Get-PropertyValue $Job.Info @("LatestStatus", "LastResult") ""
    }

    [pscustomobject]@{
        Name = $name
        Kind = $Kind
        Type = Get-PropertyValue $Job @("TypeToString", "JobType", "Type") ""
        IsScheduleEnabled = Get-PropertyValue $Job @("IsScheduleEnabled", "ScheduleEnabled", "IsEnabled") $null
        LatestResult = $result
        Description = Get-PropertyValue $Job @("Description") ""
        Repository = Get-PropertyValue $Job @("TargetRepository", "Repository", "BackupRepository") ""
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

    [pscustomobject]@{
        Name = Get-PropertyValue $Job @("Name") ""
        Summary = Get-JobSummary -Job $Job -Kind "VBRJob"
        Options = ConvertTo-FlatObject $options
        Objects = ConvertTo-FlatList $objects 500
    }
}

function Get-RepositorySpace {
    param($Repository)
    $total = $null
    $free = $null
    try {
        $container = $Repository.GetContainer()
        $total = Get-PropertyValue $container @("CachedTotalSpace") $null
        $free = Get-PropertyValue $container @("CachedFreeSpace") $null
        if ($total -and ($total.PSObject.Properties.Name -contains "InBytesAsUInt64")) { $total = $total.InBytesAsUInt64 }
        if ($free -and ($free.PSObject.Properties.Name -contains "InBytesAsUInt64")) { $free = $free.InBytesAsUInt64 }
    }
    catch {}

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
        Type = Get-PropertyValue $Repository @("Type", "TypeDisplay") ""
        Path = Get-PropertyValue $Repository @("FriendlyPath", "Path") ""
        Host = Get-PropertyValue (Get-PropertyValue $Repository @("Host") $null) @("Name") ""
        IsUnavailable = Get-PropertyValue $Repository @("IsUnavailable") $null
        IsImmutabilitySupported = Get-PropertyValue $Repository @("IsImmutabilitySupported") $null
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
        ToolVersion = "1.0.0"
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
    }

    if (Get-ConfigValue $scope "jobs" $true) {
        $result.Sections.Jobs = Invoke-Section "Jobs" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRJob") {
                try {
                    foreach ($job in @(Get-VBRJob -WarningAction SilentlyContinue | Where-Object { $_.Name -like $jobFilter } | Sort-Object Name)) {
                        $rows += Get-JobSummary -Job $job -Kind "VBRJob"
                    }
                } catch { Add-CollectorWarning "Get-VBRJob" $_.Exception.Message }
            }
            foreach ($entry in @(
                @{ Cmdlet = "Get-VBRComputerBackupJob"; Kind = "ComputerBackupJob" },
                @{ Cmdlet = "Get-VBRBackupCopyJob"; Kind = "BackupCopyJob" },
                @{ Cmdlet = "Get-VBRSureBackupJob"; Kind = "SureBackupJob" },
                @{ Cmdlet = "Get-VBRTapeJob"; Kind = "TapeJob" },
                @{ Cmdlet = "Get-VBRNASBackupJob"; Kind = "NASBackupJob" },
                @{ Cmdlet = "Get-VBREntraIDTenantBackupJob"; Kind = "EntraIDBackupJob" },
                @{ Cmdlet = "Get-VBRCDPPolicy"; Kind = "CDPPolicy" }
            )) {
                if (Test-CmdletExists $entry.Cmdlet) {
                    try {
                        foreach ($job in @(& $entry.Cmdlet -ErrorAction SilentlyContinue | Where-Object { $_.Name -like $jobFilter } | Sort-Object Name)) {
                            $rows += Get-JobSummary -Job $job -Kind $entry.Kind
                        }
                    } catch { Add-CollectorWarning $entry.Cmdlet $_.Exception.Message }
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
    }

    if (Get-ConfigValue $scope "repositories" $true) {
        $result.Sections.Repositories = Invoke-Section "Repositories" {
            $rows = @()
            if (Test-CmdletExists "Get-VBRBackupRepository") {
                foreach ($repo in @(Get-VBRBackupRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Standard"
                }
                foreach ($sobr in @(Get-VBRBackupRepository -ScaleOut -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $sobr -Tier "SOBR"
                    if (Test-CmdletExists "Get-VBRRepositoryExtent") {
                        foreach ($extent in @(Get-VBRRepositoryExtent -Repository $sobr -ErrorAction SilentlyContinue)) {
                            $repo = Get-PropertyValue $extent @("Repository") $extent
                            $rows += Get-RepositorySummary -Repository $repo -Tier "SOBR extent" -Parent $sobr.Name
                        }
                    }
                }
            }
            if (Test-CmdletExists "Get-VBRObjectStorageRepository") {
                foreach ($repo in @(Get-VBRObjectStorageRepository -ErrorAction SilentlyContinue | Sort-Object Name)) {
                    $rows += Get-RepositorySummary -Repository $repo -Tier "Object storage"
                }
            }
            $rows
        }
    }

    if (Get-ConfigValue $scope "restorePoints" $true) {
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
        $result.Sections.Sessions = Invoke-Section "Sessions" {
            if (Test-CmdletExists "Get-VBRBackupSession") {
                return ConvertTo-FlatList (Get-VBRBackupSession -ErrorAction SilentlyContinue | Where-Object { Test-WithinAuditWindow $_ $auditCutoff } | Sort-Object EndTime -Descending | Select-Object -First $maxSessions) $maxSessions
            }
            if (Test-CmdletExists "Get-VBRSession") {
                return ConvertTo-FlatList (Get-VBRSession -ErrorAction SilentlyContinue | Where-Object { Test-WithinAuditWindow $_ $auditCutoff } | Sort-Object EndTime -Descending | Select-Object -First $maxSessions) $maxSessions
            }
            @()
        }
    }

    if (Get-ConfigValue $scope "security" $true) {
        $result.Sections.Security = Invoke-Section "Security" {
            @(
                Get-SafeCmdletData "Get-VBRSecurityComplianceAnalyzerResults" { Get-VBRSecurityComplianceAnalyzerResults }
                Get-SafeCmdletData "Get-VBRSecurityOptions" { Get-VBRSecurityOptions }
                Get-SafeCmdletData "Get-VBRConfigurationBackupJob" { Get-VBRConfigurationBackupJob }
                Get-SafeCmdletData "Get-VBRBackupServerCertificate" { Get-VBRBackupServerCertificate }
                Get-SafeCmdletData "Get-VBRNetworkTrafficRule" { Get-VBRNetworkTrafficRule }
                Get-SafeCmdletData "Get-VBRMalwareDetectionOptions" { Get-VBRMalwareDetectionOptions }
            )
        }
    }

    if (Get-ConfigValue $scope "tapeCloud" $true) {
        $result.Sections.TapeAndCloud = Invoke-Section "TapeAndCloud" {
            @(
                Get-SafeCmdletData "Get-VBRTapeServer" { Get-VBRTapeServer }
                Get-SafeCmdletData "Get-VBRTapeLibrary" { Get-VBRTapeLibrary }
                Get-SafeCmdletData "Get-VBRTapeMediaPool" { Get-VBRTapeMediaPool }
                Get-SafeCmdletData "Get-VBRCloudGateway" { Get-VBRCloudGateway }
                Get-SafeCmdletData "Get-VBRCloudTenant" { Get-VBRCloudTenant }
                Get-SafeCmdletData "Get-VBRCloudProvider" { Get-VBRCloudProvider }
            )
        }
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
        ToolVersion = "1.0.0"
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
    Jobs: [
      { Name: 'Daily VMware Backup', Kind: 'VBRJob', Type: 'VMware Backup', IsScheduleEnabled: true, LatestResult: 'Success', Repository: 'Repo01' },
      { Name: 'Critical SQL Backup', Kind: 'VBRJob', Type: 'VMware Backup', IsScheduleEnabled: true, LatestResult: 'Warning', Repository: 'SOBR01' },
      { Name: 'Legacy File Backup', Kind: 'NASBackupJob', Type: 'File Share', IsScheduleEnabled: false, LatestResult: 'Failed', Repository: 'Repo02' }
    ],
    Repositories: [
      { Name: 'Repo01', Tier: 'Standard', Type: 'WinLocal', FreePercent: 41.2, TotalBytes: 10995116277760, FreeBytes: 4535485464576 },
      { Name: 'Repo02', Tier: 'Standard', Type: 'LinuxLocal', FreePercent: 8.4, TotalBytes: 5497558138880, FreeBytes: 461794883584 },
      { Name: 'SOBR01', Tier: 'SOBR', Type: 'ScaleOut', FreePercent: 27.5 }
    ],
    Sessions: [
      { Name: 'Daily VMware Backup', Result: 'Success', EndTime: new Date().toISOString() }
    ],
    RestorePoints: [
      { Backup: 'Daily VMware Backup', Name: 'APP01', CreationTime: new Date().toISOString(), Type: 'Increment' }
    ]
  },
  HealthFindings: [
    { Severity: 'Warning', Area: 'Jobs', Item: 'Critical SQL Backup', Message: 'Latest result is Warning.' },
    { Severity: 'Critical', Area: 'Jobs', Item: 'Legacy File Backup', Message: 'Latest result is Failed.' },
    { Severity: 'Critical', Area: 'Repositories', Item: 'Repo02', Message: 'Free space is 8.4%.' }
  ],
  Warnings: []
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

function severityClass(sev) {
  const s = String(sev || '').toLowerCase();
  if (s.includes('critical') || s.includes('failed')) return 'bad';
  if (s.includes('warning')) return 'warn';
  return 'ok';
}

function tableHtml(title, rows, columns, limit = 25) {
  const data = normalizeArray(rows).slice(0, limit);
  if (!data.length) return '';
  const body = data.map(row => `<tr>${columns.map(col => `<td>${escapeHtml(typeof col.value === 'function' ? col.value(row) : row[col.key])}</td>`).join('')}</tr>`).join('');
  return `<div class="tableWrap"><h3>${escapeHtml(title)}</h3><table><thead><tr>${columns.map(col => `<th>${escapeHtml(col.label)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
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

  const sections = getSections(data);
  const jobs = normalizeArray(sections.Jobs);
  const repos = normalizeArray(sections.Repositories);
  const sessions = normalizeArray(sections.Sessions);
  const restorePoints = normalizeArray(sections.RestorePoints);
  const findings = normalizeArray(data.HealthFindings);
  const critical = findings.filter(f => severityClass(f.Severity) === 'bad').length;

  els.summaryCards.innerHTML = [
    ['Jobs', jobs.length],
    ['Repositories', repos.length],
    ['Sessions', sessions.length],
    ['Restore Points', restorePoints.length],
    ['Critical Findings', critical]
  ].map(([label, value]) => `<div class="card"><div class="label">${label}</div><div class="value">${value}</div></div>`).join('');

  els.findings.innerHTML = tableHtml('Health Findings', findings, [
    { label: 'Severity', value: r => r.Severity || '' },
    { label: 'Area', value: r => r.Area || '' },
    { label: 'Item', value: r => r.Item || '' },
    { label: 'Message', value: r => r.Message || '' }
  ], 50);

  els.sectionPreview.innerHTML = [
    tableHtml('Jobs', jobs, [
      { label: 'Name', key: 'Name' },
      { label: 'Kind', key: 'Kind' },
      { label: 'Type', key: 'Type' },
      { label: 'Scheduled', value: r => r.IsScheduleEnabled },
      { label: 'Latest Result', key: 'LatestResult' },
      { label: 'Repository', key: 'Repository' }
    ]),
    tableHtml('Repositories', repos, [
      { label: 'Name', key: 'Name' },
      { label: 'Tier', key: 'Tier' },
      { label: 'Type', key: 'Type' },
      { label: 'Free %', key: 'FreePercent' },
      { label: 'Free', value: r => byteSize(r.FreeBytes) },
      { label: 'Total', value: r => byteSize(r.TotalBytes) }
    ]),
    tableHtml('Warnings', normalizeArray(data.Warnings), [
      { label: 'Section', key: 'Section' },
      { label: 'Message', key: 'Message' }
    ], 50)
  ].join('');
}

function xmlEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function para(text, style = '') {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

function docTable(rows) {
  if (!rows.length) return '';
  const grid = rows[0].map(() => '<w:gridCol w:w="2400"/>').join('');
  const trs = rows.map((row, idx) => {
    const cells = row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr><w:p><w:r>${idx === 0 ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xmlEscape(cell)}</w:t></w:r></w:p></w:tc>`).join('');
    return `<w:tr>${cells}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblLook w:firstRow="1" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${trs}</w:tbl>`;
}

function rowsFromObjects(objects, columns, limit = 80) {
  const rows = [columns.map(c => c.label)];
  for (const obj of normalizeArray(objects).slice(0, limit)) {
    rows.push(columns.map(c => String(typeof c.value === 'function' ? c.value(obj) : (obj[c.key] ?? ''))));
  }
  return rows;
}

function buildDocumentXml(data) {
  const sections = getSections(data);
  const jobs = normalizeArray(sections.Jobs);
  const repos = normalizeArray(sections.Repositories);
  const sessions = normalizeArray(sections.Sessions);
  const restorePoints = normalizeArray(sections.RestorePoints);
  const findings = normalizeArray(data.HealthFindings);
  const warnings = normalizeArray(data.Warnings);

  let body = '';
  body += para('Veeam Backup & Replication Report', 'Title');
  body += para(`Customer: ${data.CustomerName || ''}`);
  body += para(`Server: ${data.RequestedServer || ''}`);
  body += para(`Generated: ${data.GeneratedAt || ''}`);
  body += para(`Tool Version: ${data.ToolVersion || APP_VERSION}`);
  body += para('Executive Summary', 'Heading1');
  body += docTable([
    ['Metric', 'Value'],
    ['Jobs', jobs.length],
    ['Repositories', repos.length],
    ['Recent sessions', sessions.length],
    ['Restore points sampled', restorePoints.length],
    ['Health findings', findings.length],
    ['Collector warnings', warnings.length]
  ]);

  body += para('Health Findings', 'Heading1');
  body += findings.length ? docTable(rowsFromObjects(findings, [
    { label: 'Severity', key: 'Severity' },
    { label: 'Area', key: 'Area' },
    { label: 'Item', key: 'Item' },
    { label: 'Message', key: 'Message' }
  ], 100)) : para('No health findings were produced.');

  body += para('Jobs', 'Heading1');
  body += jobs.length ? docTable(rowsFromObjects(jobs, [
    { label: 'Name', key: 'Name' },
    { label: 'Kind', key: 'Kind' },
    { label: 'Type', key: 'Type' },
    { label: 'Scheduled', value: r => r.IsScheduleEnabled },
    { label: 'Latest Result', key: 'LatestResult' },
    { label: 'Repository', key: 'Repository' }
  ], 200)) : para('No jobs were collected.');

  body += para('Repositories', 'Heading1');
  body += repos.length ? docTable(rowsFromObjects(repos, [
    { label: 'Name', key: 'Name' },
    { label: 'Tier', key: 'Tier' },
    { label: 'Parent', key: 'Parent' },
    { label: 'Type', key: 'Type' },
    { label: 'Free %', key: 'FreePercent' },
    { label: 'Free', value: r => byteSize(r.FreeBytes) },
    { label: 'Total', value: r => byteSize(r.TotalBytes) }
  ], 200)) : para('No repositories were collected.');

  body += para('Recent Sessions', 'Heading1');
  body += sessions.length ? docTable(rowsFromObjects(sessions, [
    { label: 'Name', value: r => r.Name || r.JobName || '' },
    { label: 'Result', value: r => r.Result || r.State || '' },
    { label: 'Creation Time', value: r => r.CreationTime || r.CreationTimeUtc || '' },
    { label: 'End Time', value: r => r.EndTime || r.EndTimeUtc || '' }
  ], 100)) : para('No sessions were collected.');

  body += para('Restore Points', 'Heading1');
  body += restorePoints.length ? docTable(rowsFromObjects(restorePoints, [
    { label: 'Backup', key: 'Backup' },
    { label: 'Name', key: 'Name' },
    { label: 'Creation Time', key: 'CreationTime' },
    { label: 'Type', key: 'Type' }
  ], 200)) : para('No restore points were collected.');

  body += para('Collector Warnings', 'Heading1');
  body += warnings.length ? docTable(rowsFromObjects(warnings, [
    { label: 'Section', key: 'Section' },
    { label: 'Message', key: 'Message' }
  ], 100)) : para('No collector warnings were logged.');

  body += '<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function buildDocx(data) {
  const files = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'
    },
    {
      name: 'word/styles.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:pPr><w:spacing w:before="260" w:after="120"/></w:pPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="7f8da3"/><w:left w:val="single" w:sz="4" w:space="0" w:color="7f8da3"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="7f8da3"/><w:right w:val="single" w:sz="4" w:space="0" w:color="7f8da3"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="d0d7e2"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="d0d7e2"/></w:tblBorders></w:tblPr></w:style></w:styles>'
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
