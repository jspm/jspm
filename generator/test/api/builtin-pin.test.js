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

// Top-level pin, with the input map as pins and as a lockfile
for (const inputPins of [undefined, false]) {
  const generator = new Generator({
    ...opts,
    inputPins,
    inputMap: { imports: { string_decoder: stringDecoder } }
  });
  await generator.link('string_decoder');
  assert.strictEqual(generator.getMap().imports.string_decoder, stringDecoder);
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
