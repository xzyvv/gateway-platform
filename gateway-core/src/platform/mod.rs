//! 平台抽象层：硬件相关

pub mod gpio;
pub mod hardware_watchdog;
pub mod ntp;
pub mod watchdog_flush;

#[cfg(target_os = "linux")]
pub use hardware_watchdog::Watchdog;
pub use ntp::NtpManager;
