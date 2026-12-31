import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const jspmBin = fileURLToPath(new URL('../jspm.js', import.meta.url));

let dir: string;
let origin: string;
let server: ReturnType<typeof spawn>;

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jspm-serve-'));
  const app = path.join(dir, 'app');
  await fs.mkdir(path.join(app, 'src', 'a&b #1'), { recursive: true });
  await fs.mkdir(path.join(dir, 'app-sibling'));
  await fs.mkdir(path.join(dir, 'config'));
  await fs.writeFile(path.join(app, 'package.json'), '{"name":"app"}');
  await fs.writeFile(path.join(app, 'index.html'), '<h1>app</h1>');
  await fs.writeFile(path.join(app, 'src', 'a.ts'), 'export const a: number = 1;\n');
  await fs.writeFile(path.join(app, 'src', 'a&b #1.js'), '');
  await fs.writeFile(path.join(dir, 'app-sibling', 'file.txt'), 'sibling');

  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  origin = `http://localhost:${port}`;

  server = spawn(
    process.execPath,
    [
      '--no-warnings',
      '--experimental-strip-types',
      jspmBin,
      'serve',
      '--static',
      '--port',
      String(port)
    ],
    {
      cwd: app,
      env: { ...process.env, JSPM_USER_CONFIG_DIR: path.join(dir, 'config') },
      stdio: 'ignore'
    }
  );

  for (let i = 0; i < 300; i++) {
    try {
      await fetch(`${origin}/index.html`);
      return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error('jspm serve did not start');
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('serve - encoded dot segments do not leave the served directory', async () => {
  const res = await fetch(`${origin}/..%2fapp-sibling/file.txt`);
  assert.strictEqual(res.status, 404);
  assert.notStrictEqual(await res.text(), 'sibling');
});

it('serve - the request path is normalized before it is served', async () => {
  const res = await fetch(`${origin}/%3Cb%3Ex%2f..%2f`, { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(res.headers.get('location'), '/index.html');

  const listing = await fetch(`${origin}/src/missing%2f..%2f`);
  assert.strictEqual(listing.status, 200);
  assert(!(await listing.text()).includes('missing'));
});

it('serve - directory listing escapes names and encodes links', async () => {
  const html = await (await fetch(`${origin}/src/`)).text();
  assert(html.includes('<span class="name">a&amp;b #1.js</span>'));
  assert(html.includes('href="/src/a%26b%20%231.js"'));
  assert(html.includes('<span class="name">a&amp;b #1/</span>'));
  assert(html.includes('href="/src/a%26b%20%231/"'));

  const nested = await fetch(`${origin}/src/a%26b%20%231`, { redirect: 'manual' });
  assert.strictEqual(nested.status, 301);
  assert.strictEqual(nested.headers.get('location'), '/src/a%26b%20%231/');

  const nestedHtml = await (await fetch(`${origin}/src/a%26b%20%231/`)).text();
  assert(nestedHtml.includes('<span class="path-current">a&amp;b #1</span>'));
  assert(nestedHtml.includes('<a href="/src/" class="path-link">src</a>'));
});

it('serve - same-origin endpoints do not grant cross-origin reads', async () => {
  const map = await fetch(`${origin}/src/a.ts.map`);
  assert.strictEqual(map.status, 200);
  assert.deepStrictEqual((await map.json()).sourcesContent, ['export const a: number = 1;\n']);
  assert.strictEqual(map.headers.get('access-control-allow-origin'), null);

  const devtools = await fetch(`${origin}/.well-known/appspecific/com.chrome.devtools.json`);
  assert.strictEqual(devtools.status, 200);
  assert.strictEqual(devtools.headers.get('access-control-allow-origin'), null);
});
