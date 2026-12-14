import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A package that imports its own name resolves to itself, as a dependency
// that only the package itself is in range for: a freeze keeps a lock or pin
// of its scope to another version, which any other install replaces, and a
// top-level pin is the lock of the root alone.

const cdn = 'https://ga.jspm.io/';
const pkg = version => `${cdn}npm:own-name-pkg@${version}/`;
const main = version => `${pkg(version)}index.js`;
const loader = `${pkg('2.0.0')}loader.js`;
const app = `${cdn}npm:own-name-app@1.0.0/`;

async function generate({ imports, scopes }, run, opts) {
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    resolutions: { 'own-name-app': '1.0.0' },
    inputMap: { imports: { 'own-name-app': `${app}index.js`, ...imports }, scopes },
    ...opts
  });
  for (const version of ['1.0.0', '2.0.0'])
    generator.setVirtualSourceData(pkg(version), {
      'package.json': JSON.stringify({
        name: 'own-name-pkg',
        version,
        exports: { '.': './index.js', './loader': './loader.js' }
      }),
      'index.js': 'export {};',
      'loader.js': `import 'own-name-pkg';`
    });
  generator.setVirtualSourceData(app, {
    'package.json': JSON.stringify({ name: 'own-name-app', version: '1.0.0' }),
    'index.js': `import '${loader}';`
  });
  await run(generator);
  return generator.getMap();
}

const ownName = map =>
  new ImportMap({ map, mapUrl: 'about:blank' }).resolve('own-name-pkg', loader);
const link = generator => generator.link('own-name-app');
const install = generator => generator.install();

// A link keeps the lock of the scope, and the output map gives itself back
for (const flattenScopes of [true, false]) {
  const map = await generate(
    { scopes: { [pkg('2.0.0')]: { 'own-name-pkg': main('1.0.0') } } },
    link,
    {
      flattenScopes
    }
  );
  assert.strictEqual(ownName(map), main('1.0.0'));
  assert.deepStrictEqual(await generate(map, link, { flattenScopes }), map);
}

// As it does the pin of a flattened scope
assert.strictEqual(
  ownName(await generate({ scopes: { [cdn]: { 'own-name-pkg': main('1.0.0') } } }, link)),
  main('1.0.0')
);

// The lock of the scope is ahead of the pin of a flattened scope
{
  const map = await generate(
    {
      scopes: {
        [cdn]: { 'own-name-pkg': main('1.0.0') },
        [pkg('2.0.0')]: { 'own-name-pkg': main('2.0.0') }
      }
    },
    link
  );
  assert.strictEqual(ownName(map), main('2.0.0'));
  assert.deepStrictEqual(await generate(map, link), map);
}

// An install replaces the lock, as one that is out of range
assert.strictEqual(
  ownName(
    await generate({ scopes: { [pkg('2.0.0')]: { 'own-name-pkg': main('1.0.0') } } }, install)
  ),
  main('2.0.0')
);

// A top-level pin is not a lock of the scope
assert.strictEqual(
  ownName(await generate({ imports: { 'own-name-pkg': main('1.0.0') } }, link)),
  main('2.0.0')
);

// The root package is the scope of the top-level pins, so one of its own name
// is its lock, which an install keeps as any top-level lock
for (const run of [generator => generator.link('./entry.js'), install]) {
  const root = 'file:///own-name-root/';
  const pinned = `${cdn}npm:own-name-root@1.0.0/`;
  const generator = new Generator({
    mapUrl: root,
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    inputMap: { imports: { 'own-name-root': `${pinned}index.js` } }
  });
  const pjson = JSON.stringify({ name: 'own-name-root', version: '1.0.0', exports: './index.js' });
  generator.setVirtualSourceData(root, {
    'package.json': pjson,
    'index.js': 'export {};',
    'entry.js': `import 'own-name-root';`
  });
  generator.setVirtualSourceData(pinned, { 'package.json': pjson, 'index.js': 'export {};' });
  await run(generator);
  assert.strictEqual(generator.getMap().imports['own-name-root'], `${pinned}index.js`);
}
