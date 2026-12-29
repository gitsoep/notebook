const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { WebSocket } = require('ws');

const root = path.join(__dirname, '..');

function messageOfType(socket, type, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onMessage = (raw) => {
      const message = JSON.parse(raw);
      if (message.type !== type || !predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => onError(new Error(`Socket closed before ${type}`));
    socket.on('message', onMessage);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

test('history and attachments survive more than 500 notes, new notes, and restarts', { timeout: 15000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-history-'));
  let child;
  let socket;
  async function stop() {
    if (socket) {
      socket.terminate();
      socket = null;
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await Promise.all(['server.js', 'auth.js'].map((name) => fs.copyFile(path.join(root, name), path.join(dir, name))));
  const data = path.join(dir, 'data');
  const uploads = path.join(data, 'uploads');
  await fs.mkdir(uploads, { recursive: true });
  const original = Array.from({ length: 600 }, (_, i) => ({
    id: `note-${i}`, author: 'history-admin', text: `Historical note ${i}`, ts: Date.UTC(2026, 9, 1) + i,
  }));
  original[0].file = { id: 'old-attachment', name: 'old.txt', type: 'text/plain', size: 7 };
  await fs.writeFile(path.join(uploads, 'old-attachment'), 'keep me');
  await fs.writeFile(path.join(data, 'notes.json'), JSON.stringify(original));

  async function start() {
    // Bind an ephemeral loopback port without touching the real application's data or listener.
    child = spawn(process.execPath, ['-e', `
      const http = require('node:http');
      const listen = http.Server.prototype.listen;
      http.Server.prototype.listen = function () {
        return listen.call(this, 0, '127.0.0.1', () => process.send(this.address().port));
      };
      require(${JSON.stringify(path.join(dir, 'server.js'))});
    `], {
      env: {
        ...process.env, NODE_PATH: path.join(root, 'node_modules'),
        ADMIN_USERNAME: 'history-admin', ADMIN_PASSWORD: 'history-test-password', COOKIE_SECURE: '0',
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    const port = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Server exited (${code}): ${errors}`)));
    });
    const login = await fetch(`http://127.0.0.1:${port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'history-admin', password: 'history-test-password' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
    return messageOfType(socket, 'welcome');
  }

  const welcome = await start();
  assert.deepEqual(welcome.notes, original);
  assert.equal(await fs.readFile(path.join(uploads, 'old-attachment'), 'utf8'), 'keep me');
  const received = messageOfType(socket, 'note', (message) => !message.note.system);
  socket.send(JSON.stringify({ type: 'note', text: 'New note after 600 historical notes' }));
  const added = await received;
  assert.equal(added.note.text, 'New note after 600 historical notes');
  await stop();
  const saved = JSON.parse(await fs.readFile(path.join(data, 'notes.json'), 'utf8'));
  assert.deepEqual(saved.filter((note) => !note.system), [...original, added.note]);

  const restarted = await start();
  assert.deepEqual(restarted.notes.filter((note) => !note.system), [...original, added.note]);
  assert.equal(await fs.readFile(path.join(uploads, 'old-attachment'), 'utf8'), 'keep me');

  const deleted = messageOfType(socket, 'note-deleted');
  socket.send(JSON.stringify({ type: 'delete-note', id: original[0].id }));
  assert.equal((await deleted).id, original[0].id);
  await stop();
  const afterDelete = JSON.parse(await fs.readFile(path.join(data, 'notes.json'), 'utf8'));
  assert.deepEqual(afterDelete.filter((note) => !note.system), [...original.slice(1), added.note]);
  const afterDeleteRestart = await start();
  assert.deepEqual(afterDeleteRestart.notes.filter((note) => !note.system), [...original.slice(1), added.note]);
  await assert.rejects(fs.stat(path.join(uploads, 'old-attachment')), { code: 'ENOENT' });
});
