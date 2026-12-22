param([switch]$CheckOnly, [switch]$PackageOnly, [string]$LogDirectory, [switch]$BackendOnly, [string]$BackendName = 'AX曲库后台', [string]$BackendHome)
# AX Suno 配乐 · Windows 安装脚本（流程同小旺仔导出）：
# 校验 CCX → 用 Adobe 官方 UPIA 安装 → 读 Adobe 注册列表确认装上 → 关掉旧的曲库后台，打开新的。
# 后台装到固定位置 %LOCALAPPDATA%\AX-Suno-Premiere\Backend，解压出来的文件夹以后可以删。
# -BackendOnly 只换后台；-BackendName / -BackendHome 给测试用，避免碰到正在用的后台。
$ErrorActionPreference = 'Stop'
$taskResultCode = 1
$taskPrefix = 'AX-Suno-Premiere-'
$taskPluginId = 'com.ax.premiere.suno-native'
$taskMinPremiere = '25.6.0'

function Get-AXStreamHash([System.IO.Stream]$SourceStream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($SourceStream)).Replace('-', '') }
    finally { $sha.Dispose() }
}
function Get-AXFileHash([string]$SourceFile) {
    $sourceHandle = [IO.File]::OpenRead($SourceFile)
    try { return (Get-AXStreamHash $sourceHandle) }
    finally { $sourceHandle.Dispose() }
}
function Test-BundledFFmpeg {
    $mediaExe = Join-Path $PSScriptRoot 'library\ffmpeg.exe'
    $mediaHash = $mediaExe + '.sha256'
    if (!(Test-Path -LiteralPath $mediaExe -PathType Leaf) -or !(Test-Path -LiteralPath $mediaHash -PathType Leaf)) {
        throw '缺少内置 FFmpeg 或其校验文件，请完整解压安装包。'
    }
    $expected = ([IO.File]::ReadAllText($mediaHash).Trim() -split '\s+')[0]
    if ($expected -notmatch '^[0-9a-fA-F]{64}$' -or (Get-AXFileHash $mediaExe) -ne $expected) {
        throw '内置 FFmpeg 校验失败，请重新完整解压安装包。'
    }
    Write-Output 'CHECK_OK: FFmpeg checksum verified.'
}

# 先写到旁边再改名，中途断掉也不会留下半个文件
function Copy-BackendFile([string]$From, [string]$To) {
    if ((Test-Path -LiteralPath $To -PathType Leaf) -and (Get-AXFileHash $From) -eq (Get-AXFileHash $To)) { return }
    $taskFresh = $To + '.new'
    Copy-Item -LiteralPath $From -Destination $taskFresh -Force
    if ((Get-AXFileHash $From) -ne (Get-AXFileHash $taskFresh)) { throw ('复制不完整：' + $To) }
    if (Test-Path -LiteralPath $To -PathType Leaf) { Move-Item -LiteralPath $To -Destination ($To + '.old') -Force }
    Move-Item -LiteralPath $taskFresh -Destination $To -Force
}
function New-BackendShortcut([string]$Target) {
    try {
        $taskShell = New-Object -ComObject WScript.Shell
        foreach ($taskPlace in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('DesktopDirectory'))) {
            if (!$taskPlace) { continue }
            $taskLink = $taskShell.CreateShortcut((Join-Path $taskPlace 'AX曲库后台.lnk'))
            $taskLink.TargetPath = $Target
            $taskLink.WorkingDirectory = Split-Path -Parent $Target
            $taskLink.Save()
        }
        Write-Output 'BACKEND_LINK: 桌面和开始菜单已有「AX曲库后台」快捷方式。'
    } catch { Write-Output ('BACKEND_WARN: 快捷方式没建成，后台在 ' + $Target) }
}

# 把包里的后台装到固定位置，关掉其他正在开的曲库后台，再打开它。这一步出错只提醒，不影响插件的安装结果
function Switch-Backend {
    $taskPackDir = Join-Path $PSScriptRoot 'library'
    $taskPackExe = Join-Path $taskPackDir ($BackendName + '.exe')
    if (!(Test-Path -LiteralPath $taskPackExe -PathType Leaf)) { Write-Output 'BACKEND_SKIP: 这个包里没有曲库后台。'; return }
    $taskHome = if ($BackendHome) { [IO.Path]::GetFullPath($BackendHome) } else { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'AX-Suno-Premiere\Backend' }
    New-Item -ItemType Directory -Path $taskHome -Force | Out-Null
    $taskNewExe = Join-Path $taskHome ($BackendName + '.exe')
    $taskSame = (Test-Path -LiteralPath $taskNewExe -PathType Leaf) -and (Get-AXFileHash $taskNewExe) -eq (Get-AXFileHash $taskPackExe)
    # 固定位置里的可能已经自动更新过，比这个包新就保留
    if (!$taskSame -and (Test-Path -LiteralPath $taskNewExe -PathType Leaf)) {
        $taskHave = & $taskNewExe --self-check | Out-String
        $taskPack = & $taskPackExe --self-check | Out-String
        $taskA = $null; $taskB = $null
        if ([version]::TryParse($taskHave.Trim(), [ref]$taskA) -and [version]::TryParse($taskPack.Trim(), [ref]$taskB) -and $taskA -gt $taskB) {
            Write-Output ('BACKEND_KEEP: 已装的后台 ' + $taskA + ' 比这个包里的新，保留。')
            $taskSame = $true
        }
    }
    $taskRunning = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -eq ($BackendName + '.exe') -or ($BackendName -eq 'AX曲库后台' -and $_.Name -match '^pythonw?\.exe$' -and $_.CommandLine -match 'library_server\.py')
    })
    $taskOld = @($taskRunning | Where-Object { !($taskSame -and $_.ExecutablePath -eq $taskNewExe) })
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
            Write-Output ('BACKEND_WARN: 旧后台关不掉，请自己关掉它，再重新运行安装。' + $taskItem.ExecutablePath)
            return
        }
        Write-Output ('BACKEND_CLOSED: 已关掉旧后台 ' + $taskItem.ExecutablePath)
    }
    foreach ($taskName in @('ffmpeg.exe', 'ffmpeg.exe.sha256', 'FFmpeg-LICENSE.txt', 'FFmpeg-README.txt')) {
        $taskFrom = Join-Path $taskPackDir $taskName
        if (Test-Path -LiteralPath $taskFrom -PathType Leaf) { Copy-BackendFile $taskFrom (Join-Path $taskHome $taskName) }
    }
    if (!$taskSame) { Copy-BackendFile $taskPackExe $taskNewExe }
    if ($BackendName -eq 'AX曲库后台' -and !$BackendHome) { New-BackendShortcut $taskNewExe }
    if ($taskRunning.Count -gt $taskOld.Count) { Write-Output 'BACKEND_OK: 新后台已经开着。'; return }
    $taskStarted = Start-Process -FilePath $taskNewExe -WorkingDirectory $taskHome -PassThru
    # 一打开就退出说明这台电脑跑不了新版，换回上一版
    if ($taskStarted.WaitForExit(2500) -and (Test-Path -LiteralPath ($taskNewExe + '.old') -PathType Leaf) -and !$taskSame) {
        Move-Item -LiteralPath $taskNewExe -Destination ($taskNewExe + '.bad') -Force
        Move-Item -LiteralPath ($taskNewExe + '.old') -Destination $taskNewExe -Force
        Start-Process -FilePath $taskNewExe -WorkingDirectory $taskHome
        Write-Output 'BACKEND_WARN: 新后台打不开，已换回上一版。'
        return
    }
    Write-Output ('BACKEND_OK: 已打开新后台 ' + $taskNewExe)
}

if ($BackendOnly) {
    try { Test-BundledFFmpeg; Switch-Backend; exit 0 } catch { Write-Output ('BACKEND_WARN: ' + $_.Exception.Message); exit 1 }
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
    Test-BundledFFmpeg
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

    # 已安装版本交给 Adobe 管理，不预先删除插件文件或改写其他插件的登记。
    $taskPluginHome = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Adobe\UXP'
    $taskRegistryPath = Join-Path $taskPluginHome 'PluginsInfo\v1\premierepro.json'
    $taskPluginsRoot = Join-Path $taskPluginHome 'Plugins\External'
    $taskInstalledPath = Join-Path $taskPluginsRoot ($taskPluginId + '_' + $taskTargetVersion)
    function Test-AXInstalled {
        if (!(Test-Path -LiteralPath $taskRegistryPath -PathType Leaf)) {return $false}
        $taskRegistry = Get-Content -LiteralPath $taskRegistryPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $taskEntries = @($taskRegistry.plugins | Where-Object { $_.pluginId -eq $taskPluginId })
        foreach ($entry in $taskEntries) {
            if ([version]$entry.versionString -gt [version]$taskTargetVersion) {throw '已有更新版本，已停止降级。'}
        }
        if ($taskEntries.Count -ne 1 -or $taskEntries[0].versionString -ne $taskTargetVersion) {return $false}
        $expected = '$localPlugins\External\' + $taskPluginId + '_' + $taskTargetVersion
        if ($taskEntries[0].path -ne $expected -and $taskEntries[0].path -ne $taskInstalledPath) {return $false}
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive=[IO.Compression.ZipFile]::OpenRead($taskPackage)
        try {
            foreach ($file in $archive.Entries) {
                if (!$file.Name) {continue}
                $path = [IO.Path]::GetFullPath((Join-Path $taskInstalledPath $file.FullName))
                if (!$path.StartsWith($taskInstalledPath + '\') -or !(Test-Path -LiteralPath $path -PathType Leaf)) {return $false}
                $stream=$file.Open()
                try {$expectedHash=(Get-AXStreamHash $stream)} finally {$stream.Dispose()}
                if ((Get-AXFileHash $path) -ne $expectedHash) {return $false}
            }
        } finally {$archive.Dispose()}
        return $true
    }
    if (Test-AXInstalled) {
        Write-Output 'INSTALL_VERIFIED: 同版本已安装，文件及登记一致，跳过重复安装。'
    } else {
        if (Get-Process -Name 'Adobe Premiere Pro' -ErrorAction SilentlyContinue) {throw '请保存工程并退出 Premiere 后再安装。'}
        $taskInstall = Invoke-AdobeInstaller ('/install "' + $taskPackage + '"')
        $taskInstall.Text | Set-Content -LiteralPath (Join-Path $taskLogRoot 'last-install.log') -Encoding UTF8
        Write-Output $taskInstall.Text
        if ($taskInstall.ExitCode -ne 0 -or $taskInstall.Text -match '(?i)ExManinit failed|installation failed|failed to install') {throw 'Adobe 安装失败，请查看 last-install.log。'}
        if (!(Test-AXInstalled)) {throw 'Adobe 未完成本地登记或插件文件缺失，未修改其他插件。请检查 Creative Cloud 管理插件。'}
        Write-Output 'INSTALL_VERIFIED: 已验证 Premiere 登记及插件文件。'
    }
    $taskResultCode = 0
    try { Switch-Backend } catch { Write-Output ('BACKEND_WARN: 没有换成新后台，请关掉旧的，再打开 library 里的后台。' + $_.Exception.Message) }
} catch {
    Write-Output ('INSTALL_NOT_VERIFIED: ' + $_.Exception.Message)
}
exit $taskResultCode
