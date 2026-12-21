param([switch]$CheckOnly, [switch]$PackageOnly, [string]$LogDirectory, [switch]$BackendOnly, [string]$BackendName = 'AX曲库后台')
# AX Suno 配乐 · Windows 安装脚本（流程同小旺仔导出）：
# 校验 CCX → 用 Adobe 官方 UPIA 安装 → 读 Adobe 注册列表确认装上 → 关掉旧的曲库后台，打开新的。
# -BackendOnly 只换后台；-BackendName 给测试用，避免碰到正在用的后台。
$ErrorActionPreference = 'Stop'
$taskResultCode = 1
$taskPrefix = 'AX-Suno-Premiere-'
$taskPluginId = 'com.ax.premiere.suno-native'
$taskMinPremiere = '25.6.0'

# 关掉别的文件夹里开着的曲库后台，再打开这个包里的。这一步出错只提醒，不影响插件的安装结果
function Switch-Backend {
    $taskNewExe = Join-Path $PSScriptRoot ('library\' + $BackendName + '.exe')
    if (!(Test-Path -LiteralPath $taskNewExe -PathType Leaf)) { Write-Output 'BACKEND_SKIP: 这个包里没有曲库后台。'; return }
    $taskNewExe = (Get-Item -LiteralPath $taskNewExe).FullName
    $taskRunning = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -eq ($BackendName + '.exe') -or ($BackendName -eq 'AX曲库后台' -and $_.Name -match '^pythonw?\.exe$' -and $_.CommandLine -match 'library_server\.py')
    })
    $taskOld = @($taskRunning | Where-Object { $_.ExecutablePath -ne $taskNewExe })
    foreach ($taskItem in $taskOld) {
        $taskProcess = Get-Process -Id $taskItem.ProcessId -ErrorAction SilentlyContinue
        if (!$taskProcess) { continue }
        try {
            # 先当作点了右上角的叉，让它自己收尾；没有窗口或 5 秒没退就结束它
            if (!($taskProcess.CloseMainWindow() -and $taskProcess.WaitForExit(5000))) {
                $taskProcess.Kill()
                $null = $taskProcess.WaitForExit(5000)
            }
        } catch { }
        if (Get-Process -Id $taskItem.ProcessId -ErrorAction SilentlyContinue) {
            Write-Output ('BACKEND_WARN: 旧后台关不掉，请自己关掉它，再打开 ' + $taskNewExe)
            return
        }
        Write-Output ('BACKEND_CLOSED: 已关掉旧后台 ' + $taskItem.ExecutablePath)
    }
    if ($taskRunning.Count -gt $taskOld.Count) { Write-Output 'BACKEND_OK: 新后台已经开着。'; return }
    Start-Process -FilePath $taskNewExe -WorkingDirectory (Split-Path -Parent $taskNewExe)
    Write-Output ('BACKEND_OK: 已打开新后台 ' + $taskNewExe)
}

if ($BackendOnly) {
    try { Switch-Backend; exit 0 } catch { Write-Output ('BACKEND_WARN: ' + $_.Exception.Message); exit 1 }
}
try {
    $taskPackages = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter ($taskPrefix + '*.ccx') -File)
    if ($taskPackages.Count -ne 1) { throw '安装脚本旁边必须正好有一个 CCX。请先把整个 ZIP 解压出来再运行。' }
    $taskPackage = $taskPackages[0].FullName
    $taskTargetVersion = [IO.Path]::GetFileNameWithoutExtension($taskPackage).Substring($taskPrefix.Length)
    $null = [version]$taskTargetVersion
    $taskChecksumPath = $taskPackage + '.sha256'
    if (!(Test-Path -LiteralPath $taskChecksumPath -PathType Leaf)) { throw '缺少校验文件（.sha256）。请重新完整解压 ZIP。' }
    $taskExpectedHash = ([IO.File]::ReadAllText($taskChecksumPath).Trim() -split '\s+')[0]
    $taskHashStream = [IO.File]::OpenRead($taskPackage)
    $taskHasher = [Security.Cryptography.SHA256]::Create()
    try { $taskActualHash = [BitConverter]::ToString($taskHasher.ComputeHash($taskHashStream)).Replace('-', '') }
    finally { $taskHashStream.Dispose(); $taskHasher.Dispose() }
    if ($taskExpectedHash -notmatch '^[0-9a-fA-F]{64}$' -or $taskActualHash -ne $taskExpectedHash) { throw 'CCX 校验不通过，文件可能没下载完整。请重新下载并解压。' }
    Write-Output 'CHECK_OK: CCX checksum verified.'
    if ($PackageOnly) { exit 0 }
    $taskCandidates = @()
    foreach ($taskRoot in @([Environment]::GetEnvironmentVariable('CommonProgramFiles'), [Environment]::GetEnvironmentVariable('CommonProgramFiles(x86)'))) {
        if ($taskRoot) { $taskCandidates += Join-Path $taskRoot 'Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe' }
    }
    $taskInstaller = @($taskCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1)
    if ($taskInstaller.Count -ne 1) { throw '没找到 Adobe UPIA。请先安装或修复 Creative Cloud 桌面应用。' }
    $taskLogRoot = if ($LogDirectory) { [IO.Path]::GetFullPath($LogDirectory) } else { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'AX-Suno-Premiere\Installer' }
    New-Item -ItemType Directory -Path $taskLogRoot -Force | Out-Null
    $taskTempRoot = Join-Path $taskLogRoot 'Temp'
    New-Item -ItemType Directory -Path $taskTempRoot -Force | Out-Null
    function Invoke-AdobeInstaller([string]$TaskArguments) {
        $taskInfo = New-Object Diagnostics.ProcessStartInfo
        $taskInfo.FileName = $taskInstaller[0]
        # UPIA 必须从自己的目录启动，否则初始化失败
        $taskInfo.WorkingDirectory = Split-Path -Parent $taskInfo.FileName
        $taskInfo.Arguments = $TaskArguments
        $taskInfo.UseShellExecute = $false
        $taskInfo.CreateNoWindow = $true
        $taskInfo.RedirectStandardOutput = $true
        $taskInfo.RedirectStandardError = $true
        # UPIA 输出 UTF-8，不指定的话中文插件名会乱码
        $taskInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
        $taskInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
        $taskInfo.EnvironmentVariables['TEMP'] = $taskTempRoot
        $taskInfo.EnvironmentVariables['TMP'] = $taskTempRoot
        $taskProcess = [Diagnostics.Process]::Start($taskInfo)
        $taskOut = $taskProcess.StandardOutput.ReadToEndAsync()
        $taskErr = $taskProcess.StandardError.ReadToEndAsync()
        $taskProcess.WaitForExit()
        return [pscustomobject]@{ ExitCode = $taskProcess.ExitCode; Text = $taskOut.Result + $taskErr.Result }
    }
    $taskList = Invoke-AdobeInstaller '/list all'
    Write-Output $taskList.Text
    if ($taskList.ExitCode -ne 0 -or $taskList.Text -match '(?i)ExManinit failed|failed to get extensions') { throw 'Adobe UPIA 初始化失败，见上面 Adobe 的输出；没有进行安装。' }
    $taskMatches = [regex]::Matches($taskList.Text, '(?im)Premiere Pro[^\r\n]*\(ver\s+([0-9]+(?:\.[0-9]+){1,3})\)')
    $taskCompatible = @($taskMatches | Where-Object { $taskValue=$_.Groups[1].Value; if(($taskValue -split '\.').Count -eq 2){$taskValue += '.0'}; [version]$taskValue -ge [version]$taskMinPremiere })
    if (!$taskCompatible.Count) { throw ('Adobe 没有报告 Premiere Pro ' + $taskMinPremiere + ' 或更新版本。请先打开一次 Premiere 或升级后再试。') }
    Write-Output ('CHECK_OK: Adobe UPIA and Premiere Pro ' + $taskCompatible[0].Groups[1].Value + ' detected.')
    if ($CheckOnly) { exit 0 }

    # ================= 清理旧版本 =================
    # 1.5.6 及以前用「一键安装.bat」直接把插件复制进 External 并手工登记；
    # 这些旧登记和 UPIA 装的新版本同一个 ID，会在「UXP 增效工具」菜单里重复出现，这里先全部删掉。
    $taskLegacyIds = @($taskPluginId)
    $taskPluginHome = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Adobe\UXP'
    $taskRegistryPath = Join-Path $taskPluginHome 'PluginsInfo\v1\premierepro.json'
    $taskPluginsRoot = Join-Path $taskPluginHome 'Plugins\External'

    $taskRegistry = $null
    if (Test-Path -LiteralPath $taskRegistryPath -PathType Leaf) {
        try { $taskRegistry = Get-Content -LiteralPath $taskRegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { $taskRegistry = $null }
    }
    $taskLegacyEntries = @()
    if ($taskRegistry -and $taskRegistry.plugins) {
        $taskLegacyEntries = @($taskRegistry.plugins | Where-Object { $taskLegacyIds -contains ([string]$_.pluginId) })
    }
    $taskLegacyFolders = @()
    if (Test-Path -LiteralPath $taskPluginsRoot -PathType Container) {
        $taskLegacyFolders = @(Get-ChildItem -LiteralPath $taskPluginsRoot -Directory -ErrorAction SilentlyContinue |
            Where-Object { $taskFolderName = $_.Name; @($taskLegacyIds | Where-Object { $taskFolderName -eq $_ -or $taskFolderName.StartsWith($_ + '_') }).Count -gt 0 } |
            ForEach-Object { $_.FullName })
    }
    if (($taskLegacyEntries.Count -gt 0 -or $taskLegacyFolders.Count -gt 0) -and (Get-Process -Name 'Adobe Premiere Pro' -ErrorAction SilentlyContinue)) {
        throw '检测到旧版本插件，但 Premiere Pro 正在运行，无法删除。请完全退出 Premiere Pro（任务管理器确认没有 Adobe Premiere Pro 进程）后再运行本安装程序。'
    }
    $taskRemoved = @()
    if ($taskLegacyEntries.Count -gt 0 -or $taskLegacyFolders.Count -gt 0) {
        $taskKeep = @()
        foreach ($taskEntry in @($taskRegistry.plugins)) {
            $taskId = [string]$taskEntry.pluginId
            if ($taskLegacyIds -notcontains $taskId) { $taskKeep += $taskEntry; continue }
            Write-Output ('CLEANUP: removing old plugin ' + $taskId + ' ' + [string]$taskEntry.versionString)
            $null = Invoke-AdobeInstaller ('/remove "' + $taskId + '"')
            $taskRemoved += ([string]$taskEntry.name + ' ' + [string]$taskEntry.versionString)
        }
        foreach ($taskFolder in $taskLegacyFolders) {
            Remove-Item -LiteralPath $taskFolder -Recurse -Force -ErrorAction SilentlyContinue
            if (!(Test-Path -LiteralPath $taskFolder)) { Write-Output ('CLEANUP: deleted ' + $taskFolder) }
        }
        # 兜底：注册表里指向的旧目录（路径可能是 $localPlugins\External\xxx 形式）
        foreach ($taskEntry in $taskLegacyEntries) {
            $taskPath = [string]$taskEntry.path
            if (!$taskPath) { continue }
            if ($taskPath.StartsWith('$localPlugins\')) {
                $taskPath = Join-Path $taskPluginsRoot ($taskPath -replace '^\$localPlugins\\External\\', '')
            }
            if (Test-Path -LiteralPath $taskPath) { Remove-Item -LiteralPath $taskPath -Recurse -Force -ErrorAction SilentlyContinue }
        }
        if ($taskRegistry) {
            # 改写前留一份备份
            Copy-Item -LiteralPath $taskRegistryPath -Destination ($taskRegistryPath + '.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) -ErrorAction SilentlyContinue
            $taskJson = '{"plugins":[' + ((@($taskKeep) | ForEach-Object { $_ | ConvertTo-Json -Depth 12 -Compress }) -join ',') + ']}'
            try { [IO.File]::WriteAllText($taskRegistryPath, $taskJson, (New-Object Text.UTF8Encoding($false))) }
            catch { Write-Output ('CLEANUP_WARN: 无法改写插件注册表：' + $_.Exception.Message) }
        }
        Write-Output ('CLEANUP_OK: 已删除旧版本 ' + $taskRemoved.Count + ' 条登记' + $(if ($taskRemoved.Count) { '（' + ($taskRemoved -join '、') + '）' } else { '' }))
    } else {
        Write-Output 'CLEANUP_OK: 没有发现旧版本，跳过。'
    }

    # ================= 安装 =================
    $taskInstall = Invoke-AdobeInstaller ('/install "' + $taskPackage + '"')
    $taskInstallOk = ($taskInstall.ExitCode -eq 0 -and $taskInstall.Text -match '(?i)Installation Successful')
    $taskInstall.Text | Set-Content -LiteralPath (Join-Path $taskLogRoot 'last-install.log') -Encoding UTF8
    Write-Output $taskInstall.Text
    if ($taskInstall.ExitCode -ne 0 -or $taskInstall.Text -match '(?i)ExManinit failed|installation failed|failed to install') { throw ('Adobe 安装失败。退出码：' + $taskInstall.ExitCode + '。日志：' + (Join-Path $taskLogRoot 'last-install.log')) }
    $taskVerify = Invoke-AdobeInstaller '/list all'
    $taskVerify.Text | Set-Content -LiteralPath (Join-Path $taskLogRoot 'last-list.log') -Encoding UTF8
    # 名称/ID 命中，或者 Enabled 行带着这个版本号，都算登记成功
    $taskLines = @($taskVerify.Text -split '[\r\n]+')
    $taskNameHit = @($taskLines | Where-Object { ($_ -match [regex]::Escape($taskPluginId) -or $_ -match 'AX Suno') -and $_ -match [regex]::Escape($taskTargetVersion) })
    $taskVersionPattern = '(?im)^\s*Enabled\s+.+\s' + [regex]::Escape($taskTargetVersion) + '\s*$'
    $taskVersionHit = @($taskLines | Where-Object { $_ -match $taskVersionPattern })
    $taskRegistration = @($taskNameHit) + @($taskVersionHit)
    if ($taskVerify.ExitCode -ne 0 -or !$taskInstallOk -or !$taskRegistration.Count) { throw ('Adobe 返回了，但查不到插件登记。请到 Creative Cloud > 管理插件 查看。日志：' + (Join-Path $taskLogRoot 'last-list.log')) }
    # 同名插件必须只剩一条，否则菜单里还会出现两个一样的入口
    $taskNameRows = @()
    try {
        $taskAfter = Get-Content -LiteralPath $taskRegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $taskMine = @($taskAfter.plugins | Where-Object { ([string]$_.pluginId) -eq $taskPluginId })
        if ($taskMine.Count -ge 1) {
            $taskMyName = [string]$taskMine[0].name
            $taskNameRows = @($taskAfter.plugins | Where-Object { [string]$_.name -eq $taskMyName })
        }
    } catch { $taskNameRows = @() }
    if ($taskNameRows.Count -gt 1) { throw ('安装完成，但注册表里仍有 ' + $taskNameRows.Count + ' 条同名插件记录。请到 Creative Cloud > 管理插件 里删掉多余的条目。') }
    Write-Output ('INSTALL_VERIFIED: plugin registered.' + $(if ($taskNameRows.Count -eq 1) { ' 菜单里只有一个入口。' } else { '' }))
    $taskResultCode = 0
    try { Switch-Backend } catch { Write-Output ('BACKEND_WARN: 没有换成新后台，请关掉旧的，再打开 library 里的后台。' + $_.Exception.Message) }
} catch {
    Write-Output ('INSTALL_NOT_VERIFIED: ' + $_.Exception.Message)
}
exit $taskResultCode
