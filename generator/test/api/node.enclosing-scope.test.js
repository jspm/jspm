import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// The scope of a package encloses the packages nested under it, without being
// a scope of mappings for them.

const mapUrl = new URL('./local/enclosing/', import.meta.url);
const opts = { mapUrl, defaultProvider: 'nodemodules' };
const url = path => new URL(path, mapUrl).href;
const resolve = (generator, specifier, parent) =>
  new ImportMap({ map: generator.getMap(), mapUrl }).resolve(specifier, url(parent));

// Package "imports" resolve in their own package through a round trip
for (const flattenScopes of [true, false]) {
  const generator = new Generator({ ...opts, flattenScopes });
  await generator.link('app');
  const map = generator.getMap();
  assert.strictEqual(resolve(generator, '#utils', './main.js'), url('./utils.js'));
  assert.strictEqual(
    resolve(generator, '#utils', './node_modules/dep/index.js'),
    url('./node_modules/dep/utils.js')
  );

  const roundTrip = new Generator({ ...opts, flattenScopes, inputMap: map });
  await roundTrip.link('app');
  assert.deepStrictEqual(roundTrip.getMap(), map);
}

// A custom mapping of the package scope does not apply to a nested package
{
  const generator = new Generator({
    ...opts,
    inputMap: { scopes: { './': { shared: './custom-shared.js' } } }
  });
  await generator.link('app');
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url('./custom-shared.js'));
  assert.strictEqual(
    resolve(generator, 'shared', './node_modules/dep/index.js'),
    url('./node_modules/shared/index.js')
  );
}

// Nor does a custom resolution made for a module of the package
{
  const generator = new Generator({
    ...opts,
    customResolver: (specifier, parentUrl) =>
      specifier === 'shared' && parentUrl === url('./main.js') ? './custom-shared.js' : undefined
  });
  await generator.link('app');
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url('./custom-shared.js'));
  assert.strictEqual(
    resolve(generator, 'shared', './node_modules/dep/index.js'),
    url('./node_modules/shared/index.js')
  );
}
