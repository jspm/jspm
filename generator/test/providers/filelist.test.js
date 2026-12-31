import { getFileList } from '@jspm/generator';
import assert from 'assert';

const pkg = { registry: 'npm', name: 'lit', version: '3.1.0' };

// jspm.io lists its build of the package, including the chunks it generated
{
  const files = await getFileList(pkg);
  assert.ok(files.has('index.js'));
  assert.ok(files.has('package.json'));
  assert.ok(files.has('decorators/custom-element.js'));
  assert.ok(!files.has('index.d.ts'));
  assert.deepStrictEqual(
    files,
    await getFileList('https://ga.jspm.io/npm:lit@3.1.0/decorators/custom-element.js')
  );

  const chunked = await getFileList({
    registry: 'npm',
    name: '@google/model-viewer',
    version: '3.3.0'
  });
  assert.ok([...chunked].some(file => file.startsWith('_/')));
}

// jsdelivr and unpkg list the package as published
{
  const jsdelivr = await getFileList(pkg, { provider: 'jsdelivr' });
  assert.ok(jsdelivr.has('index.js'));
  assert.ok(jsdelivr.has('index.d.ts'));
  assert.ok(jsdelivr.has('development/index.js'));
  assert.deepStrictEqual(jsdelivr, await getFileList(pkg, { provider: 'unpkg' }));
  assert.deepStrictEqual(jsdelivr, await getFileList('https://unpkg.com/lit@3.1.0/'));
}

// a package the provider does not have
const missing = { registry: 'npm', name: 'lit', version: '0.0.0-none' };
await assert.rejects(getFileList(missing), /Unable to fetch/);
assert.strictEqual(await getFileList(missing, { provider: 'jsdelivr' }), undefined);
assert.strictEqual(await getFileList(missing, { provider: 'unpkg' }), undefined);
