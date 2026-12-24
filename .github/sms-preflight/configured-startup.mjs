import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, readdir, stat, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Secretless CI only, inside a loopback-only Linux network namespace.
// No plugin imports, host-private APIs, runtime mocks or trust-policy changes.
const evidence = {
  schema: 1, suite: 'configured-signalwire-gateway-startup',
  startedAt: new Date().toISOString(), outcome: 'failed', checks: [], processes: [],
  scope: 'Real published Gateway CLI, compiled external plugin, synthetic signed status callbacks',
  limitations: [
    'Not live SignalWire proof: no provider API, public HTTPS routing, real SMS/MMS or inference.',
    'Persistence is proved by callback deduplication across Gateway processes, not raw database inspection.',
    'No inbound dispatch, pairing, ingress crash recovery, migration or outbound delivery proof.',
    'Loopback HTTP uses a synthetic HTTPS signing URL; no TLS termination is exercised.',
  ],
};
const sessions = [];
let root, env, cli, port;
const webhookPath = '/webhooks/sms/preflight';
const publicUrl = 'https://gateway.example.com' + webhookPath;
const statusQuery = '?openclaw_sms_event=status';
const project = '11111111-2222-4333-8444-555555555555';
const signingKey = 'PSKpreflightdummy0000000000000000';
const apiToken = 'preflight-dummy-api-token-not-a-credential';
const gatewayToken = randomUUID();
const check = (name, detail = {}) => evidence.checks.push({ name, ok: true, ...detail });
const sanitize = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, '').replaceAll(signingKey, '[dummy-signing-key]').replaceAll(apiToken, '[dummy-api-token]').replaceAll(gatewayToken, '[disposable-gateway-token]');
const tail = (text, size = 12000) => sanitize(text).slice(-size);

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const selected = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return selected;
}

async function request(method, fields, signature) {
  const response = await fetch('http://127.0.0.1:' + port + webhookPath + statusQuery, {
    method, redirect: 'error', signal: AbortSignal.timeout(3000),
    ...(fields ? {
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(signature !== undefined ? { 'x-signalwire-signature': signature } : {}) },
      body: new URLSearchParams(fields).toString(),
    } : {}),
  });
  return { status: response.status, accepted: response.headers.get('x-openclaw-delivery-accepted'), body: (await response.text()).slice(0, 1000) };
}

function sign(fields) {
  const input = publicUrl + statusQuery + Object.keys(fields).sort().map((key) => key + fields[key]).join('');
  return createHmac('sha1', signingKey).update(input, 'utf8').digest('base64');
}

async function waitForLog(session, expected) {
  const deadline = Date.now() + 5000;
  while (!session.log.includes(expected)) {
    assert.equal(session.done, false, 'Gateway exited before log evidence: ' + expected);
    assert.ok(Date.now() < deadline, 'Missing Gateway evidence: ' + expected);
    await delay(100);
  }
}

async function startGateway() {
  const args = [cli, 'gateway', 'run', '--bind', 'loopback', '--port', String(port), '--verbose'];
  const child = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const session = { child, log: '', done: false, code: null, signal: null, forced: false };
  sessions.push(session);
  session.closed = new Promise((resolve) => {
    child.once('error', (error) => { session.log += '\nSPAWN ERROR: ' + error.message; session.done = true; resolve(); });
    child.once('close', (code, signal) => { session.code = code; session.signal = signal; session.done = true; resolve(); });
  });
  const collect = (chunk) => { session.log = (session.log + chunk.toString('utf8')).slice(-64000); };
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  const deadline = Date.now() + 90000;
  let lastResponse;
  while (Date.now() < deadline && !session.done) {
    try { lastResponse = await request('GET'); } catch {}
    if (lastResponse?.status === 405 && session.log.includes('Registered SMS webhook route ' + webhookPath)) {
      check('gateway-' + sessions.length + '-route-ready', { http: lastResponse, pid: child.pid });
      return session;
    }
    await delay(200);
  }
  throw new Error('Gateway ' + sessions.length + ' did not register SMS route; exit=' + session.code + ' signal=' + session.signal + '; last HTTP=' + JSON.stringify(lastResponse) + '; diagnostics=' + tail(session.log));
}

async function stopGateway(session) {
  if (!session.done) {
    try { process.kill(-session.child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    let timer;
    await Promise.race([session.closed, new Promise((resolve) => { timer = setTimeout(resolve, 15000); })]);
    clearTimeout(timer);
    if (!session.done) {
      session.forced = true;
      try { process.kill(-session.child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await session.closed;
    }
  }
}

async function stateInventory(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const rel = join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...await stateInventory(join(directory, entry.name), rel));
    else if (entry.isFile() && /\.(db|sqlite|sqlite3)(-wal|-shm)?$/.test(entry.name)) {
      found.push({ path: rel, bytes: (await stat(join(directory, entry.name))).size });
    }
    assert.ok(found.length < 100, 'Unexpectedly large disposable state inventory');
  }
  return found;
}

try {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Only run this harness in secretless GitHub-hosted CI');
  assert.equal(process.platform, 'linux', 'Loopback-only Linux namespace required');
  const interfaces = (await readFile('/proc/self/net/dev', 'utf8')).trim().split('\n').slice(2).map((line) => line.split(':')[0].trim()).sort();
  assert.deepEqual(interfaces, ['lo'], 'Run in a fresh network namespace containing only lo; do not run on a live host');
  check('network-isolation', { interfaces: ['lo'], providerEgress: 'unavailable' });
  const hostInput = process.env.OPENCLAW_HOST_ROOT ?? process.env.OPENCLAW_HOST_DIR ?? process.argv[2];
  const archiveInput = process.env.SMS_PLUGIN_ARCHIVE ?? process.argv[3];
  assert.ok(hostInput && isAbsolute(hostInput), 'OPENCLAW_HOST_ROOT must be an absolute published openclaw package directory');
  assert.ok(archiveInput && isAbsolute(archiveInput), 'SMS_PLUGIN_ARCHIVE must be an absolute compiled package archive path');
  const host = await realpath(hostInput), archive = await realpath(archiveInput);
  assert.ok(!host.startsWith('/home/admin/.openclaw/'), 'Refusing operator installation');
  const hostPackage = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
  assert.equal(hostPackage.name, 'openclaw'); assert.equal(hostPackage.version, '2026.12.19');
  const bin = typeof hostPackage.bin === 'string' ? hostPackage.bin : hostPackage.bin?.openclaw;
  assert.ok(bin, 'Published host has no openclaw CLI entry');
  cli = process.env.OPENCLAW_CLI ?? join(host, bin);
  assert.ok(isAbsolute(cli), 'OPENCLAW_CLI must be absolute');
  assert.equal(await realpath(cli), await realpath(join(host, bin)), 'OPENCLAW_CLI must select this published host CLI');
  evidence.archive = { path: archive, sha256: createHash('sha256').update(await readFile(archive)).digest('hex') };
  const rootBase = process.env.SMS_PREFLIGHT_ROOT ?? tmpdir();
  assert.ok(isAbsolute(rootBase), 'SMS_PREFLIGHT_ROOT must be absolute');
  const suiteRoot = join(rootBase, 'configured-startup');
  await mkdir(suiteRoot, { recursive: true, mode: 0o700 });
  root = await mkdtemp(join(suiteRoot, 'run-'));
  const state = join(root, 'state'), home = join(root, 'home'), configPath = join(state, 'openclaw.json');
  for (const dir of [state, home, join(root, 'workspace'), join(root, 'tmp')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  port = await freePort();
  env = {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, USER: process.env.USER ?? 'runner', LOGNAME: process.env.LOGNAME ?? 'runner',
    LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: join(root, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
    CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0',
    OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_NO_AUTO_UPDATE: '1', OPENCLAW_DISABLE_BONJOUR: '1',
  };
  const baseConfig = {
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token: gatewayToken }, controlUi: { enabled: false } },
    agents: { defaults: { workspace: join(root, 'workspace'), heartbeat: { every: '0m' } } },
    browser: { enabled: false }, update: { checkOnStart: false, auto: { enabled: false } },
    discovery: { mdns: { mode: 'off' } },
    logging: { level: 'info', consoleLevel: 'info', consoleStyle: 'plain', file: join(root, 'gateway.log') },
    plugins: { enabled: true, slots: { memory: 'none' } },
  };
  await writeFile(configPath, JSON.stringify(baseConfig, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  evidence.disposableState = root;
  evidence.command = [process.execPath, cli, 'gateway', 'run', '--bind', 'loopback', '--port', String(port), '--verbose'];
  const installArgs = [cli, 'plugins', 'install', archive, '--force', '--accept-capabilities', '--no-enable'];
  const installed = spawnSync(process.execPath, installArgs, { cwd: root, env, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  evidence.installer = { command: [process.execPath, ...installArgs], exitCode: installed.status, signal: installed.signal, ...(installed.error ? { error: tail(installed.error.message) } : {}), logTail: tail((installed.stdout ?? '') + '\n' + (installed.stderr ?? '')) };
  assert.equal(installed.status, 0, 'Offline archive install failed: ' + JSON.stringify(evidence.installer));
  check('offline-archive-installed', { exitCode: installed.status, capabilityConsent: 'CLI --accept-capabilities', enabledDuringInstall: false });
  const installedConfigText = await readFile(configPath, 'utf8');
  const installedConfig = JSON.parse(installedConfigText);
  assert.notEqual(installedConfig.plugins?.entries?.sms?.enabled, true, 'Installer unexpectedly enabled SMS with --no-enable');
  assert.ok(!installedConfig.channels?.sms?.enabled, 'SMS must not be enabled during installation');
  const installedPath = installedConfig.plugins?.installs?.sms?.installPath ?? join(state, 'extensions', 'sms');
  const plugin = await realpath(installedPath);
  const pluginPackage = JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8'));
  assert.equal(pluginPackage.name, '@openclaw/sms'); assert.equal(pluginPackage.version, '2026.12.17');
  const entries = pluginPackage.openclaw?.runtimeExtensions;
  assert.ok(Array.isArray(entries) && entries.length > 0 && entries.every((entry) => /\.m?js$/.test(entry)), 'Use the existing compiled artifact, not source .ts');
  const entryHash = createHash('sha256').update(await readFile(join(plugin, entries[0]))).digest('hex');
  evidence.inputs = { host, hostVersion: hostPackage.version, plugin, pluginVersion: pluginPackage.version, entry: entries[0], entrySha256: entryHash, sourceCommit: '9680a800cd86f9f0d84b4255c8db15dabe0a1a2b', artifactRun: '51617089183', provenanceNote: 'Caller must verify the artifact comes from the named successful run; package labels alone do not authenticate provenance.' };
  const config = structuredClone(installedConfig);
  config.plugins ??= {};
  config.plugins.entries ??= {};
  config.plugins.entries.sms = { ...config.plugins.entries.sms, enabled: true };
  config.plugins.allow = [...new Set([...(config.plugins.allow ?? []), 'sms'])];
  config.channels ??= {};
  config.channels.sms = { ...config.channels.sms, enabled: true, provider: 'signalwire', accountSid: project, authToken: apiToken,
    signalwireSpaceUrl: 'preflight-fixture.signalwire.com', webhookSigningKey: signingKey,
    fromNumber: '+12505550199', webhookPath, publicWebhookUrl: publicUrl, dmPolicy: 'disabled' };
  // Preserve every installer field except the explicitly intended enablement settings.
  for (const [key, value] of Object.entries(installedConfig.plugins ?? {})) {
    if (key !== 'entries' && key !== 'allow') assert.deepEqual(config.plugins[key], value, 'Installer plugin field changed: ' + key);
  }
  for (const [key, value] of Object.entries(installedConfig.plugins?.entries?.sms ?? {})) {
    if (key !== 'enabled') assert.deepEqual(config.plugins.entries.sms[key], value, 'Installer SMS grant/provenance field changed: ' + key);
  }
  assert.deepEqual(config.security, installedConfig.security, 'Installer security policy changed');
  assert.equal(await readFile(configPath, 'utf8'), installedConfigText, 'Config changed during merge preparation');
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  check('isolated-config', { dummyCredentialsOnly: true, inheritedCredentialEnvironment: false, pluginInstallPath: plugin, installerProvenanceAndCapabilitiesPreserved: true, loadPathOverrideAdded: false });

  const first = await startGateway();
  const form = { AccountSid: project, MessageSid: 'preflight-' + randomUUID(), MessageStatus: 'queued' };
  for (const [name, signature] of [['missing-signature', undefined], ['wrong-signature', 'invalid-fixture-signature']]) {
    const response = await request('POST', form, signature);
    assert.equal(response.status, 403, name); assert.equal(response.accepted, null, name);
    assert.match(response.body, /Invalid signature/); check(name, response);
  }
  const otherProject = { ...form, AccountSid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
  const ignored = await request('POST', otherProject, sign(otherProject));
  assert.equal(ignored.status, 200); assert.equal(ignored.accepted, null); check('signed-wrong-project-ignored', ignored);
  const accepted = await request('POST', form, sign(form));
  assert.equal(accepted.status, 200); assert.equal(accepted.accepted, 'durable');
  await waitForLog(first, 'SMS delivery observation queued recorded for message ' + form.MessageSid);
  check('signed-status-durably-accepted', accepted);
  await stopGateway(first);
  assert.equal(first.forced, false, 'First Gateway required SIGKILL');
  assert.ok(first.code === 0 || first.signal === 'SIGTERM', 'Unexpected Gateway exit ' + first.code + '/' + first.signal);
  const files = await stateInventory(state);
  assert.ok(files.some((file) => file.bytes > 0), 'No persisted SQLite state file found after shutdown');
  check('persistent-storage-created', { files });

  const second = await startGateway();
  assert.notEqual(first.child.pid, second.child.pid);
  const duplicate = await request('POST', form, sign(form));
  assert.equal(duplicate.status, 200); assert.equal(duplicate.accepted, 'durable');
  await waitForLog(second, 'SMS delivery callback ignored duplicate for message ' + form.MessageSid);
  assert.ok(!second.log.includes('SMS delivery observation queued recorded for message ' + form.MessageSid), 'Callback was re-created instead of restored');
  check('restart-restores-deduplication', { ...duplicate, differentProcess: true });
  const delivered = { ...form, MessageStatus: 'delivered' };
  const updated = await request('POST', delivered, sign(delivered));
  assert.equal(updated.status, 200); assert.equal(updated.accepted, 'durable');
  await waitForLog(second, 'SMS delivery observation delivered recorded for message ' + form.MessageSid);
  check('post-restart-storage-writable', updated);
  await stopGateway(second);
  assert.equal(second.forced, false, 'Second Gateway required SIGKILL');
  assert.ok(second.code === 0 || second.signal === 'SIGTERM', 'Unexpected Gateway exit ' + second.code + '/' + second.signal);
  evidence.outcome = 'passed';
} catch (error) {
  evidence.error = tail(error?.stack ?? error, 18000);
  evidence.failureClass = /trust|trusted|provenance|permission|policy|denied|refus/i.test(evidence.error + sessions.map((session) => session.log).join('')) ? 'possible-host-policy-or-trust-blocker-see-exact-diagnostics' : 'harness-or-product-failure-see-exact-diagnostics';
  process.exitCode = 1;
} finally {
  for (const session of sessions) {
    try { await stopGateway(session); } catch (error) { evidence.cleanupError = tail(error); evidence.outcome = 'failed'; process.exitCode = 1; }
    evidence.processes.push({ pid: session.child.pid, exitCode: session.code, signal: session.signal, forcedKill: session.forced, logTail: tail(session.log) });
  }
  evidence.finishedAt = new Date().toISOString();
  if (process.env.SMS_PREFLIGHT_OUTPUT_DIR) {
    try {
      assert.ok(isAbsolute(process.env.SMS_PREFLIGHT_OUTPUT_DIR), 'SMS_PREFLIGHT_OUTPUT_DIR must be absolute');
      await mkdir(process.env.SMS_PREFLIGHT_OUTPUT_DIR, { recursive: true });
      await writeFile(join(process.env.SMS_PREFLIGHT_OUTPUT_DIR, 'configured-startup.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
    } catch (error) { evidence.outputError = tail(error); evidence.outcome = 'failed'; process.exitCode = 1; }
  }
  console.log(JSON.stringify(evidence, null, 2));
}
