<#
.SYNOPSIS
    IEC 60870-5-101 从站模拟器（FT1.2 串行链路，Windows PowerShell 5.1 零依赖）。

.DESCRIPTION
    仅使用 Windows PowerShell 5.1 内置能力与 .NET System.IO.Ports.SerialPort，
    模拟与网关 gateway-core/src/south/protocol/iec101 对接的 IEC101 从站：
      - 固定帧功能码 0（复位链路）→ 回 E5
      - 可变帧 type=100（总召唤）→ 先回 E5，数据帧 + 激活终止帧进入 class2 队列
      - 固定帧功能码 11（请求二级数据）→ 弹出 1 帧 class2 队列数据，队列空回 E5
      - 固定帧功能码 10（请求一级数据）→ 弹出 1 帧 class1 队列数据，队列空回 E5
      - 控制命令（type=45/46/50）→ 回 E5，COT 改为 7 后放入 class1 队列
    协议行为严格对齐 gateway-core/src/south/protocol/iec101/{frames,write,mod}.rs
    与 common/asdu.rs。

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -Port COM11

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -SelfTest
#>

param(
    [string]$Port = '',
    [ValidateRange(1, 4000000)]
    [int]$BaudRate = 9600,
    [ValidateSet('None', 'Even', 'Odd', 'Mark', 'Space')]
    [string]$Parity = 'None',
    [ValidateRange(5, 8)]
    [int]$DataBits = 8,
    [ValidateSet('One', 'Two')]
    [string]$StopBits = 'One',
    [ValidateRange(0, 255)]
    [int]$LinkAddr = 1,
    [ValidateRange(0, 65535)]
    [int]$AsduAddr = 1,
    [ValidateRange(1, 2)]
    [int]$AddrLen = 2,
    [string]$Values = '100=42.5,101=-7.25',
    [switch]$SelfTest,
    [switch]$Quiet,
    [switch]$Help
)

$script:LogRequests = $true
$script:TestTotal = 0
$script:TestFailed = 0

# ============================================================
# 日志 / 工具
# ============================================================

function Write-InfoLog {
    param([string]$Message)
    if ($script:LogRequests) {
        Write-Host ("[{0}] {1}" -f (Get-Date).ToString('HH:mm:ss.fff'), $Message)
    }
}

function ConvertTo-HexString {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '<空>' }
    $n = [Math]::Min($Bytes.Length, 64)
    $sb = New-Object System.Text.StringBuilder
    for ($i = 0; $i -lt $n; $i++) {
        if ($i -gt 0) { [void]$sb.Append(' ') }
        [void]$sb.Append($Bytes[$i].ToString('X2'))
    }
    if ($Bytes.Length -gt $n) { [void]$sb.Append(' ...') }
    return $sb.ToString()
}

function ConvertTo-PointList {
    param([string]$Spec)
    if ([string]::IsNullOrWhiteSpace($Spec)) {
        throw '参数 -Values 不能为空，格式示例: 100=42.5,101=-7.25'
    }
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.NumberStyles]::Float
    $points = [System.Collections.ArrayList]::new()
    foreach ($item in ($Spec -split '[,，;；]')) {
        $t = $item.Trim()
        if ($t -eq '') { continue }
        $kv = $t -split '=', 2
        if ($kv.Count -ne 2) {
            throw "参数 -Values 项格式错误: '$t'（应为 IOA=浮点值，如 100=42.5）"
        }
        $ioaText = $kv[0].Trim()
        $valText = $kv[1].Trim()
        [uint32]$ioa = 0
        if (-not [uint32]::TryParse($ioaText, [System.Globalization.NumberStyles]::None, $inv, [ref]$ioa)) {
            throw "参数 -Values 中 IOA 非法: '$ioaText'（应为十进制 0..16777215）"
        }
        if ($ioa -gt 16777215) {
            throw "参数 -Values 中 IOA 超出 3 字节范围: $ioa"
        }
        [single]$val = 0
        if (-not [single]::TryParse($valText, $styles, $inv, [ref]$val)) {
            throw "参数 -Values 中浮点值非法: '$valText'"
        }
        if ([single]::IsNaN($val) -or [single]::IsInfinity($val)) {
            throw "参数 -Values 中浮点值必须为有限数: '$valText'"
        }
        [void]$points.Add([pscustomobject]@{ Ioa = $ioa; Value = $val })
    }
    if ($points.Count -eq 0) {
        throw '参数 -Values 未解析出任何点位'
    }
    return ,$points.ToArray()
}

# ============================================================
# FT1.2 帧构建（与 frames.rs 对齐）
#   - 单字符 ACK: E5
#   - 固定帧: 10 C A CS 16，CS = (C + A) mod 256
#   - 可变帧: 68 L L 68 C A ASDU CS 16，L = 2 + ASDU长度，CS = (C + A + ASDU) mod 256
# ============================================================

function New-FixedFrame {
    param(
        [byte]$Control,
        [byte]$Addr
    )
    $cs = [byte](([int]$Control + [int]$Addr) -band 0xFF)
    return ,([byte[]]@(0x10, $Control, $Addr, $cs, 0x16))
}

function New-VariableFrame {
    param(
        [byte]$Control,
        [byte]$Addr,
        [byte[]]$Asdu
    )
    if ($null -eq $Asdu) { $Asdu = [byte[]]@() }
    $l = 2 + $Asdu.Length
    if ($l -gt 255) {
        throw "ASDU 过长: $($Asdu.Length) 字节（上限 253）"
    }
    $list = [System.Collections.Generic.List[byte]]::new()
    [void]$list.Add(0x68)
    [void]$list.Add([byte]$l)
    [void]$list.Add([byte]$l)
    [void]$list.Add(0x68)
    [void]$list.Add($Control)
    [void]$list.Add($Addr)
    $sum = [int]$Control + [int]$Addr
    foreach ($b in $Asdu) {
        [void]$list.Add($b)
        $sum += [int]$b
    }
    [void]$list.Add([byte]($sum -band 0xFF))
    [void]$list.Add(0x16)
    return ,$list.ToArray()
}

function Get-CommonAddrBytes {
    param(
        [int]$Addr,
        [int]$Len
    )
    if ($Len -eq 1) {
        return ,([byte[]]@([byte]($Addr -band 0xFF)))
    }
    return ,([byte[]]@([byte]($Addr -band 0xFF), [byte](($Addr -shr 8) -band 0xFF)))
}

function Get-SingleLittleEndianBytes {
    param([single]$Value)
    $bytes = [System.BitConverter]::GetBytes([single]$Value)
    if (-not [System.BitConverter]::IsLittleEndian) {
        [Array]::Reverse($bytes)
    }
    return ,$bytes
}

# 短浮点测量值 ASDU（type=14 M_ME_NC_1，单对象）
# 布局：类型(1) + VSQ(1)=0x01 + COT(2)=14 00 + CA(1/2 小端) + IOA(3 小端) + f32(4 小端) + QDS(1)=0
function New-FloatAsdu {
    param(
        [uint32]$Ioa,
        [single]$Value,
        [int]$CommonAddr,
        [int]$AddrLen
    )
    $ioaInt = [int]$Ioa
    $list = [System.Collections.Generic.List[byte]]::new()
    [void]$list.Add(14)
    [void]$list.Add(0x01)
    [void]$list.Add(20)
    [void]$list.Add(0x00)
    foreach ($b in (Get-CommonAddrBytes -Addr $CommonAddr -Len $AddrLen)) { [void]$list.Add($b) }
    [void]$list.Add([byte]($ioaInt -band 0xFF))
    [void]$list.Add([byte](($ioaInt -shr 8) -band 0xFF))
    [void]$list.Add([byte](($ioaInt -shr 16) -band 0xFF))
    foreach ($b in (Get-SingleLittleEndianBytes -Value $Value)) { [void]$list.Add($b) }
    [void]$list.Add(0x00) # QDS = 0（Good）
    return ,$list.ToArray()
}

# 总召唤激活终止 ASDU：[100, 0x01, 0x0A, 0x00, CA(AddrLen 小端), 0x14]
function New-TerminationAsdu {
    param(
        [int]$CommonAddr,
        [int]$AddrLen
    )
    $list = [System.Collections.Generic.List[byte]]::new()
    [void]$list.Add(100)
    [void]$list.Add(0x01)
    [void]$list.Add(0x0A)
    [void]$list.Add(0x00)
    foreach ($b in (Get-CommonAddrBytes -Addr $CommonAddr -Len $AddrLen)) { [void]$list.Add($b) }
    [void]$list.Add(0x14)
    return ,$list.ToArray()
}

# ============================================================
# 从站状态与帧处理
# ============================================================

function New-SlaveState {
    param(
        [int]$LinkAddr,
        [int]$AsduAddr,
        [int]$AddrLen,
        [object[]]$Points
    )
    return @{
        LinkAddr    = $LinkAddr
        AsduAddr    = $AsduAddr
        AddrLen     = $AddrLen
        Points      = @($Points)
        Class1Queue = [System.Collections.ArrayList]::new()
        Class2Queue = [System.Collections.ArrayList]::new()
        Buffer      = [System.Collections.Generic.List[byte]]::new()
    }
}

function Get-AsduFromVariableFrame {
    param([byte[]]$Frame)
    if ($null -eq $Frame -or $Frame.Length -le 8) {
        return ,([byte[]]@())
    }
    $asduLen = $Frame.Length - 8
    $asdu = New-Object byte[] $asduLen
    [Array]::Copy($Frame, 6, $asdu, 0, $asduLen)
    return ,$asdu
}

# 从接收缓冲切出一帧完整 FT1.2 报文（等价 Rust extract_iec101_frame）：
#   - 前导噪声逐字节丢弃
#   - 不完整帧返回 $null，保留缓冲等待后续字节（分片/粘包安全）
#   - 校验和/长度/起止符非法时丢弃首字节继续重同步
function Get-NextFrame {
    param([System.Collections.Generic.List[byte]]$Buffer)
    while ($true) {
        if ($Buffer.Count -lt 1) { return $null }
        $first = [int]$Buffer[0]
        if ($first -eq 0xE5) {
            $Buffer.RemoveAt(0)
            return ,([byte[]]@(0xE5))
        }
        elseif ($first -eq 0x10) {
            if ($Buffer.Count -lt 5) { return $null }
            $csOk = (([int]$Buffer[1] + [int]$Buffer[2]) -band 0xFF) -eq [int]$Buffer[3]
            if (-not ($csOk -and ([int]$Buffer[4] -eq 0x16))) {
                $Buffer.RemoveAt(0)
                continue
            }
            $frame = New-Object byte[] 5
            for ($i = 0; $i -lt 5; $i++) { $frame[$i] = $Buffer[$i] }
            $Buffer.RemoveRange(0, 5)
            return ,$frame
        }
        elseif ($first -eq 0x68) {
            if ($Buffer.Count -lt 4) { return $null }
            $l = [int]$Buffer[1]
            if ($l -lt 2) {
                $Buffer.RemoveAt(0)
                continue
            }
            $total = 6 + $l
            if ($Buffer.Count -lt $total) { return $null }
            $valid = (([int]$Buffer[2] -eq $l) -and ([int]$Buffer[3] -eq 0x68) -and ([int]$Buffer[$total - 1] -eq 0x16))
            if ($valid) {
                $sum = 0
                for ($i = 4; $i -lt 4 + $l; $i++) { $sum += [int]$Buffer[$i] }
                $valid = (($sum -band 0xFF) -eq [int]$Buffer[4 + $l])
            }
            if (-not $valid) {
                $Buffer.RemoveAt(0)
                continue
            }
            $frame = New-Object byte[] $total
            for ($i = 0; $i -lt $total; $i++) { $frame[$i] = $Buffer[$i] }
            $Buffer.RemoveRange(0, $total)
            return ,$frame
        }
        else {
            # 前导噪声字节，丢弃
            $Buffer.RemoveAt(0)
            continue
        }
    }
}

# 处理一帧已提取的 FT1.2 请求，返回应答帧（byte[]）或 $null（无应答）
function Invoke-SlaveFrame {
    param(
        [hashtable]$State,
        [byte[]]$Frame
    )

    if ($null -eq $Frame -or $Frame.Length -lt 1) { return $null }
    $first = [int]$Frame[0]

    # ---------- 单字符帧 ----------
    if ($first -eq 0xE5) {
        Write-InfoLog '收到单字符帧 E5（忽略）'
        return $null
    }

    # ---------- 固定帧：10 C A CS 16 ----------
    if ($first -eq 0x10) {
        if ($Frame.Length -ne 5 -or [int]$Frame[4] -ne 0x16) { return $null }
        $control = [int]$Frame[1]
        $addr = [int]$Frame[2]
        $fc = $control -band 0x0F
        $fcb = [int](($control -band 0x20) -ne 0)

        if ($fc -eq 0) {
            # 复位远程链路
            Write-InfoLog ("收到复位链路（固定帧 功能码=0 控制=0x{0:X2} 链路地址={1}）→ 回 E5" -f $control, $addr)
            return ,([byte[]]@(0xE5))
        }
        elseif ($fc -eq 11) {
            # 请求二级数据（class 2）
            if ($State.Class2Queue.Count -gt 0) {
                $nextFrame = $State.Class2Queue[0]
                $State.Class2Queue.RemoveAt(0)
                Write-InfoLog ("收到请求二级数据（固定帧 功能码=11 控制=0x{0:X2} FCB={1}）→ 回 class2 数据帧[{2}]（class2 剩余 {3} 帧）" -f $control, $fcb, (ConvertTo-HexString -Bytes $nextFrame), $State.Class2Queue.Count)
                return ,$nextFrame
            }
            Write-InfoLog ("收到请求二级数据（固定帧 功能码=11 控制=0x{0:X2} FCB={1}）→ class2 队列为空，回 E5" -f $control, $fcb)
            return ,([byte[]]@(0xE5))
        }
        elseif ($fc -eq 10) {
            # 请求一级数据（class 1）
            if ($State.Class1Queue.Count -gt 0) {
                $nextFrame = $State.Class1Queue[0]
                $State.Class1Queue.RemoveAt(0)
                Write-InfoLog ("收到请求一级数据（固定帧 功能码=10 控制=0x{0:X2} FCB={1}）→ 回 class1 数据帧[{2}]（class1 剩余 {3} 帧）" -f $control, $fcb, (ConvertTo-HexString -Bytes $nextFrame), $State.Class1Queue.Count)
                return ,$nextFrame
            }
            Write-InfoLog ("收到请求一级数据（固定帧 功能码=10 控制=0x{0:X2} FCB={1}）→ class1 队列为空，回 E5" -f $control, $fcb)
            return ,([byte[]]@(0xE5))
        }
        else {
            Write-InfoLog ("收到固定帧（功能码={0} 控制=0x{1:X2} 链路地址={2}）→ 回 E5" -f $fc, $control, $addr)
            return ,([byte[]]@(0xE5))
        }
    }

    # ---------- 可变帧：68 L L 68 C A ASDU CS 16 ----------
    if ($first -eq 0x68) {
        if ($Frame.Length -lt 8) {
            Write-InfoLog '收到非法可变帧（长度不足）→ 忽略'
            return $null
        }
        $control = [int]$Frame[4]
        $link = [int]$Frame[5]
        $asdu = Get-AsduFromVariableFrame -Frame $Frame
        if ($asdu.Length -lt 1) {
            Write-InfoLog ("收到空 ASDU 可变帧（控制=0x{0:X2} 链路地址={1}）→ 回 E5" -f $control, $link)
            return ,([byte[]]@(0xE5))
        }
        $typeId = [int]$asdu[0]

        if ($typeId -eq 100) {
            # 总召唤：先回 E5，把本次数据帧 + 激活终止帧放入 class2 队列
            $State.Class2Queue.Clear()
            foreach ($pt in $State.Points) {
                $dataAsdu = New-FloatAsdu -Ioa $pt.Ioa -Value $pt.Value -CommonAddr $State.AsduAddr -AddrLen $State.AddrLen
                $dataFrame = New-VariableFrame -Control 0x08 -Addr ([byte]$State.LinkAddr) -Asdu $dataAsdu
                [void]$State.Class2Queue.Add($dataFrame)
            }
            $termAsdu = New-TerminationAsdu -CommonAddr $State.AsduAddr -AddrLen $State.AddrLen
            $termFrame = New-VariableFrame -Control 0x08 -Addr ([byte]$State.LinkAddr) -Asdu $termAsdu
            [void]$State.Class2Queue.Add($termFrame)
            Write-InfoLog ("收到总召唤（可变帧 type=100 控制=0x{0:X2} 链路地址={1}）→ 回 E5，class2 入队 {2} 帧（{3} 个浮点测量帧 + 1 个激活终止帧）" -f $control, $link, $State.Class2Queue.Count, @($State.Points).Count)
            return ,([byte[]]@(0xE5))
        }

        if ($typeId -eq 45 -or $typeId -eq 46 -or $typeId -eq 50) {
            # 控制命令：回 E5，并把该 ASDU 的 COT 改为 7 后放入 class1 队列
            $cmdName = '控制命令'
            if ($typeId -eq 45) { $cmdName = '单点命令 C_SC_NA_1' }
            elseif ($typeId -eq 46) { $cmdName = '双点命令 C_DC_NA_1' }
            elseif ($typeId -eq 50) { $cmdName = '调节步命令 C_RC_NA_1' }

            $caBytes = if ($State.AddrLen -eq 1) { 1 } else { 2 }
            $ioaOffset = 4 + $caBytes
            $ioaText = '未知'
            if ($asdu.Length -ge $ioaOffset + 3) {
                $ioaVal = [int]$asdu[$ioaOffset] -bor ([int]$asdu[$ioaOffset + 1] -shl 8) -bor ([int]$asdu[$ioaOffset + 2] -shl 16)
                $ioaText = [string]$ioaVal
            }

            if ($asdu.Length -ge 4) {
                $confirmAsdu = New-Object byte[] $asdu.Length
                [Array]::Copy($asdu, 0, $confirmAsdu, 0, $asdu.Length)
                $confirmAsdu[2] = 7
                $confirmAsdu[3] = 0
                $confirmFrame = New-VariableFrame -Control 0x08 -Addr ([byte]$State.LinkAddr) -Asdu $confirmAsdu
                [void]$State.Class1Queue.Add($confirmFrame)
                Write-InfoLog ("收到控制命令（type={0} {1} IOA={2} 原 COT={3} 控制=0x{4:X2}）→ 回 E5，COT=7 确认帧入 class1 队列（class1 共 {5} 帧）" -f $typeId, $cmdName, $ioaText, [int]$asdu[2], $control, $State.Class1Queue.Count)
            }
            else {
                Write-InfoLog ("收到控制命令（type={0}）但 ASDU 截断（{1} 字节）→ 回 E5" -f $typeId, $asdu.Length)
            }
            return ,([byte[]]@(0xE5))
        }

        Write-InfoLog ("收到未知可变帧（ASDU type={0} 控制=0x{1:X2} 链路地址={2}）→ 回 E5" -f $typeId, $control, $link)
        return ,([byte[]]@(0xE5))
    }

    Write-InfoLog ("收到未知帧（首字节 0x{0:X2}）→ 忽略" -f $first)
    return $null
}

# 向从站状态送入一段串口原始字节，提取并处理所有完整帧，返回应答帧列表（object[] of byte[]）
function Receive-StreamChunk {
    param(
        [hashtable]$State,
        [byte[]]$Chunk
    )
    $State.Buffer.AddRange($Chunk)
    $replies = [System.Collections.ArrayList]::new()
    while ($true) {
        $frame = Get-NextFrame -Buffer $State.Buffer
        if ($null -eq $frame) { break }
        $reply = Invoke-SlaveFrame -State $State -Frame $frame
        if ($null -ne $reply) { [void]$replies.Add($reply) }
    }
    return ,$replies.ToArray()
}

# ============================================================
# 自检（-SelfTest）：构造真实主站帧，离线验证协议处理
# ============================================================

function Test-Check {
    param(
        [bool]$Condition,
        [string]$Name,
        [string]$Detail = ''
    )
    $script:TestTotal++
    if ($Condition) {
        Write-Host ("[PASS] {0}" -f $Name)
    }
    else {
        $script:TestFailed++
        Write-Host ("[FAIL] {0}" -f $Name)
        if ($Detail -ne '') { Write-Host ("       详情: {0}" -f $Detail) }
    }
}

function Test-BytesEqual {
    param([byte[]]$A, [byte[]]$B)
    if ($null -eq $A -or $null -eq $B) { return $false }
    if ($A.Length -ne $B.Length) { return $false }
    for ($i = 0; $i -lt $A.Length; $i++) {
        if ($A[$i] -ne $B[$i]) { return $false }
    }
    return $true
}

function Test-Ft12VariableFrame {
    param([byte[]]$Frame)
    if ($null -eq $Frame -or $Frame.Length -lt 8) { return $false }
    if ($Frame[0] -ne 0x68 -or $Frame[3] -ne 0x68) { return $false }
    $l = [int]$Frame[1]
    if ([int]$Frame[2] -ne $l) { return $false }
    if ($Frame.Length -ne 6 + $l) { return $false }
    if ($Frame[$Frame.Length - 1] -ne 0x16) { return $false }
    $sum = 0
    for ($i = 4; $i -lt 4 + $l; $i++) { $sum += [int]$Frame[$i] }
    return (($sum -band 0xFF) -eq [int]$Frame[4 + $l])
}

function Get-SingleReply {
    param([object]$Replies)
    if ($null -eq $Replies) { return $null }
    $arr = @($Replies)
    if ($arr.Count -ne 1) { return $null }
    return ,$arr[0]
}

# 主站总召唤 ASDU（type=100, VSQ=1, COT=激活 6, CA, IOA=0, QOI=20）
function New-MasterInterrogationAsdu {
    param(
        [int]$CommonAddr,
        [int]$CaLen
    )
    $list = [System.Collections.Generic.List[byte]]::new()
    [void]$list.Add(100)
    [void]$list.Add(0x01)
    [void]$list.Add(6)
    [void]$list.Add(0x00)
    foreach ($b in (Get-CommonAddrBytes -Addr $CommonAddr -Len $CaLen)) { [void]$list.Add($b) }
    [void]$list.Add(0x00)
    [void]$list.Add(0x00)
    [void]$list.Add(0x00)
    [void]$list.Add(0x14)
    return ,$list.ToArray()
}

# 主站控制命令 ASDU（COT=激活 6，CA，IOA(3 小端)，命令对象字节）
function New-MasterCommandAsdu {
    param(
        [byte]$TypeId,
        [int]$CommonAddr,
        [int]$CaLen,
        [uint32]$Ioa,
        [byte]$Obj
    )
    $ioaInt = [int]$Ioa
    $list = [System.Collections.Generic.List[byte]]::new()
    [void]$list.Add($TypeId)
    [void]$list.Add(0x01)
    [void]$list.Add(6)
    [void]$list.Add(0x00)
    foreach ($b in (Get-CommonAddrBytes -Addr $CommonAddr -Len $CaLen)) { [void]$list.Add($b) }
    [void]$list.Add([byte]($ioaInt -band 0xFF))
    [void]$list.Add([byte](($ioaInt -shr 8) -band 0xFF))
    [void]$list.Add([byte](($ioaInt -shr 16) -band 0xFF))
    [void]$list.Add($Obj)
    return ,$list.ToArray()
}

function Invoke-SelfTest {
    $script:LogRequests = $false
    $script:TestTotal = 0
    $script:TestFailed = 0

    Write-Host '===== IEC 60870-5-101 从站模拟器自检 ====='

    $e5 = [byte[]]@(0xE5)
    $points = @(
        [pscustomobject]@{ Ioa = [uint32]100; Value = [single]42.5 },
        [pscustomobject]@{ Ioa = [uint32]101; Value = [single]-7.25 }
    )

    # 0. 默认 -Values 解析
    $parsed = ConvertTo-PointList -Spec '100=42.5,101=-7.25'
    Test-Check ((@($parsed).Count -eq 2) -and ($parsed[0].Ioa -eq 100) -and ($parsed[0].Value -eq [single]42.5) -and ($parsed[1].Ioa -eq 101) -and ($parsed[1].Value -eq [single]-7.25)) '默认 -Values "100=42.5,101=-7.25" 解析为 2 个点位'

    # 1. 复位链路 / 噪声 / 粘包 / 分片
    $st = New-SlaveState -LinkAddr 1 -AsduAddr 1 -AddrLen 2 -Points $points
    $reset = New-FixedFrame -Control 0x40 -Addr 1
    Test-Check (Test-BytesEqual $reset ([byte[]]@(0x10, 0x40, 0x01, 0x41, 0x16))) '主站复位链路帧字节布局 10 40 01 41 16（CS=(C+A) mod 256）'
    $reply = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $reset)
    Test-Check (Test-BytesEqual $reply $e5) '复位链路（固定帧功能码 0）→ 回 E5'

    $noisy = [System.Collections.Generic.List[byte]]::new()
    $noisy.AddRange([byte[]]@(0xAA, 0xBB, 0x00))
    $noisy.AddRange($reset)
    $noisy.AddRange($reset)
    $rNoise = Receive-StreamChunk -State $st -Chunk $noisy.ToArray()
    Test-Check ((@($rNoise).Count -eq 2) -and (Test-BytesEqual $rNoise[0] $e5) -and (Test-BytesEqual $rNoise[1] $e5)) '前导噪声 + 两帧粘包 → 丢弃噪声并依次回 2 个 E5'

    # 分片：总召唤帧拆成两段送入
    $stFrag = New-SlaveState -LinkAddr 1 -AsduAddr 1 -AddrLen 2 -Points $points
    $interrog = New-VariableFrame -Control 0x73 -Addr 1 -Asdu (New-MasterInterrogationAsdu -CommonAddr 1 -CaLen 2)
    $part1 = New-Object byte[] 5
    [Array]::Copy($interrog, 0, $part1, 0, 5)
    $part2 = New-Object byte[] ($interrog.Length - 5)
    [Array]::Copy($interrog, 5, $part2, 0, $part2.Length)
    $rFrag1 = Receive-StreamChunk -State $stFrag -Chunk $part1
    Test-Check ((@($rFrag1).Count -eq 0) -and ($stFrag.Class2Queue.Count -eq 0)) '分片：总召唤帧前半段到达时无应答且不入队（等待剩余字节）'
    $rFrag2 = Receive-StreamChunk -State $stFrag -Chunk $part2
    Test-Check ((Test-BytesEqual (Get-SingleReply $rFrag2) $e5) -and ($stFrag.Class2Queue.Count -eq 3)) '分片：总召唤帧后半段到达后回 E5，class2 入队 3 帧'

    # 2. 总召唤 + 二级数据轮询（AddrLen=2）
    $rInt = Receive-StreamChunk -State $st -Chunk $interrog
    Test-Check (Test-BytesEqual (Get-SingleReply $rInt) $e5) '总召唤（type=100，AddrLen=2）→ 先回 E5'
    Test-Check ($st.Class2Queue.Count -eq 3) '总召唤后 class2 队列 = 2 个浮点数据帧 + 1 个激活终止帧（共 3 帧）'

    $poll2 = New-FixedFrame -Control 0x7B -Addr 1    # PRM|FCV|FCB|11
    $f1 = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll2)
    $a1 = Get-AsduFromVariableFrame -Frame $f1
    $expectA1 = [byte[]]@(14, 0x01, 20, 0x00, 0x01, 0x00, 100, 0x00, 0x00, 0x00, 0x00, 0x2A, 0x42, 0x00)
    Test-Check ((Test-Ft12VariableFrame $f1) -and ($f1[4] -eq 0x08) -and ($f1[5] -eq 1)) '二级轮询 #1：可变帧校验/长度合法，控制域=0x08（从站用户数据），链路地址=1'
    Test-Check (Test-BytesEqual $a1 $expectA1) '二级轮询 #1：IOA 100 = 42.5f（type=14, VSQ=0x01, COT=20, CA=0x0001, QDS=0）'

    $f2 = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll2)
    $a2 = Get-AsduFromVariableFrame -Frame $f2
    $expectA2 = [byte[]]@(14, 0x01, 20, 0x00, 0x01, 0x00, 101, 0x00, 0x00, 0x00, 0x00, 0xE8, 0xC0, 0x00)
    Test-Check ((Test-Ft12VariableFrame $f2) -and (Test-BytesEqual $a2 $expectA2)) '二级轮询 #2：IOA 101 = -7.25f（type=14, COT=20, CA=0x0001, QDS=0）'

    $f3 = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll2)
    $a3 = Get-AsduFromVariableFrame -Frame $f3
    $expectA3 = [byte[]]@(100, 0x01, 0x0A, 0x00, 0x01, 0x00, 0x14)
    Test-Check ((Test-Ft12VariableFrame $f3) -and ($f3[4] -eq 0x08) -and (Test-BytesEqual $a3 $expectA3)) '二级轮询 #3：激活终止帧 ASDU = [100, 0x01, 0x0A, 0x00, CA(01 00), 0x14]'

    $f4 = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll2)
    Test-Check (Test-BytesEqual $f4 $e5) '二级队列耗尽后再次轮询二级数据 → 回 E5'

    # 3. 控制命令 → E5 + class1 轮询取 COT=7 确认帧
    $cmdAsdu = New-MasterCommandAsdu -TypeId 45 -CommonAddr 1 -CaLen 2 -Ioa 100 -Obj 0x81
    $cmdFrame = New-VariableFrame -Control 0x73 -Addr 1 -Asdu $cmdAsdu
    $rCmd = Receive-StreamChunk -State $st -Chunk $cmdFrame
    Test-Check (Test-BytesEqual (Get-SingleReply $rCmd) $e5) '控制命令（type=45，COT=6）→ 回 E5'
    Test-Check ($st.Class1Queue.Count -eq 1) '控制命令确认 ASDU 进入 class1 队列等待一级数据轮询'

    $poll1 = New-FixedFrame -Control 0x7A -Addr 1    # PRM|FCV|FCB|10
    $cf = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll1)
    $ca = Get-AsduFromVariableFrame -Frame $cf
    $expectCmd = [byte[]]@(45, 0x01, 7, 0x00, 0x01, 0x00, 100, 0x00, 0x00, 0x81)
    Test-Check ((Test-Ft12VariableFrame $cf) -and ($cf[4] -eq 0x08) -and ($cf[5] -eq 1) -and (Test-BytesEqual $ca $expectCmd)) '一级数据轮询 #1：收到 type=45 确认帧，COT 改为 7（字节 2=7、字节 3=0）'
    $cEnd = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll1)
    Test-Check (Test-BytesEqual $cEnd $e5) '一级队列耗尽后再次轮询一级数据 → 回 E5'

    $ok4650 = $true
    foreach ($t in 46, 50) {
        $asduT = New-MasterCommandAsdu -TypeId ([byte]$t) -CommonAddr 1 -CaLen 2 -Ioa 300 -Obj 0x82
        $rt = Get-SingleReply (Receive-StreamChunk -State $st -Chunk (New-VariableFrame -Control 0x53 -Addr 1 -Asdu $asduT))
        $qt = Get-SingleReply (Receive-StreamChunk -State $st -Chunk $poll1)
        $at = Get-AsduFromVariableFrame -Frame $qt
        if (-not ((Test-BytesEqual $rt $e5) -and (Test-Ft12VariableFrame $qt) -and ($at[0] -eq $t) -and ($at[2] -eq 7) -and ($at[3] -eq 0))) {
            $ok4650 = $false
        }
    }
    Test-Check $ok4650 '控制命令 type=46 / 50 → 回 E5，并经一级数据轮询收到 COT=7 确认帧'

    $unknownAsdu = [byte[]]@(1, 0x01, 10, 0x00, 0x01, 0x00, 100, 0x00, 0x00, 0x01)
    $rUnknown = Receive-StreamChunk -State $st -Chunk (New-VariableFrame -Control 0x53 -Addr 1 -Asdu $unknownAsdu)
    Test-Check ((Test-BytesEqual (Get-SingleReply $rUnknown) $e5) -and ($st.Class1Queue.Count -eq 0) -and ($st.Class2Queue.Count -eq 0)) '未知可变帧（type=1）→ 回 E5，不写入任何队列'

    # 4. AddrLen=1：公共地址 / 激活终止帧
    $st1 = New-SlaveState -LinkAddr 1 -AsduAddr 7 -AddrLen 1 -Points $points
    $interrog1 = New-VariableFrame -Control 0x73 -Addr 1 -Asdu (New-MasterInterrogationAsdu -CommonAddr 7 -CaLen 1)
    $rInt1 = Receive-StreamChunk -State $st1 -Chunk $interrog1
    Test-Check ((Test-BytesEqual (Get-SingleReply $rInt1) $e5) -and ($st1.Class2Queue.Count -eq 3)) 'AddrLen=1 总召唤（type=100，CA=7）→ 回 E5 并排入 3 帧'

    $p2 = New-FixedFrame -Control 0x7B -Addr 1
    $s1f1 = Get-SingleReply (Receive-StreamChunk -State $st1 -Chunk $p2)
    $s1a1 = Get-AsduFromVariableFrame -Frame $s1f1
    $s1exp1 = [byte[]]@(14, 0x01, 20, 0x00, 7, 100, 0x00, 0x00, 0x00, 0x00, 0x2A, 0x42, 0x00)
    Test-Check ((Test-Ft12VariableFrame $s1f1) -and (Test-BytesEqual $s1a1 $s1exp1)) 'AddrLen=1 数据帧：ASDU 13 字节，公共地址仅 1 字节 = 0x07（小端低字节）'

    [void](Receive-StreamChunk -State $st1 -Chunk $p2)    # 丢弃第 2 个数据帧
    $s1f3 = Get-SingleReply (Receive-StreamChunk -State $st1 -Chunk $p2)
    $s1a3 = Get-AsduFromVariableFrame -Frame $s1f3
    $s1exp3 = [byte[]]@(100, 0x01, 0x0A, 0x00, 7, 0x14)
    Test-Check ((Test-Ft12VariableFrame $s1f3) -and ($s1f3.Length -eq 14) -and (Test-BytesEqual $s1a3 $s1exp3)) 'AddrLen=1 激活终止帧：ASDU = [100, 0x01, 0x0A, 0x00, 0x07, 0x14]（总长 14 字节）'

    # 5. 坏校验帧被忽略
    $stBad = New-SlaveState -LinkAddr 1 -AsduAddr 1 -AddrLen 2 -Points $points
    $badFixed = New-FixedFrame -Control 0x40 -Addr 1
    $badFixed[3] = [byte]($badFixed[3] -bxor 0xFF)
    $rb1 = Receive-StreamChunk -State $stBad -Chunk $badFixed
    Test-Check (@($rb1).Count -eq 0) '坏校验固定帧（复位链路 CS 被破坏）被忽略，无任何应答'

    $rbAfter = Receive-StreamChunk -State $stBad -Chunk $reset
    Test-Check (Test-BytesEqual (Get-SingleReply $rbAfter) $e5) '坏校验帧后可重新同步：后续正常复位链路帧仍回 E5'

    $badVar = New-VariableFrame -Control 0x73 -Addr 1 -Asdu (New-MasterInterrogationAsdu -CommonAddr 1 -CaLen 2)
    $badVar[$badVar.Length - 2] = [byte]($badVar[$badVar.Length - 2] -bxor 0xFF)
    $rb2 = Receive-StreamChunk -State $stBad -Chunk $badVar
    Test-Check ((@($rb2).Count -eq 0) -and ($stBad.Class2Queue.Count -eq 0)) '坏校验可变帧（总召唤 CS 被破坏）被忽略，不触发总召唤'

    Write-Host ''
    $passed = $script:TestTotal - $script:TestFailed
    if ($script:TestFailed -eq 0) {
        Write-Host ("自检通过：{0}/{1} 项全部通过。" -f $passed, $script:TestTotal)
    }
    else {
        Write-Host ("自检失败：共 {0} 项，通过 {1} 项，失败 {2} 项。" -f $script:TestTotal, $passed, $script:TestFailed)
    }
}

# ============================================================
# 串口运行
# ============================================================

function Show-SlaveBanner {
    param(
        [string]$PortName,
        [int]$Baud,
        [string]$ParityName,
        [int]$Data,
        [string]$StopName,
        [int]$Link,
        [int]$Asdu,
        [int]$CaLen,
        [object[]]$Points
    )

    $stopValue = if ($StopName -eq 'Two') { 2 } else { 1 }
    $parityLower = $ParityName.ToLowerInvariant()
    $pointArr = @($Points)
    $pointSummary = ($pointArr | ForEach-Object { '{0}={1}' -f $_.Ioa, $_.Value }) -join ', '
    $firstIoa = $pointArr[0].Ioa

    Write-Host '===== IEC 60870-5-101 从站模拟器（FT1.2 串行链路）====='
    Write-Host ('监听串口: {0}（波特率 {1}, 校验 {2}, 数据位 {3}, 停止位 {4}）' -f $PortName, $Baud, $ParityName, $Data, $StopName)
    Write-Host ('协议参数: 链路地址 LinkAddr={0}, 公共地址 AsduAddr={1}, 公共地址字节数 AddrLen={2}' -f $Link, $Asdu, $CaLen)
    Write-Host ('总召唤点位: {0}' -f $pointSummary)
    Write-Host '等待主站请求（Ctrl+C 退出）...'
    Write-Host ''
    Write-Host '示例网关配置（config.json 片段）：'
    Write-Host ('  bus.protocol="iec101", bus.port_name="{0}", bus.asdu_addr_len={1}' -f $PortName, $CaLen)
    Write-Host ('  point.protocol="iec101", point.address="{0}"（十进制 IOA）' -f $firstIoa)
    Write-Host '{'
    Write-Host '  "buses": ['
    Write-Host ('    {{ "port_name": "{0}", "protocol": "iec101", "baud_rate": {1}, "parity": "{2}", "data_bits": {3}, "stop_bits": {4}, "asdu_addr_len": {5} }}' -f $PortName, $Baud, $parityLower, $Data, $stopValue, $CaLen)
    Write-Host '  ],'
    Write-Host '  "points": ['
    for ($i = 0; $i -lt $pointArr.Count; $i++) {
        $comma = if ($i -lt ($pointArr.Count - 1)) { ',' } else { '' }
        Write-Host ('    {{ "id": "iec101_{0}", "bus": "{1}", "protocol": "iec101", "address": "{0}", "interval": 1 }}{2}' -f $pointArr[$i].Ioa, $PortName, $comma)
    }
    Write-Host '  ]'
    Write-Host '}'
    Write-Host ''
}

function Invoke-SerialSlave {
    param(
        [string]$PortName,
        [int]$Baud,
        [string]$ParityName,
        [int]$Data,
        [string]$StopName,
        [hashtable]$State
    )

    $serial = New-Object System.IO.Ports.SerialPort
    $serial.PortName = $PortName
    $serial.BaudRate = $Baud
    $serial.Parity = [System.IO.Ports.Parity]$ParityName
    $serial.DataBits = $Data
    $serial.StopBits = [System.IO.Ports.StopBits]$StopName
    $serial.Handshake = [System.IO.Ports.Handshake]::None
    $serial.ReadTimeout = 50
    $serial.WriteTimeout = 500

    $opened = $false
    try {
        $serial.Open()
        $opened = $true
        Write-InfoLog ("串口 {0} 已打开，等待主站请求（Ctrl+C 退出）..." -f $PortName)

        while ($true) {
            $available = $serial.BytesToRead
            if ($available -le 0) {
                Start-Sleep -Milliseconds 5
                continue
            }
            $chunk = New-Object byte[] $available
            $read = $serial.Read($chunk, 0, $available)
            if ($read -le 0) { continue }

            [byte[]]$received = $chunk
            if ($read -lt $available) {
                $received = New-Object byte[] $read
                [Array]::Copy($chunk, 0, $received, 0, $read)
            }

            $replies = Receive-StreamChunk -State $State -Chunk $received
            foreach ($reply in @($replies)) {
                if ($null -ne $reply -and $reply.Length -gt 0) {
                    $serial.Write($reply, 0, $reply.Length)
                }
            }
        }
    }
    finally {
        if ($serial.IsOpen) {
            try { $serial.Close() } catch { }
        }
        try { $serial.Dispose() } catch { }
        if ($opened) {
            Write-Host ("[{0}] 串口 {1} 已关闭。" -f (Get-Date).ToString('HH:mm:ss.fff'), $PortName)
        }
    }
}

function Show-Usage {
    Write-Host @'
IEC 60870-5-101 从站模拟器（FT1.2 串行链路，Windows PowerShell 5.1 零依赖）

用法：
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -Port COM11 [选项]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -SelfTest
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -Help

参数：
  -Port <COM口>        串口名（如 COM11）；非 -SelfTest 时必填
  -BaudRate <bps>      波特率，默认 9600
  -Parity <值>         校验位：None（默认）/ Even / Odd / Mark / Space
  -DataBits <5-8>      数据位，默认 8
  -StopBits <值>       停止位：One（默认）/ Two
  -LinkAddr <0-255>    链路地址（FT1.2 链路层 A 字段），默认 1
  -AsduAddr <0-65535>  ASDU 公共地址（CA），默认 1
  -AddrLen <1|2>       公共地址字节数，默认 2
  -Values <列表>       总召唤返回的 IOA=浮点值，默认 100=42.5,101=-7.25
  -SelfTest            离线自检：构造真实主站帧验证协议处理，不打开串口
  -Quiet               静默模式：不打印请求/应答日志
  -Help                显示本帮助

从站行为（与 gateway-core/src/south/protocol/iec101 对齐）：
  - FT1.2 帧：单字符 ACK E5；固定帧 10 C A CS 16，CS=(C+A) mod 256；
    可变帧 68 L L 68 C A ASDU CS 16，L=2+ASDU长度，CS=(C+A+ASDU) mod 256
  - 固定帧功能码 0（复位链路）→ 回 E5
  - 可变帧 type=100（总召唤）→ 先回 E5，数据帧 + 激活终止帧进入 class2 队列
  - 固定帧功能码 11（请求二级数据）→ 每次弹出 1 帧 class2 队列数据，队列耗尽回 E5
  - 固定帧功能码 10（请求一级数据）→ 每次弹出 1 帧 class1 队列数据，队列耗尽回 E5
  - 总召唤数据帧：链路控制域=0x08（从站用户数据），链路地址=LinkAddr；
    短浮点测量值 type=14、VSQ=0x01、COT=20（14 00）、CA 按 AddrLen 小端、
    IOA 3 字节小端、f32 小端、QDS=0，每个 IOA 一帧；
    最后附激活终止 ASDU [100, 0x01, 0x0A, 0x00, CA(AddrLen 小端), 0x14]
  - 控制命令（type=45/46/50）→ 回 E5，COT 改为 7（字节 2=7、字节 3=0）入 class1 队列
  - 其他未知可变帧 → 回 E5

示例网关配置（config.json）：
  bus.protocol="iec101", bus.port_name="COM11", bus.asdu_addr_len=2
  point.protocol="iec101", point.address="100"（十进制 IOA，另有 "101"）
'@
}

# ============================================================
# 入口
# ============================================================

if ($Help) {
    Show-Usage
    exit 0
}

$script:LogRequests = -not $Quiet

if ($SelfTest) {
    Invoke-SelfTest
    if ($script:TestFailed -gt 0) { exit 1 }
    exit 0
}

if ([string]::IsNullOrWhiteSpace($Port)) {
    Write-Host '错误：缺少 -Port 参数（例如 -Port COM11）。使用 -Help 查看用法。'
    exit 2
}
$portName = $Port.Trim()

try {
    $pointList = ConvertTo-PointList -Spec $Values
}
catch {
    Write-Host ("错误：{0}" -f $_.Exception.Message)
    exit 2
}

$state = New-SlaveState -LinkAddr $LinkAddr -AsduAddr $AsduAddr -AddrLen $AddrLen -Points $pointList

Show-SlaveBanner -PortName $portName -Baud $BaudRate -ParityName $Parity -Data $DataBits -StopName $StopBits -Link $LinkAddr -Asdu $AsduAddr -CaLen $AddrLen -Points $pointList

try {
    Invoke-SerialSlave -PortName $portName -Baud $BaudRate -ParityName $Parity -Data $DataBits -StopName $StopBits -State $state
}
catch {
    Write-Host ("错误：串口 {0} 运行失败：{1}" -f $portName, $_.Exception.Message)
    exit 1
}
