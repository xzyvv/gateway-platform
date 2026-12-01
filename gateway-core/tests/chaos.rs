//! 故障注入测试入口（T1.3）
//!
//! 所有场景在 `scenarios.rs` 中定义。
//! 入口文件让 `cargo test --test chaos` 能正确发现并执行。

// 共享 harness 编在 gateway_core lib 内（test-harness feature），chaos/load/soak 共用一份。
pub use gateway_core::test_support as harness;
#[path = "chaos/scenarios.rs"]
mod scenarios;
