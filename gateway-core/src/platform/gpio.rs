//! RS485 DE/RE 方向控制引脚输出
//!
//! GPIO 点位采集/控制能力（DI/DO/GpioCollector）已整体下线；本模块仅保留
//! 串口 RS485 必需的 DE/RE 方向控制输出（由 `BusConfig.de_pin` 驱动）。
//!
//! Linux 平台使用 gpiod crate；非 Linux 平台如实返回「平台不支持」错误，
//! 不伪造成功，避免上层把不可用能力误判为正常。
//!
//! # gpiod API 说明（0.2.x 批量值 API）
//!
//! `Chip::new()` → `request_lines(Options::output([pin]))` → `Lines<Output>`，
//! 写入用 `set_values([on])`；写完即释放（句柄 drop）。
//! `Cargo.lock` 固定 `gpiod 0.2.3`。

#[cfg(target_os = "linux")]
use std::sync::Mutex;

#[cfg(target_os = "linux")]
use once_cell::sync::OnceCell;

use crate::engine::error::{GatewayError, GatewayResult};

/// 全局复用的 GPIO chip
#[cfg(target_os = "linux")]
static GPIO_CHIP: OnceCell<Mutex<gpiod::Chip>> = OnceCell::new();

#[cfg(target_os = "linux")]
fn get_gpio_chip() -> GatewayResult<&'static Mutex<gpiod::Chip>> {
    GPIO_CHIP.get_or_try_init(|| {
        let chip = gpiod::Chip::new("/dev/gpiochip0")
            .map_err(|e| GatewayError::Io(format!("open gpiochip0 failed: {}", e)))?;
        Ok(Mutex::new(chip))
    })
}

/// 设置任意 GPIO 引脚输出电平（用于 RS485 DE/RE 方向控制）
///
/// 复用全局 gpiochip0，避免频繁 open/close。
/// DE 控制：写请求前拉高（发送），写完拉低（接收）。
///
/// 非 Linux 平台返回明确错误（不再 no-op 静默成功）。
///
/// Bug r13-GPIO1 (fix): 旧实现 `let _ = line.request(...)` 静默吞掉 request 错误，
/// 后续 `set_value` 用未 request 的 Line → 静默失败。
/// 改为 `?` 传播错误：request 失败时立即返回 Err，
/// 避免高频 DE/RE 切换 + 进程并发场景下"线被其他进程持有"导致的 EBUSY 被掩盖。
pub fn set_gpio_output(pin: u32, on: bool) -> GatewayResult<()> {
    #[cfg(target_os = "linux")]
    {
        let chip_mutex = get_gpio_chip()?;
        let chip = chip_mutex
            .lock()
            .map_err(|e| GatewayError::Io(format!("gpio chip lock poisoned: {}", e)))?;
        // gpiod 0.2 批量 API：一次 request 一条输出线，写完即释放（句柄 drop）
        let out = chip
            .request_lines(gpiod::Options::output([pin]).consumer("gateway-de"))
            .map_err(|e| {
                GatewayError::Io(format!(
                    "gpio {} request OUTPUT failed: {} (line may be busy or permission denied)",
                    pin, e
                ))
            })?;
        out.set_values([on])
            .map_err(|e| GatewayError::Io(format!("set gpio {} value failed: {}", pin, e)))?;
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pin, on);
        // 非 Linux 没有 gpiod，不能假装成功：返回明确错误，
        // 让上层（RS485 DE/RE 控制）如实报错而不是静默通过。
        return Err(GatewayError::Io(
            "当前平台不支持 GPIO 输出（需 Linux + gpiod）".to_string(),
        ));
    }
    #[allow(unreachable_code)]
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 非 Linux 平台必须如实报错，不得伪造成功。
    #[cfg(not(target_os = "linux"))]
    #[test]
    fn set_gpio_output_reports_unsupported_platform() {
        assert!(set_gpio_output(17, true).is_err());
        assert!(set_gpio_output(17, false).is_err());
    }

    /// Linux 专属：DE/RE 输出必须真的走 Linux（gpiod）分支。
    ///
    /// CI runner 没有 `/dev/gpiochip0`，`get_gpio_chip()` 会失败——但失败原因
    /// 必须是「打不开 gpiochip」，而不是「平台不支持 GPIO」。后者意味着
    /// `cfg(target_os)` 判定错了，RS485 方向控制会全线失效且不报错。
    #[cfg(target_os = "linux")]
    #[test]
    fn set_gpio_output_takes_linux_gpiod_path() {
        match set_gpio_output(17, true) {
            Ok(()) => {}
            Err(e) => {
                let msg = e.to_string();
                assert!(
                    !msg.contains("当前平台不支持 GPIO 输出"),
                    "Linux 上不得返回「平台不支持 GPIO」，实际: {msg}"
                );
            }
        }
    }
}
