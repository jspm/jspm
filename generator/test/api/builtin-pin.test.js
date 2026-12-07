import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A pin of a Node.js builtin name to a package of its own is kept, where the
// name otherwise resolves to its @jspm/core polyfill.

const opts = {
  mapUrl: 'about:blank',
  defaultProvider: 'jspm.io',
  env: ['production', 'browser', 'module']
};

const stringDecoder = 'https://ga.jspm.io/npm:string_decoder@1.3.0/lib/string_decoder.js';
const safeBufferScope = 'https://ga.jspm.io/npm:safe-buffer@5.2.1/';
const safeBuffer = `${safeBufferScope}index.js`;
const coreUtilIs = 'https://ga.jspm.io/npm:core-util-is@1.0.3/lib/util.js';
const buffer = 'https://ga.jspm.io/npm:buffer@6.0.3/index.js';
const lodash = 'https://ga.jspm.io/npm:lodash@4.17.21/lodash.js';
const readableStream = 'https://ga.jspm.io/npm:readable-stream@3.6.2/readable-browser.js';
const core = 'https://ga.jspm.io/npm:@jspm/core@';
const polyfill = `${core}2.0.1/nodelibs/browser/buffer.js`;

// Top-level pin, with the input map as pins and as a lockfile, where the
// output map gives itself back as an input map
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: { imports: { string_decoder: stringDecoder } }
  });
  await generator.link('string_decoder');
  assert.strictEqual(generator.getMap().imports.string_decoder, stringDecoder);

  const relinked = new Generator({ ...opts, inputPins, inputMap: generator.getMap() });
  await relinked.link('string_decoder');
  assert.deepStrictEqual(relinked.getMap(), generator.getMap());
}

// Package scope pin, traced into the dependencies of the pinned package
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: {
      imports: { 'safe-buffer': safeBuffer },
      scopes: { 'https://ga.jspm.io/npm:safe-buffer@5.2.1/': { buffer } }
    }
  });
  await generator.link('safe-buffer');
  const map = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  assert.strictEqual(map.resolve('safe-buffer'), safeBuffer);
  assert.strictEqual(map.resolve('buffer', safeBuffer), buffer);
  assert.ok(map.resolve('base64-js', buffer).startsWith('https://ga.jspm.io/npm:base64-js@1.'));
}

// Without scope flattening the package scope pin is given back as it was
for (const inputPins of [undefined, false]) {
  const scoped = { ...opts, inputPins, flattenScopes: false };
  const generator = new Generator({
    ...scoped,
    inputMap: {
      imports: { 'safe-buffer': safeBuffer },
      scopes: { 'https://ga.jspm.io/npm:safe-buffer@5.2.1/': { buffer } }
    }
  });
  await generator.link('safe-buffer');
  assert.strictEqual(
    generator.getMap().scopes['https://ga.jspm.io/npm:safe-buffer@5.2.1/'].buffer,
    buffer
  );

  const relinked = new Generator({ ...scoped, inputMap: generator.getMap() });
  await relinked.link('safe-buffer');
  assert.deepStrictEqual(relinked.getMap(), generator.getMap());
}

// Scope flattening leaves the package scope pin in its scope, where hoisting
// it would give it to every package of the origin, so the pin is given back
// as it was and a package installed over the output resolves the builtin
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: {
      imports: { 'safe-buffer': safeBuffer },
      scopes: { [safeBufferScope]: { buffer } }
    }
  });
  await generator.link('safe-buffer');
  const { scopes } = generator.getMap();
  assert.strictEqual(scopes[safeBufferScope].buffer, buffer);
  assert.strictEqual(scopes['https://ga.jspm.io/'].buffer, undefined);

  const relinked = new Generator({ ...opts, inputPins, inputMap: generator.getMap() });
  await relinked.link('safe-buffer');
  assert.deepStrictEqual(relinked.getMap(), generator.getMap());

  const installed = new Generator({ ...opts, inputPins, inputMap: generator.getMap() });
  await installed.install('core-util-is@1.0.3');
  const map = new ImportMap({ map: installed.getMap(), mapUrl: 'about:blank' });
  assert.ok(map.resolve('buffer', coreUtilIs).startsWith(core));
}

// A pin written in a flattened scope is for every package under it
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: {
      imports: { 'safe-buffer': safeBuffer },
      scopes: { 'https://ga.jspm.io/': { buffer } }
    }
  });
  await generator.link('safe-buffer');
  const map = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  assert.strictEqual(map.resolve('buffer', safeBuffer), buffer);
}

// The scope pin of a package that an update moves on from is pruned
{
  const scope = 'https://ga.jspm.io/npm:safe-buffer@5.1.0/';
  const generator = new Generator({
    ...opts,
    inputMap: {
      imports: { 'safe-buffer': `${scope}index.js` },
      scopes: { [scope]: { buffer } }
    }
  });
  await generator.update('safe-buffer');
  const json = generator.getMap();
  assert.strictEqual(json.imports['safe-buffer'], safeBuffer);
  assert.deepStrictEqual(Object.keys(json.scopes), ['https://ga.jspm.io/']);
  assert.ok(json.scopes['https://ga.jspm.io/'].buffer.startsWith(core));
}

// The entry of a scope is ahead of a top-level pin, as the map resolves it
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: {
      imports: { buffer, 'safe-buffer': safeBuffer },
      scopes: { 'https://ga.jspm.io/': { buffer: polyfill } }
    }
  });
  await generator.link(['buffer', 'safe-buffer']);
  const map = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  assert.strictEqual(map.resolve('buffer'), buffer);
  assert.strictEqual(map.resolve('buffer', safeBuffer), polyfill);
}

// A top-level pin resolves the import of a package with no entry of its own
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { string_decoder: stringDecoder } }
  });
  await generator.install('readable-stream@3.6.2');
  const map = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  assert.strictEqual(map.resolve('string_decoder'), stringDecoder);
  assert.strictEqual(map.resolve('string_decoder', readableStream), stringDecoder);
}

// A freeze install keeps the pin, where an install of its name resolves the
// name again as the builtin
{
  const inputMap = { imports: { string_decoder: stringDecoder } };
  const frozen = new Generator({ ...opts, inputMap });
  await frozen.install('string_decoder', 'freeze');
  assert.strictEqual(frozen.getMap().imports.string_decoder, stringDecoder);

  const installed = new Generator({ ...opts, inputMap });
  await installed.install('string_decoder');
  assert.ok(installed.getMap().imports.string_decoder.startsWith(core));
}

// An uninstall removes the pin, by its name or a prefix of it
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { string_decoder: stringDecoder, lodash } }
  });
  await generator.uninstall('string_decoder');
  assert.deepStrictEqual(generator.getMap(), { imports: { lodash } });
}
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { 'fs/promises': lodash } }
  });
  await generator.uninstall('fs/');
  assert.deepStrictEqual(generator.getMap(), {});
}

// The pin has no lock to update, as any custom mapping
{
  const inputMap = { imports: { string_decoder: stringDecoder, lodash } };
  const generator = new Generator({ ...opts, inputMap });
  await generator.update();
  assert.strictEqual(generator.getMap().imports.string_decoder, stringDecoder);

  await assert.rejects(generator.update('string_decoder'), /No "imports" package entry/);
}

// A pin of the polyfill itself is the builtin resolution
{
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { buffer: polyfill } }
  });
  await generator.link('buffer');
  assert.deepStrictEqual(generator.getMap().imports, { buffer: polyfill });
}
