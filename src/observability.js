import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const fields = new Set(['requestId', 'completionId', 'method', 'route', 'model', 'backend', 'stream', 'messageCount', 'toolCount', 'stage', 'status', 'httpStatus', 'outcome', 'durationMs', 'firstOutputMs', 'attempt', 'code', 'tool', 'toolCallId', 'threadId', 'turnId', 'textChars', 'promptTokens', 'completionTokens', 'totalTokens', 'toolCalls', 'port', 'startedAt', 'endedAt', 'retries', 'upstreamCode', 'upstreamType', 'upstreamStatus', 'upstreamResponseId', 'inputItems', 'inputBytes', 'toolSchemaBytes', 'failurePhase', 'errorType', 'causeCodes', 'errorSite']);
function safeText(value) {
  return String(value).replace(/Bearer\s+\S+/gi, '[REDACTED]').replace(/\b(?:sk-|sess-)[A-Za-z0-9_-]+/g, '[REDACTED]').replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]').replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 180);
}
function clean(data) {
  return Object.fromEntries(Object.entries(data).filter(([key, value]) => fields.has(key) && ['string', 'number', 'boolean'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value))).map(([key, value]) => [key, typeof value === 'string' ? safeText(value) : value]));
}
export class Observability {
  constructor({ dir = process.env.LOG_DIR || path.join(config.dataDir, 'logs'), persist = true, maxBytes = 5 * 1024 * 1024, backups = 5, capacity = 1000, recentLimit = 200 } = {}) {
    this.dir = path.resolve(dir); this.persist = persist; this.maxBytes = maxBytes; this.backups = backups;
    this.capacity = capacity; this.recentLimit = recentLimit;
    this.logs = []; this.active = new Map(); this.recent = []; this.buckets = new Map();
    this.counts = { total: 0, succeeded: 0, failed: 0, cancelled: 0, retries: 0 };
    this.startedAt = new Date().toISOString(); this.queue = Promise.resolve(); this.pendingWrites = 0;
    this.droppedWrites = 0; this.writeErrors = 0; this.lastWriteError = null; this.size = 0; this.initialized = false;
    this.ready = persist ? this.restore().catch(error => this.recordWriteError(error)) : Promise.resolve();
  }
  recordWriteError(error) {
    this.writeErrors++;
    this.lastWriteError = ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOENT', 'ENOTDIR', 'EIO'].includes(error?.code) ? error.code : 'LOG_WRITE_FAILED';
  }
  async restore() {
    const handle = await fs.open(path.join(this.dir, 'events.ndjson'), 'r').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
    if (!handle) return;
    try {
      const { size } = await handle.stat(), length = Math.min(size, 512 * 1024), buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      const lines = buffer.toString('utf8').split('\n'); if (size > length) lines.shift();
      const entries = [];
      for (const line of lines) {
        if (!line) continue;
        try { const e = JSON.parse(line); if (e.time && e.id && e.event) entries.push({ time: safeText(e.time), id: safeText(e.id), event: safeText(e.event), level: ['info', 'warn', 'error'].includes(e.level) ? e.level : 'info', ...clean(e) }); } catch { /* ignore partial tail */ }
      }
      this.logs = [...entries, ...this.logs].slice(-this.capacity);
      const oldRequests = entries.filter(e => e.event === 'request.finished' && e.requestId).reverse().map(e => clean(e));
      this.recent = [...this.recent, ...oldRequests].slice(0, this.recentLimit);
    } finally { await handle.close(); }
  }
  log(level, event, data = {}) {
    // No arbitrary errors, headers, bodies, arguments, results, or stack traces.
    const entry = { time: new Date().toISOString(), id: crypto.randomUUID(), level: ['info', 'warn', 'error'].includes(level) ? level : 'info', event: safeText(event), ...clean(data) };
    this.logs.push(entry); if (this.logs.length > this.capacity) this.logs.shift();
    if (this.persist) {
      if (this.pendingWrites >= 1000) this.droppedWrites++;
      else {
        this.pendingWrites++;
        this.queue = this.queue.then(() => this.write(entry)).catch(error => this.recordWriteError(error)).finally(() => { this.pendingWrites--; });
      }
    }
    return entry;
  }
  async write(entry) {
    await this.ready;
    const file = path.join(this.dir, 'events.ndjson');
    if (!this.initialized) {
      await fs.mkdir(this.dir, { recursive: true });
      this.size = (await fs.stat(file).catch(e => { if (e.code === 'ENOENT') return { size: 0 }; throw e; })).size;
      this.initialized = true;
    }
    const line = `${JSON.stringify(entry)}\n`, bytes = Buffer.byteLength(line);
    if (this.size && this.size + bytes > this.maxBytes) {
      await fs.rm(`${file}.${this.backups}`, { force: true });
      for (let n = this.backups - 1; n >= 1; n--) await fs.rename(`${file}.${n}`, `${file}.${n + 1}`).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await fs.rename(file, `${file}.1`);
      this.size = 0;
    }
    await fs.appendFile(file, line, { mode: 0o600 }); this.size += bytes;
  }
  async flush() { await this.queue; }
  begin(method, route) {
    const started = Date.now(), requestId = crypto.randomUUID();
    const item = { requestId, method, route, startedAt: new Date(started).toISOString(), stage: 'received', retries: 0 };
    this.active.set(requestId, item); this.counts.total++;
    this.log('info', 'request.started', { requestId, method, route });
    let ended = false;
    const update = data => { if (!ended) Object.assign(item, clean(data)); };
    const event = (name, data = {}, level = 'info') => {
      if (ended) return;
      if (name === 'upstream.retry') { item.retries++; this.counts.retries++; }
      update(data); this.log(level, name, { ...data, requestId });
    };
    const firstOutput = () => {
      if (item.firstOutputMs === undefined && !ended) {
        item.firstOutputMs = Date.now() - started; event('response.first_output', { firstOutputMs: item.firstOutputMs, stage: 'streaming' });
      }
    };
    return {
      requestId, update, event, firstOutput,
      fail: error => {
        const status = Number(error.status) || 500;
        update({ status, code: error.code || (status === 400 ? 'INVALID_REQUEST' : 'REQUEST_FAILED'), outcome: status === 499 ? 'cancelled' : 'failed', stage: 'failed' });
        event('request.error', { status, code: item.code }, 'error');
      },
      result: result => {
        const u = result.usage;
        update({ stage: 'completed', textChars: result.text?.length || 0, toolCalls: result.toolCalls?.length || 0, promptTokens: u?.prompt_tokens, completionTokens: u?.completion_tokens, totalTokens: u?.total_tokens });
        event('response.completed', { stage: 'completed', toolCalls: result.toolCalls?.length || 0, totalTokens: u?.total_tokens });
      },
      end: (httpStatus, disconnected = false) => {
        if (ended) return; ended = true;
        item.httpStatus = httpStatus; item.status ||= disconnected ? 499 : httpStatus;
        item.outcome ||= disconnected ? 'cancelled' : item.status >= 400 ? 'failed' : 'succeeded';
        item.stage = item.outcome === 'succeeded' ? 'completed' : item.outcome === 'cancelled' ? 'cancelled' : 'failed';
        if (item.outcome === 'cancelled') item.code ||= 'CLIENT_DISCONNECTED';
        item.durationMs = Date.now() - started; item.endedAt = new Date().toISOString();
        this.counts[item.outcome]++;
        this.active.delete(requestId); this.recent.unshift({ ...item });
        this.recent.length = Math.min(this.recent.length, this.recentLimit);
        const minute = Math.floor(started / 60000);
        const bucket = this.buckets.get(minute) || { total: 0, failed: 0, cancelled: 0 };
        bucket.total++; if (item.outcome !== 'succeeded') bucket[item.outcome]++;
        this.buckets.set(minute, bucket);
        for (const key of this.buckets.keys()) if (key < Math.floor(Date.now() / 60000) - 59) this.buckets.delete(key);
        this.log(item.outcome === 'succeeded' ? 'info' : 'warn', 'request.finished', { ...item });
      },
    };
  }
  middleware(req, res, next) {
    if (!req.path.startsWith('/v1/') && req.path !== '/health') return next();
    // Route is an allowlisted endpoint, never a query string or arbitrary path.
    const route = ['/v1/chat/completions', '/v1/models', '/v1/responses', '/v1/images/generations', '/v1/images/edits', '/v1/images/analyze', '/health'].includes(req.path) ? req.path : '/v1/unknown';
    const trace = req.trace = this.begin(req.method, route);
    res.setHeader('X-Request-Id', trace.requestId);
    res.once('finish', () => trace.end(res.statusCode));
    res.once('close', () => trace.end(res.statusCode, !res.writableFinished));
    next();
  }
  getLogs({ requestId, level, limit = 100 } = {}) {
    return this.logs.filter(e => (!requestId || e.requestId === requestId) && (!level || e.level === level)).slice(-Math.max(1, Math.min(Number(limit) || 100, this.capacity))).reverse();
  }
  snapshot() {
    const now = Date.now(), memory = process.memoryUsage();
    const recent = this.recent.slice(0, 200), durations = recent.map(r => r.durationMs).sort((a, b) => a - b);
    return { startedAt: this.startedAt, now: new Date(now).toISOString(), uptimeSeconds: Math.round(process.uptime()), counts: { ...this.counts },
      memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
      latency: { sampleSize: durations.length, averageMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null, p95Ms: durations.length ? durations[Math.ceil(durations.length * .95) - 1] : null },
      logging: { pendingWrites: this.pendingWrites, droppedWrites: this.droppedWrites, writeErrors: this.writeErrors, lastWriteError: this.lastWriteError, maxBytes: this.maxBytes, backups: this.backups },
      active: [...this.active.values()].map(item => ({ ...item, elapsedMs: now - Date.parse(item.startedAt) })), recent,
      timeline: Array.from({ length: 60 }, (_, i) => { const minute = Math.floor(now / 60000) - 59 + i; return { time: new Date(minute * 60000).toISOString(), ...(this.buckets.get(minute) || { total: 0, failed: 0, cancelled: 0 }) }; }),
      logs: this.getLogs(),
    };
  }
}
