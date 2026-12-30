<#
.SYNOPSIS
    DLT645 串口从站模拟器（Windows PowerShell 5.1，零第三方依赖，仅用 .NET System.IO.Ports.SerialPort）。

.DESCRIPTION
    帧格式：68 ADDR(6) 68 CTRL LEN DATA CS 16，总长 12 + LEN；
    CS = 从第一个 68 到 CS 前所有字节之和 mod 256。
    协议行为与 gateway-core/src/south/protocol/dlt645/{mod,frames}.rs 及
    common/frame_extract.rs 的 build_68_frame / parse_68_response 严格对齐：
      - 2007（默认）：地址低字节在前，数据区每字节 +0x33
      - 1997：地址高字节在前，数据区明文
    支持控制码：
      0x01 读数据     -> 0x81（回显请求 DI 明文 + ValueBytes 明文）
      0x04 写数据     -> 0x84（回显请求 DI 明文 + 状态 0x00）
      0x0C 写通信地址 -> 0x8C（状态 0x00）
      0x13 广播读地址 -> 0x93（数据区为本站 6 字节地址线上线序）

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Port COM11
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Port COM11 -Version 1997 -Address 000000000001
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -SelfTest
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Help
#>
[CmdletBinding()]
param(
    [string]$Port = '',
    [ValidateRange(300, 4000000)]
    [int]$BaudRate = 9600,
    [ValidateSet('None', 'Even', 'Odd', 'Mark', 'Space')]
    [string]$Parity = 'None',
    [ValidateRange(5, 8)]
    [int]$DataBits = 8,
    [ValidateSet('One', 'Two')]
    [string]$StopBits = 'One',
    [string]$Address = '000000000001',
    [ValidateSet('2007', '1997')]
    [string]$Version = '2007',
    [string]$ValueBytes = '00,00,12,34',
    [switch]$SelfTest,
    [switch]$Quiet,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
$script:QuietMode = [bool]$Quiet

function Write-SimLog {
    param([string]$Message)
    if (-not $script:QuietMode) {
        Write-Host $Message
    }
}

function Write-SimError {
    param([string]$Message)
    [Console]::Error.WriteLine('[错误] ' + $Message)
}

function Show-Usage {
    $text = @'
dlt645-slave.ps1 - DLT645 串口从站模拟器（Windows PowerShell 5.1，零第三方依赖，仅 .NET SerialPort）

用法:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Port COM11 [选项]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -SelfTest
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Help

参数:
  -Port <string>        串口名，如 COM11（非 -SelfTest / -Help 时必填）
  -BaudRate <int>       波特率，默认 9600
  -Parity <string>      校验位 None / Even / Odd / Mark / Space，默认 None
  -DataBits <int>       数据位 5..8，默认 8
  -StopBits <string>    停止位 One / Two，默认 One
                        （串口默认 9600, 8, None, One，与网关 BusConfig 默认一致）
  -Address <string>     12 位 BCD 表地址（十进制数字，不足 12 位左补 0），默认 000000000001
  -Version <string>     协议版本：2007（默认）或 1997
                        2007：地址线上低字节在前，数据区每字节 +0x33
                        1997：地址线上高字节在前，数据区明文
  -ValueBytes <string>  读数据应答返回的明文值字节（十六进制，逗号/空格分隔），默认 00,00,12,34
                        配合网关点位 data_type=u32、byte_order=ABCD 读回 0x1234 = 4660
  -SelfTest             离线自检（不打开串口）：用真实请求帧验证 2007/1997 应答、0x84/0x93 及错误帧忽略
  -Quiet                静默模式：不打印常规日志，仅输出错误
  -Help                 显示本帮助并退出

控制码:
  0x01 读数据        -> 0x81 应答（回显请求 DI 明文 + -ValueBytes 明文）
  0x04 写数据        -> 0x84 应答（回显请求 DI 明文 + 状态 0x00）
  0x0C 写通信地址    -> 0x8C 应答（状态 0x00）
  0x13 广播读通信地址 -> 0x93 应答（数据区为本站 6 字节地址线上线序）

说明:
  - 帧格式 68 ADDR(6) 68 CTRL LEN DATA CS 16，总长 12 + LEN；CS = 第一个 68 到 CS 前所有字节和 mod 256
  - 自动处理前导 FE/噪声、粘包与分片；校验和错误/结束符错误的帧会被丢弃并重新同步
  - 需配合虚拟串口对（如 com0com）与网关联调：一端给本脚本，另一端填网关 bus.port_name
  - Ctrl+C 退出时会在 finally 中关闭串口
'@
    Write-Host $text
}

function Assert-SelfTest {
    param(
        [bool]$Condition,
        [string]$Name,
        [string]$Detail = ''
    )
    $script:SelfTestTotal++
    $suffix = ''
    if (-not [string]::IsNullOrEmpty($Detail)) {
        $suffix = ' — ' + $Detail
    }
    if ($Condition) {
        Write-Host ('[PASS] ' + $Name + $suffix) -ForegroundColor Green
    } else {
        $script:SelfTestFailed++
        Write-Host ('[FAIL] ' + $Name + $suffix) -ForegroundColor Red
    }
}

function Format-HexBytes {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) {
        return ''
    }
    $parts = New-Object 'System.Collections.Generic.List[string]'
    foreach ($b in $Bytes) {
        $parts.Add(('{0:X2}' -f $b))
    }
    return ($parts -join ' ')
}

function Test-BytesEqual {
    param([byte[]]$A, [byte[]]$B)
    if ($null -eq $A -or $null -eq $B) {
        return $false
    }
    if ($A.Length -ne $B.Length) {
        return $false
    }
    for ($i = 0; $i -lt $A.Length; $i++) {
        if ($A[$i] -ne $B[$i]) {
            return $false
        }
    }
    return $true
}

function Get-BytesSlice {
    param([byte[]]$Bytes, [int]$Start, [int]$Count)
    if ($null -eq $Bytes -or $Count -le 0) {
        return ,([byte[]]@())
    }
    $out = New-Object byte[] $Count
    [Array]::Copy($Bytes, $Start, $out, 0, $Count)
    return ,$out
}

function Join-Bytes {
    param([byte[]]$A, [byte[]]$B)
    if ($null -eq $A) { $A = [byte[]]@() }
    if ($null -eq $B) { $B = [byte[]]@() }
    $out = New-Object byte[] ($A.Length + $B.Length)
    if ($A.Length -gt 0) { [Array]::Copy($A, 0, $out, 0, $A.Length) }
    if ($B.Length -gt 0) { [Array]::Copy($B, 0, $out, $A.Length, $B.Length) }
    return ,$out
}

# 12 位 BCD 表地址 -> 6 字节高字节在前（与网关 parse_bcd_address 后再 reverse 的结果等价）
function ConvertTo-StationAddress {
    param([string]$Addr)
    if ($null -eq $Addr) { $Addr = '' }
    $s = $Addr.Trim()
    if ($s.Length -eq 0) {
        throw '表地址不能为空'
    }
    if ($s -notmatch '^[0-9]+$') {
        throw ('表地址必须为十进制数字：' + $Addr)
    }
    if ($s.Length -gt 12) {
        throw ('表地址过长（最多 12 位）：' + $Addr)
    }
    $s = $s.PadLeft(12, '0')
    $bytes = New-Object byte[] 6
    for ($i = 0; $i -lt 6; $i++) {
        $hi = ([int][char]$s[$i * 2]) - 48
        $lo = ([int][char]$s[$i * 2 + 1]) - 48
        $bytes[$i] = [byte](($hi -shl 4) -bor $lo)
    }
    return ,$bytes
}

# 高字节在前 BCD -> 线上 6 字节（1997：高字节在前；2007：低字节在前）
function ConvertTo-WireAddress {
    param([byte[]]$AddrHiToLo, [bool]$AddrBeOnWire)
    $out = New-Object byte[] 6
    for ($i = 0; $i -lt 6; $i++) {
        if ($AddrBeOnWire) {
            $out[$i] = $AddrHiToLo[$i]
        } else {
            $out[$i] = $AddrHiToLo[5 - $i]
        }
    }
    return ,$out
}

# 数据区按 2007 规则加/减 0x33（AddCipher=$true 加，$false 减）
function Convert-DltData {
    param([byte[]]$Bytes, [bool]$AddCipher)
    if ($null -eq $Bytes) { return ,([byte[]]@()) }
    $out = New-Object byte[] $Bytes.Length
    for ($i = 0; $i -lt $Bytes.Length; $i++) {
        if ($AddCipher) {
            $out[$i] = [byte](($Bytes[$i] + 0x33) % 256)
        } else {
            $out[$i] = [byte]((($Bytes[$i] - 0x33) + 256) % 256)
        }
    }
    return ,$out
}

function ConvertFrom-HexString {
    param([string]$Text, [string]$Name)
    if ($null -eq $Text) { $Text = '' }
    $clean = $Text -replace '(?i)0x', ''
    $clean = $clean -replace '[\s,;:\-]', ''
    if ($clean.Length -eq 0) {
        throw ($Name + ' 不能为空')
    }
    if (($clean.Length % 2) -ne 0) {
        throw ($Name + ' 十六进制字符数必须为偶数：' + $Text)
    }
    if ($clean -notmatch '^[0-9A-Fa-f]+$') {
        throw ($Name + ' 含非十六进制字符：' + $Text)
    }
    $out = New-Object byte[] ($clean.Length / 2)
    for ($i = 0; $i -lt $out.Length; $i++) {
        $out[$i] = [Convert]::ToByte($clean.Substring($i * 2, 2), 16)
    }
    return ,$out
}

# 与 gateway-core common/frame_extract.rs build_68_frame 对齐：
# 68 + ADDR(6，线序由调用方传入) + 68 + CTRL + LEN + DATA(线上形式) + CS + 16
function New-DltFrame {
    param(
        [byte[]]$WireAddr,
        [byte]$Ctrl,
        [byte[]]$DataWire
    )
    if ($null -eq $WireAddr -or $WireAddr.Length -ne 6) {
        throw '帧地址必须为 6 字节'
    }
    if ($null -eq $DataWire) { $DataWire = [byte[]]@() }
    if ($DataWire.Length -gt 255) {
        throw '数据区长度超过 255 字节'
    }
    $frame = New-Object 'System.Collections.Generic.List[byte]'
    $frame.Add([byte]0x68)
    foreach ($b in $WireAddr) { $frame.Add($b) }
    $frame.Add([byte]0x68)
    $frame.Add($Ctrl)
    $frame.Add([byte]$DataWire.Length)
    foreach ($b in $DataWire) { $frame.Add($b) }
    $sum = 0
    for ($i = 0; $i -lt $frame.Count; $i++) {
        $sum = ($sum + $frame[$i]) -band 0xFF
    }
    $frame.Add([byte]$sum)
    $frame.Add([byte]0x16)
    return ,$frame.ToArray()
}

# 从接收缓冲中提取全部完整合法帧（处理前导噪声、粘包、分片、校验和/结束符错误重同步）
function Get-DltFrames {
    param([System.Collections.Generic.List[byte]]$Buffer)
    $frames = New-Object 'System.Collections.Generic.List[object]'
    while ($true) {
        $start = -1
        for ($i = 0; $i -lt $Buffer.Count; $i++) {
            if ($Buffer[$i] -eq 0x68) {
                $start = $i
                break
            }
        }
        if ($start -lt 0) {
            $Buffer.Clear()
            break
        }
        if ($start -gt 0) {
            $Buffer.RemoveRange(0, $start)
        }
        if ($Buffer.Count -lt 10) {
            break
        }
        if ($Buffer[7] -ne 0x68) {
            $Buffer.RemoveAt(0)
            continue
        }
        $len = [int]$Buffer[9]
        $total = 12 + $len
        if ($Buffer.Count -lt $total) {
            break
        }
        $cs = $Buffer[$total - 2]
        $sum = 0
        for ($i = 0; $i -lt ($total - 2); $i++) {
            $sum = ($sum + $Buffer[$i]) -band 0xFF
        }
        if ($Buffer[$total - 1] -ne 0x16 -or $sum -ne $cs) {
            $Buffer.RemoveAt(0)
            continue
        }
        $frame = New-Object byte[] $total
        $Buffer.CopyTo(0, $frame, 0, $total)
        $Buffer.RemoveRange(0, $total)
        $frames.Add($frame)
    }
    return ,$frames
}

# 模拟从站核心：输入一帧请求，返回应答帧与解析明细（SelfTest 与串口循环共用）
function Invoke-DltSlaveFrame {
    param(
        [byte[]]$Frame,
        [byte[]]$StationWireAddr,
        [byte[]]$ValuePlain,
        [bool]$AddrBeOnWire,
        [bool]$DataCipher
    )
    $ctrl = [byte]$Frame[8]
    $len = [int]$Frame[9]
    $reqAddr = Get-BytesSlice -Bytes $Frame -Start 1 -Count 6
    if ($len -gt 0) {
        $dataWire = Get-BytesSlice -Bytes $Frame -Start 10 -Count $len
    } else {
        $dataWire = [byte[]]@()
    }
    if ($DataCipher) {
        $dataPlain = Convert-DltData -Bytes $dataWire -AddCipher:$false
    } else {
        $dataPlain = $dataWire
    }

    $isBroadcast = $true
    for ($i = 0; $i -lt 6; $i++) {
        if ($reqAddr[$i] -ne 0xAA) {
            $isBroadcast = $false
            break
        }
    }
    $addrMatch = $true
    for ($i = 0; $i -lt 6; $i++) {
        if ($reqAddr[$i] -ne $StationWireAddr[$i]) {
            $addrMatch = $false
            break
        }
    }

    $result = @{
        Request = $Frame
        Ctrl = $ctrl
        RespCtrl = $null
        ReqAddr = $reqAddr
        ReqDataWire = $dataWire
        ReqDataPlain = $dataPlain
        RespDataPlain = $null
        RespDataWire = $null
        DiPlain = $null
        WrittenValuePlain = $null
        Response = $null
        Action = ''
    }

    if ($ctrl -eq 0x13) {
        # 广播读通信地址：仅广播地址 AA..AA 或本站地址应答
        if (-not ($isBroadcast -or $addrMatch)) {
            $result.Action = '读通信地址：目标地址非广播/非本站，忽略'
            return $result
        }
        $respCtrl = [byte]0x93
        $respPlain = New-Object byte[] 6
        [Array]::Copy($StationWireAddr, 0, $respPlain, 0, 6)
        $replyAddr = Get-BytesSlice -Bytes $StationWireAddr -Start 0 -Count 6
        $actionText = '广播读通信地址'
    } else {
        if (-not $addrMatch) {
            $result.Action = '目标地址非本站，忽略'
            return $result
        }
        switch ($ctrl) {
            0x01 {
                $diLen = [Math]::Min(4, $dataPlain.Length)
                $di = Get-BytesSlice -Bytes $dataPlain -Start 0 -Count $diLen
                $respPlain = Join-Bytes -A $di -B $ValuePlain
                $respCtrl = [byte]0x81
                $replyAddr = Get-BytesSlice -Bytes $reqAddr -Start 0 -Count 6
                $actionText = '读数据'
                $result.DiPlain = $di
            }
            0x04 {
                $diLen = [Math]::Min(4, $dataPlain.Length)
                $di = Get-BytesSlice -Bytes $dataPlain -Start 0 -Count $diLen
                if ($dataPlain.Length -gt 4) {
                    $result.WrittenValuePlain = Get-BytesSlice -Bytes $dataPlain -Start 4 -Count ($dataPlain.Length - 4)
                }
                $status = [byte[]]@([byte]0x00)
                $respPlain = Join-Bytes -A $di -B $status
                $respCtrl = [byte]0x84
                $replyAddr = Get-BytesSlice -Bytes $reqAddr -Start 0 -Count 6
                $actionText = '写数据（已更新 ValueBytes，后续读回新值）'
                $result.DiPlain = $di
            }
            0x0C {
                $respPlain = [byte[]]@([byte]0x00)
                $respCtrl = [byte]0x8C
                $replyAddr = Get-BytesSlice -Bytes $reqAddr -Start 0 -Count 6
                $actionText = '写通信地址'
            }
            default {
                $result.Action = ('不支持的控制码 0x{0:X2}，忽略' -f $ctrl)
                return $result
            }
        }
    }

    if ($DataCipher) {
        $respWire = Convert-DltData -Bytes $respPlain -AddCipher:$true
    } else {
        $respWire = $respPlain
    }
    $respFrame = New-DltFrame -WireAddr $replyAddr -Ctrl $respCtrl -DataWire $respWire

    $result.RespCtrl = $respCtrl
    $result.RespDataPlain = $respPlain
    $result.RespDataWire = $respWire
    $result.Response = $respFrame
    $result.Action = $actionText
    return $result
}

# 独立解析应答帧（复刻网关 parse_68_response 的校验口径，供 SelfTest 断言用）
function Test-DltResponseFrame {
    param(
        [byte[]]$Frame,
        [byte[]]$ExpectedWireAddr,
        [bool]$DataCipher,
        [bool]$CheckAddr = $true
    )
    $res = @{
        Ok = $false
        Error = ''
        Ctrl = $null
        AddrWire = $null
        DataWire = $null
        DataPlain = $null
    }
    if ($null -eq $Frame -or $Frame.Length -lt 12) {
        $res.Error = '帧长度不足 12 字节'
        return $res
    }
    if ($Frame[0] -ne 0x68 -or $Frame[7] -ne 0x68) {
        $res.Error = '起始/第二 0x68 头错误'
        return $res
    }
    $len = [int]$Frame[9]
    $total = 12 + $len
    if ($Frame.Length -lt $total) {
        $res.Error = '帧被截断'
        return $res
    }
    if ($Frame.Length -gt $total) {
        $res.Error = '帧尾有多余字节'
        return $res
    }
    $sum = 0
    for ($i = 0; $i -lt ($total - 2); $i++) {
        $sum = ($sum + $Frame[$i]) -band 0xFF
    }
    if ($sum -ne $Frame[$total - 2]) {
        $res.Error = '校验和错误'
        return $res
    }
    if ($Frame[$total - 1] -ne 0x16) {
        $res.Error = '结束符非 0x16'
        return $res
    }
    $ctrl = [byte]$Frame[8]
    $res.Ctrl = $ctrl
    $addrWire = Get-BytesSlice -Bytes $Frame -Start 1 -Count 6
    $res.AddrWire = $addrWire
    if (($ctrl -band 0x80) -eq 0) {
        $res.Error = '不是应答帧（D7=0）'
        return $res
    }
    if (($ctrl -band 0x40) -ne 0) {
        $res.Error = '异常应答（D6=1）'
        return $res
    }
    if (($ctrl -band 0x20) -ne 0) {
        $res.Error = '多帧应答不支持（D5=1）'
        return $res
    }
    if ($CheckAddr -and -not (Test-BytesEqual -A $addrWire -B $ExpectedWireAddr)) {
        $res.Error = '帧头地址不匹配'
        return $res
    }
    $dataWire = Get-BytesSlice -Bytes $Frame -Start 10 -Count $len
    $res.DataWire = $dataWire
    if ($DataCipher) {
        $res.DataPlain = Convert-DltData -Bytes $dataWire -AddCipher:$false
    } else {
        $res.DataPlain = $dataWire
    }
    $res.Ok = $true
    return $res
}

# 与网关 format_meter_address 一致：输入线上线序 6 字节，输出 12 位地址串
function Format-MeterAddress {
    param([byte[]]$WireAddr, [bool]$AddrBeOnWire)
    $bytes = New-Object byte[] 6
    for ($i = 0; $i -lt 6; $i++) {
        if ($AddrBeOnWire) {
            $bytes[$i] = $WireAddr[$i]
        } else {
            $bytes[$i] = $WireAddr[5 - $i]
        }
    }
    $s = ''
    foreach ($b in $bytes) {
        $s += ('{0:X2}' -f $b)
    }
    return $s
}

function Invoke-SelfTest {
    param(
        [byte[]]$ValuePlain,
        [byte[]]$StationHiToLo,
        [string]$AddressText
    )

    $script:SelfTestTotal = 0
    $script:SelfTestFailed = 0

    # data_id=00010000 的 DI 明文（低字节在前），与网关 read_data_id 的 expected_di 一致
    $diPlain = [byte[]]@(0x00, 0x00, 0x01, 0x00)
    $wire2007 = ConvertTo-WireAddress -AddrHiToLo $StationHiToLo -AddrBeOnWire $false
    $wire1997 = ConvertTo-WireAddress -AddrHiToLo $StationHiToLo -AddrBeOnWire $true
    $broadcast = [byte[]]@(0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA)
    $emptyData = [byte[]]@()

    # ================= 2007：读数据 0x01 -> 0x81 =================
    $reqData2007 = Convert-DltData -Bytes $diPlain -AddCipher:$true
    $readReq2007 = New-DltFrame -WireAddr $wire2007 -Ctrl 0x01 -DataWire $reqData2007
    Assert-SelfTest (Test-BytesEqual -A (Get-BytesSlice $readReq2007 1 6) -B $wire2007) `
        '2007 请求地址线上低字节在前' (Format-HexBytes (Get-BytesSlice $readReq2007 1 6))
    Assert-SelfTest (Test-BytesEqual -A $reqData2007 -B ([byte[]]@(0x33, 0x33, 0x34, 0x33))) `
        '2007 请求 DI 数据区 +0x33' (Format-HexBytes $reqData2007)

    $res2007 = Invoke-DltSlaveFrame -Frame $readReq2007 -StationWireAddr $wire2007 `
        -ValuePlain $ValuePlain -AddrBeOnWire $false -DataCipher $true
    Assert-SelfTest ($null -ne $res2007.Response) '2007 读数据（0x01）返回应答帧'

    $parsedRead = Test-DltResponseFrame -Frame $res2007.Response -ExpectedWireAddr $wire2007 -DataCipher $true
    Assert-SelfTest $parsedRead.Ok '2007 读数据应答帧结构/校验和/地址通过网关解析口径' $parsedRead.Error
    Assert-SelfTest ($parsedRead.Ctrl -eq 0x81) '2007 读数据应答控制码为 0x81' (('0x{0:X2}' -f $parsedRead.Ctrl))

    $diEcho = Get-BytesSlice $parsedRead.DataPlain 0 4
    $valGot = Get-BytesSlice $parsedRead.DataPlain 4 ($parsedRead.DataPlain.Length - 4)
    Assert-SelfTest (Test-BytesEqual -A $diEcho -B $diPlain) `
        '2007 读数据应答 DI 回显正确（网关 verify_prefix_echo 口径）' (Format-HexBytes $diEcho)
    Assert-SelfTest (Test-BytesEqual -A $valGot -B $ValuePlain) `
        '2007 读数据应答值明文等于 -ValueBytes' (Format-HexBytes $valGot)

    $expectRespWire2007 = Join-Bytes -A (Convert-DltData $diPlain $true) -B (Convert-DltData $ValuePlain $true)
    Assert-SelfTest (Test-BytesEqual -A $parsedRead.DataWire -B $expectRespWire2007) `
        '2007 应答 DI 与值在线上均 +0x33' (Format-HexBytes $parsedRead.DataWire)
    if ($ValuePlain.Length -eq 4) {
        $u32 = [uint64]$ValuePlain[0] * 16777216 + [uint64]$ValuePlain[1] * 65536 + [uint64]$ValuePlain[2] * 256 + [uint64]$ValuePlain[3]
        Write-Host ('       u32/ABCD 解码明文值 = 0x{0:X} = {1}' -f $u32, $u32)
    }

    # ================= 2007：写数据 0x04 -> 0x84 =================
    $writeValPlain = [byte[]]@(0x00, 0x00, 0x04, 0xD2)  # 1234 = 0x000004D2
    $writeDataPlain = Join-Bytes -A $diPlain -B $writeValPlain
    $writeReq2007 = New-DltFrame -WireAddr $wire2007 -Ctrl 0x04 -DataWire (Convert-DltData $writeDataPlain $true)
    $resWrite = Invoke-DltSlaveFrame -Frame $writeReq2007 -StationWireAddr $wire2007 `
        -ValuePlain $ValuePlain -AddrBeOnWire $false -DataCipher $true
    Assert-SelfTest ($null -ne $resWrite.Response) '2007 写数据（0x04）返回应答帧'
    $parsedWrite = Test-DltResponseFrame -Frame $resWrite.Response -ExpectedWireAddr $wire2007 -DataCipher $true
    $writeCtrlOk = ($parsedWrite.Ok -and $parsedWrite.Ctrl -eq 0x84)
    Assert-SelfTest $writeCtrlOk '2007 写数据应答控制码为 0x84 且帧合法' $parsedWrite.Error
    $writeDi = Get-BytesSlice $parsedWrite.DataPlain 0 4
    $writeStatusOk = ($parsedWrite.Ok -and $parsedWrite.DataPlain.Length -ge 5 -and (Test-BytesEqual $writeDi $diPlain) -and $parsedWrite.DataPlain[4] -eq 0x00)
    Assert-SelfTest $writeStatusOk '2007 写数据应答回显 DI 且状态字为 0x00' (Format-HexBytes $parsedWrite.DataPlain)

    # ================= 2007：广播读通信地址 0x13 -> 0x93 =================
    $addrReq = New-DltFrame -WireAddr $broadcast -Ctrl 0x13 -DataWire $emptyData
    $resAddr2007 = Invoke-DltSlaveFrame -Frame $addrReq -StationWireAddr $wire2007 `
        -ValuePlain $ValuePlain -AddrBeOnWire $false -DataCipher $true
    Assert-SelfTest ($null -ne $resAddr2007.Response) '2007 广播读通信地址（0x13）返回应答帧'
    $parsedAddr2007 = Test-DltResponseFrame -Frame $resAddr2007.Response -ExpectedWireAddr $wire2007 -DataCipher $true
    $addrData2007 = $parsedAddr2007.DataPlain
    $addrHex2007 = ''
    if ($parsedAddr2007.Ok -and $null -ne $addrData2007) {
        $addrHex2007 = Format-MeterAddress -WireAddr $addrData2007 -AddrBeOnWire $false
    }
    $addrOk2007 = ($parsedAddr2007.Ok -and $parsedAddr2007.Ctrl -eq 0x93 -and
        (Test-BytesEqual $addrData2007 $wire2007) -and $addrHex2007 -eq $AddressText)
    Assert-SelfTest $addrOk2007 '2007 读通信地址应答 0x93 返回本站 6 字节地址' ('表地址=' + $addrHex2007)

    # ================= 1997：地址高字节在前 + 数据区明文 =================
    $readReq1997 = New-DltFrame -WireAddr $wire1997 -Ctrl 0x01 -DataWire $diPlain
    Assert-SelfTest (Test-BytesEqual -A (Get-BytesSlice $readReq1997 1 6) -B $wire1997) `
        '1997 请求地址线上高字节在前' (Format-HexBytes (Get-BytesSlice $readReq1997 1 6))

    $res1997 = Invoke-DltSlaveFrame -Frame $readReq1997 -StationWireAddr $wire1997 `
        -ValuePlain $ValuePlain -AddrBeOnWire $true -DataCipher $false
    Assert-SelfTest ($null -ne $res1997.Response) '1997 读数据（0x01）返回应答帧'
    $parsed1997 = Test-DltResponseFrame -Frame $res1997.Response -ExpectedWireAddr $wire1997 -DataCipher $false
    $expectData1997 = Join-Bytes -A $diPlain -B $ValuePlain
    $ok1997 = ($parsed1997.Ok -and $parsed1997.Ctrl -eq 0x81 -and
        (Test-BytesEqual $parsed1997.DataPlain $expectData1997) -and
        (Test-BytesEqual $parsed1997.DataWire $expectData1997))
    Assert-SelfTest $ok1997 '1997 读数据应答地址高字节在前、数据区明文（DI+值）' (Format-HexBytes $parsed1997.DataWire)

    $resAddr1997 = Invoke-DltSlaveFrame -Frame $addrReq -StationWireAddr $wire1997 `
        -ValuePlain $ValuePlain -AddrBeOnWire $true -DataCipher $false
    $parsedAddr1997 = Test-DltResponseFrame -Frame $resAddr1997.Response -ExpectedWireAddr $wire1997 -DataCipher $false
    $addrHex1997 = ''
    if ($parsedAddr1997.Ok -and $null -ne $parsedAddr1997.DataPlain) {
        $addrHex1997 = Format-MeterAddress -WireAddr $parsedAddr1997.DataPlain -AddrBeOnWire $true
    }
    $addrOk1997 = ($parsedAddr1997.Ok -and $parsedAddr1997.Ctrl -eq 0x93 -and
        (Test-BytesEqual $parsedAddr1997.DataPlain $wire1997) -and $addrHex1997 -eq $AddressText)
    Assert-SelfTest $addrOk1997 '1997 读通信地址应答 0x93 返回本站 6 字节地址（高字节在前）' ('表地址=' + $addrHex1997)

    # ================= 校验和错误帧被忽略 + 前导噪声/分片/粘包 =================
    $badFrame = New-Object byte[] $readReq2007.Length
    [Array]::Copy($readReq2007, 0, $badFrame, 0, $readReq2007.Length)
    $badFrame[$badFrame.Length - 2] = [byte]($badFrame[$badFrame.Length - 2] -bxor 0xFF)

    $pump = New-Object 'System.Collections.Generic.List[byte]'
    $buffer = New-Object 'System.Collections.Generic.List[byte]'
    $noise = [byte[]]@(0xFE, 0xFE, 0x00, 0x68, 0x11)
    foreach ($b in $noise) { $pump.Add($b) }
    foreach ($b in $badFrame) { $pump.Add($b) }
    foreach ($b in $readReq2007) { $pump.Add($b) }
    $pumpBytes = $pump.ToArray()

    # 先喂入前 13 字节（含噪声和坏帧前半），不应产出任何帧
    $firstChunk = Get-BytesSlice $pumpBytes 0 13
    foreach ($b in $firstChunk) { $buffer.Add($b) }
    $framesPartial = Get-DltFrames -Buffer $buffer
    Assert-SelfTest ($framesPartial.Count -eq 0) '分片未凑齐且坏帧未通过校验时不产出帧' ('提取数=' + $framesPartial.Count)

    # 再喂入剩余字节（坏帧后半 + 有效帧）
    for ($i = 13; $i -lt $pumpBytes.Length; $i++) { $buffer.Add($pumpBytes[$i]) }
    $framesAfter = Get-DltFrames -Buffer $buffer
    Assert-SelfTest ($framesAfter.Count -eq 1) '校验和错误帧被忽略，噪声/分片后仅提取出唯一有效帧' ('提取数=' + $framesAfter.Count)
    if ($framesAfter.Count -eq 1) {
        Assert-SelfTest (Test-BytesEqual $framesAfter[0] $readReq2007) '重同步后提取的帧与原始有效请求帧逐字节一致'
        $resResync = Invoke-DltSlaveFrame -Frame $framesAfter[0] -StationWireAddr $wire2007 `
            -ValuePlain $ValuePlain -AddrBeOnWire $false -DataCipher $true
        $resyncCtrlOk = ($null -ne $resResync.Response -and $resResync.Response[8] -eq 0x81)
        Assert-SelfTest $resyncCtrlOk '重同步后的有效读请求仍正确应答 0x81'
    }
    Assert-SelfTest ($buffer.Count -eq 0) '有效帧提取后缓冲已清空'

    # 粘包：两帧连续到达
    $sticky = New-Object 'System.Collections.Generic.List[byte]'
    foreach ($b in $readReq2007) { $sticky.Add($b) }
    foreach ($b in $addrReq) { $sticky.Add($b) }
    foreach ($b in $readReq2007) { $sticky.Add($b) }
    $framesSticky = Get-DltFrames -Buffer $sticky
    Assert-SelfTest ($framesSticky.Count -eq 3) '粘包连续帧可全部提取' ('提取数=' + $framesSticky.Count)

    Write-Host ''
    if ($script:SelfTestFailed -eq 0) {
        Write-Host ('SelfTest 通过：{0}/{0} 项全部通过。' -f $script:SelfTestTotal) -ForegroundColor Green
        return $true
    }
    Write-Host ('SelfTest 失败：{0} 项失败 / 共 {1} 项。' -f $script:SelfTestFailed, $script:SelfTestTotal) -ForegroundColor Red
    return $false
}

function Show-Banner {
    param(
        [string]$PortName,
        [int]$Baud,
        [string]$ParityName,
        [int]$DataBitsValue,
        [string]$StopBitsName,
        [string]$VersionValue,
        [string]$VersionDesc,
        [string]$AddressValue,
        [byte[]]$StationWire,
        [byte[]]$ValuePlain
    )
    $valueHint = ''
    if ($ValuePlain.Length -eq 4) {
        $u32 = [uint64]$ValuePlain[0] * 16777216 + [uint64]$ValuePlain[1] * 65536 + [uint64]$ValuePlain[2] * 256 + [uint64]$ValuePlain[3]
        $valueHint = ('（按点位 data_type=u32、byte_order=ABCD 解码 = 0x{0:X} = {1}）' -f $u32, $u32)
    }
    Write-SimLog ('=== DLT645 串口从站模拟器（{0} 版）===' -f $VersionValue)
    Write-SimLog ('监听串口   : {0}' -f $PortName)
    Write-SimLog ('串口参数   : {0} bps, {1} 数据位, 校验位 {2}, 停止位 {3}' -f $Baud, $DataBitsValue, $ParityName, $StopBitsName)
    Write-SimLog ('表地址     : {0}（线上线序 {1}）' -f $AddressValue, (Format-HexBytes $StationWire))
    Write-SimLog ('协议版本   : {0}' -f $VersionDesc)
    Write-SimLog ('返回明文值 : {0}{1}' -f (Format-HexBytes $ValuePlain), $valueHint)
    Write-SimLog '支持控制码 : 0x01 读数据 / 0x04 写数据 / 0x0C 写通信地址 / 0x13 广播读通信地址'
    Write-SimLog ''

    $stopBitsInt = 1
    if ($StopBitsName -eq 'Two') { $stopBitsInt = 2 }
    $cfg = @'
示例网关配置（config.json 片段，按需合并到 buses / points）：
{
  "buses": [
    {
      "port_name": "__PORT__",
      "protocol": "dlt645",
      "baud_rate": __BAUD__,
      "parity": "__PARITY__",
      "data_bits": __DATABITS__,
      "stop_bits": __STOPBITS__,
      "timeout_ms": 500,
      "retry_count": 0,
      "dlt645_version": "__VERSION__",
      "variant": "__VERSION__"
    }
  ],
  "points": [
    {
      "id": "dlt645_sim_p1",
      "bus": "__PORT__",
      "protocol": "dlt645",
      "address": "__ADDRESS__",
      "data_id": "00010000",
      "data_type": "u32",
      "byte_order": "ABCD",
      "interval": 5
    }
  ]
}
'@
    $cfg = $cfg.Replace('__PORT__', $PortName)
    $cfg = $cfg.Replace('__BAUD__', [string]$Baud)
    $cfg = $cfg.Replace('__PARITY__', $ParityName.ToLowerInvariant())
    $cfg = $cfg.Replace('__DATABITS__', [string]$DataBitsValue)
    $cfg = $cfg.Replace('__STOPBITS__', [string]$stopBitsInt)
    $cfg = $cfg.Replace('__VERSION__', $VersionValue)
    $cfg = $cfg.Replace('__ADDRESS__', $AddressValue)
    Write-SimLog $cfg
    if ($ParityName -ne 'None' -and $ParityName -ne 'Even' -and $ParityName -ne 'Odd') {
        Write-SimLog ('注意：网关 bus.parity 校验仅支持 none/even/odd，{0} 仅在串口层生效。' -f $ParityName)
    }
    Write-SimLog ''
}

# ---------------- 主流程 ----------------
if ($Help) {
    Show-Usage
    exit 0
}

try {
    $addrHiToLo = ConvertTo-StationAddress -Addr $Address
    $valuePlain = ConvertFrom-HexString -Text $ValueBytes -Name '-ValueBytes'
} catch {
    Write-SimError $_.Exception.Message
    exit 1
}
$addressText = $Address.Trim().PadLeft(12, '0')

if ($Version -eq '1997') {
    $addrBeOnWire = $true
    $dataCipher = $false
    $versionDesc = '1997（地址线上高字节在前，数据区明文）'
} else {
    $addrBeOnWire = $false
    $dataCipher = $true
    $versionDesc = '2007（地址线上低字节在前，数据区每字节 +0x33）'
}
$stationWire = ConvertTo-WireAddress -AddrHiToLo $addrHiToLo -AddrBeOnWire $addrBeOnWire

if ($SelfTest) {
    $ok = Invoke-SelfTest -ValuePlain $valuePlain -StationHiToLo $addrHiToLo -AddressText $addressText
    if ($ok) { exit 0 } else { exit 1 }
}

if ([string]::IsNullOrWhiteSpace($Port)) {
    Write-SimError '缺少 -Port 参数（例如 -Port COM11）；离线自检请用 -SelfTest，帮助请用 -Help。'
    exit 1
}
$portName = $Port.Trim()

$serial = $null
try {
    $serial = New-Object System.IO.Ports.SerialPort
    $serial.PortName = $portName
    $serial.BaudRate = $BaudRate
    $serial.Parity = [System.IO.Ports.Parity]$Parity
    $serial.DataBits = $DataBits
    $serial.StopBits = [System.IO.Ports.StopBits]$StopBits
    $serial.Handshake = [System.IO.Ports.Handshake]::None
    $serial.ReadTimeout = 200
    $serial.WriteTimeout = 1000
    $serial.Open()
    $serial.DiscardInBuffer()
    $serial.DiscardOutBuffer()

    Show-Banner -PortName $portName -Baud $BaudRate -ParityName $Parity -DataBitsValue $DataBits `
        -StopBitsName $StopBits -VersionValue $Version -VersionDesc $versionDesc `
        -AddressValue $addressText -StationWire $stationWire -ValuePlain $valuePlain
    Write-SimLog ('[{0}] 串口已打开，等待 DLT645 请求帧... 按 Ctrl+C 退出。' -f (Get-Date -Format 'HH:mm:ss.fff'))

    $buffer = New-Object 'System.Collections.Generic.List[byte]'
    $chunk = New-Object byte[] 256

    while ($true) {
        $available = $serial.BytesToRead
        if ($available -le 0) {
            Start-Sleep -Milliseconds 10
            continue
        }
        $toRead = [Math]::Min($available, $chunk.Length)
        $n = $serial.Read($chunk, 0, $toRead)
        if ($n -le 0) {
            continue
        }
        for ($i = 0; $i -lt $n; $i++) {
            $buffer.Add($chunk[$i])
        }

        $frames = Get-DltFrames -Buffer $buffer
        foreach ($frame in $frames) {
            $ts = Get-Date -Format 'HH:mm:ss.fff'
            $result = Invoke-DltSlaveFrame -Frame $frame -StationWireAddr $stationWire `
                -ValuePlain $valuePlain -AddrBeOnWire $addrBeOnWire -DataCipher $dataCipher
            if ($null -ne $result.WrittenValuePlain -and $result.WrittenValuePlain.Length -gt 0) {
                $valuePlain = $result.WrittenValuePlain
            }
            Write-SimLog ('[{0}] 收到请求: {1}' -f $ts, (Format-HexBytes $frame))
            Write-SimLog ('         控制码=0x{0:X2} 地址={1} 数据明文={2} -> {3}' -f `
                $result.Ctrl, (Format-HexBytes $result.ReqAddr), (Format-HexBytes $result.ReqDataPlain), $result.Action)
            if ($null -ne $result.Response) {
                $serial.Write($result.Response, 0, $result.Response.Length)
                $serial.BaseStream.Flush()
                Write-SimLog ('         发送应答: {0}' -f (Format-HexBytes $result.Response))
                Write-SimLog ('         应答控制码=0x{0:X2} 数据明文={1}' -f $result.RespCtrl, (Format-HexBytes $result.RespDataPlain))
            } else {
                Write-SimLog '         未发送应答。'
            }
        }
    }
} catch {
    Write-SimError ('串口 {0} 运行失败：{1}' -f $portName, $_.Exception.Message)
    Write-SimError '请确认串口名存在、未被其他程序占用（联调需虚拟串口对如 com0com），且串口参数与网关 BusConfig 一致。'
    exit 1
} finally {
    if ($null -ne $serial) {
        try {
            if ($serial.IsOpen) {
                $serial.Close()
            }
        } catch {
        }
        try {
            $serial.Dispose()
        } catch {
        }
        Write-SimLog '串口已关闭，退出。'
    }
}
