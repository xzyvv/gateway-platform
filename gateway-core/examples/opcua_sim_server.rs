//! 独立 OPC UA 服务端模拟器（Rust example），用于联调/验证网关南向 OPC UA 采集。
//!
//! 用法：
//!   cargo run -p gateway-core --example opcua_sim_server -- [--host 127.0.0.1] [--port 4840]
//!
//! 服务端匿名、SecurityPolicy::None、MessageSecurityMode::None，
//! 暴露 ns=<动态>;s=Value / ReadOnly / WriteOnly / Temperature 四个 Double 节点。
//! 需启用 `opcua-server` feature（默认 all-protocols 已包含）。

#[cfg(feature = "opcua-server")]
mod simulator {
    use std::sync::Arc;
    use std::time::Duration;

    use anyhow::{anyhow, Context, Result};
    use opcua::crypto::SecurityPolicy;
    use opcua::nodes::{AccessLevel, Variable};
    use opcua::server::address_space::NodeType;
    use opcua::server::diagnostics::NamespaceMetadata;
    use opcua::server::node_manager::memory::{simple_node_manager, SimpleNodeManager};
    use opcua::server::{ServerBuilder, ANONYMOUS_USER_TOKEN_ID};
    use opcua::types::{
        DataEncoding, DataValue, MessageSecurityMode, NodeId, NumericRange, TimestampsToReturn,
        Variant,
    };
    use tokio::net::TcpListener;

    pub const DEFAULT_HOST: &str = "127.0.0.1";
    pub const DEFAULT_PORT: u16 = 4840;

    const NAMESPACE_URI: &str = "urn:gateway-sim";
    const APPLICATION_NAME: &str = "Gateway OPC UA Simulator";

    const VALUE_INITIAL: f64 = 42.5;
    const READONLY_INITIAL: f64 = 12.5;
    const WRITEONLY_INITIAL: f64 = 0.0;
    const TEMPERATURE_INITIAL: f64 = 22.5;
    /// 后台模拟任务每秒给 Value 的递增量
    const SIM_STEP: f64 = 0.5;

    pub struct Args {
        pub host: String,
        pub port: u16,
    }

    pub enum ParsedArgs {
        Help,
        Run(Args),
    }

    pub fn usage() -> &'static str {
        "Gateway OPC UA 服务端模拟器（匿名 + SecurityPolicy::None）\n\
         \n\
         用法:\n\
         \x20 cargo run -p gateway-core --example opcua_sim_server -- [选项]\n\
         \n\
         选项:\n\
         \x20 --host <HOST>   监听地址（默认 127.0.0.1）\n\
         \x20 --port <PORT>   监听端口（默认 4840）\n\
         \x20 -h, --help      显示本帮助\n\
         \n\
         节点（命名空间索引 ns 以启动日志为准，通常为 2）:\n\
         \x20 ns=2;s=Value        Double 可读写，初始 42.5，每秒自动递增\n\
         \x20 ns=2;s=ReadOnly     Double 只读，初始 12.5，写入会被拒绝\n\
         \x20 ns=2;s=WriteOnly    Double 只写，初始 0.0\n\
         \x20 ns=2;s=Temperature  Double 只读，初始 22.5\n"
    }

    /// 解析命令行参数：支持 `--host`、`--port`、`-h/--help`（含 `--key=value` 形式）。
    pub fn parse_args<I>(mut iter: I) -> std::result::Result<ParsedArgs, String>
    where
        I: Iterator<Item = String>,
    {
        let mut host = DEFAULT_HOST.to_string();
        let mut port = DEFAULT_PORT;

        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "-h" | "--help" => return Ok(ParsedArgs::Help),
                "--host" => {
                    host = iter.next().ok_or_else(|| "--host 缺少参数".to_string())?;
                }
                "--port" => {
                    let raw = iter.next().ok_or_else(|| "--port 缺少参数".to_string())?;
                    port = parse_port(&raw)?;
                }
                other => {
                    if let Some(v) = other.strip_prefix("--host=") {
                        host = v.to_string();
                    } else if let Some(v) = other.strip_prefix("--port=") {
                        port = parse_port(v)?;
                    } else {
                        return Err(format!("未知参数: {other}"));
                    }
                }
            }
        }

        if host.trim().is_empty() {
            return Err("--host 不能为空".to_string());
        }
        Ok(ParsedArgs::Run(Args { host, port }))
    }

    fn parse_port(raw: &str) -> std::result::Result<u16, String> {
        let port: u16 = raw
            .parse()
            .map_err(|_| format!("无效端口 `{raw}`，应为 1-65535 的整数"))?;
        if port == 0 {
            return Err("无效端口 `0`，应为 1-65535 的整数".to_string());
        }
        Ok(port)
    }

    pub async fn run(args: Args) -> Result<()> {
        let url_host = url_host(&args.host);
        let endpoint = format!("opc.tcp://{url_host}:{}/", args.port);

        let (server, handle) = ServerBuilder::new()
            .application_name(APPLICATION_NAME)
            .application_uri("urn:gateway:opcua-sim")
            .product_uri("urn:gateway:opcua-sim")
            .host(args.host.clone())
            .port(args.port)
            .discovery_urls(vec![endpoint.clone()])
            .add_endpoint(
                "none",
                (
                    "/",
                    SecurityPolicy::None,
                    MessageSecurityMode::None,
                    &[ANONYMOUS_USER_TOKEN_ID] as &[&str],
                ),
            )
            .create_sample_keypair(true)
            .trust_client_certs(true)
            .with_node_manager(simple_node_manager(
                NamespaceMetadata {
                    namespace_uri: NAMESPACE_URI.to_string(),
                    ..Default::default()
                },
                "GatewaySimNodeManager",
            ))
            .build()
            .map_err(|e| anyhow!("构建 OPC UA 服务端失败: {e}"))?;

        let ns = handle
            .get_namespace_index(NAMESPACE_URI)
            .ok_or_else(|| anyhow!("未找到命名空间 {NAMESPACE_URI}"))?;

        let value_id = NodeId::new(ns, "Value");
        let readonly_id = NodeId::new(ns, "ReadOnly");
        let writeonly_id = NodeId::new(ns, "WriteOnly");
        let temperature_id = NodeId::new(ns, "Temperature");

        let nm = handle
            .node_managers()
            .get_of_type::<SimpleNodeManager>()
            .ok_or_else(|| anyhow!("未找到 SimpleNodeManager"))?;

        {
            let mut aspace = nm.address_space().write();
            if !aspace.node_exists(&value_id) {
                // Value：可读可写
                let mut var = Variable::new(&value_id, "Value", "Value", VALUE_INITIAL);
                var.set_access_level(AccessLevel::CURRENT_READ | AccessLevel::CURRENT_WRITE);
                var.set_user_access_level(AccessLevel::CURRENT_READ | AccessLevel::CURRENT_WRITE);
                aspace.insert::<_, NodeId>(var, None);
            }
            if !aspace.node_exists(&readonly_id) {
                // ReadOnly：默认 AccessLevel 仅 CURRENT_READ，写入被服务端拒绝
                let var = Variable::new(&readonly_id, "ReadOnly", "ReadOnly", READONLY_INITIAL);
                aspace.insert::<_, NodeId>(var, None);
            }
            if !aspace.node_exists(&writeonly_id) {
                // WriteOnly：仅 CURRENT_WRITE，不可读
                let mut var =
                    Variable::new(&writeonly_id, "WriteOnly", "WriteOnly", WRITEONLY_INITIAL);
                var.set_access_level(AccessLevel::CURRENT_WRITE);
                var.set_user_access_level(AccessLevel::CURRENT_WRITE);
                aspace.insert::<_, NodeId>(var, None);
            }
            if !aspace.node_exists(&temperature_id) {
                let var = Variable::new(
                    &temperature_id,
                    "Temperature",
                    "Temperature",
                    TEMPERATURE_INITIAL,
                );
                aspace.insert::<_, NodeId>(var, None);
            }
        }

        for (id, value) in [
            (&value_id, VALUE_INITIAL),
            (&readonly_id, READONLY_INITIAL),
            (&writeonly_id, WRITEONLY_INITIAL),
            (&temperature_id, TEMPERATURE_INITIAL),
        ] {
            let _ = nm.set_value(handle.subscriptions(), id, None, DataValue::new_now(value));
        }

        // 先绑定监听端口，端口被占用等错误可立刻反馈
        let listener = TcpListener::bind((args.host.as_str(), args.port))
            .await
            .with_context(|| format!("监听 {}:{} 失败（端口可能被占用）", args.host, args.port))?;

        let server_task = tokio::spawn(async move { server.run_with(listener).await });

        print_banner(&endpoint, ns, &args);

        // 后台任务：每秒更新 Value 为递增/波动的模拟值；若客户端改写过 Value，
        // 则以客户端写入值为新基准继续递增（写入不会被立刻覆盖）。
        let update_handle = handle.clone();
        let update_nm = Arc::clone(&nm);
        let updater = tokio::spawn(async move {
            let mut last_sim = VALUE_INITIAL;
            let mut tick: u64 = 0;
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await; // 跳过启动瞬间的第一拍
            loop {
                interval.tick().await;
                let current = read_double(&update_nm, &value_id).unwrap_or(last_sim);
                let base = if (current - last_sim).abs() > 1e-9 {
                    current
                } else {
                    last_sim
                };
                let next = base + SIM_STEP;
                if let Err(e) = update_nm.set_value(
                    update_handle.subscriptions(),
                    &value_id,
                    None,
                    DataValue::new_now(next),
                ) {
                    eprintln!("[sim] 更新 Value 失败: {e:?}");
                    continue;
                }
                last_sim = next;
                tick += 1;
                println!("[sim] tick={tick} Value={next:.2}");
            }
        });

        tokio::signal::ctrl_c().await.context("监听 Ctrl+C 失败")?;
        println!("\n收到 Ctrl+C，正在停止 Gateway OPC UA Simulator ...");
        updater.abort();
        handle.cancel();
        match tokio::time::timeout(Duration::from_secs(3), server_task).await {
            Ok(Ok(Ok(()))) => println!("服务端已优雅退出"),
            Ok(Ok(Err(e))) => eprintln!("服务端返回错误: {e}"),
            Ok(Err(e)) => eprintln!("服务端任务异常: {e}"),
            Err(_) => eprintln!("等待服务端退出超时"),
        }
        Ok(())
    }

    fn print_banner(endpoint: &str, ns: u16, args: &Args) {
        let tcp_host = connect_host(&args.host);
        println!("{APPLICATION_NAME} 已启动");
        println!("  Endpoint  : {endpoint}");
        println!("  Namespace : {NAMESPACE_URI}（ns={ns}）");
        println!("  节点地址  :");
        println!("    ns={ns};s=Value        Double 可读写，初始 {VALUE_INITIAL:.1}，每秒自动更新");
        println!(
            "    ns={ns};s=ReadOnly     Double 只读，初始 {READONLY_INITIAL:.1}，写入会被拒绝"
        );
        println!("    ns={ns};s=WriteOnly    Double 只写，初始 {WRITEONLY_INITIAL:.1}");
        println!("    ns={ns};s=Temperature  Double 只读，初始 {TEMPERATURE_INITIAL:.1}");
        println!(
            "  网关配置  : 总线 tcp_addr 填 \"{tcp_host}:{port}\"，点位 address 填 \"ns={ns};s=Value\"",
            port = args.port
        );
        println!("按 Ctrl+C 停止服务");
    }

    /// 直接读取地址空间中 Value 节点的当前值，用于感知客户端写入
    fn read_double(nm: &SimpleNodeManager, node_id: &NodeId) -> Option<f64> {
        let aspace = nm.address_space().read();
        let NodeType::Variable(var) = aspace.find(node_id)? else {
            return None;
        };
        let dv = var.value(
            TimestampsToReturn::Neither,
            &NumericRange::None,
            &DataEncoding::Binary,
            0.0,
        );
        match dv.value {
            Some(Variant::Double(v)) => Some(v),
            _ => None,
        }
    }

    /// IPv6 字面量在 URL 中需要方括号
    fn url_host(host: &str) -> String {
        if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        }
    }

    /// 监听 0.0.0.0 / :: 时，日志里的连接地址给出回环地址
    fn connect_host(host: &str) -> &str {
        match host {
            "0.0.0.0" => "127.0.0.1",
            "::" => "::1",
            other => other,
        }
    }
}

#[cfg(feature = "opcua-server")]
#[tokio::main]
async fn main() {
    use simulator::{parse_args, run, usage, ParsedArgs};

    let parsed = match parse_args(std::env::args().skip(1)) {
        Ok(parsed) => parsed,
        Err(e) => {
            eprintln!("参数错误: {e}\n\n{}", usage());
            std::process::exit(2);
        }
    };

    match parsed {
        ParsedArgs::Help => println!("{}", usage()),
        ParsedArgs::Run(args) => {
            if let Err(e) = run(args).await {
                eprintln!("Gateway OPC UA Simulator 异常退出: {e:#}");
                std::process::exit(1);
            }
        }
    }
}

#[cfg(not(feature = "opcua-server"))]
fn main() {
    eprintln!(
        "opcua_sim_server 需要启用 gateway-core 的 `opcua-server` feature（默认 all-protocols 已包含）"
    );
    std::process::exit(1);
}
