<#
.SYNOPSIS
    Modbus RTU 从站模拟器（Windows PowerShell 5.1，零依赖）。

.DESCRIPTION
    仅使用 PowerShell 与 .NET 内置 System.IO.Ports.SerialPort 实现 Modbus RTU 从站，
    用于本地联调网关南向 modbus（rtu 模式）采集。协议行为与
    gateway-core/src/south/protocol/modbus/frames.rs、gateway-core/src/south/bus/serial.rs 对齐：
      - 帧格式 [slave][fc][data...][crcLo][crcHi]，CRC16/Modbus（初值 0xFFFF，多项式 0xA001，低字节在前）
      - 支持 FC01/02 读线圈/离散输入、FC03/04 读保持/输入寄存器、
        FC05 写单线圈、FC06 写单寄存器、FC15 写多线圈、FC16 写多寄存器
      - 寄存器按地址（从 0 起）索引，未定义地址返回 0；写操作更新内存并回显响应
      - CRC 错 / 非本站从站地址静默忽略；支持粘包、分片与前导噪声重同步

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -Port COM11
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -Port COM11 -BaudRate 115200 -SlaveId 1 -Holding "100,200" -Input "4242,111"
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -SelfTest
#>
[CmdletBinding()]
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
    [ValidateRange(1, 247)]
    [int]$SlaveId = 1,
    [string]$Holding = '100,200',
    [Alias('Input')]
    [string]$InputRegisters = '4242,111',
    [ValidateSet('none', 'silent', 'badcrc', 'silent-first', 'badcrc-first')]
    [string]$Fault = 'none',
    [int]$FaultCount = 1,
    [switch]$SelfTest,
    [switch]$Quiet,
    [switch]$Help
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ===== 帮助 =====
function Show-Usage {
    Write-Output @'
Modbus RTU 从站模拟器（Windows PowerShell 5.1，零依赖，仅用 System.IO.Ports.SerialPort）

用法：
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -Port COM11 [选项]
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -SelfTest

参数：
  -Port <name>        串口名，如 COM11（非 -SelfTest 时必填）
  -BaudRate <n>       波特率，默认 9600
  -Parity <p>         校验位：None / Even / Odd / Mark / Space，默认 None
  -DataBits <n>       数据位（5~8），默认 8
  -StopBits <s>       停止位：One / Two，默认 One
  -SlaveId <id>       从站地址（1~247），默认 1
  -Holding <list>     保持寄存器初值（逗号分隔，地址从 0 起），默认 "100,200"
  -Input <list>       输入寄存器初值（逗号分隔，地址从 0 起），默认 "4242,111"
  -Fault <mode>       故障注入：none(默认)/silent(全部不应答)/badcrc(全部坏 CRC)/
                      silent-first(前 FaultCount 次不应答)/badcrc-first(前 FaultCount 次坏 CRC)
  -FaultCount <n>     -Fault 为 *-first 模式时的注入次数，默认 1
  -SelfTest           不打开串口，运行内置帧级自测（FC03/04/06/16、CRC 错与非本站地址忽略）
  -Quiet              关闭运行期请求日志（仅保留启动信息）
  -Help               显示本帮助

支持功能码：
  FC01 读线圈      FC02 读离散输入    FC03 读保持寄存器  FC04 读输入寄存器
  FC05 写单线圈    FC06 写单寄存器    FC15 写多线圈      FC16 写多寄存器
  其它功能码返回异常码 0x01（非法功能）；CRC 错或非本站地址静默忽略。

寄存器寻址：address_num 从 0 起；未定义地址读回 0，写入后即生效（FC06/FC16 只写保持寄存器）。
串口参数：默认 9600 8N1；-Parity 取值 None/Even/Odd/Mark/Space，-StopBits 取值 One/Two。
'@
}

# ===== 协议基础：CRC16/Modbus 与 RTU 帧 =====

# CRC16/Modbus：初值 0xFFFF，多项式 0xA001（反射），返回 16 位整数
function Get-ModbusCrc16 {
    param([byte[]]$Data)
    $crc = 0xFFFF
    foreach ($b in $Data) {
        $crc = $crc -bxor ([int]$b)
        for ($bit = 0; $bit -lt 8; $bit++) {
            if (($crc -band 1) -ne 0) {
                $crc = ($crc -shr 1) -bxor 0xA001
            } else {
                $crc = $crc -shr 1
            }
        }
    }
    return ($crc -band 0xFFFF)
}

# 给帧体追加 CRC（低字节在前），返回完整 RTU 帧
function New-RtuFrame {
    param([byte[]]$Body)
    $crc = Get-ModbusCrc16 -Data $Body
    $frame = New-Object 'byte[]' ($Body.Length + 2)
    [System.Array]::Copy($Body, 0, $frame, 0, $Body.Length)
    $frame[$Body.Length] = [byte]($crc -band 0xFF)
    $frame[$Body.Length + 1] = [byte](($crc -shr 8) -band 0xFF)
    return ,$frame
}

# 校验整帧 CRC（末两字节为 CRC 低/高）
function Test-RtuFrameCrc {
    param([byte[]]$Frame)
    if ($null -eq $Frame -or $Frame.Length -lt 4) { return $false }
    $dataLen = $Frame.Length - 2
    $body = New-Object 'byte[]' $dataLen
    [System.Array]::Copy($Frame, 0, $body, 0, $dataLen)
    $calc = Get-ModbusCrc16 -Data $body
    $recv = ([int]$Frame[$dataLen]) -bor (([int]$Frame[$dataLen + 1]) -shl 8)
    return ($calc -eq $recv)
}

# 读大端 16 位
function Read-BE16 {
    param([byte[]]$Data, [int]$Offset)
    return ((([int]$Data[$Offset]) -shl 8) -bor ([int]$Data[$Offset + 1]))
}

# 十六进制显示（用于自测明细）
function ConvertTo-HexString {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return '(空)' }
    return (($Bytes | ForEach-Object { '{0:X2}' -f [int]$_ }) -join ' ')
}

# ===== 寄存器表与从站状态 =====

# 解析 "100,200" -> @{ 0 = 100; 1 = 200 }
function ConvertTo-RegisterTable {
    param([string]$Text, [string]$Name)
    $table = @{}
    if ($null -eq $Text -or $Text.Trim() -eq '') { return $table }
    $parts = $Text -split ','
    $addr = 0
    foreach ($part in $parts) {
        $item = $part.Trim()
        if ($item -eq '') {
            throw ("-{0} 第 {1} 项为空，应为 0~65535 的十进制整数（逗号分隔）" -f $Name, ($addr + 1))
        }
        $value = 0
        if (-not [int]::TryParse($item, [ref]$value)) {
            throw ("-{0} 第 {1} 项 '{2}' 不是十进制整数" -f $Name, ($addr + 1), $item)
        }
        if ($value -lt 0 -or $value -gt 65535) {
            throw ("-{0} 第 {1} 项 {2} 超出 0~65535" -f $Name, ($addr + 1), $value)
        }
        $table[$addr] = $value
        $addr++
    }
    return $table
}

function New-SlaveState {
    param([int]$Id, [hashtable]$HoldingTable, [hashtable]$InputTable)
    return @{
        SlaveId        = $Id
        Holding        = $HoldingTable
        Input          = $InputTable
        Coils          = @{}
        DiscreteInputs = @{}
    }
}

# 读寄存器表：未定义地址返回 0
function Get-RegValue {
    param([hashtable]$Table, [int]$Address)
    if ($Table.ContainsKey($Address)) { return [int]$Table[$Address] }
    return 0
}

# 读位表：未定义地址返回 0
function Get-BitValue {
    param([hashtable]$Table, [int]$Address)
    if ($Table.ContainsKey($Address)) {
        if ([int]$Table[$Address] -ne 0) { return 1 }
    }
    return 0
}

# 异常响应：[slave][fc|0x80][异常码][crcLo][crcHi]
function New-ExceptionFrame {
    param([int]$Slave, [int]$Fc, [int]$Code)
    $body = [byte[]]@([byte]$Slave, [byte]($Fc -bor 0x80), [byte]$Code)
    $frame = New-RtuFrame -Body $body
    return ,$frame
}

# 处理一帧完整请求，返回响应帧；应静默忽略（CRC 错 / 非本站地址）时返回 $null
function Invoke-SlaveRequest {
    param([byte[]]$Frame, [hashtable]$State)

    if ($Frame.Length -lt 4) { return $null }
    if (-not (Test-RtuFrameCrc -Frame $Frame)) { return $null }

    $slave = [int]$Frame[0]
    $fc = [int]$Frame[1]
    if ($slave -ne [int]$State.SlaveId) { return $null }

    $resp = $null

    switch ($fc) {
        0x01 {
            # FC01 读线圈：请求 [slave][01][addrH addrL][cntH cntL][crc]
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            if ($count -lt 1 -or $count -gt 2000 -or ($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $byteCount = [int][Math]::Ceiling($count / 8.0)
            $body = New-Object 'byte[]' (3 + $byteCount)
            $body[0] = [byte]$slave
            $body[1] = [byte]$fc
            $body[2] = [byte]$byteCount
            for ($i = 0; $i -lt $count; $i++) {
                if ((Get-BitValue -Table $State.Coils -Address ($addr + $i)) -ne 0) {
                    $byteIdx = [int][Math]::Floor($i / 8)
                    $bitIdx = $i % 8
                    $body[3 + $byteIdx] = [byte](([int]$body[3 + $byteIdx]) -bor (1 -shl $bitIdx))
                }
            }
            $resp = New-RtuFrame -Body $body
        }
        0x02 {
            # FC02 读离散输入：帧格式同 FC01，数据取自离散输入表
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            if ($count -lt 1 -or $count -gt 2000 -or ($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $byteCount = [int][Math]::Ceiling($count / 8.0)
            $body = New-Object 'byte[]' (3 + $byteCount)
            $body[0] = [byte]$slave
            $body[1] = [byte]$fc
            $body[2] = [byte]$byteCount
            for ($i = 0; $i -lt $count; $i++) {
                if ((Get-BitValue -Table $State.DiscreteInputs -Address ($addr + $i)) -ne 0) {
                    $byteIdx = [int][Math]::Floor($i / 8)
                    $bitIdx = $i % 8
                    $body[3 + $byteIdx] = [byte](([int]$body[3 + $byteIdx]) -bor (1 -shl $bitIdx))
                }
            }
            $resp = New-RtuFrame -Body $body
        }
        0x03 {
            # FC03 读保持寄存器：请求 [slave][03][addrH addrL][cntH cntL][crc]
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            if ($count -lt 1 -or $count -gt 125 -or ($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $body = New-Object 'byte[]' (3 + $count * 2)
            $body[0] = [byte]$slave
            $body[1] = [byte]$fc
            $body[2] = [byte]($count * 2)
            for ($i = 0; $i -lt $count; $i++) {
                $v = Get-RegValue -Table $State.Holding -Address ($addr + $i)
                $body[3 + $i * 2] = [byte](($v -shr 8) -band 0xFF)
                $body[3 + $i * 2 + 1] = [byte]($v -band 0xFF)
            }
            $resp = New-RtuFrame -Body $body
        }
        0x04 {
            # FC04 读输入寄存器：帧格式同 FC03，数据取自输入寄存器表
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            if ($count -lt 1 -or $count -gt 125 -or ($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $body = New-Object 'byte[]' (3 + $count * 2)
            $body[0] = [byte]$slave
            $body[1] = [byte]$fc
            $body[2] = [byte]($count * 2)
            for ($i = 0; $i -lt $count; $i++) {
                $v = Get-RegValue -Table $State.Input -Address ($addr + $i)
                $body[3 + $i * 2] = [byte](($v -shr 8) -band 0xFF)
                $body[3 + $i * 2 + 1] = [byte]($v -band 0xFF)
            }
            $resp = New-RtuFrame -Body $body
        }
        0x05 {
            # FC05 写单线圈：0xFF00=ON，0x0000=OFF，响应回显请求帧
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $value = Read-BE16 -Data $Frame -Offset 4
            if ($value -eq 0xFF00) {
                $State.Coils[$addr] = 1
            } elseif ($value -eq 0x0000) {
                $State.Coils[$addr] = 0
            } else {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $resp = $Frame
        }
        0x06 {
            # FC06 写单寄存器：更新保持寄存器并回显请求帧
            if ($Frame.Length -ne 8) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $value = Read-BE16 -Data $Frame -Offset 4
            $State.Holding[$addr] = $value
            $resp = $Frame
        }
        0x0F {
            # FC15 写多线圈：[slave][0F][addrH addrL][qtyH qtyL][byteCnt][coils...][crc]
            if ($Frame.Length -lt 9) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            $byteCount = [int]$Frame[6]
            $expectBytes = [int][Math]::Ceiling($count / 8.0)
            if ($count -lt 1 -or $count -gt 1968 -or $byteCount -ne $expectBytes -or $Frame.Length -ne (9 + $byteCount)) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            if (($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x02
                break
            }
            for ($i = 0; $i -lt $count; $i++) {
                $raw = [int]$Frame[7 + [int][Math]::Floor($i / 8)]
                $bit = ($raw -shr ($i % 8)) -band 1
                $State.Coils[$addr + $i] = [int]$bit
            }
            $body = [byte[]]@([byte]$slave, [byte]$fc, [byte]($addr -shr 8), [byte]($addr -band 0xFF), [byte]($count -shr 8), [byte]($count -band 0xFF))
            $resp = New-RtuFrame -Body $body
        }
        0x10 {
            # FC16 写多寄存器：[slave][10][addrH addrL][qtyH qtyL][byteCnt][regH regL...][crc]
            if ($Frame.Length -lt 9) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            $addr = Read-BE16 -Data $Frame -Offset 2
            $count = Read-BE16 -Data $Frame -Offset 4
            $byteCount = [int]$Frame[6]
            if ($count -lt 1 -or $count -gt 123 -or $byteCount -ne ($count * 2) -or $Frame.Length -ne (9 + $byteCount)) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x03
                break
            }
            if (($addr + $count) -gt 65536) {
                $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x02
                break
            }
            for ($i = 0; $i -lt $count; $i++) {
                $State.Holding[$addr + $i] = Read-BE16 -Data $Frame -Offset (7 + $i * 2)
            }
            $body = [byte[]]@([byte]$slave, [byte]$fc, [byte]($addr -shr 8), [byte]($addr -band 0xFF), [byte]($count -shr 8), [byte]($count -band 0xFF))
            $resp = New-RtuFrame -Body $body
        }
        default {
            $resp = New-ExceptionFrame -Slave $slave -Fc $fc -Code 0x01
        }
    }

    if ($null -eq $resp) { return $null }
    return ,$resp
}

# ===== 字节流分帧（粘包 / 分片 / 前导噪声重同步）=====

# 按功能码推断请求帧总长：
#   -1 = 无法识别（丢弃首字节重同步）
#    0 = 已知功能码但字节不足（等待后续字节）
function Get-RequestFrameLength {
    param([System.Collections.Generic.List[byte]]$Buffer)
    if ($Buffer.Count -lt 2) { return 0 }
    $fc = [int]$Buffer[1]
    switch ($fc) {
        0x01 { return 8 }
        0x02 { return 8 }
        0x03 { return 8 }
        0x04 { return 8 }
        0x05 { return 8 }
        0x06 { return 8 }
        0x0F {
            if ($Buffer.Count -lt 7) { return 0 }
            $byteCount = [int]$Buffer[6]
            if ($byteCount -lt 1 -or $byteCount -gt 246) { return -1 }
            return (9 + $byteCount)
        }
        0x10 {
            if ($Buffer.Count -lt 7) { return 0 }
            $byteCount = [int]$Buffer[6]
            if ($byteCount -lt 1 -or $byteCount -gt 246) { return -1 }
            return (9 + $byteCount)
        }
        default { return -1 }
    }
}

# 从接收缓冲中切出所有完整且 CRC 正确的请求帧（原地消费缓冲）
function Get-RequestFrames {
    param(
        [System.Collections.Generic.List[byte]]$Buffer,
        [long]$LastRxTick,
        [int]$IdleTimeoutMs
    )
    $frames = New-Object 'System.Collections.Generic.List[byte[]]'
    while ($Buffer.Count -ge 2) {
        $total = Get-RequestFrameLength -Buffer $Buffer
        if ($total -lt 0) {
            # 未知功能码：丢首字节重同步（前导噪声 / 残帧）
            $Buffer.RemoveAt(0)
            continue
        }
        if ($total -eq 0 -or $Buffer.Count -lt $total) {
            # 字节不足：空闲超时或缓冲过长时逐字节丢弃，避免噪声导致的假长帧卡死
            $idle = ([Environment]::TickCount - $LastRxTick)
            if ($Buffer.Count -gt 512 -or $idle -gt $IdleTimeoutMs) {
                $Buffer.RemoveAt(0)
                continue
            }
            break
        }
        $candidate = [byte[]]$Buffer.GetRange(0, $total).ToArray()
        if (Test-RtuFrameCrc -Frame $candidate) {
            $Buffer.RemoveRange(0, $total)
            $frames.Add($candidate)
            continue
        }
        # CRC 不匹配：丢弃首字节后重试（处理前导噪声 / CRC 错帧）
        $Buffer.RemoveAt(0)
    }
    return ,$frames
}

# ===== 日志与显示辅助 =====

function Format-Values {
    param([int[]]$Values, [int]$MaxShow = 8)
    if ($Values.Length -le $MaxShow) {
        return (($Values | ForEach-Object { [string]$_ }) -join ',')
    }
    $shown = $Values[0..($MaxShow - 1)]
    return ((($shown | ForEach-Object { [string]$_ }) -join ',') + ',...')
}

function Format-TablePairs {
    param([hashtable]$Table)
    if ($Table.Count -eq 0) { return '(无)' }
    $keys = @($Table.Keys | Sort-Object)
    $items = foreach ($k in $keys) { '{0}={1}' -f $k, $Table[$k] }
    return ($items -join ', ')
}

# 收到请求时的简洁中文日志
function Write-RequestLog {
    param([byte[]]$Frame, [byte[]]$Response)

    $ts = Get-Date -Format 'HH:mm:ss.fff'
    $slave = [int]$Frame[0]
    $fc = [int]$Frame[1]
    $desc = ''

    if ((([int]$Response[1]) -band 0x80) -ne 0) {
        $desc = ("FC{0:D2} 异常响应 异常码=0x{1:X2}" -f $fc, [int]$Response[2])
    } else {
        switch ($fc) {
            0x01 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $count = Read-BE16 -Data $Frame -Offset 4
                $desc = ("FC01 读线圈 起始={0} 数量={1} -> 字节数={2}" -f $addr, $count, [int]$Response[2])
            }
            0x02 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $count = Read-BE16 -Data $Frame -Offset 4
                $desc = ("FC02 读离散输入 起始={0} 数量={1} -> 字节数={2}" -f $addr, $count, [int]$Response[2])
            }
            0x03 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $regCount = [int](($Response.Length - 5) / 2)
                $vals = New-Object 'System.Collections.Generic.List[int]'
                for ($i = 0; $i -lt $regCount; $i++) {
                    $vals.Add((Read-BE16 -Data $Response -Offset (3 + $i * 2)))
                }
                $desc = ("FC03 读保持寄存器 起始={0} 数量={1} -> [{2}]" -f $addr, $regCount, (Format-Values -Values $vals.ToArray()))
            }
            0x04 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $regCount = [int](($Response.Length - 5) / 2)
                $vals = New-Object 'System.Collections.Generic.List[int]'
                for ($i = 0; $i -lt $regCount; $i++) {
                    $vals.Add((Read-BE16 -Data $Response -Offset (3 + $i * 2)))
                }
                $desc = ("FC04 读输入寄存器 起始={0} 数量={1} -> [{2}]" -f $addr, $regCount, (Format-Values -Values $vals.ToArray()))
            }
            0x05 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $value = Read-BE16 -Data $Frame -Offset 4
                if ($value -eq 0xFF00) { $stateText = 'ON' } else { $stateText = 'OFF' }
                $desc = ("FC05 写单线圈 地址={0} 值={1} -> 已写入" -f $addr, $stateText)
            }
            0x06 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $value = Read-BE16 -Data $Frame -Offset 4
                $desc = ("FC06 写单寄存器 地址={0} 值={1} (0x{1:X4}) -> 已写入" -f $addr, $value)
            }
            0x0F {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $count = Read-BE16 -Data $Frame -Offset 4
                $desc = ("FC15 写多线圈 起始={0} 数量={1} -> 已写入" -f $addr, $count)
            }
            0x10 {
                $addr = Read-BE16 -Data $Frame -Offset 2
                $count = Read-BE16 -Data $Frame -Offset 4
                $vals = New-Object 'System.Collections.Generic.List[int]'
                for ($i = 0; $i -lt $count; $i++) {
                    $vals.Add((Read-BE16 -Data $Frame -Offset (7 + $i * 2)))
                }
                $desc = ("FC16 写多寄存器 起始={0} 数量={1} 值=[{2}] -> 已写入" -f $addr, $count, (Format-Values -Values $vals.ToArray()))
            }
            default {
                $desc = ("FC{0:D2} 不支持的功能码" -f $fc)
            }
        }
    }
    Write-Host ("[{0}] 从站 {1} {2}" -f $ts, $slave, $desc)
}

# ===== 内置自测 =====

function Add-TestResult {
    param([string]$Name, [bool]$Ok, [string]$Detail, [hashtable]$Tally)
    if ($Ok) {
        $Tally.Passed = [int]$Tally.Passed + 1
        Write-Host ("  [通过] {0}{1}" -f $Name, $Detail) -ForegroundColor Green
    } else {
        $Tally.Failed = [int]$Tally.Failed + 1
        Write-Host ("  [失败] {0}{1}" -f $Name, $Detail) -ForegroundColor Red
    }
}

# 把任意字节流按 ChunkSize 分片喂入缓冲，走与真实串口完全相同的分帧/处理路径，
# 返回所有应答帧（用于构造真实 RTU 请求帧验证协议行为）
function Send-TestBytes {
    param(
        [System.Collections.Generic.List[byte]]$Buffer,
        [hashtable]$State,
        [byte[]]$Bytes,
        [int]$ChunkSize = 0
    )
    $responses = New-Object 'System.Collections.Generic.List[byte[]]'
    if ($ChunkSize -lt 1) { $ChunkSize = $Bytes.Length }
    for ($off = 0; $off -lt $Bytes.Length; $off += $ChunkSize) {
        $len = [Math]::Min($ChunkSize, $Bytes.Length - $off)
        for ($k = 0; $k -lt $len; $k++) { $Buffer.Add($Bytes[$off + $k]) }
        $frames = Get-RequestFrames -Buffer $Buffer -LastRxTick ([Environment]::TickCount) -IdleTimeoutMs 100000
        foreach ($f in $frames) {
            $r = Invoke-SlaveRequest -Frame $f -State $State
            if ($null -ne $r) { $responses.Add($r) }
        }
    }
    return ,$responses
}

function Invoke-SelfTest {
    param([int]$Id, [hashtable]$HoldingTable, [hashtable]$InputTable)

    $tally = @{ Passed = 0; Failed = 0 }
    $state = New-SlaveState -Id $Id -HoldingTable $HoldingTable -InputTable $InputTable
    $buffer = New-Object 'System.Collections.Generic.List[byte]'

    $hold0 = Get-RegValue -Table $state.Holding -Address 0
    $hold1 = Get-RegValue -Table $state.Holding -Address 1
    $in0 = Get-RegValue -Table $state.Input -Address 0
    $in1 = Get-RegValue -Table $state.Input -Address 1

    Write-Host ("=== Modbus RTU 从站内置自测（从站地址={0}，保持寄存器 0={1}、1={2}，输入寄存器 0={3}、1={4}）===" -f $Id, $hold0, $hold1, $in0, $in1) -ForegroundColor Cyan

    # 0) CRC16/Modbus 参考向量：01 03 00 00 00 02 -> CRC 0x0BC4（低字节在前 C4 0B）
    $refReq = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x02))
    $refCrc = Get-ModbusCrc16 -Data ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x02))
    $crcOk = ($refReq.Length -eq 8) -and (([int]$refReq[6]) -eq ($refCrc -band 0xFF)) -and (([int]$refReq[7]) -eq (($refCrc -shr 8) -band 0xFF)) -and (Test-RtuFrameCrc -Frame $refReq)
    Add-TestResult -Name 'CRC16/Modbus 帧构造与校验' -Ok $crcOk -Detail ("  帧: {0}（CRC=0x{1:X4}，低字节在前）" -f (ConvertTo-HexString $refReq), $refCrc) -Tally $tally

    # 1) FC03 读保持寄存器（读回默认值 2 个连续寄存器）
    $req = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x02))
    $resps = Send-TestBytes -Buffer $buffer -State $state -Bytes $req
    $resp = $null
    if ($resps.Count -eq 1) { $resp = $resps[0] }
    $ok = $false
    if ($null -ne $resp) {
        $ok = ($resp.Length -eq 9) -and ($resp[0] -eq $Id) -and ($resp[1] -eq 0x03) -and ($resp[2] -eq 0x04) -and
              (Test-RtuFrameCrc -Frame $resp) -and
              ((Read-BE16 -Data $resp -Offset 3) -eq $hold0) -and
              ((Read-BE16 -Data $resp -Offset 5) -eq $hold1)
    }
    Add-TestResult -Name 'FC03 读保持寄存器（默认值）' -Ok $ok -Detail ("  请求: {0} -> 响应: {1}" -f (ConvertTo-HexString $req), (ConvertTo-HexString $resp)) -Tally $tally

    # 2) FC04 读输入寄存器（读回默认值 2 个连续寄存器）
    $req = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x04, 0x00, 0x00, 0x00, 0x02))
    $resps = Send-TestBytes -Buffer $buffer -State $state -Bytes $req
    $resp = $null
    if ($resps.Count -eq 1) { $resp = $resps[0] }
    $ok = $false
    if ($null -ne $resp) {
        $ok = ($resp.Length -eq 9) -and ($resp[0] -eq $Id) -and ($resp[1] -eq 0x04) -and ($resp[2] -eq 0x04) -and
              (Test-RtuFrameCrc -Frame $resp) -and
              ((Read-BE16 -Data $resp -Offset 3) -eq $in0) -and
              ((Read-BE16 -Data $resp -Offset 5) -eq $in1)
    }
    Add-TestResult -Name 'FC04 读输入寄存器（默认值）' -Ok $ok -Detail ("  请求: {0} -> 响应: {1}" -f (ConvertTo-HexString $req), (ConvertTo-HexString $resp)) -Tally $tally

    # 3) FC06 写单寄存器（地址 0 = 0x1234）后 FC03 读回
    $reqW = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x06, 0x00, 0x00, 0x12, 0x34))
    $respsW = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqW
    $respW = $null
    if ($respsW.Count -eq 1) { $respW = $respsW[0] }
    $reqR = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x01))
    $respsR = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqR
    $respR = $null
    if ($respsR.Count -eq 1) { $respR = $respsR[0] }
    $ok = $false
    if ($null -ne $respW -and $null -ne $respR) {
        $echoOk = ($respW.Length -eq 8) -and ((ConvertTo-HexString $respW) -eq (ConvertTo-HexString $reqW)) -and (Test-RtuFrameCrc -Frame $respW)
        $readOk = ($respR.Length -eq 7) -and ($respR[1] -eq 0x03) -and ($respR[2] -eq 0x02) -and
                  (Test-RtuFrameCrc -Frame $respR) -and ((Read-BE16 -Data $respR -Offset 3) -eq 0x1234)
        $ok = $echoOk -and $readOk
    }
    Add-TestResult -Name 'FC06 写单寄存器后读回' -Ok $ok -Detail ("  写: {0} -> 回显: {1}；读回: {2}" -f (ConvertTo-HexString $reqW), (ConvertTo-HexString $respW), (ConvertTo-HexString $respR)) -Tally $tally

    # 4) FC16 写多寄存器（地址 2、3 = 0xAABB、0xCCDD）后 FC03 读回
    $reqW = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x10, 0x00, 0x02, 0x00, 0x02, 0x04, 0xAA, 0xBB, 0xCC, 0xDD))
    $respsW = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqW
    $respW = $null
    if ($respsW.Count -eq 1) { $respW = $respsW[0] }
    $reqR = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x02, 0x00, 0x02))
    $respsR = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqR
    $respR = $null
    if ($respsR.Count -eq 1) { $respR = $respsR[0] }
    $ok = $false
    if ($null -ne $respW -and $null -ne $respR) {
        $echoOk = ($respW.Length -eq 8) -and ($respW[0] -eq $Id) -and ($respW[1] -eq 0x10) -and
                  ((Read-BE16 -Data $respW -Offset 2) -eq 2) -and ((Read-BE16 -Data $respW -Offset 4) -eq 2) -and
                  (Test-RtuFrameCrc -Frame $respW)
        $readOk = ($respR.Length -eq 9) -and ($respR[1] -eq 0x03) -and ($respR[2] -eq 0x04) -and
                  (Test-RtuFrameCrc -Frame $respR) -and
                  ((Read-BE16 -Data $respR -Offset 3) -eq 0xAABB) -and
                  ((Read-BE16 -Data $respR -Offset 5) -eq 0xCCDD)
        $ok = $echoOk -and $readOk
    }
    Add-TestResult -Name 'FC16 写多寄存器后读回' -Ok $ok -Detail ("  写: {0} -> 回显: {1}；读回: {2}" -f (ConvertTo-HexString $reqW), (ConvertTo-HexString $respW), (ConvertTo-HexString $respR)) -Tally $tally

    # 5) 未定义地址读回 0（FC03 地址 10）
    $req = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x0A, 0x00, 0x01))
    $resps = Send-TestBytes -Buffer $buffer -State $state -Bytes $req
    $resp = $null
    if ($resps.Count -eq 1) { $resp = $resps[0] }
    $ok = ($null -ne $resp) -and ($resp.Length -eq 7) -and ($resp[1] -eq 0x03) -and ($resp[2] -eq 0x02) -and
          (Test-RtuFrameCrc -Frame $resp) -and ((Read-BE16 -Data $resp -Offset 3) -eq 0)
    Add-TestResult -Name '未定义地址读回 0' -Ok $ok -Detail ("  请求: {0} -> 响应: {1}" -f (ConvertTo-HexString $req), (ConvertTo-HexString $resp)) -Tally $tally

    # 6) CRC 错误被忽略：坏帧不应答，紧随其后的正常帧仍可正确响应
    $reqBad = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x01))
    $reqBad[$reqBad.Length - 1] = [byte](([int]$reqBad[$reqBad.Length - 1]) -bxor 0xFF)
    $respsBad = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqBad
    $reqGood = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x01))
    $respsGood = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqGood
    $respGood = $null
    if ($respsGood.Count -eq 1) { $respGood = $respsGood[0] }
    $ok = ($respsBad.Count -eq 0) -and ($null -ne $respGood) -and ($respGood.Length -eq 7) -and
          (Test-RtuFrameCrc -Frame $respGood) -and ((Read-BE16 -Data $respGood -Offset 3) -eq 0x1234)
    Add-TestResult -Name 'CRC 错误被忽略（不应答，后续正常帧可恢复）' -Ok $ok -Detail ("  坏帧: {0} -> 应答数 {1}；正常帧: {2} -> 响应: {3}" -f (ConvertTo-HexString $reqBad), $respsBad.Count, (ConvertTo-HexString $reqGood), (ConvertTo-HexString $respGood)) -Tally $tally

    # 7) 非本站从站地址被忽略（不应答）
    $otherId = $Id + 1
    if ($otherId -gt 247) { $otherId = 1 }
    $req = New-RtuFrame -Body ([byte[]]@([byte]$otherId, 0x03, 0x00, 0x00, 0x00, 0x01))
    $resps = Send-TestBytes -Buffer $buffer -State $state -Bytes $req
    $ok = ($resps.Count -eq 0)
    Add-TestResult -Name '非本站从站地址被忽略（不应答）' -Ok $ok -Detail ("  其它从站 {0} 请求: {1} -> 应答数 {2}" -f $otherId, (ConvertTo-HexString $req), $resps.Count) -Tally $tally

    # 8) 前导噪声 + 分片（每片 3 字节）+ 粘包（两帧连发）重同步
    $reqA = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x03, 0x00, 0x00, 0x00, 0x01))
    $reqB = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x04, 0x00, 0x01, 0x00, 0x01))
    $noise = [byte[]]@(0xAA, 0x55)
    $stream = [byte[]]($noise + $reqA + $reqB)
    $resps = Send-TestBytes -Buffer $buffer -State $state -Bytes $stream -ChunkSize 3
    $ok = $false
    if ($resps.Count -eq 2) {
        $rA = $resps[0]
        $rB = $resps[1]
        $ok = ($rA[1] -eq 0x03) -and (Test-RtuFrameCrc -Frame $rA) -and ((Read-BE16 -Data $rA -Offset 3) -eq 0x1234) -and
              ($rB[1] -eq 0x04) -and (Test-RtuFrameCrc -Frame $rB) -and ((Read-BE16 -Data $rB -Offset 3) -eq $in1)
    }
    Add-TestResult -Name '前导噪声 + 分片 + 粘包重同步' -Ok $ok -Detail ("  输入: {0}（3 字节/片）-> 应答数 {1}" -f (ConvertTo-HexString $stream), $resps.Count) -Tally $tally

    # 9) 可选：FC05 写单线圈（地址 3 = ON）+ FC01 读线圈后读回
    $reqW = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x05, 0x00, 0x03, 0xFF, 0x00))
    $respsW = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqW
    $respW = $null
    if ($respsW.Count -eq 1) { $respW = $respsW[0] }
    $reqR = New-RtuFrame -Body ([byte[]]@([byte]$Id, 0x01, 0x00, 0x03, 0x00, 0x01))
    $respsR = Send-TestBytes -Buffer $buffer -State $state -Bytes $reqR
    $respR = $null
    if ($respsR.Count -eq 1) { $respR = $respsR[0] }
    $ok = $false
    if ($null -ne $respW -and $null -ne $respR) {
        $ok = ($respW.Length -eq 8) -and ((ConvertTo-HexString $respW) -eq (ConvertTo-HexString $reqW)) -and
              ($respR.Length -eq 6) -and ($respR[1] -eq 0x01) -and ($respR[2] -eq 0x01) -and
              (([int]$respR[3]) -band 0x01) -eq 1 -and (Test-RtuFrameCrc -Frame $respR)
    }
    Add-TestResult -Name 'FC05/FC01 写单线圈后读回（可选功能码）' -Ok $ok -Detail ("  写: {0} -> 回显: {1}；读: {2} -> 响应: {3}" -f (ConvertTo-HexString $reqW), (ConvertTo-HexString $respW), (ConvertTo-HexString $reqR), (ConvertTo-HexString $respR)) -Tally $tally

    Write-Host ("自测完成：通过 {0} 项，失败 {1} 项" -f $tally.Passed, $tally.Failed) -ForegroundColor Cyan
    if ($tally.Failed -eq 0) {
        Write-Host 'SELFTEST PASS' -ForegroundColor Green
        return 0
    }
    Write-Host 'SELFTEST FAIL' -ForegroundColor Red
    return 1
}

# ===== 主流程 =====

if ($Help) {
    Show-Usage
    exit 0
}

# 解析寄存器初值（提前校验，-SelfTest 与串口模式共用）
try {
    $holdingTable = ConvertTo-RegisterTable -Text $Holding -Name 'Holding'
    $inputTable = ConvertTo-RegisterTable -Text $InputRegisters -Name 'Input'
} catch {
    Write-Host ("[错误] {0}" -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}

if ($SelfTest) {
    $code = Invoke-SelfTest -Id $SlaveId -HoldingTable $holdingTable -InputTable $inputTable
    exit $code
}

if ([string]::IsNullOrWhiteSpace($Port)) {
    Write-Host '[错误] 必须指定 -Port（例如 -Port COM11）；仅 -SelfTest 时可不填。使用 -Help 查看帮助。' -ForegroundColor Red
    exit 1
}

$state = New-SlaveState -Id $SlaveId -HoldingTable $holdingTable -InputTable $inputTable

$parityCfg = $Parity.ToLowerInvariant()
$stopNum = 1
if ($StopBits -eq 'Two') { $stopNum = 2 }

# ----- 启动信息：监听串口、串口参数、示例网关配置 -----
Write-Host ''
Write-Host '=== Modbus RTU 从站模拟器（Windows PowerShell 5.1，零依赖） ===' -ForegroundColor Cyan
Write-Host ("监听串口      : {0}" -f $Port)
Write-Host ("串口参数      : {0} bps, 数据位 {1}, 校验 {2}, 停止位 {3}" -f $BaudRate, $DataBits, $Parity, $StopBits)
Write-Host ("从站地址      : {0}" -f $SlaveId)
Write-Host ("保持寄存器    : {0}  (FC03 读 / FC06、FC16 写；地址从 0 起，未定义返回 0)" -f (Format-TablePairs -Table $holdingTable))
Write-Host ("输入寄存器    : {0}  (FC04 读；地址从 0 起，未定义返回 0)" -f (Format-TablePairs -Table $inputTable))
Write-Host  '线圈/离散输入 : 默认全 0（FC01/FC02 读，FC05/FC15 写线圈）'
Write-Host  '支持功能码    : FC01/FC02/FC03/FC04/FC05/FC06/FC15/FC16（其它返回异常码 0x01）'
Write-Host  '示例网关配置（config.json 片段，可按实际串口/从站地址调整）：'
$example = @"
{
  "buses": [
    {
      "port_name": "$Port",
      "baud_rate": $BaudRate,
      "parity": "$parityCfg",
      "data_bits": $DataBits,
      "stop_bits": $stopNum,
      "timeout_ms": 2000,
      "protocol": "modbus",
      "modbus_mode": "rtu",
      "retry_count": 1,
      "retry_delay_ms": 100
    }
  ],
  "points": [
    {
      "id": "sim.hold0", "name": "保持寄存器0", "device_id": null, "bus": "$Port",
      "protocol": "modbus", "address": "40001", "slave_id": $SlaveId,
      "address_num": 0, "function_code": 3, "data_type": "u16", "register_count": 1, "interval": 1
    },
    {
      "id": "sim.hold1", "name": "保持寄存器1", "device_id": null, "bus": "$Port",
      "protocol": "modbus", "address": "40002", "slave_id": $SlaveId,
      "address_num": 1, "function_code": 3, "data_type": "u16", "register_count": 1, "interval": 1
    },
    {
      "id": "sim.input0", "name": "输入寄存器0", "device_id": null, "bus": "$Port",
      "protocol": "modbus", "address": "30001", "slave_id": $SlaveId,
      "address_num": 0, "function_code": 4, "data_type": "u16", "register_count": 1, "interval": 1
    }
  ]
}
"@
Write-Host $example
Write-Host ''

# ----- 打开串口 -----
$serial = New-Object System.IO.Ports.SerialPort
try {
    $serial.PortName = $Port
    $serial.BaudRate = $BaudRate
    $serial.Parity = [System.IO.Ports.Parity]$Parity
    $serial.DataBits = $DataBits
    $serial.StopBits = [System.IO.Ports.StopBits]$StopBits
} catch {
    Write-Host ("[错误] 串口参数无效：{0}" -f $_.Exception.Message) -ForegroundColor Red
    $serial.Dispose()
    exit 1
}
$serial.Handshake = [System.IO.Ports.Handshake]::None
$serial.ReadTimeout = 50
$serial.WriteTimeout = 1000

try {
    $serial.Open()
} catch {
    $msg = $_.Exception.Message
    if ($null -ne $_.Exception.InnerException) { $msg = $_.Exception.InnerException.Message }
    Write-Host ("[错误] 无法打开串口 {0}：{1}" -f $Port, $msg) -ForegroundColor Red
    $serial.Dispose()
    exit 1
}

# ----- 串口主循环（Ctrl+C 时进入 finally 关闭串口）-----
$rxBuffer = New-Object 'System.Collections.Generic.List[byte]'
$rxChunk = New-Object 'byte[]' 256
$lastRxTick = [Environment]::TickCount
$faultRemaining = $FaultCount

try {
    Write-Host '串口已打开，正在监听 Modbus RTU 请求（按 Ctrl+C 退出）...' -ForegroundColor Green
    while ($true) {
        $n = 0
        try {
            $n = $serial.Read($rxChunk, 0, $rxChunk.Length)
        } catch {
            if (($_.Exception -is [System.TimeoutException]) -or ($_.Exception.InnerException -is [System.TimeoutException])) {
                $n = 0
            } else {
                throw
            }
        }
        if ($n -gt 0) {
            for ($i = 0; $i -lt $n; $i++) { $rxBuffer.Add($rxChunk[$i]) }
            $lastRxTick = [Environment]::TickCount
        }
        $frames = Get-RequestFrames -Buffer $rxBuffer -LastRxTick $lastRxTick -IdleTimeoutMs 100
        foreach ($frame in $frames) {
            $resp = Invoke-SlaveRequest -Frame $frame -State $state
            if ($null -ne $resp) {
                $sendResp = $resp
                $tsFault = Get-Date -Format 'HH:mm:ss.fff'
                if ($Fault -eq 'silent' -or ($Fault -eq 'silent-first' -and $faultRemaining -gt 0)) {
                    if ($Fault -eq 'silent-first') { $faultRemaining-- }
                    Write-Host ("[{0}] [DROP] FC{1:D2} 请求已丢弃（Fault={2}，剩余={3}）" -f $tsFault, [int]$frame[1], $Fault, $faultRemaining)
                    $sendResp = $null
                } elseif ($Fault -eq 'badcrc' -or ($Fault -eq 'badcrc-first' -and $faultRemaining -gt 0)) {
                    if ($Fault -eq 'badcrc-first') { $faultRemaining-- }
                    $corrupt = New-Object byte[] $resp.Length
                    [Array]::Copy($resp, $corrupt, $resp.Length)
                    $corrupt[$corrupt.Length - 1] = [byte](($corrupt[$corrupt.Length - 1]) -bxor 0xFF)
                    $sendResp = $corrupt
                    Write-Host ("[{0}] [BADCRC] FC{1:D2} 应答末字节已破坏（Fault={2}，剩余={3}）" -f $tsFault, [int]$frame[1], $Fault, $faultRemaining)
                }
                if ($null -ne $sendResp) {
                    $serial.Write($sendResp, 0, $sendResp.Length)
                    if (-not $Quiet) { Write-RequestLog -Frame $frame -Response $sendResp }
                }
            }
        }
    }
} finally {
    try {
        if ($serial.IsOpen) { $serial.Close() }
    } catch {
        # 关闭阶段的异常不再抛出，避免掩盖退出原因
    }
    $serial.Dispose()
    Write-Host ''
    Write-Host '串口已关闭，模拟器退出。'
}
