import { Generator, setFetch } from '@jspm/generator';
import assert from 'assert';

// Requests under this origin are answered from the table: a string is a 200
// body, a number is a status, 'throw' is a failed request, and anything
// else is a 404
const site = 'https://unreadable.test/';
const responses = {};
// Packages on the JSPM CDN that failed to build, as answered for a build that
// just failed and for one already recorded as failed, and one that is unavailable
const buildFailed = 'https://ga.jspm.io/npm:jspm-test-build-failed@1.0.0/';
const buildFailedRecorded = 'https://ga.jspm.io/npm:jspm-test-build-failed-recorded@1.0.0/';
const unavailable = 'https://ga.jspm.io/npm:jspm-test-unavailable@1.0.0/';
setFetch(async (url, init) => {
  if (url.startsWith(buildFailed)) return new Response('build failed', { status: 500 });
  if (url.startsWith(buildFailedRecorded))
    return new Response('Build failed: jspm-test-build-failed-recorded@1.0.0\n', { status: 500 });
  if (url.startsWith(unavailable)) return new Response('', { status: 500 });
  if (!url.startsWith(site)) return fetch(url, init);
  const response = responses[url.slice(site.length)];
  if (response === 'throw') throw new TypeError('fetch failed');
  if (typeof response === 'number') return new Response('', { status: response });
  if (response === undefined) return new Response('', { status: 404 });
  return new Response(response, {
    headers: { 'content-type': url.endsWith('.json') ? 'application/json' : 'text/javascript' }
  });
});

let id = 0;
async function link(source, pkg, pkgUrl) {
  const base = `case${id++}/`;
  responses[`${base}package.json`] = '{}';
  responses[`${base}app.js`] = source;
  for (const [name, response] of Object.entries(pkg)) responses[`${base}pkg/${name}`] = response;
  const calls = [];
  const generator = new Generator({
    env: ['production', 'browser'],
    // the responses below are not to be read from, or left in, the fetch cache
    cache: false,
    fetchRetries: 0,
    resolutions: { pkg: pkgUrl ?? `${site}${base}pkg/` },
    onUnresolved(specifier, parentUrl, error) {
      calls.push(error.code);
      return true;
    }
  });
  let error;
  try {
    await generator.link(`${site}${base}app.js`);
  } catch (e) {
    error = e;
  }
  return { calls, error };
}

// A package main or subpath that is known not to exist is offered
for (const source of [`import 'pkg';`, `import 'pkg/feature';`]) {
  const { calls, error } = await link(source, {});
  assert.strictEqual(error, undefined);
  assert.deepStrictEqual(calls, ['MODULE_NOT_FOUND']);
}
{
  const { calls, error } = await link(`import 'pkg';`, { 'package.json': '{ "main": "main.js" }' });
  assert.strictEqual(error, undefined);
  assert.deepStrictEqual(calls, ['MODULE_NOT_FOUND']);
}

// A package whose package.json could not be read is not known to lack the module
for (const response of [500, 503, 'throw']) {
  for (const source of [`import 'pkg';`, `import 'pkg/feature';`]) {
    const { calls, error } = await link(source, { 'package.json': response });
    assert.ok(error, `${source} with package.json ${response}`);
    assert.strictEqual(error.code, undefined);
    assert.deepStrictEqual(calls, []);
  }
}

// Nor is a package main that could not be read
for (const response of [503, 'throw']) {
  const { calls, error } = await link(`import 'pkg';`, {
    'package.json': '{ "main": "main.js" }',
    'main.js': response
  });
  assert.ok(error, `main.js ${response}`);
  assert.strictEqual(error.code, undefined);
  assert.deepStrictEqual(calls, []);
}

// Nor a module itself
for (const response of [503, 'throw']) {
  const { calls, error } = await link(`import './pkg/mod.js';`, { 'mod.js': response });
  assert.ok(error, `mod.js ${response}`);
  assert.deepStrictEqual(calls, []);
}

// Nor what a module below a package.json that could not be read imports by name
for (const response of [500, 'throw']) {
  const { calls, error } = await link(`import './pkg/mod.js';`, {
    'package.json': response,
    'mod.js': `import '#x';`,
    'x.js': 'export default 1;'
  });
  assert.ok(error, `#x with package.json ${response}`);
  assert.strictEqual(error.code, undefined);
  assert.deepStrictEqual(calls, []);
}

// A package that the JSPM CDN reports as failed to build is known not to be there,
// unlike one that it fails to serve
for (const source of [`import 'pkg';`, `import 'pkg/feature';`]) {
  for (const pkgUrl of [buildFailed, buildFailedRecorded]) {
    const { calls, error } = await link(source, {}, pkgUrl);
    assert.strictEqual(error, undefined);
    assert.deepStrictEqual(calls, ['PACKAGE_BUILD_FAILED']);
  }
  {
    const { calls, error } = await link(source, {}, unavailable);
    assert.ok(error);
    assert.strictEqual(error.code, undefined);
    assert.deepStrictEqual(calls, []);
  }
}

// As the root of an operation it rejects with the same code
for (const pkgUrl of [buildFailed, buildFailedRecorded]) {
  const generator = new Generator({ cache: false, fetchRetries: 0, resolutions: { pkg: pkgUrl } });
  await assert.rejects(generator.install('pkg'), { code: 'PACKAGE_BUILD_FAILED' });
}
