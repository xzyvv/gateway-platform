//! 平台抽象层：硬件相关

pub mod cellular;
pub mod gpio;
pub mod hardware_watchdog;
pub mod ntp;
pub mod watchdog_flush;

pub use cellular::CellularManager;
#[cfg(target_os = "linux")]
pub use hardware_watchdog::Watchdog;
pub use ntp::NtpManager;
