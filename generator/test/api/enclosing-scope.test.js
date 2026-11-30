import { Generator } from '@jspm/generator';
import assert from 'assert';

// A custom mapping in a scope enclosing the importer's package applies to that
// importer, ahead of the builtin it would otherwise resolve to:
for (const inputPins of [true, false]) {
  const generator = new Generator({
    mapUrl: import.meta.url,
    defaultProvider: 'jspm.io',
    env: ['production', 'browser'],
    flattenScopes: false,
    inputPins,
    inputMap: {
      scopes: {
        'https://ga.jspm.io/': {
          process: './local/shim/empty.js'
        }
      }
    }
  });

  await generator.install('debug@4.4.0');

  const json = generator.getMap();
  assert.strictEqual(
    json.scopes['https://ga.jspm.io/npm:debug@4.4.0/'].process,
    './local/shim/empty.js'
  );
  assert.ok(!JSON.stringify(json).includes('@jspm/core'));
}
