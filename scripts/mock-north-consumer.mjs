#!/usr/bin/env node
/**
 * 模拟北向消费者（独立调试脚本，无第三方依赖）
 *
 * 作用：
 *   1. 在本机启动一个极简 MQTT Broker（默认 tcp://127.0.0.1:1883），接收网关 MQTT 上送；
 *   2. 启动一个 Webhook HTTP 接收端（默认 http://127.0.0.1:18091/hook），接收网关 Webhook 上送；
 *   3. 终端实时打印收到的报文，并按 NDJSON 追加保存到日志目录，便于对照排查。
 *
 * 用法：
 *   node scripts/mock-north-consumer.mjs
 *   node scripts/mock-north-consumer.mjs --mqtt-port 1883 --webhook-port 18091 --out logs/mock-north-consumer
 *   node scripts/mock-north-consumer.mjs --host 0.0.0.0
 *
 * 网关侧配置：
 *   MQTT 目标：host=127.0.0.1, port=1883（与脚本 --mqtt-port 一致）
 *   Webhook 目标：URL=http://127.0.0.1:18091/hook（与脚本 --webhook-port 一致）
 *
 * 说明：内置 Broker 只实现网关发布/订阅所需的最小 MQTT 协议（CONNECT/CONNACK、
 * PUBLISH/PUBACK/PUBREC/PUBCOMP、SUBSCRIBE/SUBACK、PINGREQ/PINGRESP、DISCONNECT，
 * 兼容 3.1.1 与 5.0），用于本地调试，不作为生产 Broker 使用。
 * 反向控制验证：POST /mqtt/publish 可向网关订阅的主题下发指令，网关响应仍按普通
 * 上行报文记录在 /messages 与 NDJSON 日志中。
 */
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_PACKET_BYTES = 4 * 1024 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024;
const RECENT_LIMIT = 100;

function parseArgs(argv) {
  const opts = {
    host: process.env.MOCK_HOST || '127.0.0.1',
    mqttPort: Number(process.env.MOCK_MQTT_PORT || 1883),
    webhookPort: Number(process.env.MOCK_WEBHOOK_PORT || 18091),
    outDir: process.env.MOCK_OUT_DIR || path.resolve(process.cwd(), 'logs', 'mock-north-consumer'),
    noPuback: false,
    help: false,
  };
  const needValue = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      console.error(`参数 ${name} 缺少取值`);
      process.exit(2);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--host') { opts.host = needValue(i, a); i++; }
    else if (a === '--mqtt-port') { opts.mqttPort = Number(needValue(i, a)); i++; }
    else if (a === '--webhook-port') { opts.webhookPort = Number(needValue(i, a)); i++; }
    else if (a === '--out') { opts.outDir = path.resolve(needValue(i, a)); i++; }
    else if (a === '--no-puback') opts.noPuback = true;
    else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`);
      process.exit(2);
    }
  }
  for (const [name, value] of [['--mqtt-port', opts.mqttPort], ['--webhook-port', opts.webhookPort]]) {
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      console.error(`${name} 必须是 0~65535 的整数，当前: ${value}`);
      process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`模拟北向消费者（MQTT Broker + Webhook 接收端）

用法：
  node scripts/mock-north-consumer.mjs [选项]

选项：
  --host <addr>          监听地址，默认 127.0.0.1；局域网设备接入可传 0.0.0.0
  --mqtt-port <port>     内置 MQTT Broker 端口，默认 1883；传 0 由系统分配
  --webhook-port <port>  Webhook 接收端口，默认 18091；传 0 由系统分配
  --out <dir>            NDJSON 日志目录，默认 ./logs/mock-north-consumer
  --no-puback            收到 QoS1/2 PUBLISH 后不回 PUBACK/PUBREC（模拟确认丢失，验证网关 outbox 重放）
  -h, --help             显示帮助

收到报文后可访问：
  GET http://<host>:<webhook-port>/health    查看统计与当前端口
  GET http://<host>:<webhook-port>/messages  查看最近 ${RECENT_LIMIT} 条收到的报文`);
  process.exit(0);
}

fs.mkdirSync(opts.outDir, { recursive: true });
const mqttLogPath = path.join(opts.outDir, 'mqtt.ndjson');
const webhookLogPath = path.join(opts.outDir, 'webhook.ndjson');
const mqttLog = fs.createWriteStream(mqttLogPath, { flags: 'a', encoding: 'utf8' });
const webhookLog = fs.createWriteStream(webhookLogPath, { flags: 'a', encoding: 'utf8' });

const stats = {
  startedAt: new Date().toISOString(),
  mqttMessages: 0,
  mqttDownlinks: 0,
  mqttConnections: 0,
  mqttConnectionsActive: 0,
  mqttSubscriptions: [],
  webhookMessages: 0,
  lastMqttAt: null,
  lastWebhookAt: null,
  mqttPort: null,
  webhookPort: null,
  recent: [],
};

function nowIso() {
  return new Date().toISOString();
}

/**
 * 解码网关 MQTT 上送载荷：首字节为压缩标志（0x00 明文 JSON / 0x01 gzip）。
 * 非该信封格式（如普通 JSON 字符串）原样按 UTF-8 返回。
 */
function decodeGatewayMqttPayload(buf) {
  if (buf.length > 1 && buf[0] === 0x00) {
    const text = buf.subarray(1).toString('utf8');
    if (/^\s*[[{]/.test(text)) return { text, compressed: false };
  }
  if (buf.length > 1 && buf[0] === 0x01) {
    try {
      return { text: zlib.gunzipSync(buf.subarray(1)).toString('utf8'), compressed: true };
    } catch { /* 非法 gzip 则回退原文 */ }
  }
  return { text: buf.toString('utf8'), compressed: false };
}

function remember(entry) {
  stats.recent.push(entry);
  if (stats.recent.length > RECENT_LIMIT) stats.recent.shift();
}

function writeNdjson(stream, entry) {
  try {
    stream.write(JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error('[写日志失败]', e && e.message ? e.message : e);
  }
}

function safeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'token'].includes(k.toLowerCase())) {
      out[k] = '***';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function printPayload(prefix, text) {
  const max = 2000;
  if (text.length <= max) {
    console.log(prefix + text);
  } else {
    console.log(prefix + text.slice(0, max) + ` …（共 ${text.length} 字符，完整内容见 NDJSON 日志）`);
  }
}

/* ============================ 极简 MQTT Broker ============================ */

function readVarint(buf, offset) {
  let multiplier = 1;
  let value = 0;
  let idx = offset;
  let byte = 0;
  do {
    if (idx >= buf.length) return null;
    byte = buf[idx++];
    value += (byte & 0x7f) * multiplier;
    if (multiplier > 128 * 128 * 128) return null;
    multiplier *= 128;
  } while ((byte & 0x80) !== 0);
  return { value, next: idx };
}

function readString(buf, offset) {
  if (offset + 2 > buf.length) return null;
  const len = buf.readUInt16BE(offset);
  const start = offset + 2;
  if (start + len > buf.length) return null;
  return { value: buf.toString('utf8', start, start + len), next: start + len };
}

function skipProperties(buf, offset, version) {
  if (version !== 5) return offset;
  const v = readVarint(buf, offset);
  if (!v) return null;
  const next = v.next + v.value;
  return next <= buf.length ? next : null;
}

function encodeRemainingLength(len) {
  const out = [];
  let x = len;
  do {
    let byte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) byte |= 0x80;
    out.push(byte);
  } while (x > 0);
  return Buffer.from(out);
}

function mqttPacket(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | (flags & 0x0f)]), encodeRemainingLength(body.length), body]);
}

function sendAck(conn, type, packetId, version) {
  const body = version === 5
    ? Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff, 0x00, 0x00])
    : Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]);
  const flags = type === 6 ? 0x02 : 0x00; // PUBREL 固定头低 4 位必须是 0010
  conn.socket.write(mqttPacket(type, flags, body));
}

function handleConnect(conn, body) {
  let off = 0;
  const proto = readString(body, off);
  if (!proto) throw new Error('CONNECT 缺少协议名');
  off = proto.next;
  if (off + 4 > body.length) throw new Error('CONNECT 可变头不完整');
  const level = body[off++];
  const flags = body[off++];
  off += 2; // keepalive
  const version = level === 5 ? 5 : 4;
  conn.version = version;
  const afterProps = skipProperties(body, off, version);
  if (afterProps === null) throw new Error('CONNECT 属性长度非法');
  off = afterProps;
  const clientId = readString(body, off);
  conn.clientId = clientId ? clientId.value : '';
  conn.connectedAt = nowIso();
  stats.mqttConnections++;
  stats.mqttConnectionsActive++;
  console.log(`[MQTT 连接] ${conn.remote} clientId=${conn.clientId || '—'} protocol=${proto.value} v${level} clean=${(flags & 0x02) !== 0}`);

  if (level !== 3 && level !== 4 && level !== 5) {
    // 不支持的协议版本：CONNACK 返回 0x01
    conn.socket.write(Buffer.from([0x20, 0x02, 0x00, 0x01]));
    conn.socket.end();
    return;
  }
  const ackBody = version === 5
    ? Buffer.from([0x00, 0x00, 0x00]) // session present=0, reason=0, properties len=0
    : Buffer.from([0x00, 0x00]);
  conn.socket.write(mqttPacket(2, 0, ackBody));
}

function handlePublish(conn, flags, body) {
  const dup = (flags & 0x08) !== 0;
  const qos = (flags >> 1) & 0x03;
  const retain = (flags & 0x01) !== 0;
  let off = 0;
  const topic = readString(body, off);
  if (!topic) throw new Error('PUBLISH 缺少 topic');
  off = topic.next;
  let packetId = 0;
  if (qos > 0) {
    if (off + 2 > body.length) throw new Error('PUBLISH 缺少 packetId');
    packetId = body.readUInt16BE(off);
    off += 2;
  }
  const afterProps = skipProperties(body, off, conn.version);
  if (afterProps === null) throw new Error('PUBLISH 属性长度非法');
  off = afterProps;
  const payloadBuf = body.subarray(off);
  // 网关 MQTT 载荷首字节为压缩标志（0x00 明文 JSON / 0x01 gzip），解码后再记录与断言
  const decoded = decodeGatewayMqttPayload(payloadBuf);
  const payloadText = decoded.text;
  const ts = nowIso();
  let json;
  try {
    json = JSON.parse(payloadText);
  } catch { /* 非 JSON 报文保留原文 */ }

  const entry = {
    ts,
    protocol: 'mqtt',
    clientId: conn.clientId || '',
    topic: topic.value,
    qos,
    retain,
    dup,
    bytes: payloadBuf.length,
    ...(decoded.compressed ? { compressed: true } : {}),
    payload: payloadText,
    ...(json !== undefined ? { json } : {}),
  };
  stats.mqttMessages++;
  stats.lastMqttAt = ts;
  remember(entry);
  writeNdjson(mqttLog, entry);
  console.log(`[MQTT 上送] ${ts} topic=${topic.value} qos=${qos} retain=${retain} bytes=${payloadBuf.length}`);
  printPayload('  ', payloadText);

  if (!opts.noPuback) {
    if (qos === 1) sendAck(conn, 4, packetId, conn.version); // PUBACK
    else if (qos === 2) sendAck(conn, 5, packetId, conn.version); // PUBREC，PUBREL 到达后回 PUBCOMP
  } else {
    console.log(`[MQTT 不回 PUBACK] ${ts} topic=${topic.value} packetId=${packetId}（--no-puback 模拟确认丢失）`);
  }
  // 按 Broker 语义转发给所有匹配订阅（含发布者自身订阅，支持反向控制环回调试）
  const delivered = publishFromBroker(topic.value, payloadBuf, qos, retain);
  if (delivered > 0) {
    console.log(`[MQTT 转发] ${ts} topic=${topic.value} qos=${qos} delivered=${delivered}`);
  }
}

function handleSubscribe(conn, body) {
  if (body.length < 2) return;
  const packetId = body.readUInt16BE(0);
  let off = 2;
  const afterProps = skipProperties(body, off, conn.version);
  if (afterProps === null) return;
  off = afterProps;
  const codes = [];
  while (off < body.length) {
    const topic = readString(body, off);
    if (!topic) break;
    off = topic.next;
    if (off >= body.length) break;
    const requestedQos = body[off++] & 0x03;
    const granted = Math.min(requestedQos, 1);
    codes.push(granted);
    if (!conn.subs.some((s) => s.topic === topic.value)) {
      conn.subs.push({ topic: topic.value, qos: granted });
    }
    console.log(`[MQTT 订阅] ${conn.remote} clientId=${conn.clientId || '—'} topic=${topic.value} qos=${granted}`);
  }
  refreshSubscriptions();
  const bodyOut = conn.version === 5
    ? Buffer.concat([Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff, 0x00]), Buffer.from(codes)])
    : Buffer.concat([Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]), Buffer.from(codes)]);
  conn.socket.write(mqttPacket(9, 0, bodyOut)); // SUBACK
}

function handleUnsubscribe(conn, body) {
  if (body.length < 2) return;
  const packetId = body.readUInt16BE(0);
  let off = 2;
  const afterProps = skipProperties(body, off, conn.version);
  if (afterProps !== null) off = afterProps;
  while (off < body.length) {
    const topic = readString(body, off);
    if (!topic) break;
    off = topic.next;
    conn.subs = conn.subs.filter((s) => s.topic !== topic.value);
  }
  refreshSubscriptions();
  const bodyOut = conn.version === 5
    ? Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff, 0x00])
    : Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]);
  conn.socket.write(mqttPacket(11, 0, bodyOut)); // UNSUBACK
}

const mqttConns = new Set();
let brokerPacketId = 0;

function refreshSubscriptions() {
  const out = [];
  for (const conn of mqttConns) {
    for (const s of conn.subs) {
      out.push({ clientId: conn.clientId || '', topic: s.topic, qos: s.qos });
    }
  }
  stats.mqttSubscriptions = out;
}

function topicMatches(filter, topic) {
  const f = String(filter || '').split('/');
  const t = String(topic || '').split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

function publishFromBroker(topic, payloadBuf, qos, retain) {
  const topicBuf = Buffer.from(topic, 'utf8');
  let delivered = 0;
  for (const conn of mqttConns) {
    const matched = conn.subs
      .filter((s) => topicMatches(s.topic, topic))
      .reduce((max, s) => Math.max(max, s.qos), -1);
    if (matched < 0) continue;
    const effectiveQos = Math.min(qos, matched);
    const parts = [Buffer.from([(topicBuf.length >> 8) & 0xff, topicBuf.length & 0xff]), topicBuf];
    if (effectiveQos > 0) {
      brokerPacketId = (brokerPacketId % 65535) + 1;
      parts.push(Buffer.from([(brokerPacketId >> 8) & 0xff, brokerPacketId & 0xff]));
    }
    if (conn.version === 5) parts.push(Buffer.from([0x00])); // properties length = 0
    parts.push(payloadBuf);
    const body = Buffer.concat(parts);
    const flags = ((effectiveQos & 0x03) << 1) | (retain ? 0x01 : 0x00);
    try {
      conn.socket.write(mqttPacket(3, flags, body));
      delivered++;
    } catch (e) {
      console.error(`[MQTT 下行发送失败] ${conn.remote} ${e && e.message ? e.message : e}`);
    }
  }
  return delivered;
}

function handleMqttPacket(conn, type, flags, body) {
  switch (type) {
    case 1: handleConnect(conn, body); break; // CONNECT
    case 3: handlePublish(conn, flags, body); break; // PUBLISH
    case 5: // PUBREC -> PUBREL（下行 QoS2 握手）
      if (body.length >= 2) sendAck(conn, 6, body.readUInt16BE(0), conn.version);
      break;
    case 6: // PUBREL (QoS 2)
      if (body.length >= 2) sendAck(conn, 7, body.readUInt16BE(0), conn.version); // PUBCOMP
      break;
    case 8: handleSubscribe(conn, body); break; // SUBSCRIBE
    case 10: handleUnsubscribe(conn, body); break; // UNSUBSCRIBE
    case 12: conn.socket.write(Buffer.from([0xD0, 0x00])); break; // PINGREQ -> PINGRESP
    case 14: conn.socket.end(); break; // DISCONNECT
    default: break; // PUBACK/PUBREC/PUBCOMP 等确认包无需处理
  }
}

function consumeMqttBuffer(conn, chunk) {
  conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
  while (true) {
    const buf = conn.buf;
    if (buf.length < 2) return;
    const header = buf[0];
    const rl = readVarint(buf, 1);
    if (!rl) return;
    const total = rl.next + rl.value;
    if (rl.value > MAX_PACKET_BYTES) {
      throw new Error(`报文过大: ${rl.value} bytes`);
    }
    if (buf.length < total) return;
    const body = buf.subarray(rl.next, total);
    conn.buf = buf.subarray(total);
    handleMqttPacket(conn, header >> 4, header & 0x0f, body);
  }
}

const mqttServer = net.createServer((socket) => {
  const conn = {
    socket,
    remote: `${socket.remoteAddress || '—'}:${socket.remotePort || '—'}`,
    buf: Buffer.alloc(0),
    version: 4,
    clientId: '',
    connectedAt: null,
    subs: [],
  };
  mqttConns.add(conn);
  socket.setNoDelay(true);
  socket.on('data', (chunk) => {
    try {
      consumeMqttBuffer(conn, chunk);
    } catch (e) {
      console.error(`[MQTT 报文错误] ${conn.remote} ${e && e.message ? e.message : e}`);
      socket.destroy();
    }
  });
  socket.on('error', (e) => {
    console.error(`[MQTT 连接错误] ${conn.remote} ${e && e.message ? e.message : e}`);
  });
  socket.on('close', () => {
    mqttConns.delete(conn);
    conn.subs = [];
    refreshSubscriptions();
    if (conn.connectedAt) {
      stats.mqttConnectionsActive = Math.max(0, stats.mqttConnectionsActive - 1);
      console.log(`[MQTT 断开] ${conn.remote} clientId=${conn.clientId || '—'}`);
    }
  });
});

/* ============================ Webhook 接收端 ============================ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2) + '\n';
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

const webhookServer = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid url' });
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    sendJson(res, 200, {
      ok: true,
      startedAt: stats.startedAt,
      host: opts.host,
      mqttPort: stats.mqttPort,
      webhookPort: stats.webhookPort,
      mqttMessages: stats.mqttMessages,
      mqttDownlinks: stats.mqttDownlinks,
      mqttSubscriptions: stats.mqttSubscriptions,
      mqttConnections: stats.mqttConnections,
      mqttConnectionsActive: stats.mqttConnectionsActive,
      webhookMessages: stats.webhookMessages,
      lastMqttAt: stats.lastMqttAt,
      lastWebhookAt: stats.lastWebhookAt,
      outDir: opts.outDir,
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/messages') {
    const limitRaw = Number(url.searchParams.get('limit') || 20);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(RECENT_LIMIT, Math.floor(limitRaw))) : 20;
    sendJson(res, 200, { ok: true, total: stats.recent.length, messages: stats.recent.slice(-limit) });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'only GET /health, GET /messages, POST /mqtt/publish and webhook POST are supported' });
    return;
  }

  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > MAX_WEBHOOK_BODY_BYTES) {
      aborted = true;
      sendJson(res, 413, { ok: false, error: 'payload too large' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (aborted) return;
    const payloadBuf = Buffer.concat(chunks);
    const payloadText = payloadBuf.toString('utf8');
    const ts = nowIso();
    let json;
    try {
      json = JSON.parse(payloadText);
    } catch { /* 非 JSON 报文保留原文 */ }
    if (url.pathname === '/mqtt/publish') {
      const topic = json && typeof json.topic === 'string' ? json.topic.trim() : '';
      if (!topic) {
        sendJson(res, 400, { ok: false, error: 'body 需为 JSON：{ "topic": "...", "payload": "<字符串或对象>", "qos": 0|1 }' });
        return;
      }
      const qosRaw = json && json.qos !== undefined ? Number(json.qos) : 1;
      const qos = Number.isFinite(qosRaw) ? Math.max(0, Math.min(2, Math.floor(qosRaw))) : 1;
      const payloadOut = json.payload === undefined ? '' : (typeof json.payload === 'string' ? json.payload : JSON.stringify(json.payload));
      const delivered = publishFromBroker(topic, Buffer.from(payloadOut, 'utf8'), qos, json.retain === true);
      const downEntry = {
        ts,
        protocol: 'mqtt-downlink',
        topic,
        qos,
        bytes: Buffer.byteLength(payloadOut),
        payload: payloadOut,
        delivered,
        ...(json.payload && typeof json.payload === 'object' ? { json: json.payload } : {}),
      };
      stats.mqttDownlinks++;
      remember(downEntry);
      writeNdjson(mqttLog, downEntry);
      console.log(`[MQTT 下行指令] ${ts} topic=${topic} qos=${qos} delivered=${delivered}`);
      printPayload('  ', payloadOut);
      sendJson(res, 200, { ok: true, delivered, ts });
      return;
    }
    const entry = {
      ts,
      protocol: 'webhook',
      method: req.method,
      path: url.pathname,
      query: url.search || '',
      headers: safeHeaders(req.headers),
      bytes: payloadBuf.length,
      payload: payloadText,
      ...(json !== undefined ? { json } : {}),
    };
    stats.webhookMessages++;
    stats.lastWebhookAt = ts;
    remember(entry);
    writeNdjson(webhookLog, entry);
    console.log(`[Webhook 上送] ${ts} ${req.method} ${url.pathname}${url.search || ''} bytes=${payloadBuf.length}`);
    printPayload('  ', payloadText);
    sendJson(res, 200, { ok: true, received: true, ts });
  });
  req.on('error', (e) => {
    console.error(`[Webhook 请求错误] ${e && e.message ? e.message : e}`);
  });
});

/* ============================ 启动与退出 ============================ */

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n正在关闭模拟北向消费者…');
  try { mqttServer.close(); } catch { /* ignore */ }
  try { webhookServer.close(); } catch { /* ignore */ }
  mqttLog.end();
  webhookLog.end();
  setTimeout(() => process.exit(exitCode), 100);
}

function onListenError(name) {
  return (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error(`[启动失败] ${name} 端口已被占用，请换端口或先停止占用进程`);
    } else {
      console.error(`[启动失败] ${name}: ${e && e.message ? e.message : e}`);
    }
    shutdown(1);
  };
}

mqttServer.on('error', onListenError('MQTT Broker'));
webhookServer.on('error', onListenError('Webhook 接收端'));

mqttServer.listen(opts.mqttPort, opts.host, () => {
  const addr = mqttServer.address();
  stats.mqttPort = typeof addr === 'object' && addr ? addr.port : opts.mqttPort;
  webhookServer.listen(opts.webhookPort, opts.host, () => {
    const waddr = webhookServer.address();
    stats.webhookPort = typeof waddr === 'object' && waddr ? waddr.port : opts.webhookPort;
    console.log('模拟北向消费者已启动');
    console.log(`  MQTT Broker : tcp://${opts.host}:${stats.mqttPort}`);
    console.log(`  Webhook     : http://${opts.host}:${stats.webhookPort}/hook`);
    console.log(`  日志目录    : ${opts.outDir}`);
    console.log(`  MQTT 日志   : ${mqttLogPath}`);
    console.log(`  Webhook 日志: ${webhookLogPath}`);
    console.log(`  状态查询    : http://${opts.host}:${stats.webhookPort}/health`);
    console.log('按 Ctrl+C 退出');
  });
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
