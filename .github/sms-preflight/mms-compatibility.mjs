import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, realpath, readdir, rm, symlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const errorInfo = (error) => ({
  name: error?.name ?? 'Error',
  code: error?.code,
  message: String(error?.message ?? error).slice(0, 1800),
});
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function supervisor() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run only in secretless GitHub-hosted CI.');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Run only on a GitHub-hosted runner.');
  const hostInput = arg('host-root') ?? process.env.MMS_HOST_ROOT ?? process.env.OPENCLAW_HOST_ROOT;
  const pluginInput = arg('plugin-root') ?? process.env.MMS_PLUGIN_ROOT;
  const archiveInput = process.env.SMS_PLUGIN_ARCHIVE;
  assert.ok(hostInput && path.isAbsolute(hostInput), 'OPENCLAW_HOST_ROOT must be an absolute installed host package directory.');
  assert.ok((pluginInput && path.isAbsolute(pluginInput)) || (archiveInput && path.isAbsolute(archiveInput)), 'Provide absolute MMS_PLUGIN_ROOT or SMS_PLUGIN_ARCHIVE.');
  const hostRoot = await realpath(hostInput);
  const evidencePath = path.resolve(arg('evidence') ?? process.env.MMS_EVIDENCE_PATH ?? path.join(process.env.SMS_PREFLIGHT_OUTPUT_DIR ?? process.cwd(), 'mms-evidence.json'));
  const scratchBase = process.env.SMS_PREFLIGHT_ROOT ?? os.tmpdir();
  assert.ok(path.isAbsolute(scratchBase), 'SMS_PREFLIGHT_ROOT must be absolute.');
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(path.join(scratchBase, 'mms-compat-'));
  const workerEvidence = path.join(scratch, 'worker-evidence.json');
  const started = Date.now();
  const timeoutMs = Number(process.env.MMS_TIMEOUT_MS ?? 180000);
  assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 10000 && timeoutMs <= 300000, 'Timeout must be 10000..300000 ms.');
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let spawnError;
  let exit;
  try {
    let pluginRoot;
    if (pluginInput) {
      pluginRoot = await realpath(pluginInput);
    } else {
      const archive = await readFile(archiveInput);
      assert.equal(sha256(archive), 'e5113bce9c532902649a4e04d62c4ad7bcbd2500111f15096352b752db7f2b83', 'Must use the existing compiled archive from run 51617089183.');
      const extracted = path.join(scratch, 'compiled');
      await mkdir(extracted);
      await promisify(execFile)('tar', ['-xzf', archiveInput, '-C', extracted], { timeout: 15000, maxBuffer: 65536 });
      pluginRoot = path.join(extracted, 'package');
      await mkdir(path.join(pluginRoot, 'node_modules'), { recursive: true });
      await symlink(hostRoot, path.join(pluginRoot, 'node_modules', 'openclaw'), 'dir');
    }
    const home = path.join(scratch, 'home');
    const state = path.join(scratch, 'state');
    const tmp = path.join(scratch, 'tmp');
    await Promise.all([home, state, tmp].map((dir) => mkdir(dir, { recursive: true })));
    const child = spawn(process.execPath, [SELF, '--worker'], {
      cwd: scratch,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        CI: 'true', GITHUB_ACTIONS: 'true', NO_COLOR: '1',
        OPENCLAW_HOME: home, OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: path.join(state, 'unused-config.json'),
        MMS_PREFLIGHT_ISOLATED: '1', MMS_HOST_ROOT: hostRoot, MMS_PLUGIN_ROOT: pluginRoot,
        MMS_SCRATCH: scratch, MMS_WORKER_EVIDENCE: workerEvidence,
      },
    });
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-16000); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-16000); });
    child.on('error', (error) => { spawnError = errorInfo(error); });
    const watchdog = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    exit = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
    clearTimeout(watchdog);
    let report;
    try { report = JSON.parse(await readFile(workerEvidence, 'utf8')); }
    catch { report = { schemaVersion: 1, suite: 'compiled-sms-mms-compatibility', tests: [], status: 'blocked' }; }
    report.process = { ...exit, timedOut, timeoutMs, durationMs: Date.now() - started, ...(spawnError ? { spawnError } : {}) };
    if (timedOut || spawnError || report.status === 'running' || exit.code === null) report.status = 'blocked';
    if (exit.code !== 0 && report.status === 'pass') report.status = 'blocked';
    report.logs = { stdout, stderr };
    await mkdir(path.dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: report.status, evidence: evidencePath, tests: report.tests.length, failed: report.tests.filter((t) => t.status !== 'pass').map((t) => t.name), timedOut }));
    process.exitCode = report.status === 'pass' && exit.code === 0 ? 0 : 1;
  } catch (error) {
    const report = { schemaVersion: 1, suite: 'compiled-sms-mms-compatibility', status: 'blocked', tests: [], setupOrInfrastructureError: errorInfo(error), process: { durationMs: Date.now() - started, timedOut }, logs: { stdout, stderr } };
    await mkdir(path.dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: 'blocked', evidence: evidencePath, error: errorInfo(error) }));
    process.exitCode = 1;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function gifWithSize(base, target) {
  if (target === base.length) return base;
  assert.equal(base.at(-1), 0x3b);
  const extra = target - base.length;
  assert.ok(extra >= 4);
  const blocks = Math.ceil((extra - 3) / 256);
  let payloadBytes = extra - 3 - blocks;
  const parts = [base.subarray(0, -1), Buffer.from([0x21, 0xfe])];
  for (let i = 0; i < blocks; i++) {
    const size = Math.min(255, payloadBytes);
    assert.ok(size > 0);
    parts.push(Buffer.from([size]), Buffer.alloc(size, 0x61));
    payloadBytes -= size;
  }
  parts.push(Buffer.from([0, 0x3b]));
  const result = Buffer.concat(parts);
  assert.equal(result.length, target);
  return result;
}

function jpegWithSize(base, target) {
  assert.equal(base.readUInt16BE(0), 0xffd8);
  let remaining = target - base.length;
  const parts = [base.subarray(0, 2)];
  while (remaining > 0) {
    assert.ok(remaining >= 4);
    let size = Math.min(65537, remaining);
    if (remaining - size > 0 && remaining - size < 4) size -= 4 - (remaining - size);
    const comment = Buffer.alloc(size, 0x61);
    comment.writeUInt16BE(0xfffe, 0);
    comment.writeUInt16BE(size - 2, 2);
    parts.push(comment);
    remaining -= size;
  }
  parts.push(base.subarray(2));
  const result = Buffer.concat(parts);
  assert.equal(result.length, target);
  return result;
}

function pngWithSize(base, target) {
  const size = target - base.length;
  assert.ok(size >= 14);
  const chunk = Buffer.alloc(size, 0x61);
  chunk.writeUInt32BE(size - 12, 0);
  chunk.write('tEXt', 4, 'ascii');
  chunk.write('p\0', 8, 'ascii');
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, size - 4);
  assert.equal(base.subarray(-8, -4).toString('ascii'), 'IEND');
  const result = Buffer.concat([base.subarray(0, -12), chunk, base.subarray(-12)]);
  assert.equal(result.length, target);
  return result;
}

async function worker() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.MMS_PREFLIGHT_ISOLATED, '1');
  const hostRoot = process.env.MMS_HOST_ROOT;
  const pluginRoot = process.env.MMS_PLUGIN_ROOT;
  const scratch = process.env.MMS_SCRATCH;
  const report = {
    schemaVersion: 1, suite: 'compiled-sms-mms-compatibility', status: 'running',
    scope: 'Compiled package plus published SDK; no Gateway start and no provider dispatch.',
    limitations: [
      'No SignalWire API, public HTTPS, carrier delivery, or inbound provider download tested.',
      'Minimal runtime supplies real published SQLite stores, not a complete Gateway runtime.',
      'Public beforeSendAttempt prepares media; its opaque token is inspected for the prepared URL.',
      'HTTP serving imports the existing private compiled media chunk because no package HTTP-handler export exists.',
      'Image fixtures are generated in CI by the installed host rastermill dependency; image loading is never replaced.',
    ],
    tests: [],
  };
  const persist = () => writeFile(process.env.MMS_WORKER_EVIDENCE, JSON.stringify(report, null, 2) + '\n');
  let server;
  try {
    await persist();
    const hostPackage = JSON.parse(await readFile(path.join(hostRoot, 'package.json'), 'utf8'));
    const pluginPackage = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
    report.packages = { host: { name: hostPackage.name, version: hostPackage.version }, plugin: { name: pluginPackage.name, version: pluginPackage.version } };
    assert.equal(hostPackage.name, 'openclaw');
    assert.equal(hostPackage.version, '2026.12.19');
    assert.equal(pluginPackage.name, '@openclaw/sms');
    assert.equal(pluginPackage.version, '2026.12.17');
    const hostRequire = createRequire(path.join(hostRoot, 'package.json'));
    const pluginRequire = createRequire(path.join(pluginRoot, 'package.json'));
    const sdkPath = hostRequire.resolve('openclaw/plugin-sdk/outbound-media');
    assert.equal(await realpath(pluginRequire.resolve('openclaw/plugin-sdk/outbound-media')), await realpath(sdkPath), 'Plugin must resolve the exact selected published host SDK.');
    const importHost = (name) => import(pathToFileURL(hostRequire.resolve(name)).href);
    const setupPath = path.join(pluginRoot, 'dist', '.setup');
    const mediaCandidates = (await readdir(setupPath)).filter((name) => /^media-.*\.mjs$/.test(name));
    assert.equal(mediaCandidates.length, 1, 'Expected the pinned compiled media chunk, not a rebuilt source module.');
    const mediaChunk = path.join(setupPath, mediaCandidates[0]);
    const channelPath = path.join(pluginRoot, 'dist', 'channel-plugin-api.js');
    report.artifacts = {
      mediaChunk: mediaCandidates[0],
      mediaChunkSha256: sha256(await readFile(mediaChunk)),
      channelApiSha256: sha256(await readFile(channelPath)),
      outboundSdkSha256: sha256(await readFile(sdkPath)),
    };
    assert.equal(report.artifacts.mediaChunkSha256, 'eeb4ea7e54ad7f075be08e8ef68d8c3f4ebb537d9e46ebe0f7ae221c2c07e084', 'Compiled media chunk must match run 51617089183.');
    assert.equal(report.artifacts.channelApiSha256, 'dc979f380660e7d3eb447f2652e3f78d5d281938418e23c38220d3b11b7b4191', 'Compiled channel API must match run 51617089183.');
    report.artifacts.sourceCommit = '9680a800cd86f9f0d84b4255c8db15dabe0a1a2b';
    report.artifacts.compiledRun = '51617089183';
    const { createRastermill, encodePngRgba } = await importHost('rastermill');
    const codec = createRastermill({ execution: 'internal', timeoutMs: 30000 });
    const { loadOutboundMediaFromUrl, createHostedOutboundMediaStore } = await importHost('openclaw/plugin-sdk/outbound-media');
    const { createPluginStateKeyedStore } = await importHost('openclaw/plugin-sdk/plugin-state-store-runtime');
    const { setSmsRuntime } = await import(pathToFileURL(path.join(pluginRoot, 'dist', 'api.js')).href);
    const { smsPlugin } = await import(pathToFileURL(channelPath).href);
    const { tryHandleHostedSmsMediaRequest } = await import(pathToFileURL(mediaChunk).href);
    const lifecycle = smsPlugin.message?.send?.lifecycle;
    assert.equal(typeof lifecycle?.beforeSendAttempt, 'function');
    assert.equal(typeof lifecycle?.afterSendFailure, 'function');
    assert.equal(typeof tryHandleHostedSmsMediaRequest, 'function');
    const stores = new Map();
    setSmsRuntime({ state: { openKeyedStore(options) {
      const store = createPluginStateKeyedStore('sms', { ...options, env: process.env });
      stores.set(options.namespace, store);
      return store;
    } } });
    const rowCount = async () => {
      let rows = 0;
      for (const store of stores.values()) rows += await store.count();
      return rows;
    };
    const fixtureDir = path.join(scratch, 'fixtures');
    await mkdir(fixtureDir);
    const png = (width, height) => {
      const rgba = Buffer.alloc(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 4;
          rgba[offset] = Math.floor(x / 32) % 2 ? 220 : 30;
          rgba[offset + 1] = y * 3 % 256;
          rgba[offset + 2] = 90;
          rgba[offset + 3] = 255;
        }
      }
      return encodePngRgba(rgba, width, height, 9);
    };
    const smallPng = png(32, 24);
    const widePng = png(3072, 64);
    const smallJpeg = (await codec.encode(smallPng, { format: 'jpeg', quality: 92 })).data;
    const wideJpeg = (await codec.encode(widePng, { format: 'jpeg', quality: 92 })).data;
    const smallWebp = (await codec.encode(smallPng, { format: 'webp' })).data;
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const inputs = [
      ['small-jpeg', 'jpg', 'image/jpeg', smallJpeg],
      ['wide-jpeg', 'jpg', 'image/jpeg', wideJpeg],
      ['small-png', 'png', 'image/png', smallPng],
      ['wide-png', 'png', 'image/png', widePng],
      ['small-gif', 'gif', 'image/gif', gif],
      ['gif-500000', 'gif', 'image/gif', gifWithSize(gif, 500000)],
      ['gif-500001', 'gif', 'image/gif', gifWithSize(gif, 500001)],
      ['gif-499998', 'gif', 'image/gif', gifWithSize(gif, 499998)],
      ['gif-499999', 'gif', 'image/gif', gifWithSize(gif, 499999)],
      ['gif-100', 'gif', 'image/gif', gifWithSize(gif, 100)],
      ['jpeg-500001', 'jpg', 'image/jpeg', jpegWithSize(smallJpeg, 500001)],
      ['png-500000', 'png', 'image/png', pngWithSize(smallPng, 500000)],
      ['png-500001', 'png', 'image/png', pngWithSize(smallPng, 500001)],
      ['unsupported-webp', 'webp', 'image/webp', smallWebp],
      ['unsupported-pdf', 'pdf', 'application/pdf', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n')],
    ];
    const fixtures = new Map();
    report.fixtures = [];
    for (const [name, extension, mime, bytes] of inputs) {
      const file = path.join(fixtureDir, `${name}.${extension}`);
      await writeFile(file, bytes);
      const probe = mime.startsWith('image/') ? await codec.probe(bytes) : null;
      if (mime.startsWith('image/')) assert.ok(probe, `Fixture ${name} must have valid image headers.`);
      const fixture = { name, file, mime, bytes, probe };
      fixtures.set(name, fixture);
      report.fixtures.push({ name, mime, bytes: bytes.length, sha256: sha256(bytes), width: probe?.width, height: probe?.height });
    }
    assert.ok(wideJpeg.length < 500000 && widePng.length < 500000);
    assert.equal((await codec.probe(wideJpeg)).width, 3072);
    await codec.encode(gifWithSize(gif, 500000), { format: 'png' });
    await codec.encode(jpegWithSize(smallJpeg, 500001), { format: 'png' });
    await codec.encode(pngWithSize(smallPng, 500001), { format: 'jpeg' });
    report.fixtureValidation = 'Rastermill parsed all image headers and decoded padded GIF, JPEG, and PNG boundary fixtures.';
    await persist();
    const record = async (name, operation) => {
      const started = Date.now();
      const result = { name, status: 'running', checks: [] };
      const check = (label, fn) => {
        try { fn(); result.checks.push({ label, status: 'pass' }); }
        catch (error) { result.checks.push({ label, status: 'fail', error: errorInfo(error) }); }
      };
      try { await operation(result, check); }
      catch (error) { result.error = errorInfo(error); }
      result.durationMs = Date.now() - started;
      result.status = result.error || result.checks.some((c) => c.status === 'fail') ? 'fail' : 'pass';
      report.tests.push(result);
      await persist();
    };
    const describe = async (bytes, mime) => {
      const dimensions = mime?.startsWith('image/') ? await codec.probe(bytes) : null;
      return { bytes: bytes.length, mime, sha256: sha256(bytes), width: dimensions?.width, height: dimensions?.height };
    };
    const preservedChecks = (check, fixture, body, mime, length) => {
      check('original bytes preserved', () => assert.ok(body.equals(fixture.bytes), `Expected SHA256 ${sha256(fixture.bytes)}; got ${sha256(body)}.`));
      check('original MIME preserved', () => assert.equal(mime, fixture.mime));
      check('original byte count preserved', () => assert.equal(Number(length), fixture.bytes.length));
    };
    for (const name of ['small-jpeg', 'wide-jpeg', 'small-png', 'wide-png', 'small-gif']) {
      await record(`host-loader.raw.${name}`, async (result, check) => {
        const f = fixtures.get(name);
        const loaded = await loadOutboundMediaFromUrl(f.file, { maxBytes: 500000, optimizeImages: false, mediaAccess: { localRoots: [fixtureDir] } });
        result.observed = await describe(loaded.buffer, loaded.contentType);
        preservedChecks(check, f, loaded.buffer, loaded.contentType, loaded.buffer.length);
      });
    }
    await record('host-loader.raw.rejects-500001-byte-jpeg', async (result, check) => {
      let failure;
      try { await loadOutboundMediaFromUrl(fixtures.get('jpeg-500001').file, { maxBytes: 500000, optimizeImages: false, mediaAccess: { localRoots: [fixtureDir] } }); }
      catch (error) { failure = error; result.observedError = errorInfo(error); }
      check('original input above cap is rejected', () => assert.ok(failure));
      check('rejection is a byte limit', () => assert.match(failure?.message ?? '', /exceeds|too.large|byte.*limit/i));
    });
    await record('host-store.optimizeImages-false.wide-png', async (result, check) => {
      const f = fixtures.get('wide-png');
      const store = createHostedOutboundMediaStore({
        metadataStore: createPluginStateKeyedStore('mms-compat-control', { namespace: 'meta', maxEntries: 8, env: process.env }),
        chunkStore: createPluginStateKeyedStore('mms-compat-control', { namespace: 'chunks', maxEntries: 64, env: process.env }),
        ttlMs: 60000, resolveExpiresAtMs: (ttl) => Date.now() + ttl,
      });
      try {
        const url = new URL(await store.prepareUrl({ mediaUrl: f.file, routePath: '/probe/', publicBaseUrl: 'https://media.example.invalid', maxBytes: 500000, optimizeImages: false, mediaAccess: { localRoots: [fixtureDir] } }));
        const entry = await store.read(url.pathname.split('/').at(-1));
        assert.ok(entry, 'Prepared media must be readable from the actual hosted store.');
        result.observed = await describe(entry.buffer, entry.metadata.contentType);
        preservedChecks(check, f, entry.buffer, entry.metadata.contentType, entry.metadata.byteLength);
      } finally { await store.clear(); }
    });
    server = http.createServer((req, res) => {
      tryHandleHostedSmsMediaRequest(req, res, 'default').then((handled) => {
        if (!handled) { res.statusCode = 404; res.end(); }
      }).catch(() => { res.statusCode = 500; res.end('Harness handler failure'); });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    const request = (hosted, method = 'GET') => new Promise((resolve, reject) => {
      const url = new URL(hosted);
      const req = http.request({ host: '127.0.0.1', port, method, path: url.pathname + url.search }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (part) => {
          size += part.length;
          if (size > 1000000) res.destroy(new Error('Hosted response exceeded harness bound.'));
          else chunks.push(part);
        });
        res.once('error', reject);
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.once('error', reject);
      req.setTimeout(10000, () => req.destroy(new Error('Hosted HTTP response timed out.')));
      req.end();
    });
    const baseConfig = {
      provider: 'signalwire', accountSid: '11111111-2222-4333-8444-555555555555',
      authToken: 'synthetic-no-provider-dispatch', webhookSigningKey: 'synthetic-unused-signing-key',
      signalwireSpaceUrl: 'preflight.signalwire.com', fromNumber: '+15555550100',
      webhookPath: '/webhooks/sms', publicWebhookUrl: 'https://gateway.example.invalid/webhooks/sms',
      dmPolicy: 'allowlist', allowFrom: ['+15555550101'],
    };
    const scenarios = [
      ...['small-jpeg', 'wide-jpeg', 'small-png', 'wide-png', 'small-gif'].map((fixture) => ({ name: `preserves.${fixture}`, fixture })),
      { name: 'accepts.exact-500000-gif', fixture: 'gif-500000' },
      { name: 'rejects.500001-gif', fixture: 'gif-500001', reject: /exceeds|too.large|byte.*limit/i },
      { name: 'accepts.exact-500000-with-utf8-caption', fixture: 'gif-499998', text: 'é' },
      { name: 'rejects.500001-with-utf8-caption', fixture: 'gif-499999', text: 'é', reject: /exceeds|too.large|byte.*limit/i },
      { name: 'accepts.configured-exact-100-byte-cap', fixture: 'gif-100', cap: 100 },
      { name: 'rejects.configured-99-byte-cap', fixture: 'gif-100', cap: 99, reject: /exceeds|too.large|byte.*limit/i },
      { name: 'rejects.500001-jpeg-without-reencoding', fixture: 'jpeg-500001', reject: /exceeds|too.large|byte.*limit/i },
      { name: 'accepts.exact-500000-png', fixture: 'png-500000' },
      { name: 'rejects.500001-png-without-reencoding', fixture: 'png-500001', reject: /exceeds|too.large|byte.*limit/i },
      { name: 'rejects.unsupported-webp', fixture: 'unsupported-webp', reject: /SignalWire MMS supports JPEG, PNG, and GIF images only, not image\/webp/i },
      { name: 'rejects.unsupported-pdf', fixture: 'unsupported-pdf', reject: /SignalWire MMS supports JPEG, PNG, and GIF images only, not application\/pdf/i },
    ];
    for (const scenario of scenarios) {
      await record(`compiled-plugin.${scenario.name}`, async (result, check) => {
        const f = fixtures.get(scenario.fixture);
        const text = scenario.text ?? '';
        const ctx = { kind: 'media', channel: 'sms', cfg: { channels: { sms: { ...baseConfig, ...(scenario.cap ? { mediaMaxMb: scenario.cap / (1024 * 1024) } : {}) } } }, to: '+15555550101', text, mediaUrl: f.file, mediaLocalRoots: [fixtureDir] };
        result.input = { fixture: f.name, mime: f.mime, bytes: f.bytes.length, sha256: sha256(f.bytes), captionUtf8Bytes: Buffer.byteLength(text), providerBudget: 500000, ...(scenario.cap ? { configuredCap: scenario.cap } : {}) };
        let attemptToken;
        let failure;
        try {
          try { attemptToken = await lifecycle.beforeSendAttempt(ctx); }
          catch (error) { failure = error; result.observedError = errorInfo(error); }
          if (scenario.reject) {
            check('preparation rejected before provider dispatch', () => assert.ok(failure));
            check('expected rejection reason', () => assert.match(failure?.message ?? '', scenario.reject));
            if (!attemptToken) {
              result.rowsAfterRejection = await rowCount();
              check('no persisted attachment after rejection', () => assert.equal(result.rowsAfterRejection, 0));
            }
          } else if (failure) { throw failure; }
          if (attemptToken) {
            const hosted = attemptToken.attempt?.hostedMediaUrl;
            assert.equal(typeof hosted, 'string', 'Preparation token must contain the compiled artifact prepared URL.');
            const response = await request(hosted);
            result.observed = { status: response.status, ...await describe(response.body, response.headers['content-type']), declaredLength: response.headers['content-length'] };
            check('hosted GET succeeds', () => assert.equal(response.status, 200));
            preservedChecks(check, f, response.body, response.headers['content-type'], response.headers['content-length']);
            const head = await request(hosted, 'HEAD');
            check('HEAD headers describe original attachment without a body', () => {
              assert.equal(head.status, 200);
              assert.equal(head.headers['content-type'], f.mime);
              assert.equal(Number(head.headers['content-length']), f.bytes.length);
              assert.equal(head.body.length, 0);
            });
            check('safe response headers', () => {
              assert.equal(response.headers['cache-control'], 'no-store');
              assert.equal(response.headers['x-content-type-options'], 'nosniff');
              assert.match(response.headers['content-disposition'] ?? '', /^inline; filename=/);
            });
            const unauthorized = new URL(hosted);
            const tokenName = [...unauthorized.searchParams.keys()].find((key) => key.startsWith('__openclaw_mms_token_'));
            assert.ok(tokenName);
            unauthorized.searchParams.set(tokenName, 'incorrect-synthetic-token');
            const rejected = await request(unauthorized);
            check('invalid hosted token rejected', () => assert.equal(rejected.status, 401));
          }
        } finally {
          if (attemptToken) await lifecycle.afterSendFailure({ ...ctx, attemptToken, error: new Error('Harness ends before provider dispatch') });
          result.remainingRows = await rowCount();
          check('pre-dispatch cleanup leaves no media rows', () => assert.equal(result.remainingRows, 0));
          if (attemptToken?.attempt?.hostedMediaUrl) {
            const deleted = await request(attemptToken.attempt.hostedMediaUrl);
            check('cleaned-up attachment no longer served', () => assert.equal(deleted.status, 404));
          }
        }
      });
    }
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
    report.status = report.tests.every((test) => test.status === 'pass') ? 'pass' : 'fail';
  } catch (error) {
    report.status = 'blocked';
    report.setupOrInfrastructureError = errorInfo(error);
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    await persist();
  }
  console.log(JSON.stringify({ status: report.status, tests: report.tests.length }));
  // All assertions and storage operations are awaited. End SDK worker pools with this isolated process.
  process.exit(report.status === 'pass' ? 0 : 1);
}

if (process.argv.includes('--worker')) {
  worker().catch((error) => { console.error(JSON.stringify(errorInfo(error))); process.exit(1); });
} else {
  supervisor().catch((error) => { console.error(JSON.stringify(errorInfo(error))); process.exitCode = 1; });
}
