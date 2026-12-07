import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A flattened scope can pin the subpaths of a package at more than one version.
// The one lock of an importing package cannot hold those, so its pins are split
// into that lock and the custom mappings of the pins of the other versions,
// whatever the order of its imports. An update takes those mappings along.

const cdn = 'https://ga.jspm.io/';
const importer = `${cdn}npm:flattened-pins-importer@1.0.0/`;
const subpaths = ['addDays', 'differenceInDays', 'subMonths'];
const pinned = (version, subpath) => `${cdn}npm:date-fns@${version}/esm/${subpath}/index.js`;
const prefixAndExact = exact => ({
  'date-fns/': `${cdn}npm:date-fns@2.28.0/`,
  [`date-fns/${exact}`]: pinned('2.30.0', exact)
});

// Runs an operation on a generator of the importer, whose later imports
// resolve only once its first has, for the output map
async function generate(opts, { range = '^2.0.0', order, imports = {} }, scopes, run) {
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    // The importer is not published, so an update holds it at its version
    resolutions: { 'flattened-pins-importer': '1.0.0' },
    ...opts,
    inputMap: {
      imports: { 'flattened-pins-importer': `${importer}index.js`, ...imports },
      scopes
    }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'flattened-pins-importer',
      version: '1.0.0',
      exports: { '.': './index.js', './other': './other.js' },
      dependencies: { 'date-fns': range }
    }),
    'other.js': `import './other-dep.js';`,
    'other-dep.js': 'export {};',
    'index.js': `import '${order[0]}';\nimport './later.js';`,
    'later.js': order
      .slice(1)
      .map(specifier => `import '${specifier}';`)
      .join('\n')
  });
  await run(generator);
  return generator.getMap();
}

function assertVersions(map, versions, message) {
  const resolver = new ImportMap({ map, mapUrl: 'about:blank' });
  for (const [specifier, version] of Object.entries(versions)) {
    const resolved = resolver.resolve(specifier, `${importer}index.js`);
    assert.ok(
      resolved.startsWith(`${cdn}npm:date-fns@${version}/`),
      `${specifier} at ${resolved}, expected ${version} ${message}`
    );
  }
}

const link = generator => generator.link('flattened-pins-importer');
const imports = order => order.map(subpath => `date-fns/${subpath}`);

for (const inputPins of [true, false]) {
  for (const flattenScopes of [true, false]) {
    const opts = { inputPins, flattenScopes };

    // The exact pin of a first, middle and last import over a prefix pin
    for (const exact of subpaths) {
      const importerOpts = { order: imports(subpaths) };
      const map = await generate(opts, importerOpts, { [cdn]: prefixAndExact(exact) }, link);
      assertVersions(
        map,
        Object.fromEntries(
          subpaths.map(subpath => [`date-fns/${subpath}`, subpath === exact ? '2.30.0' : '2.28.0'])
        ),
        JSON.stringify({ ...opts, exact })
      );
      // Linking the output map again gives the same map
      assert.deepStrictEqual(await generate(opts, importerOpts, map.scopes, link), map);
    }

    // A retained pin that is not imported does not reach the output map
    {
      const map = await generate(
        opts,
        { order: imports(['addDays', 'subMonths']) },
        {
          [cdn]: {
            ...prefixAndExact('addDays'),
            'date-fns/differenceInDays': pinned('2.29.0', 'differenceInDays')
          }
        },
        link
      );
      assertVersions(map, { 'date-fns/addDays': '2.30.0', 'date-fns/subMonths': '2.28.0' }, '');
      assert.ok(!JSON.stringify(map).includes('2.29.0'), JSON.stringify({ ...opts, map }));
    }

    // A retained pin comes before a top-level mapping of its specifier, as the
    // mapping of a scope does, whatever the order of the imports
    for (const order of [
      ['subMonths', 'addDays'],
      ['addDays', 'subMonths']
    ]) {
      const map = await generate(
        opts,
        {
          order: imports(order),
          imports: {
            'date-fns': `${cdn}npm:date-fns@2.30.0/esm/index.js`,
            'date-fns/addDays': pinned('2.28.0', 'addDays')
          }
        },
        {
          [cdn]: {
            'date-fns/subMonths': pinned('2.29.0', 'subMonths'),
            'date-fns/addDays': pinned('2.30.0', 'addDays')
          }
        },
        link
      );
      assertVersions(
        map,
        { 'date-fns/addDays': '2.30.0', 'date-fns/subMonths': '2.29.0' },
        JSON.stringify({ ...opts, order })
      );
    }

    // An import that no pin matches resolves through the lock, which is taken
    // from the pin of the most specific subpath, in any position
    for (const order of [
      ['differenceInDays', 'addDays', 'subMonths'],
      ['addDays', 'differenceInDays', 'subMonths'],
      ['subMonths', 'differenceInDays', 'addDays'],
      ['addDays', 'subMonths', 'differenceInDays']
    ]) {
      const importerOpts = { order: imports(order) };
      const scopes = {
        [cdn]: {
          'date-fns/addDays': pinned('2.30.0', 'addDays'),
          'date-fns/subMonths': pinned('2.28.0', 'subMonths')
        }
      };
      const versions = {
        'date-fns/addDays': '2.30.0',
        'date-fns/differenceInDays': '2.28.0',
        'date-fns/subMonths': '2.28.0'
      };
      const message = JSON.stringify({ ...opts, order });
      const map = await generate(opts, importerOpts, scopes, link);
      assertVersions(map, versions, message);
      assert.deepStrictEqual(await generate(opts, importerOpts, map.scopes, link), map);

      // An install keeps the pins in the range of the importer, and the split
      // holds over the operations that follow on the same generator
      const installed = await generate(opts, importerOpts, scopes, async generator => {
        await generator.install('flattened-pins-importer');
        assertVersions(generator.getMap(), versions, `installed ${message}`);
        await link(generator);
        assertVersions(generator.getMap(), versions, `linked after the install ${message}`);
        await generator.install('flattened-pins-importer');
      });
      assertVersions(installed, versions, `installed after the link ${message}`);
    }

    // The lock of a pin holds an import that no pin matches in any position,
    // over another version of the package in the map
    for (const order of [
      ['addDays', 'differenceInDays'],
      ['differenceInDays', 'addDays']
    ]) {
      const map = await generate(
        opts,
        { order: imports(order) },
        {
          [cdn]: {
            'date-fns/addDays': pinned('2.28.0', 'addDays'),
            'date-fns-latest/': `${cdn}npm:date-fns@2.30.0/`
          }
        },
        link
      );
      assertVersions(
        map,
        { 'date-fns/addDays': '2.28.0', 'date-fns/differenceInDays': '2.28.0' },
        JSON.stringify({ ...opts, order })
      );
    }
  }
}

// An update takes the importer to the latest version of its range, over its
// split pins, also when it follows a link on the same generator, and a link
// after it keeps the update
for (const inputMapFallbacks of [true, 'semver-compatible']) {
  for (const exact of subpaths) {
    for (const update of [
      generator => generator.update(),
      async generator => {
        await link(generator);
        assertVersions(
          generator.getMap(),
          Object.fromEntries(
            subpaths.map(subpath => [
              `date-fns/${subpath}`,
              subpath === exact ? '2.29.0' : '2.28.0'
            ])
          ),
          'after the link'
        );
        await generator.update();
      },
      async generator => {
        await generator.update();
        await link(generator);
        await generator.link('flattened-pins-importer/other');
      }
    ]) {
      const map = await generate(
        { inputMapFallbacks },
        { order: imports(subpaths) },
        {
          [cdn]: {
            'date-fns/': `${cdn}npm:date-fns@2.28.0/`,
            [`date-fns/${exact}`]: pinned('2.29.0', exact)
          }
        },
        update
      );
      assertVersions(
        map,
        Object.fromEntries(subpaths.map(subpath => [`date-fns/${subpath}`, '2.30.0'])),
        JSON.stringify({ inputMapFallbacks, exact })
      );
    }
  }
}

// An install does not take a pin that is out of the range of the importer
{
  const map = await generate(
    {},
    { order: ['date-fns', 'date-fns/addDays'] },
    {
      [cdn]: {
        'date-fns': `${cdn}npm:date-fns@1.30.1/index.js`,
        'date-fns/': `${cdn}npm:date-fns@2.28.0/`
      }
    },
    generator => generator.install()
  );
  assertVersions(map, { 'date-fns': '2.28.0', 'date-fns/addDays': '2.28.0' }, 'installed');
}

// An install replaces a retained pin that is out of the range of the importer,
// which a link before it had kept
{
  const map = await generate(
    {},
    { range: '^2.29.0', order: imports(['addDays', 'subMonths']) },
    {
      [cdn]: {
        'date-fns/': `${cdn}npm:date-fns@2.29.0/`,
        'date-fns/addDays': pinned('2.28.0', 'addDays')
      }
    },
    async generator => {
      await link(generator);
      assertVersions(
        generator.getMap(),
        { 'date-fns/addDays': '2.28.0', 'date-fns/subMonths': '2.29.0' },
        'linked'
      );
      await generator.install();
    }
  );
  assertVersions(
    map,
    { 'date-fns/addDays': '2.29.0', 'date-fns/subMonths': '2.29.0' },
    'installed after the link'
  );
}

// Only the pins in the range of the importer are split when the fallbacks are
// to be semver compatible
{
  const map = await generate(
    { inputMapFallbacks: 'semver-compatible' },
    { range: '^2.29.0', order: imports(subpaths) },
    {
      [cdn]: {
        'date-fns/': `${cdn}npm:date-fns@2.28.0/`,
        'date-fns/addDays': pinned('2.29.0', 'addDays'),
        'date-fns/subMonths': pinned('2.30.0', 'subMonths')
      }
    },
    link
  );
  assertVersions(
    map,
    {
      'date-fns/addDays': '2.29.0',
      'date-fns/differenceInDays': '2.30.0',
      'date-fns/subMonths': '2.30.0'
    },
    'semver compatible'
  );
}

// A retained pin gives the version of its package, and resolves its export for
// the environment of the generator as the lock does
{
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    resolutions: { 'flattened-pins-importer': '1.0.0' },
    inputMap: {
      imports: { 'flattened-pins-importer': `${importer}index.js` },
      scopes: {
        [cdn]: {
          react: `${cdn}npm:react@18.2.0/dev.index.js`,
          'react/jsx-runtime': `${cdn}npm:react@18.3.1/dev.jsx-runtime.js`
        }
      }
    }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'flattened-pins-importer',
      version: '1.0.0',
      exports: './index.js',
      dependencies: { react: '^18.0.0' }
    }),
    'index.js': `import 'react';\nimport 'react/jsx-runtime';`
  });
  await link(generator);
  const resolver = new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' });
  assert.strictEqual(
    resolver.resolve('react', `${importer}index.js`),
    `${cdn}npm:react@18.2.0/index.js`
  );
  assert.strictEqual(
    resolver.resolve('react/jsx-runtime', `${importer}index.js`),
    `${cdn}npm:react@18.3.1/jsx-runtime.js`
  );
}

// An install replaces the out of range lock of the importer's own scope by
// its in range pins, as a fixed point
for (const own of [pinned('2.28.0', 'addDays'), `${cdn}npm:date-fns@1.30.1/add_days/index.js`]) {
  const importerOpts = { range: '^2.29.0', order: imports(['addDays', 'differenceInDays']) };
  const install = generator => generator.install();
  const map = await generate(
    {},
    importerOpts,
    {
      [importer]: { 'date-fns/addDays': own },
      [cdn]: {
        'date-fns/': `${cdn}npm:date-fns@2.29.0/`,
        'date-fns/differenceInDays': pinned('2.30.0', 'differenceInDays')
      }
    },
    install
  );
  assertVersions(
    map,
    { 'date-fns/addDays': '2.29.0', 'date-fns/differenceInDays': '2.30.0' },
    `installed over ${own}`
  );
  assert.deepStrictEqual(await generate({}, importerOpts, map.scopes, install), map);
}
