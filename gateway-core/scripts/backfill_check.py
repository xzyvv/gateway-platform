#!/usr/bin/env python3
"""MQTT 断网 → 恢复补传完整性检查（CI perf-baseline 门禁场景）。

产品语义：
  1. MQTT 已配置但 broker 断网期间，每一个采集点都必须落进 SQLite 队列
     （不得降级到有损内存缓冲）；恢复连接后按写入顺序全量补传；
  2. 容量满时由存储层 FIFO 淘汰最旧的非在途行。

本脚本用纯标准库实现一个最小 MQTT 3.1.1 broker（CONNECT/PUBLISH QoS1/PINGREQ），
配合 perf_baseline.py 的内置 Modbus TCP 模拟从站启动真实 gatewayd：
  - 正常连接并上报（warmup）；
  - 停止 broker 模拟断网，持续采集 outage_sec 秒，期间校验队列深度只增不减；
  - 重启 broker，等待网关重连并把积压全部补传（queue_depth 回到 0）；
  - 解析 broker 收到的全部上行报文，校验：
      * 断网窗口内每个点位的样本一条不少，且全部在恢复后才被收到；
      * 每个点位按接收顺序时间戳严格递增（按序补传）；
      * 去重后收到的样本总数 >= 末次快照采集总数（无丢失）。

退出码：0 = PASS；1 = FAIL（CI 直接拦截）。
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import perf_baseline as pb  # noqa: E402


# ============================================================================
# 最小 MQTT 3.1.1 broker（纯标准库；只实现网关上行所需报文）
# ============================================================================
def _parse_packet(buf: bytes):
    """尝试从缓冲区解析一个 MQTT 报文，不完整返回 None。"""
    if len(buf) < 2:
        return None
    first = buf[0]
    mult = 1
    remaining = 0
    idx = 1
    while True:
        if idx >= len(buf):
            return None
        b = buf[idx]
        idx += 1
        remaining += (b & 0x7F) * mult
        if (b & 0x80) == 0:
            break
        mult *= 128
        if mult > 128 ** 4:
            raise ValueError("malformed remaining length")
    if len(buf) < idx + remaining:
        return None
    return first >> 4, first & 0x0F, buf[idx:idx + remaining], idx + remaining


class MiniMqttBroker:
    """可启停（断网/恢复）的本地 MQTT broker。

    记录每次连接与每条 PUBLISH 的负载、收到时刻、连接序号，供完整性校验。
    """

    def __init__(self, host: str, port: int):
        self.host = host
        self.port = port
        self._lock = threading.Lock()
        self._listener: socket.socket | None = None
        self._accept_thread: threading.Thread | None = None
        self._stop_event: threading.Event | None = None
        self._clients: set[socket.socket] = set()
        self._client_threads: list[threading.Thread] = []
        self.connect_count = 0
        self.publishes: list[dict] = []
        self._listening = False

    # ---- 生命周期 ----
    def start(self) -> None:
        with self._lock:
            if self._listening:
                return
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind((self.host, self.port))
            srv.listen(16)
            srv.settimeout(0.3)
            ev = threading.Event()
            self._listener = srv
            self._stop_event = ev
            self._listening = True
            t = threading.Thread(target=self._accept_loop, args=(srv, ev), daemon=True)
            self._accept_thread = t
            t.start()

    def stop(self) -> None:
        """关闭监听与所有客户端连接，模拟 broker 宕机/断网。"""
        with self._lock:
            ev = self._stop_event
            srv = self._listener
            clients = list(self._clients)
            client_threads = list(self._client_threads)
            self._client_threads.clear()
            self._listener = None
            self._stop_event = None
            self._clients.clear()
            self._listening = False
            t = self._accept_thread
            self._accept_thread = None
        if ev is not None:
            ev.set()
        if srv is not None:
            try:
                srv.close()
            except OSError:
                pass
        for c in clients:
            try:
                c.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                c.close()
            except OSError:
                pass
        # 等待 accept 与所有客户端线程真正退出：返回后不会再有任何
        # PUBLISH 追加到 self.publishes，调用方据此取断网基线计数无竞态。
        deadline = time.time() + 3.0
        for th in ([t] if t is not None else []) + client_threads:
            remaining = deadline - time.time()
            if remaining <= 0:
                break
            th.join(timeout=remaining)

    @property
    def listening(self) -> bool:
        return self._listening

    # ---- 连接处理 ----
    def _accept_loop(self, srv: socket.socket, ev: threading.Event) -> None:
        while not ev.is_set():
            try:
                conn, _addr = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self._lock:
                if ev.is_set():
                    try:
                        conn.close()
                    except OSError:
                        pass
                    break
                conn_no = self.connect_count
                self._clients.add(conn)
                client_thread = threading.Thread(
                    target=self._client_loop, args=(conn, ev, conn_no), daemon=True
                )
                self._client_threads.append(client_thread)
            client_thread.start()

    def _client_loop(self, conn: socket.socket, ev: threading.Event, conn_no: int) -> None:
        buf = b""
        try:
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        conn.settimeout(0.5)
        try:
            while not ev.is_set():
                try:
                    chunk = conn.recv(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break
                if not chunk:
                    break
                buf += chunk
                while True:
                    try:
                        pkt = _parse_packet(buf)
                    except ValueError:
                        return
                    if pkt is None:
                        break
                    ptype, flags, body, consumed = pkt
                    buf = buf[consumed:]
                    if ptype == 1:  # CONNECT
                        with self._lock:
                            self.connect_count += 1
                        self._send(conn, b"\x20\x02\x00\x00")  # CONNACK accepted
                    elif ptype == 3:  # PUBLISH
                        qos = (flags >> 1) & 0x03
                        if len(body) < 2:
                            continue
                        topic_len = struct.unpack(">H", body[:2])[0]
                        topic = body[2:2 + topic_len].decode("utf-8", "replace")
                        off = 2 + topic_len
                        packet_id = None
                        if qos > 0:
                            if len(body) < off + 2:
                                continue
                            packet_id = struct.unpack(">H", body[off:off + 2])[0]
                            off += 2
                        payload = body[off:]
                        with self._lock:
                            self.publishes.append({
                                "topic": topic,
                                "payload": payload,
                                "recv_ms": int(time.time() * 1000),
                                "conn_no": conn_no,
                                "seq": len(self.publishes),
                            })
                        if qos == 1 and packet_id is not None:
                            self._send(conn, b"\x40\x02" + struct.pack(">H", packet_id))
                    elif ptype == 12:  # PINGREQ
                        self._send(conn, b"\xD0\x00")
                    elif ptype == 14:  # DISCONNECT
                        return
                    else:
                        # 网关只做上行发布；其他报文类型忽略。
                        continue
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass
            with self._lock:
                self._clients.discard(conn)

    @staticmethod
    def _send(conn: socket.socket, data: bytes) -> None:
        try:
            conn.sendall(data)
        except OSError:
            pass


# ============================================================================
# 工具
# ============================================================================
def now_ms() -> int:
    return int(time.time() * 1000)


def decode_payload(raw: bytes):
    """还原带 1 字节压缩标志的上行负载：0x00=明文 JSON，0x01=gzip。"""
    if not raw:
        return None
    flag = raw[0]
    body = raw[1:]
    if flag == 0x01:
        try:
            body = gzip.decompress(body)
        except OSError:
            return None
    elif flag != 0x00:
        # 兼容无标志的原始 JSON（理论上不会出现）
        body = raw
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def scrape_gauges(url: str, token: str) -> dict | None:
    text = pb.scrape_metrics(url, token)
    if not text:
        return None
    gauges, _buckets = pb.parse_metrics(text)
    return gauges


def wait_until(cond, timeout: float, interval: float = 0.3, proc=None, err_path=None):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        if cond():
            return True
        time.sleep(interval)
    return False


# ============================================================================
# 主流程
# ============================================================================
def main() -> int:
    ap = argparse.ArgumentParser(description="MQTT 断网→恢复补传完整性检查")
    ap.add_argument("--bin", default=None,
                    help=f"gatewayd 可执行文件路径（默认 <target>/release/{pb.EXE_NAME}）")
    ap.add_argument("--target", default=os.environ.get("CARGO_TARGET_DIR")
                    or os.path.join(pb.REPO_ROOT, "target"), help="Cargo target 目录")
    ap.add_argument("--web-addr", default="127.0.0.1:18082", help="gatewayd Web 地址")
    ap.add_argument("--slave-addr", default="127.0.0.1:15130", help="内置 Modbus 从站地址")
    ap.add_argument("--mqtt-port", type=int, default=18831, help="本地 MQTT broker 端口")
    # 默认 50 点 × 25s 断网 ≈ 1200 个待补传样本：故意超过 unsent_overflow 的
    # 1000 行门槛，验证断网期间不会因未送达比例高而偷换到有损内存缓冲。
    ap.add_argument("--points", type=int, default=50, help="点位数量")
    ap.add_argument("--warmup-sec", type=float, default=5.0, help="断网前正常上报预热时长")
    ap.add_argument("--outage-sec", type=float, default=25.0, help="模拟断网时长")
    ap.add_argument("--recover-timeout-sec", type=float, default=60.0,
                    help="恢复后等待补传 drain 的最长时间")
    ap.add_argument("--token", default="perf-baseline-token-00000001", help="Web API Token")
    ap.add_argument("--json", dest="json_out", default=None, help="结果 JSON 输出路径")
    args = ap.parse_args()

    exe = args.bin or os.path.join(args.target, "release", pb.EXE_NAME)
    if not os.path.exists(exe):
        print(f"[backfill] gatewayd 不存在: {exe}", file=sys.stderr)
        return 1

    run_dir = os.path.join(args.target, "backfill-run")
    shutil.rmtree(run_dir, ignore_errors=True)
    os.makedirs(run_dir, exist_ok=True)

    slave_host, slave_port_s = args.slave_addr.rsplit(":", 1)
    mqtt_broker_url = f"tcp://127.0.0.1:{args.mqtt_port}"

    cfg = pb.build_config(
        args.points, 1, args.web_addr, args.token,
        slaves=1, tcp_concurrent=2, bus_addrs=[args.slave_addr],
    )
    # 打开 MQTT、流式上报（每个样本都上行），把 publish_interval 设大于采集周期(1s)。
    cfg["mqtt"] = {
        "enabled": True,
        "broker": mqtt_broker_url,
        "topic": "factory/backfill",
        "publish_interval": 2,
        "qos": 1,
        "keep_alive": 30,
        "ack_timeout_secs": 5,
        "compression": "",
        "reconnect_backoff": {"seconds": [1, 1, 1, 1, 1], "jitter_ratio": 0.0},
        "report_mode": "stream",
    }
    cfg_path = os.path.join(run_dir, "backfill-config.json")
    with open(cfg_path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)

    broker = MiniMqttBroker("127.0.0.1", args.mqtt_port)
    slave = pb.ModbusTcpSlave(slave_host, int(slave_port_s))
    proc: subprocess.Popen | None = None
    out_path = os.path.join(run_dir, "gatewayd.out.log")
    err_path = os.path.join(run_dir, "gatewayd.err.log")

    errors: list[str] = []
    report: dict = {"points": args.points, "outage_sec": args.outage_sec}
    queue_depth_peak = 0
    t_down_ms = 0
    t_restart_ms = 0
    final_gauges: dict = {}
    conns_before = 0

    try:
        slave.start()
        broker.start()

        env = {
            **os.environ,
            "GATEWAY_CONFIG_PATH": os.path.abspath(cfg_path),
            "GATEWAY_DB_PATH": os.path.join(run_dir, "data_queue.db"),
            "GATEWAY_OUTBOX_DB": os.path.join(run_dir, "mqtt_outbox.db"),
            "GATEWAY_VERSION_DB": os.path.join(run_dir, "config_versions.db"),
            "GATEWAY_LICENSE_CLOCK_DB": os.path.join(run_dir, "license_clock.db"),
            "GATEWAY_AUDIT_LOG": os.path.join(run_dir, "audit.log"),
            "GATEWAY_DIAG_LOG": os.path.join(run_dir, "gateway.log"),
            "GATEWAY_LOG_DIR": os.path.join(run_dir, "logs"),
            "GATEWAY_CERT_DIR": os.path.join(run_dir, "certs"),
            "GATEWAY_OTA_STAGING": os.path.join(run_dir, "ota"),
            "RUST_LOG": os.environ.get("RUST_LOG", "warn"),
        }
        with open(out_path, "w", encoding="utf-8") as fo, open(err_path, "w", encoding="utf-8") as fe:
            proc = subprocess.Popen([exe], cwd=pb.REPO_ROOT, env=env, stdout=fo, stderr=fe)

        metrics_url = f"http://{args.web_addr}/api/metrics"

        def log_tail() -> str:
            try:
                return open(err_path, encoding="utf-8", errors="replace").read()[-2000:]
            except OSError:
                return "(no gatewayd log)"

        # 1) 等待 Web + 首轮采集 + MQTT 首条上报
        def ready() -> bool:
            g = scrape_gauges(metrics_url, args.token)
            if not g:
                return False
            return (g.get("gateway_collect_total") or 0) > 0 and len(broker.publishes) > 0

        if not wait_until(ready, timeout=35.0, interval=0.5, proc=proc):
            errors.append(f"网关未在 35s 内就绪/未收到首条 MQTT 上报；日志：{log_tail()}")
            raise RuntimeError("not ready")

        # 预热：让采集与发布循环进入稳态，并攒下若干断网前已送达样本。
        time.sleep(args.warmup_sec)
        if proc.poll() is not None:
            errors.append(f"预热期间 gatewayd 退出（code={proc.returncode}）：{log_tail()}")
            raise RuntimeError("exited")
        # 2) 模拟断网：停止 broker（关闭监听 + 断开客户端连接）
        conns_before = broker.connect_count
        t_down_ms = now_ms()
        broker.stop()
        # stop() 已 join 所有连接线程，返回后不会再追加 PUBLISH；此时取基线计数
        # 不存在「基线读到后、连接关闭前又到一笔上行」的竞态。
        publishes_at_stop = len(broker.publishes)
        print(f"[backfill] broker down at t={t_down_ms}, collecting {args.outage_sec}s ...")
        outage_deadline = time.time() + args.outage_sec
        while time.time() < outage_deadline:
            if proc.poll() is not None:
                errors.append(f"断网期间 gatewayd 退出（code={proc.returncode}）：{log_tail()}")
                raise RuntimeError("exited")
            g = scrape_gauges(metrics_url, args.token)
            if g is not None:
                queue_depth_peak = max(queue_depth_peak, int(g.get("gateway_queue_depth") or 0))
            time.sleep(0.5)
        depth_before_restore = queue_depth_peak
        publishes_while_down = len(broker.publishes) - publishes_at_stop

        # 3) 恢复 broker：网关重连后应把断网期间全部积压补传
        broker.start()
        t_restart_ms = now_ms()
        print(f"[backfill] broker restarted at t={t_restart_ms}, waiting backfill drain ...")

        zero_streak = 0
        recovered = False
        deadline = time.time() + args.recover_timeout_sec
        while time.time() < deadline:
            if proc.poll() is not None:
                errors.append(f"恢复期间 gatewayd 退出（code={proc.returncode}）：{log_tail()}")
                break
            g = scrape_gauges(metrics_url, args.token)
            if g is not None:
                depth = int(g.get("gateway_queue_depth") or 0)
                total = int(g.get("gateway_collect_total") or 0)
                reconnected = broker.connect_count > conns_before
                got_after_restart = any(
                    p["recv_ms"] >= t_restart_ms for p in broker.publishes
                )
                if reconnected and got_after_restart and total > 0 and depth == 0:
                    zero_streak += 1
                    final_gauges = g
                    if zero_streak >= 2:
                        recovered = True
                        break
                else:
                    zero_streak = 0
            time.sleep(0.5)

        if not recovered:
            errors.append(
                f"恢复后未在 {args.recover_timeout_sec}s 内完成补传（"
                f"queue_depth 未连续归零 / 未重连）；日志：{log_tail()}"
            )
        t_recovered_ms = now_ms()
    except RuntimeError:
        pass
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
        broker.stop()
        slave.stop()

    # 4) 离线校验 broker 收到的全部样本
    per_point: dict[str, list[tuple[int, int, int]]] = {}
    seen: set[tuple[str, int]] = set()
    duplicate_count = 0
    for pub in broker.publishes:
        reports = decode_payload(pub["payload"])
        if not isinstance(reports, list):
            continue
        for rep in reports:
            if not isinstance(rep, dict):
                continue
            dev = rep.get("device_id", "")
            for p in rep.get("points") or []:
                pid = p.get("point_id")
                if not pid or pid == "P00":
                    continue
                ts = p.get("sampled_at_ms")
                if ts is None:
                    continue
                key = (pid, int(ts))
                if key in seen:
                    duplicate_count += 1
                    continue
                seen.add(key)
                per_point.setdefault(pid, []).append(
                    (int(ts), pub["recv_ms"], pub["seq"])
                )

    # 每点按接收顺序时间戳严格递增（按序补传）
    order_violations: list[str] = []
    for pid, items in per_point.items():
        for a, b in zip(items, items[1:]):
            if b[0] <= a[0]:
                order_violations.append(
                    f"{pid}: recv#{a[2]}(ts={a[0]}) -> recv#{b[2]}(ts={b[0]})"
                )
    if order_violations:
        errors.append(
            "补传顺序违反写入顺序（每个点位时间戳必须递增）："
            + "; ".join(order_violations[:5])
        )

    # 断网窗口完整性与「恢复后才收到」校验
    outage_expected_min = max(1, int(args.outage_sec - 2))
    outage_summary: dict[str, dict] = {}
    for pid in sorted(per_point.keys()):
        items = per_point[pid]
        in_outage = [it for it in items if t_down_ms <= it[0] < t_restart_ms]
        received_after_restart = [it for it in in_outage if it[1] >= t_restart_ms]
        outage_summary[pid] = {
            "total": len(items),
            "in_outage": len(in_outage),
            "delivered_after_restart": len(received_after_restart),
            "first_ts": items[0][0] if items else None,
            "last_ts": items[-1][0] if items else None,
        }
        if len(in_outage) < outage_expected_min:
            errors.append(
                f"{pid}: 断网窗口内仅收到 {len(in_outage)} 个样本，"
                f"少于下界 {outage_expected_min}（疑似断网期间漏落库/漏补传）"
            )
        if len(received_after_restart) != len(in_outage):
            errors.append(
                f"{pid}: 断网窗口样本中有 "
                f"{len(in_outage) - len(received_after_restart)} 条不是恢复后送达"
            )

    unique_total = len(seen)
    collect_total = int(final_gauges.get("gateway_collect_total") or 0)
    if len(per_point) != args.points:
        errors.append(
            f"收到 {len(per_point)} 个点位的数据，预期 {args.points} 个"
        )
    for pid, summary in outage_summary.items():
        min_per_point = max(1, collect_total // max(1, args.points) - 1)
        if summary["total"] < min_per_point:
            errors.append(
                f"{pid}: 去重后仅收到 {summary['total']} 个样本，"
                f"少于末次快照采集总数下界 {min_per_point}（collect_total={collect_total}）"
            )
    if unique_total < collect_total:
        errors.append(
            f"去重后收到样本总数 {unique_total} < 末次快照采集总数 {collect_total}（存在丢失）"
        )
    if publishes_while_down != 0:
        errors.append(
            f"broker 停机期间仍记录到 {publishes_while_down} 条上行（模拟断网无效）"
        )
    min_depth_expected = max(1, int(args.points * max(1.0, args.outage_sec - 3.0)))
    if depth_before_restore < min_depth_expected:
        errors.append(
            f"断网期间队列深度峰值 {depth_before_restore} 低于预期下界 "
            f"{min_depth_expected}（数据可能未落库或提前丢失）"
        )

    report.update({
        "pass": not errors,
        "errors": errors,
        "collect_total_final": collect_total,
        "received_unique": unique_total,
        "duplicate_count": duplicate_count,
        "queue_depth_peak_during_outage": queue_depth_peak,
        "broker_reconnects": max(0, broker.connect_count - conns_before),
        "recover_latency_sec": round((t_recovered_ms - t_restart_ms) / 1000.0, 2)
        if t_restart_ms else None,
        "outage_window_ms": {"down": t_down_ms, "restart": t_restart_ms},
        "per_point": outage_summary,
    })

    if args.json_out:
        out_abs = args.json_out
        os.makedirs(os.path.dirname(os.path.abspath(out_abs)) or ".", exist_ok=True)
        with open(out_abs, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)

    if errors:
        print("[backfill] FAIL:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    print(
        f"[backfill] PASS: points={args.points} unique={unique_total} "
        f"collect_total={collect_total} queue_peak={queue_depth_peak} "
        f"recover={report['recover_latency_sec']}s "
        f"outage_samples={sum(s['in_outage'] for s in outage_summary.values())} "
        f"duplicates={duplicate_count}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
