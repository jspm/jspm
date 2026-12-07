import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// The scope of a package encloses the packages nested under it, so its custom
// mappings apply to them as well.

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

// A custom mapping of the package scope applies to a nested package
{
  const generator = new Generator({
    ...opts,
    inputMap: { scopes: { './': { shared: './custom-shared.js' } } }
  });
  await generator.link('app');
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url('./custom-shared.js'));
  assert.strictEqual(
    resolve(generator, 'shared', './node_modules/dep/index.js'),
    url('./custom-shared.js')
  );
}

// As does one of a scope between the two, which is traced in place of the
// package and stays in its scope through a round trip
for (const flattenScopes of [true, false]) {
  const link = async inputMap => {
    const generator = new Generator({ ...opts, flattenScopes, inputMap });
    const { staticDeps } = await generator.link('app');
    assert.ok(staticDeps.includes(url('./custom-shared.js')));
    assert.strictEqual(
      resolve(generator, 'shared', './main.js'),
      url('./node_modules/shared/index.js')
    );
    assert.strictEqual(
      resolve(generator, 'shared', './node_modules/dep/index.js'),
      url('./custom-shared.js')
    );
    return generator.getMap();
  };
  const map = await link({ scopes: { './node_modules/': { shared: './custom-shared.js' } } });
  assert.strictEqual(map.scopes['./node_modules/'].shared, './custom-shared.js');
  assert.strictEqual(map.scopes['./node_modules/dep/']?.shared, undefined);
  assert.deepStrictEqual(await link(map), map);
}

// A pin of the nested package stays ahead of it, through scope flattening
for (const flattenScopes of [true, false]) {
  const generator = new Generator({
    ...opts,
    flattenScopes,
    inputMap: {
      scopes: {
        './': { shared: './custom-shared.js' },
        './node_modules/dep/': { shared: './node_modules/shared/index.js' }
      }
    }
  });
  await generator.link('app');
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url('./custom-shared.js'));
  assert.strictEqual(
    resolve(generator, 'shared', './node_modules/dep/index.js'),
    url('./node_modules/shared/index.js')
  );
}

// A custom resolution made for a module of the package is not such a mapping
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

// A top-level import takes no lock from a scope, so a pin of the package scope
// leaves it its custom top-level mapping, where a scoped link resolves the pin
for (const scopedLink of [false, true]) {
  const generator = new Generator({
    ...opts,
    scopedLink,
    inputMap: {
      imports: { shared: './custom-shared.js' },
      scopes: { './': { shared: './node_modules/shared/index.js' } }
    }
  });
  const { staticDeps } = await generator.link('./main.js');
  const target = scopedLink ? './node_modules/shared/index.js' : './custom-shared.js';
  assert.ok(staticDeps.includes(url(target)));
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url(target));
}

// The package "imports" of the package are not custom mappings, for a nested
// package without an entry of its own to take
for (const [inputMap, target] of [
  [{ scopes: { './': { '#utils': './utils.js' } } }, 'app'],
  [{ imports: { '#utils': './utils.js' } }, './main.js']
]) {
  const generator = new Generator({ ...opts, inputMap });
  await generator.link(target);
  assert.strictEqual(resolve(generator, '#utils', './main.js'), url('./utils.js'));
  assert.strictEqual(
    resolve(generator, '#utils', './node_modules/dep/index.js'),
    url('./node_modules/dep/utils.js')
  );
}

// A custom resolution for a top-level module is for the top-level imports
{
  const generator = new Generator({
    ...opts,
    customResolver: (specifier, parentUrl) =>
      specifier === 'shared' && parentUrl === url('./main.js') ? './custom-shared.js' : undefined
  });
  await generator.link('./main.js');
  assert.strictEqual(resolve(generator, 'shared', './main.js'), url('./custom-shared.js'));
  assert.strictEqual(
    resolve(generator, 'shared', './node_modules/dep/index.js'),
    url('./node_modules/shared/index.js')
  );
}
