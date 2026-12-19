//! `remote_diag` 的单元测试（O-6 从原单文件拆出）。
//!
//! 与被测代码同属 `remote_diag` 模块，`use super::*` 的可见性语义不变。
use super::log_archive::{
    archive_path, is_date_suffix, list_log_archives_blocking, newest_log_file,
};
use super::tail::{tail_consumable, tail_resume_offset};
use super::TAIL_MAX_LOOKBACK;
use tempfile::TempDir;

// ===== r37-DIAG1：日志 tail 游标推进 =====

/// 契约：只消费到最后一个换行为止，半行留给下一轮（不得拆行广播）
#[test]
fn tail_consumable_stops_at_last_newline() {
    assert_eq!(
        tail_consumable(b"a\nb\nc"),
        4,
        "只消费到 'b\\n'，'c' 留给下一轮"
    );
    assert_eq!(tail_consumable(b"a\nb\n"), 4);
    // 无换行（单行超长）时整块消费，保证游标前进不死循环
    assert_eq!(tail_consumable(b"no-newline-here"), 15);
    assert_eq!(tail_consumable(b""), 0);
}

/// 契约：首次/轮转后（last_pos=0）大文件只回看末尾 1 MiB，小文件从头读
#[test]
fn tail_resume_offset_caps_initial_lookback() {
    // 已有游标：原样返回（增量 tail 不受回看上限制约）
    assert_eq!(tail_resume_offset(4096, 10 * TAIL_MAX_LOOKBACK), 4096);
    // 首次读取大文件：只回看末尾 1 MiB
    assert_eq!(
        tail_resume_offset(0, 10 * TAIL_MAX_LOOKBACK),
        10 * TAIL_MAX_LOOKBACK - TAIL_MAX_LOOKBACK
    );
    // 首次读取小文件：从头读
    assert_eq!(tail_resume_offset(0, 1024), 0);
    assert_eq!(tail_resume_offset(0, TAIL_MAX_LOOKBACK), 0);
}

// ===== 日志归档：日期后缀校验与目录扫描 =====

#[test]
fn date_suffix_accepts_only_strict_yyyy_mm_dd() {
    assert!(is_date_suffix("2026-10-30"));
    // 非法日期写法、路径穿越、长度不符一律拒绝
    assert!(!is_date_suffix("2026-10-3"));
    assert!(!is_date_suffix("../etc"));
    assert!(!is_date_suffix("2026/10/30"));
    assert!(!is_date_suffix("2026-10-30.log"));
    assert!(!is_date_suffix(""));
}

#[test]
fn archive_path_rejects_traversal() {
    // 合法日期拼出同目录归档文件
    let p = archive_path("/var/log/gateway/gateway.log", "2026-10-30")
        .expect("valid date must produce path");
    assert_eq!(
        p.to_string_lossy().replace('\\', "/"),
        "/var/log/gateway/gateway.log.2026-10-30"
    );
    // 路径穿越写法直接拒绝，不允许拼出目录外的路径
    assert!(archive_path("/var/log/gateway/gateway.log", "../../etc/passwd").is_none());
}

#[test]
fn list_log_archives_reads_real_directory() {
    let (_dir, dir) = make_temp_dir();
    let base = dir.join("gateway.log");
    std::fs::write(dir.join("gateway.log.2020-01-01"), b"old\n").unwrap();
    std::fs::write(dir.join("gateway.log.2020-01-02"), b"newer\n").unwrap();
    std::fs::write(&base, b"current\n").unwrap();
    // 干扰项：不符合 `<base>.<date>` 命名的文件必须被忽略
    std::fs::write(dir.join("other.log"), b"x").unwrap();
    std::fs::write(dir.join("gateway.log.2020-01-02.bak"), b"x").unwrap();

    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let list = list_log_archives_blocking(&base.to_string_lossy());
    let dates: Vec<&str> = list.iter().map(|a| a.date.as_str()).collect();
    // 当期文件按修改时间推断为今天（必然晚于历史归档），并按日期倒序排在最前
    assert_eq!(dates, vec![today.as_str(), "2020-01-02", "2020-01-01"]);
    assert!(list[0].current, "当日文件应标记为当期");
    assert!(!list[1].current);
    assert_eq!(list[1].size_bytes, 6);

    // 当期文件缺失时，尾日志回退到最新的滚动文件
    std::fs::remove_file(&base).unwrap();
    let newest = newest_log_file(&base.to_string_lossy()).expect("dated file must be found");
    assert!(newest.to_string_lossy().ends_with("2020-01-02"));
}

/// 创建独立临时目录（测试并行时互不干扰）
fn make_temp_dir() -> (TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("create temp dir");
    let path = dir.path().to_path_buf();
    (dir, path)
}
