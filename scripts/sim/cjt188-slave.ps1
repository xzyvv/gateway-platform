<#
.SYNOPSIS
    CJT188（CJ/T 188）串口从站模拟器（Windows PowerShell 5.1，零第三方依赖）。

.DESCRIPTION
    仅使用 PowerShell + .NET 内置 System.IO.Ports.SerialPort，模拟一块 CJT188 表计，
    用于联调网关 gateway-core 的 cjt188 南向采集器。

    帧格式：68 ADDR(7) CTRL LEN DATA CS 16（没有第二个 0x68）
    - 地址：7 字节，线上低字节在前（"00000001234567" -> 67 45 23 01 00 00 00）
    - 校验和：从第一个 0x68 到 CS 前所有字节之和 mod 256
    - vendor7（默认，内建方言）：7 字节 DI（配置 DI 反转后每字节 +0x33），数据区 +0x33
    - 2004（CJ/T 188-2004 标准方言）：2 字节 DI + SER(0x00)，数据区无偏移

    支持控制码：
    - 0x01 读数据 / 读通信地址（DI=A0180000000000 或 A018） -> 0x81
    - 0x04 写数据 -> 0x84（回显 DI(+SER) + 状态 0x00）
    - 0x15 写通信地址（仅 2004 方言） -> 0x95（回显 DI+SER + 状态 0x00，并更新表地址）

.PARAMETER Port
    串口名，如 COM11。非 -SelfTest 时必填。

.PARAMETER BaudRate
    波特率，默认 9600。

.PARAMETER Parity
    校验位：None（默认）/ Even / Odd / Mark / Space。

.PARAMETER DataBits
    数据位，默认 8。

.PARAMETER StopBits
    停止位：One（默认）/ Two。

.PARAMETER Address
    14 位表地址（十进制数字，不足 14 位左侧补 0），默认 00000001234567。

.PARAMETER Variant
    协议方言：vendor7（默认，内建 7 字节 DI + 0x33 偏移）或 2004（2 字节 DI + SER，无偏移）。

.PARAMETER ValueBytes
    读数据返回的明文值字节（十六进制、逗号分隔），默认 34,12,00,00
    （BCD 低字节在前，对应 1234.0）。vendor7 应答时逐字节 +0x33，2004 原样返回。

.PARAMETER SelfTest
    不打开串口，构造真实请求帧自检协议收发与解析逻辑。

.PARAMETER Quiet
    静默模式：不打印逐帧收发日志（启动摘要与示例配置仍打印）。

.PARAMETER Help
    打印帮助并退出。

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -SelfTest

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -Port COM11

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -Port COM11 -Variant 2004 -Address 00000001234567
#>

[CmdletBinding()]
param(
    [string]$Port = '',
    [int]$BaudRate = 9600,
    [ValidateSet('None', 'Even', 'Odd', 'Mark', 'Space')]
    [string]$Parity = 'None',
    [int]$DataBits = 8,
    [ValidateSet('One', 'Two')]
    [string]$StopBits = 'One',
    [string]$Address = '00000001234567',
    [ValidateSet('vendor7', '2004')]
    [string]$Variant = 'vendor7',
    [string]$ValueBytes = '34,12,00,00',
    [switch]$SelfTest,
    [switch]$Quiet,
    [switch]$Help
)

# =========================================================================
# 通用辅助函数（纯函数，主循环与 -SelfTest 共用）
# =========================================================================

function Show-Usage {
    Write-Host @'
CJT188 串口从站模拟器（Windows PowerShell 5.1，零依赖）

用法:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -Port COM11 [选项]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -SelfTest
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -Help

参数:
  -Port <串口名>         串口名，如 COM11（非 -SelfTest 时必填）
  -BaudRate <整数>       波特率，默认 9600
  -Parity <值>           校验位：None(默认) / Even / Odd / Mark / Space
  -DataBits <整数>       数据位，默认 8
  -StopBits <值>         停止位：One(默认) / Two
  -Address <表地址>      表地址（最多 14 位十进制数字，左侧补 0），默认 00000001234567
  -Variant <方言>        vendor7(默认，内建 7 字节 DI +0x33) / 2004(2 字节 DI+SER，无偏移)
  -ValueBytes <十六进制> 读数据明文值字节，逗号分隔，默认 34,12,00,00（BCD 低字节在前 = 1234.0）
  -SelfTest              自检：构造真实请求帧验证响应，不打开串口
  -Quiet                 不打印逐帧收发日志
  -Help                  显示本帮助

协议要点:
  帧格式  : 68 ADDR(7) CTRL LEN DATA CS 16（没有第二个 0x68），总长 12+LEN
  地址线序: 低字节在前（00000001234567 -> 67 45 23 01 00 00 00）
  校验和  : 从第一个 0x68 到 CS 前所有字节之和 mod 256
  控制码  : 0x01 读数据/读通信地址 -> 0x81；0x04 写数据 -> 0x84；
            0x15 写通信地址（仅 2004） -> 0x95
'@
}

function Format-CjtHex {
    param(
        [AllowNull()]
        [AllowEmptyCollection()]
        [byte[]]$Bytes
    )
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '' }
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($b in $Bytes) {
        [void]$parts.Add(('{0:X2}' -f [int]$b))
    }
    return ($parts -join ' ')
}

function Convert-HexTextToBytes {
    param([string]$Text)
    $clean = ($Text -replace '[^0-9A-Fa-f]', '')
    if ($clean.Length -eq 0 -or ($clean.Length % 2) -ne 0) {
        throw "非法十六进制串: $Text"
    }
    $out = New-Object byte[] ($clean.Length / 2)
    for ($i = 0; $i -lt $out.Length; $i++) {
        $out[$i] = [Convert]::ToByte($clean.Substring($i * 2, 2), 16)
    }
    return ,$out
}

function Convert-ValueBytes {
    param([string]$Text)
    if ($null -eq $Text -or $Text.Trim().Length -eq 0) {
        throw '-ValueBytes 不能为空（示例: 34,12,00,00）'
    }
    $tokens = $Text.Trim() -split '[,\s]+'
    $out = New-Object System.Collections.Generic.List[byte]
    foreach ($t in $tokens) {
        if ($t.Length -eq 0) { continue }
        if ($t -notmatch '^[0-9A-Fa-f]{1,2}$') {
            throw "-ValueBytes 含非法字节 '$t'（应为十六进制字节，逗号分隔，如 34,12,00,00）"
        }
        [void]$out.Add([Convert]::ToByte($t, 16))
    }
    if ($out.Count -eq 0) {
        throw '-ValueBytes 未解析出任何字节（示例: 34,12,00,00）'
    }
    return ,$out.ToArray()
}

function Convert-AddressToWire {
    param([string]$AddressText)
    $trimmed = $AddressText.Trim()
    if ($trimmed -notmatch '^\d{1,14}$') {
        throw "-Address 非法: '$AddressText'（应为 1~14 位十进制数字，默认 00000001234567）"
    }
    $padded = $trimmed.PadLeft(14, '0')
    $highFirst = New-Object byte[] 7
    for ($i = 0; $i -lt 7; $i++) {
        $highFirst[$i] = [Convert]::ToByte($padded.Substring($i * 2, 2), 16)
    }
    [Array]::Reverse($highFirst)
    return ,$highFirst
}

function Format-AddressFromWire {
    param([byte[]]$Wire)
    $highFirst = New-Object byte[] 7
    [Array]::Copy($Wire, $highFirst, 7)
    [Array]::Reverse($highFirst)
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $highFirst) {
        [void]$sb.Append(('{0:X2}' -f [int]$b))
    }
    return $sb.ToString()
}

function Add-CjtOffset33 {
    param([byte[]]$Bytes)
    $out = New-Object byte[] $Bytes.Length
    for ($i = 0; $i -lt $Bytes.Length; $i++) {
        $out[$i] = [byte](($Bytes[$i] + 0x33) -band 0xFF)
    }
    return ,$out
}

function Remove-CjtOffset33 {
    param([byte[]]$Bytes)
    $out = New-Object byte[] $Bytes.Length
    for ($i = 0; $i -lt $Bytes.Length; $i++) {
        $out[$i] = [byte](($Bytes[$i] - 0x33 + 0x100) -band 0xFF)
    }
    return ,$out
}

function Get-Checksum8 {
    param(
        [byte[]]$Bytes,
        [int]$Count = -1
    )
    if ($Count -lt 0 -or $Count -gt $Bytes.Length) { $Count = $Bytes.Length }
    $sum = 0
    for ($i = 0; $i -lt $Count; $i++) {
        $sum = ($sum + $Bytes[$i]) -band 0xFF
    }
    return $sum
}

function Test-Cjt188FrameValid {
    param([byte[]]$Frame)
    if ($null -eq $Frame -or $Frame.Length -lt 12) { return $false }
    if ($Frame[0] -ne 0x68) { return $false }
    $len = [int]$Frame[9]
    if ($Frame.Length -ne (12 + $len)) { return $false }
    if ($Frame[11 + $len] -ne 0x16) { return $false }
    $cs = Get-Checksum8 -Bytes $Frame -Count (10 + $len)
    if ($cs -ne [int]$Frame[10 + $len]) { return $false }
    return $true
}

# 组帧：68 ADDR(7) CTRL LEN DATA CS 16（无第二个 0x68，地址低字节在前）
function Build-Cjt188Frame {
    param(
        [byte[]]$AddrWire,
        [byte]$Ctrl,
        [AllowEmptyCollection()]
        [byte[]]$Data
    )
    if ($null -eq $Data) { $Data = [byte[]]@() }
    if ($AddrWire.Length -ne 7) { throw 'CJT188 地址必须为 7 字节' }
    if ($Data.Length -gt 255) { throw 'CJT188 数据区超过 255 字节（LEN 单字节）' }
    $frame = New-Object byte[] (12 + $Data.Length)
    $frame[0] = 0x68
    for ($i = 0; $i -lt 7; $i++) { $frame[1 + $i] = $AddrWire[$i] }
    $frame[8] = $Ctrl
    $frame[9] = [byte]$Data.Length
    for ($i = 0; $i -lt $Data.Length; $i++) { $frame[10 + $i] = $Data[$i] }
    $frame[10 + $Data.Length] = [byte](Get-Checksum8 -Bytes $frame -Count (10 + $Data.Length))
    $frame[11 + $Data.Length] = 0x16
    return ,$frame
}

# Vendor7 DI：配置书写顺序 14 位 hex -> 7 字节 -> 反转（低字节在前）-> 每字节 +0x33
function Convert-DiToVendor7Wire {
    param([string]$DataId)
    $id = $DataId.Trim()
    if ($id -notmatch '^[0-9A-Fa-f]{14}$') {
        throw "Vendor7 DI 必须为 14 位十六进制: $DataId"
    }
    $bytes = New-Object byte[] 7
    for ($i = 0; $i -lt 7; $i++) {
        $bytes[$i] = [Convert]::ToByte($id.Substring($i * 2, 2), 16)
    }
    [Array]::Reverse($bytes)
    return ,(Add-CjtOffset33 -Bytes $bytes)
}

# V2004 DI：配置书写顺序 4 位 hex -> 2 字节原样 + SER(0x00)，无偏移
function Convert-DiToV2004Prefix {
    param(
        [string]$DataId,
        [byte]$Ser = 0x00
    )
    $id = $DataId.Trim()
    if ($id -notmatch '^[0-9A-Fa-f]{4}$') {
        throw "V2004 DI 必须为 4 位十六进制: $DataId"
    }
    $out = New-Object byte[] 3
    $out[0] = [Convert]::ToByte($id.Substring(0, 2), 16)
    $out[1] = [Convert]::ToByte($id.Substring(2, 2), 16)
    $out[2] = $Ser
    return ,$out
}

# 从接收缓冲区提取完整合法帧（处理噪声、粘包、分片、校验和错误重同步）
function Get-Cjt188Frames {
    param([System.Collections.Generic.List[byte]]$Buffer)
    $frames = New-Object System.Collections.Generic.List[object]
    while ($true) {
        $start = -1
        for ($i = 0; $i -lt $Buffer.Count; $i++) {
            if ($Buffer[$i] -eq 0x68) { $start = $i; break }
        }
        if ($start -lt 0) {
            # 缓冲区内没有帧头，全部是噪声
            $Buffer.Clear()
            break
        }
        if ($start -gt 0) {
            $Buffer.RemoveRange(0, $start)
        }
        if ($Buffer.Count -lt 10) { break }
        $len = [int]$Buffer[9]
        $total = 12 + $len
        if ($Buffer.Count -lt $total) { break }
        $csPos = 10 + $len
        $sum = 0
        for ($i = 0; $i -lt $csPos; $i++) {
            $sum = ($sum + $Buffer[$i]) -band 0xFF
        }
        $csOk = ($sum -eq [int]$Buffer[$csPos])
        $endOk = ($Buffer[$total - 1] -eq 0x16)
        if (-not $csOk -or -not $endOk) {
            # 校验和或结束符错误：丢弃当前 0x68，向后重同步
            $Buffer.RemoveAt(0)
            continue
        }
        $frame = New-Object byte[] $total
        for ($i = 0; $i -lt $total; $i++) { $frame[$i] = $Buffer[$i] }
        $Buffer.RemoveRange(0, $total)
        [void]$frames.Add($frame)
    }
    return ,$frames
}

function Get-Cjt188RequestLabel {
    param(
        [int]$Ctrl,
        [byte[]]$Data,
        [hashtable]$State
    )
    if ($Ctrl -eq 0x01) {
        if ($State.Variant -eq 'vendor7') {
            $addrDi = Convert-DiToVendor7Wire -DataId 'A0180000000000'
            if ($Data.Length -eq $addrDi.Length) {
                $same = $true
                for ($i = 0; $i -lt $Data.Length; $i++) {
                    if ($Data[$i] -ne $addrDi[$i]) { $same = $false; break }
                }
                if ($same) { return '读通信地址' }
            }
            return '读数据'
        }
        if ($Data.Length -ge 2 -and $Data[0] -eq 0xA0 -and $Data[1] -eq 0x18) {
            return '读通信地址'
        }
        return '读数据'
    }
    if ($Ctrl -eq 0x04) { return '写数据' }
    if ($Ctrl -eq 0x15) { return '写通信地址' }
    return ('未知控制码 0x{0:X2}' -f $Ctrl)
}

# 根据请求帧构造应答帧；无效帧 / 校验失败 / 非本表地址（且非广播）返回 $null
function Get-Cjt188Reply {
    param(
        [byte[]]$Frame,
        [hashtable]$State
    )
    if ($null -eq $Frame -or $Frame.Length -lt 12) { return $null }
    if ($Frame[0] -ne 0x68) { return $null }
    $len = [int]$Frame[9]
    if ($Frame.Length -ne (12 + $len)) { return $null }
    if ($Frame[11 + $len] -ne 0x16) { return $null }
    $cs = Get-Checksum8 -Bytes $Frame -Count (10 + $len)
    if ($cs -ne [int]$Frame[10 + $len]) { return $null }

    $reqAddr = New-Object byte[] 7
    [Array]::Copy($Frame, 1, $reqAddr, 0, 7)
    $stateAddr = New-Object byte[] 7
    [Array]::Copy([byte[]]$State.AddressWire, 0, $stateAddr, 0, 7)
    $isBroadcast = $true
    $isForMe = $true
    for ($i = 0; $i -lt 7; $i++) {
        if ($reqAddr[$i] -ne 0xAA) { $isBroadcast = $false }
        if ($reqAddr[$i] -ne $stateAddr[$i]) { $isForMe = $false }
    }
    if (-not $isForMe -and -not $isBroadcast) { return $null }

    $ctrl = [int]$Frame[8]
    $data = New-Object byte[] $len
    if ($len -gt 0) {
        [Array]::Copy($Frame, 10, $data, 0, $len)
    }
    $valueBytes = [byte[]]$State.ValueBytes
    $respCtrl = $ctrl -bor 0x80
    $respData = $null

    if ($State.Variant -eq 'vendor7') {
        $addrDiWire = Convert-DiToVendor7Wire -DataId 'A0180000000000'
        if ($ctrl -eq 0x01) {
            $isReadAddr = ($data.Length -eq $addrDiWire.Length)
            if ($isReadAddr) {
                for ($i = 0; $i -lt $addrDiWire.Length; $i++) {
                    if ($data[$i] -ne $addrDiWire[$i]) { $isReadAddr = $false; break }
                }
            }
            $buf = New-Object System.Collections.Generic.List[byte]
            if ($isReadAddr) {
                # 回显请求加密 DI + 7 字节表地址（线上低字节在前，每字节 +0x33）
                foreach ($b in $data) { [void]$buf.Add($b) }
                foreach ($b in (Add-CjtOffset33 -Bytes $stateAddr)) { [void]$buf.Add($b) }
            } else {
                # 回显请求加密 DI + 加密的值字节
                $prefixLen = [Math]::Min(7, $data.Length)
                for ($i = 0; $i -lt $prefixLen; $i++) { [void]$buf.Add($data[$i]) }
                foreach ($b in (Add-CjtOffset33 -Bytes $valueBytes)) { [void]$buf.Add($b) }
            }
            $respCtrl = 0x81
            $respData = $buf.ToArray()
        }
        elseif ($ctrl -eq 0x04) {
            # 回显请求加密 DI + 加密状态字 0x00（线上 0x33）；新值去偏移后写入 State.ValueBytes，后续读回新值
            $prefixLen = [Math]::Min(7, $data.Length)
            if ($data.Length -gt 7) {
                $writtenPlain = New-Object byte[] ($data.Length - 7)
                for ($i = 0; $i -lt $writtenPlain.Length; $i++) {
                    $writtenPlain[$i] = [byte](($data[7 + $i] - 0x33) -band 0xFF)
                }
                $State.ValueBytes = $writtenPlain
            }
            $buf = New-Object System.Collections.Generic.List[byte]
            for ($i = 0; $i -lt $prefixLen; $i++) { [void]$buf.Add($data[$i]) }
            [void]$buf.Add(0x33)
            $respCtrl = 0x84
            $respData = $buf.ToArray()
        }
        else {
            $respCtrl = $ctrl -bor 0x80
            $respData = [byte[]]@(0x33)
        }
    }
    else {
        # V2004 标准方言：2 字节 DI + SER，无 +0x33 偏移
        if ($ctrl -eq 0x01) {
            $isReadAddr = ($data.Length -ge 3 -and $data[0] -eq 0xA0 -and $data[1] -eq 0x18)
            $buf = New-Object System.Collections.Generic.List[byte]
            if ($isReadAddr) {
                # 回显 DI(2)+SER(1) + 7 字节表地址（低字节在前，无偏移）
                for ($i = 0; $i -lt 3; $i++) { [void]$buf.Add($data[$i]) }
                foreach ($b in $stateAddr) { [void]$buf.Add($b) }
            } else {
                # 回显 DI(2)+SER(1) + 值明文（无偏移）
                $prefixLen = [Math]::Min(3, $data.Length)
                for ($i = 0; $i -lt $prefixLen; $i++) { [void]$buf.Add($data[$i]) }
                foreach ($b in $valueBytes) { [void]$buf.Add($b) }
            }
            $respCtrl = 0x81
            $respData = $buf.ToArray()
        }
        elseif ($ctrl -eq 0x04) {
            # 回显 DI(2)+SER(1) + 状态字 0x00（无偏移）；新值写入 State.ValueBytes，后续读回新值
            $prefixLen = [Math]::Min(3, $data.Length)
            if ($data.Length -gt 3) {
                $writtenPlain = New-Object byte[] ($data.Length - 3)
                [Array]::Copy($data, 3, $writtenPlain, 0, $writtenPlain.Length)
                $State.ValueBytes = $writtenPlain
            }
            $buf = New-Object System.Collections.Generic.List[byte]
            for ($i = 0; $i -lt $prefixLen; $i++) { [void]$buf.Add($data[$i]) }
            [void]$buf.Add(0x00)
            $respCtrl = 0x84
            $respData = $buf.ToArray()
        }
        elseif ($ctrl -eq 0x15) {
            # 写通信地址：DI(A0 18)+SER+新地址(7 字节，线序低字节在前)
            $buf = New-Object System.Collections.Generic.List[byte]
            $respCtrl = 0x95
            if ($data.Length -ge 10 -and $data[0] -eq 0xA0 -and $data[1] -eq 0x18) {
                for ($i = 0; $i -lt 3; $i++) { [void]$buf.Add($data[$i]) }
                [void]$buf.Add(0x00)
                $respData = $buf.ToArray()
                $newAddr = New-Object byte[] 7
                for ($i = 0; $i -lt 7; $i++) { $newAddr[$i] = $data[3 + $i] }
                $State.AddressWire = $newAddr
                $State.Address = Format-AddressFromWire -Wire $newAddr
            } else {
                for ($i = 0; $i -lt [Math]::Min(3, $data.Length); $i++) { [void]$buf.Add($data[$i]) }
                [void]$buf.Add(0x01)
                $respData = $buf.ToArray()
            }
        }
        else {
            $respCtrl = $ctrl -bor 0x80
            $respData = [byte[]]@(0x00)
        }
    }

    $reply = Build-Cjt188Frame -AddrWire $stateAddr -Ctrl ([byte]$respCtrl) -Data ([byte[]]$respData)
    return ,$reply
}

# =========================================================================
# 自检模式
# =========================================================================

if ($Help) {
    Show-Usage
    exit 0
}

if ($SelfTest) {
    try {
        $passed = 0

        # 1. 地址线序：00000001234567 -> 67 45 23 01 00 00 00
        $testAddrWire = Convert-AddressToWire -AddressText '00000001234567'
        $expectedAddrWire = Convert-HexTextToBytes -Text '67 45 23 01 00 00 00'
        if ((Format-CjtHex -Bytes $testAddrWire) -ne (Format-CjtHex -Bytes $expectedAddrWire)) {
            throw ("地址线序错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedAddrWire), (Format-CjtHex -Bytes $testAddrWire))
        }
        Write-Host '  [PASS] 1. 表地址 BCD 线序（低字节在前）'
        $passed++

        # 2. Vendor7 读数据（0x01 -> 0x81）
        $state7 = @{
            Variant     = 'vendor7'
            Address     = '00000001234567'
            AddressWire = $testAddrWire
            ValueBytes  = (Convert-ValueBytes -Text '34,12,00,00')
        }
        $di7 = Convert-DiToVendor7Wire -DataId '901F0012345678'
        $readReq7 = Build-Cjt188Frame -AddrWire $testAddrWire -Ctrl 0x01 -Data $di7
        $goldenReadReq7 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 01 07 ab 89 67 45 33 52 c3 68 16'
        if ((Format-CjtHex -Bytes $readReq7) -ne (Format-CjtHex -Bytes $goldenReadReq7)) {
            throw ("Vendor7 读请求帧与 golden 不一致：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $goldenReadReq7), (Format-CjtHex -Bytes $readReq7))
        }
        $reply7 = Get-Cjt188Reply -Frame $readReq7 -State $state7
        $goldenResp7 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 81 0b ab 89 67 45 33 52 c3 67 45 33 33 fe 16'
        if ($null -eq $reply7) { throw 'Vendor7 读请求未产生应答' }
        if ((Format-CjtHex -Bytes $reply7) -ne (Format-CjtHex -Bytes $goldenResp7)) {
            throw ("Vendor7 读响应帧与 golden 不一致：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $goldenResp7), (Format-CjtHex -Bytes $reply7))
        }
        if ([int]$reply7[8] -ne 0x81) { throw ("Vendor7 读响应控制码应为 0x81，实际 0x{0:X2}" -f [int]$reply7[8]) }
        $respLen7 = [int]$reply7[9]
        $respData7 = New-Object byte[] $respLen7
        [Array]::Copy($reply7, 10, $respData7, 0, $respLen7)
        $plain7 = Remove-CjtOffset33 -Bytes $respData7
        $expectedPlain7 = Convert-HexTextToBytes -Text '78 56 34 12 00 1F 90 34 12 00 00'
        if ((Format-CjtHex -Bytes $plain7) -ne (Format-CjtHex -Bytes $expectedPlain7)) {
            throw ("Vendor7 读响应 -0x33 后内容错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedPlain7), (Format-CjtHex -Bytes $plain7))
        }
        $plainValue7 = New-Object byte[] 4
        [Array]::Copy($plain7, 7, $plainValue7, 0, 4)
        if ((Format-CjtHex -Bytes $plainValue7) -ne '34 12 00 00') {
            throw ("Vendor7 读数据值经 -0x33 后应为 34 12 00 00，实际 {0}" -f (Format-CjtHex -Bytes $plainValue7))
        }
        $bcdValue = 0
        for ($i = $plainValue7.Length - 1; $i -ge 0; $i--) {
            $byteVal = [int]$plainValue7[$i]
            $bcdValue = $bcdValue * 100 + (($byteVal -shr 4) * 10) + ($byteVal -band 0x0F)
        }
        if ($bcdValue -ne 1234) { throw "BCD 值解码应为 1234，实际 $bcdValue" }
        Write-Host '  [PASS] 2. Vendor7 读数据（0x01 -> 0x81，DI/值 +0x33，-0x33 后值=1234）'
        $passed++

        # 3. Vendor7 写数据（0x04 -> 0x84）
        $writeReqData7 = New-Object System.Collections.Generic.List[byte]
        foreach ($b in $di7) { [void]$writeReqData7.Add($b) }
        foreach ($b in (Add-CjtOffset33 -Bytes ([byte[]]@(0x34, 0x12, 0x00, 0x00)))) { [void]$writeReqData7.Add($b) }
        $writeReq7 = Build-Cjt188Frame -AddrWire $testAddrWire -Ctrl 0x04 -Data $writeReqData7.ToArray()
        $replyWrite7 = Get-Cjt188Reply -Frame $writeReq7 -State $state7
        if ($null -eq $replyWrite7) { throw 'Vendor7 写数据请求未产生应答' }
        if (-not (Test-Cjt188FrameValid -Frame $replyWrite7)) { throw 'Vendor7 写响应帧校验失败' }
        if ([int]$replyWrite7[8] -ne 0x84) { throw ("Vendor7 写响应控制码应为 0x84，实际 0x{0:X2}" -f [int]$replyWrite7[8]) }
        $writeRespLen7 = [int]$replyWrite7[9]
        $writeRespData7 = New-Object byte[] $writeRespLen7
        [Array]::Copy($replyWrite7, 10, $writeRespData7, 0, $writeRespLen7)
        $writePlain7 = Remove-CjtOffset33 -Bytes $writeRespData7
        $expectedWritePlain7 = Convert-HexTextToBytes -Text '78 56 34 12 00 1F 90 00'
        if ((Format-CjtHex -Bytes $writePlain7) -ne (Format-CjtHex -Bytes $expectedWritePlain7)) {
            throw ("Vendor7 写响应 -0x33 后应为 DI 明文 + 状态 0x00：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedWritePlain7), (Format-CjtHex -Bytes $writePlain7))
        }
        Write-Host '  [PASS] 3. Vendor7 写数据（0x04 -> 0x84，回显 DI + 加密状态 0x33 -> 0x00）'
        $passed++

        # 4. Vendor7 读通信地址（广播 AA*7，DI=A0180000000000，0x01 -> 0x81）
        $broadcast = [byte[]]@(0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA)
        $addrDi7 = Convert-DiToVendor7Wire -DataId 'A0180000000000'
        $expectedAddrDi7 = Convert-HexTextToBytes -Text '33 33 33 33 33 4b d3'
        if ((Format-CjtHex -Bytes $addrDi7) -ne (Format-CjtHex -Bytes $expectedAddrDi7)) {
            throw ("Vendor7 读地址 DI 编码错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedAddrDi7), (Format-CjtHex -Bytes $addrDi7))
        }
        $addrReq7 = Build-Cjt188Frame -AddrWire $broadcast -Ctrl 0x01 -Data $addrDi7
        $addrReply7 = Get-Cjt188Reply -Frame $addrReq7 -State $state7
        if ($null -eq $addrReply7) { throw 'Vendor7 广播读通信地址未产生应答' }
        if (-not (Test-Cjt188FrameValid -Frame $addrReply7)) { throw 'Vendor7 读地址响应帧校验失败' }
        if ([int]$addrReply7[8] -ne 0x81) { throw ("Vendor7 读地址响应控制码应为 0x81，实际 0x{0:X2}" -f [int]$addrReply7[8]) }
        $addrReplyFrameAddr = New-Object byte[] 7
        [Array]::Copy($addrReply7, 1, $addrReplyFrameAddr, 0, 7)
        if ((Format-CjtHex -Bytes $addrReplyFrameAddr) -ne (Format-CjtHex -Bytes $testAddrWire)) {
            throw ("广播读地址应答帧地址应为表地址 {0}，实际 {1}" -f (Format-CjtHex -Bytes $testAddrWire), (Format-CjtHex -Bytes $addrReplyFrameAddr))
        }
        $addrRespLen7 = [int]$addrReply7[9]
        $addrRespData7 = New-Object byte[] $addrRespLen7
        [Array]::Copy($addrReply7, 10, $addrRespData7, 0, $addrRespLen7)
        $addrPlain7 = Remove-CjtOffset33 -Bytes $addrRespData7
        $addrPlainDi7 = New-Object byte[] 7
        [Array]::Copy($addrPlain7, 0, $addrPlainDi7, 0, 7)
        $expectedAddrPlainDi7 = Convert-HexTextToBytes -Text '00 00 00 00 00 18 A0'
        if ((Format-CjtHex -Bytes $addrPlainDi7) -ne (Format-CjtHex -Bytes $expectedAddrPlainDi7)) {
            throw ("Vendor7 读地址响应前缀 DI 错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedAddrPlainDi7), (Format-CjtHex -Bytes $addrPlainDi7))
        }
        $addrPlainAddr7 = New-Object byte[] 7
        [Array]::Copy($addrPlain7, 7, $addrPlainAddr7, 0, 7)
        if ((Format-CjtHex -Bytes $addrPlainAddr7) -ne (Format-CjtHex -Bytes $testAddrWire)) {
            throw ("Vendor7 读地址响应 -0x33 后地址字段错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $testAddrWire), (Format-CjtHex -Bytes $addrPlainAddr7))
        }
        $formattedAddr = Format-AddressFromWire -Wire $addrPlainAddr7
        if ($formattedAddr -ne '00000001234567') {
            throw "Vendor7 读地址格式化结果应为 00000001234567，实际 $formattedAddr"
        }
        Write-Host '  [PASS] 4. Vendor7 读通信地址（广播 DI=A0180000000000 -> 0x81，表地址=00000001234567）'
        $passed++

        # 5. V2004 读数据（0x01 -> 0x81，无偏移）
        $state2004 = @{
            Variant     = '2004'
            Address     = '00000001234567'
            AddressWire = $testAddrWire
            ValueBytes  = (Convert-ValueBytes -Text '34,12,00,00')
        }
        $di2004 = Convert-DiToV2004Prefix -DataId '901F'
        $readReq2004 = Build-Cjt188Frame -AddrWire $testAddrWire -Ctrl 0x01 -Data $di2004
        $goldenReadReq2004 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 01 03 90 1f 00 eb 16'
        if ((Format-CjtHex -Bytes $readReq2004) -ne (Format-CjtHex -Bytes $goldenReadReq2004)) {
            throw ("V2004 读请求帧与 golden 不一致：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $goldenReadReq2004), (Format-CjtHex -Bytes $readReq2004))
        }
        $reply2004 = Get-Cjt188Reply -Frame $readReq2004 -State $state2004
        if ($null -eq $reply2004) { throw 'V2004 读数据请求未产生应答' }
        $goldenResp2004 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 81 07 90 1F 00 34 12 00 00 B5 16'
        if ((Format-CjtHex -Bytes $reply2004) -ne (Format-CjtHex -Bytes $goldenResp2004)) {
            throw ("V2004 读响应帧错误（应无 +0x33 偏移）：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $goldenResp2004), (Format-CjtHex -Bytes $reply2004))
        }
        Write-Host '  [PASS] 5. V2004 读数据（0x01 -> 0x81，DI2+SER+值明文，无偏移）'
        $passed++

        # 6. V2004 写数据（0x04 -> 0x84，无偏移）
        $writeReqData2004 = New-Object System.Collections.Generic.List[byte]
        foreach ($b in $di2004) { [void]$writeReqData2004.Add($b) }
        foreach ($b in [byte[]]@(0x34, 0x12, 0x00, 0x00)) { [void]$writeReqData2004.Add($b) }
        $writeReq2004 = Build-Cjt188Frame -AddrWire $testAddrWire -Ctrl 0x04 -Data $writeReqData2004.ToArray()
        $replyWrite2004 = Get-Cjt188Reply -Frame $writeReq2004 -State $state2004
        if ($null -eq $replyWrite2004) { throw 'V2004 写数据请求未产生应答' }
        if (-not (Test-Cjt188FrameValid -Frame $replyWrite2004)) { throw 'V2004 写响应帧校验失败' }
        if ([int]$replyWrite2004[8] -ne 0x84) { throw ("V2004 写响应控制码应为 0x84，实际 0x{0:X2}" -f [int]$replyWrite2004[8]) }
        $writeRespLen2004 = [int]$replyWrite2004[9]
        $writeRespData2004 = New-Object byte[] $writeRespLen2004
        [Array]::Copy($replyWrite2004, 10, $writeRespData2004, 0, $writeRespLen2004)
        $expectedWriteResp2004 = Convert-HexTextToBytes -Text '90 1F 00 00'
        if ((Format-CjtHex -Bytes $writeRespData2004) -ne (Format-CjtHex -Bytes $expectedWriteResp2004)) {
            throw ("V2004 写响应数据应为 90 1F 00 00（无偏移），实际 {0}" -f (Format-CjtHex -Bytes $writeRespData2004))
        }
        Write-Host '  [PASS] 6. V2004 写数据（0x04 -> 0x84，回显 DI2+SER + 状态 0x00，无偏移）'
        $passed++

        # 7. V2004 读通信地址（DI=A018 -> 0x81，DI2+SER + 表地址）
        $addrDi2004 = Convert-DiToV2004Prefix -DataId 'A018'
        $addrReq2004 = Build-Cjt188Frame -AddrWire $broadcast -Ctrl 0x01 -Data $addrDi2004
        $addrReply2004 = Get-Cjt188Reply -Frame $addrReq2004 -State $state2004
        if ($null -eq $addrReply2004) { throw 'V2004 广播读通信地址未产生应答' }
        if (-not (Test-Cjt188FrameValid -Frame $addrReply2004)) { throw 'V2004 读地址响应帧校验失败' }
        if ([int]$addrReply2004[8] -ne 0x81) { throw ("V2004 读地址响应控制码应为 0x81，实际 0x{0:X2}" -f [int]$addrReply2004[8]) }
        $addrRespLen2004 = [int]$addrReply2004[9]
        $addrRespData2004 = New-Object byte[] $addrRespLen2004
        [Array]::Copy($addrReply2004, 10, $addrRespData2004, 0, $addrRespLen2004)
        $expectedAddrResp2004 = New-Object System.Collections.Generic.List[byte]
        foreach ($b in $addrDi2004) { [void]$expectedAddrResp2004.Add($b) }
        foreach ($b in $testAddrWire) { [void]$expectedAddrResp2004.Add($b) }
        if ((Format-CjtHex -Bytes $addrRespData2004) -ne (Format-CjtHex -Bytes $expectedAddrResp2004.ToArray())) {
            throw ("V2004 读地址响应数据错误：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $expectedAddrResp2004.ToArray()), (Format-CjtHex -Bytes $addrRespData2004))
        }
        $addrPart2004 = New-Object byte[] 7
        [Array]::Copy($addrRespData2004, 3, $addrPart2004, 0, 7)
        if ((Format-AddressFromWire -Wire $addrPart2004) -ne '00000001234567') {
            throw 'V2004 读地址响应中的表地址格式化结果错误'
        }
        Write-Host '  [PASS] 7. V2004 读通信地址（广播 DI=A018+SER -> 0x81，表地址=00000001234567）'
        $passed++

        # 8. V2004 写通信地址（0x15 -> 0x95，golden 对照 + 更新表地址）
        $writeAddrReq2004 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 15 0a a0 18 00 90 78 56 34 12 00 00 b3 16'
        $writeAddrReply2004 = Get-Cjt188Reply -Frame $writeAddrReq2004 -State $state2004
        $goldenWriteAddrResp2004 = Convert-HexTextToBytes -Text '68 67 45 23 01 00 00 00 95 04 a0 18 00 00 89 16'
        if ($null -eq $writeAddrReply2004) { throw 'V2004 写通信地址请求未产生应答' }
        if ((Format-CjtHex -Bytes $writeAddrReply2004) -ne (Format-CjtHex -Bytes $goldenWriteAddrResp2004)) {
            throw ("V2004 写地址响应与 golden 不一致：期望 {0}，实际 {1}" -f (Format-CjtHex -Bytes $goldenWriteAddrResp2004), (Format-CjtHex -Bytes $writeAddrReply2004))
        }
        if ($state2004.Address -ne '00001234567890') {
            throw "V2004 写通信地址后表地址应更新为 00001234567890，实际 $($state2004.Address)"
        }
        Write-Host '  [PASS] 8. V2004 写通信地址（0x15 -> 0x95，回显 DI+SER+状态 0x00，并更新表地址）'
        $passed++

        # 9. 校验和错误帧必须忽略
        $badFrame = New-Object byte[] $readReq7.Length
        [Array]::Copy($readReq7, $badFrame, $readReq7.Length)
        $badFrame[$badFrame.Length - 2] = [byte]([int]$badFrame[$badFrame.Length - 2] -bxor 0xFF)
        if (Test-Cjt188FrameValid -Frame $badFrame) { throw '破坏校验和后帧仍被判为合法' }
        $badReply = Get-Cjt188Reply -Frame $badFrame -State $state7
        if ($null -ne $badReply) { throw '校验和错误的请求帧必须忽略（不应答）' }
        Write-Host '  [PASS] 9. 校验和错误帧忽略（不应答）'
        $passed++

        # 10. 噪声 + 坏帧 + 粘包 + 分片：提取器必须重同步出 2 个有效帧
        $stream = New-Object System.Collections.Generic.List[byte]
        foreach ($b in [byte[]]@(0x00, 0x11, 0x22)) { [void]$stream.Add($b) }
        foreach ($b in $badFrame) { [void]$stream.Add($b) }
        foreach ($b in $readReq7) { [void]$stream.Add($b) }
        foreach ($b in $readReq7) { [void]$stream.Add($b) }
        $rxBuf = New-Object 'System.Collections.Generic.List[byte]'
        $extracted = New-Object System.Collections.Generic.List[object]
        $cut = 5
        for ($i = 0; $i -lt $cut; $i++) { [void]$rxBuf.Add($stream[$i]) }
        foreach ($f in (Get-Cjt188Frames -Buffer $rxBuf)) { [void]$extracted.Add($f) }
        for ($i = $cut; $i -lt $stream.Count; $i++) { [void]$rxBuf.Add($stream[$i]) }
        foreach ($f in (Get-Cjt188Frames -Buffer $rxBuf)) { [void]$extracted.Add($f) }
        if ($extracted.Count -ne 2) {
            throw "噪声+坏帧+粘包分片后应提取 2 个有效帧，实际 $($extracted.Count)"
        }
        for ($i = 0; $i -lt $extracted.Count; $i++) {
            if ((Format-CjtHex -Bytes $extracted[$i]) -ne (Format-CjtHex -Bytes $readReq7)) {
                throw ("提取的第 {0} 个帧与原始请求帧不一致" -f ($i + 1))
            }
        }
        if ($rxBuf.Count -ne 0) { throw "提取完成后缓冲区应为空，实际剩余 $($rxBuf.Count) 字节" }
        Write-Host '  [PASS] 10. 噪声/坏帧/粘包/分片处理（重同步并提取 2 个有效帧）'
        $passed++

        Write-Host ''
        Write-Host ("SelfTest 全部通过（共 {0} 项）" -f $passed)
        exit 0
    }
    catch {
        Write-Host ("SelfTest 失败: {0}" -f $_.Exception.Message)
        Write-Host $_.ScriptStackTrace
        exit 1
    }
}

# =========================================================================
# 串口从站主流程
# =========================================================================

if ([string]::IsNullOrWhiteSpace($Port)) {
    Write-Host '错误: 缺少 -Port 参数（如 -Port COM11）；仅 -SelfTest / -Help 可不带串口。'
    Write-Host ''
    Show-Usage
    exit 2
}
$Port = $Port.Trim()

if ($BaudRate -le 0) {
    Write-Host "错误: -BaudRate 非法: $BaudRate"
    exit 2
}
if ($DataBits -lt 5 -or $DataBits -gt 8) {
    Write-Host "错误: -DataBits 非法: $DataBits（应为 5~8，默认 8）"
    exit 2
}

try {
    $addrWire = Convert-AddressToWire -AddressText $Address
    $Address = $Address.Trim().PadLeft(14, '0')
    $valueByteArray = Convert-ValueBytes -Text $ValueBytes
}
catch {
    Write-Host ("错误: {0}" -f $_.Exception.Message)
    exit 2
}

$state = @{
    Variant     = $Variant
    Address     = $Address
    AddressWire = $addrWire
    ValueBytes  = $valueByteArray
}

$serialParity = [System.IO.Ports.Parity]$Parity
$serialStopBits = [System.IO.Ports.StopBits]$StopBits
$parityConfig = $Parity.ToLowerInvariant()
$stopBitsNum = 1
if ($StopBits -eq 'Two') { $stopBitsNum = 2 }

$serial = New-Object System.IO.Ports.SerialPort
$serial.PortName = $Port
$serial.BaudRate = $BaudRate
$serial.Parity = $serialParity
$serial.DataBits = $DataBits
$serial.StopBits = $serialStopBits
$serial.Handshake = [System.IO.Ports.Handshake]::None
$serial.ReadTimeout = 200
$serial.WriteTimeout = 1000

try {
    $serial.Open()
}
catch {
    Write-Host ("错误: 打开串口 {0} 失败: {1}" -f $Port, $_.Exception.Message)
    try { $serial.Dispose() } catch { }
    exit 1
}

$variantDesc = '内建方言：7 字节 DI + 数据区 +0x33'
$exampleDi = '901F0012345678'
if ($Variant -eq '2004') {
    $variantDesc = 'CJ/T 188-2004 标准方言：2 字节 DI + SER(0x00)，无 +0x33'
    $exampleDi = '901F'
}
$exampleVariantText = '"variant": null'
if ($Variant -eq '2004') {
    $exampleVariantText = '"variant": "2004"'
}

Write-Host 'CJT188 从站模拟器已启动'
Write-Host ("  监听串口 : {0}（{1} bps，Parity={2}，DataBits={3}，StopBits={4}）" -f $Port, $BaudRate, $Parity, $DataBits, $StopBits)
Write-Host ("  表地址   : {0}（线上低字节在前: {1}）" -f $Address, (Format-CjtHex -Bytes $addrWire))
Write-Host ("  协议方言 : {0}（{1}）" -f $Variant, $variantDesc)
Write-Host ("  读数据值 : {0}（明文；Vendor7 应答逐字节 +0x33，V2004 原样）" -f (Format-CjtHex -Bytes $valueByteArray))
Write-Host ''
Write-Host '示例网关配置（config.json 片段）:'
Write-Host @"
{
  "buses": [
    {
      "port_name": "$Port",
      "baud_rate": $BaudRate,
      "parity": "$parityConfig",
      "data_bits": $DataBits,
      "stop_bits": $stopBitsNum,
      "timeout_ms": 1000,
      "protocol": "cjt188",
      ${exampleVariantText}
    }
  ],
  "points": [
    {
      "id": "cjt188.p1",
      "name": "累计流量",
      "bus": "$Port",
      "protocol": "cjt188",
      "address": "$Address",
      "data_id": "$exampleDi",
      "interval": 10,
      "scale": 1.0,
      "offset": 0.0
    }
  ]
}
"@
if ($Variant -eq 'vendor7') {
    Write-Host '注: Vendor7 为内建默认方言，配置中 variant 留空（null）即可；切换到 V2004 标准方言时填 "2004"。'
}
Write-Host ''
Write-Host '按 Ctrl+C 停止模拟器...'

$rxBuffer = New-Object 'System.Collections.Generic.List[byte]'

try {
    while ($true) {
        $available = 0
        try {
            $available = $serial.BytesToRead
        }
        catch {
            Write-Host ("串口状态异常，退出: {0}" -f $_.Exception.Message)
            break
        }

        if ($available -gt 0) {
            $tmp = New-Object byte[] $available
            $readCount = 0
            try {
                $readCount = $serial.Read($tmp, 0, $available)
            }
            catch {
                Write-Host ("串口读取失败，退出: {0}" -f $_.Exception.Message)
                break
            }
            for ($i = 0; $i -lt $readCount; $i++) {
                [void]$rxBuffer.Add($tmp[$i])
            }
        }
        else {
            Start-Sleep -Milliseconds 10
        }

        $frames = Get-Cjt188Frames -Buffer $rxBuffer
        foreach ($frame in $frames) {
            $reqCtrl = [int]$frame[8]
            $reqLen = [int]$frame[9]
            $reqAddrWire = New-Object byte[] 7
            [Array]::Copy($frame, 1, $reqAddrWire, 0, 7)
            $reqAddrText = Format-AddressFromWire -Wire $reqAddrWire
            $reqData = New-Object byte[] $reqLen
            if ($reqLen -gt 0) {
                [Array]::Copy($frame, 10, $reqData, 0, $reqLen)
            }

            if (-not $Quiet) {
                $label = Get-Cjt188RequestLabel -Ctrl $reqCtrl -Data $reqData -State $state
                Write-Host ("[{0}] 收到{1}请求: 帧地址={2} CTRL=0x{3:X2} LEN={4} DATA={5}" -f (Get-Date -Format 'HH:mm:ss'), $label, $reqAddrText, $reqCtrl, $reqLen, (Format-CjtHex -Bytes $reqData))
            }

            $reply = Get-Cjt188Reply -Frame $frame -State $state
            if ($null -ne $reply) {
                try {
                    $serial.Write($reply, 0, $reply.Length)
                }
                catch {
                    Write-Host ("串口写入失败: {0}" -f $_.Exception.Message)
                    break
                }
                if (-not $Quiet) {
                    $replyCtrl = [int]$reply[8]
                    $replyLen = [int]$reply[9]
                    $replyData = New-Object byte[] $replyLen
                    if ($replyLen -gt 0) {
                        [Array]::Copy($reply, 10, $replyData, 0, $replyLen)
                    }
                    Write-Host ("           已应答: CTRL=0x{0:X2} LEN={1} DATA={2}（整帧: {3}）" -f $replyCtrl, $replyLen, (Format-CjtHex -Bytes $replyData), (Format-CjtHex -Bytes $reply))
                }
            }
            elseif (-not $Quiet) {
                Write-Host '           非本表地址或帧无效，忽略'
            }
        }
    }
}
finally {
    try {
        if ($serial.IsOpen) { $serial.Close() }
    }
    catch { }
    try { $serial.Dispose() } catch { }
    Write-Host ''
    Write-Host '串口已关闭，模拟器退出。'
}
