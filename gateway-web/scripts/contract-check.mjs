import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  'contracts/domain-model.v1.schema.json',
  'contracts/openapi.v1.json',
  'contracts/ws-protocol.v1.schema.json'
];
const errors = [];
const docs = new Map();

function load(rel) {
  if (docs.has(rel)) return docs.get(rel);
  const full = path.resolve(ROOT, rel);
  if (!fs.existsSync(full)) { errors.push(`missing file: ${rel}`); docs.set(rel, null); return null; }
  try {
    const doc = JSON.parse(fs.readFileSync(full, 'utf8'));
    docs.set(rel, doc);
    return doc;
  } catch (e) {
    errors.push(`invalid JSON ${rel}: ${e.message}`);
    docs.set(rel, null);
    return null;
  }
}

function resolvePointer(doc, fragment) {
  if (!fragment || fragment === '/') return doc;
  const parts = fragment.replace(/^\//, '').split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = doc;
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

function checkRefs(file, doc, node) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    const hash = ref.indexOf('#');
    const targetFile = hash >= 0 ? ref.slice(0, hash) : ref;
    const fragment = hash >= 0 ? ref.slice(hash + 1) : '';
    const targetRel = targetFile ? path.posix.normalize(path.posix.join(path.posix.dirname(file), targetFile)) : file;
    const targetDoc = targetFile ? load(targetRel) : doc;
    if (targetDoc && resolvePointer(targetDoc, fragment) === undefined) {
      errors.push(`${file}: unresolved $ref ${ref} (file=${targetRel}, fragment=${fragment})`);
    }
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(v => checkRefs(file, doc, v));
    else checkRefs(file, doc, value);
  }
}

for (const rel of FILES) {
  const doc = load(rel);
  if (!doc) continue;
  if (rel.endsWith('openapi.v1.json')) {
    if (String(doc.openapi || '').indexOf('3.1') !== 0) errors.push(`${rel}: OpenAPI version is not 3.1.x`);
    if (!doc.info || doc.info.version !== '1.0.0') errors.push(`${rel}: info.version must be 1.0.0`);
    if (!doc.paths || typeof doc.paths !== 'object') errors.push(`${rel}: paths missing`);
    else Object.keys(doc.paths).forEach(p => { if (p[0] !== '/') errors.push(`${rel}: path ${p} must start with /`); });
  }
  if (rel.endsWith('ws-protocol.v1.schema.json')) {
    const envelope = doc.$defs && doc.$defs.Envelope;
    if (!envelope || !envelope.properties || !envelope.properties.v || envelope.properties.v.const !== 1) {
      errors.push(`${rel}: Envelope.v must be const 1`);
    }
    if (!Array.isArray(doc.oneOf) || doc.oneOf.length < 10) errors.push(`${rel}: expected server/client frame union`);
    if (JSON.stringify(doc).indexOf('"v": 1') < 0 && JSON.stringify(doc).indexOf('"const":1') < 0) {
      errors.push(`${rel}: no v1 envelope`);
    }
  }
  if (rel.endsWith('domain-model.v1.schema.json')) {
    const defs = doc.$defs || {};
    ['GatewayConfig', 'Driver', 'Channel', 'Device', 'Point', 'AlarmRule', 'ForwardTarget', 'SystemConfig', 'PointTemplate', 'PointValue'].forEach(k => {
      if (!defs[k]) errors.push(`${rel}: missing $defs/${k}`);
    });
    const required = ['drivers', 'channels', 'devices', 'points', 'alarmRules', 'forwardTargets', 'system', 'templates', 'forwardPresets'];
    const req = defs.GatewayConfig && defs.GatewayConfig.required || [];
    required.forEach(k => { if (!req.includes(k)) errors.push(`${rel}: GatewayConfig.required missing ${k}`); });
  }
  checkRefs(rel, doc, doc);
}
{
  const exampleRel = 'contracts/examples/gateway-config.example.json';
  const example = load(exampleRel);
  if (example) {
    if (example.revision !== 0) errors.push(`${exampleRel}: fixture revision should be 0`);
    ['drivers', 'channels', 'devices', 'points', 'alarmRules', 'forwardTargets', 'templates', 'forwardPresets'].forEach(k => {
      if (!(k in example)) errors.push(`${exampleRel}: missing ${k}`);
    });
    if (example.forwardTargets && example.forwardTargets.some(t => t.mqtt && t.mqtt.pass)) {
      errors.push(`${exampleRel}: fixture leaks mqtt pass`);
    }
  }
}
{
  const wsRel = 'contracts/examples/ws-frames.example.jsonl';
  const full = path.resolve(ROOT, wsRel);
  if (!fs.existsSync(full)) errors.push(`missing file: ${wsRel}`);
  else {
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).filter(Boolean);
    if (!lines.length) errors.push(`${wsRel}: empty fixture`);
    lines.forEach((line, i) => {
      try {
        const frame = JSON.parse(line);
        if (typeof frame.v === 'number' && frame.v !== 1) errors.push(`${wsRel}:${i + 1}: v must be 1`);
      } catch (e) { errors.push(`${wsRel}:${i + 1}: invalid JSON`); }
    });
  }
}

if (errors.length) {
  console.error('CONTRACT CHECK FAILED');
  errors.forEach(e => console.error(' - ' + e));
  process.exit(1);
}
console.log(`CONTRACT CHECK OK: ${FILES.length} files, ${docs.size} documents, refs resolved`);
