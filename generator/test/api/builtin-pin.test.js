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
const safeBuffer = 'https://ga.jspm.io/npm:safe-buffer@5.2.1/index.js';
const buffer = 'https://ga.jspm.io/npm:buffer@6.0.3/index.js';
const lodash = 'https://ga.jspm.io/npm:lodash@4.17.21/lodash.js';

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

// A pin in a flattened scope is not kept, as its scope is not read for it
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
  const { imports, scopes } = generator.getMap();
  assert.deepStrictEqual(imports, { 'safe-buffer': safeBuffer });
  assert.deepStrictEqual(Object.keys(scopes), ['https://ga.jspm.io/']);
  assert.deepStrictEqual(Object.keys(scopes['https://ga.jspm.io/']), ['buffer']);
  assert.ok(scopes['https://ga.jspm.io/'].buffer.startsWith('https://ga.jspm.io/npm:@jspm/core@'));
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

// An update of the name leaves the pin as given, having no lock to update
{
  const inputMap = { imports: { string_decoder: stringDecoder } };
  const generator = new Generator({ ...opts, inputMap });
  await generator.update('string_decoder');
  assert.strictEqual(generator.getMap().imports.string_decoder, stringDecoder);

  const all = new Generator({ ...opts, inputMap });
  await all.update();
  assert.deepStrictEqual(all.getMap(), generator.getMap());

  await assert.rejects(generator.update('buffer'), /No "imports" package entry/);
}

// A pin of the polyfill itself is the builtin resolution
{
  const polyfill = 'https://ga.jspm.io/npm:@jspm/core@2.0.1/nodelibs/browser/buffer.js';
  const generator = new Generator({
    ...opts,
    inputMap: { imports: { buffer: polyfill } }
  });
  await generator.link('buffer');
  assert.deepStrictEqual(generator.getMap().imports, { buffer: polyfill });
}
