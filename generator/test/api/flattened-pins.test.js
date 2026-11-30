import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A flattened scope can pin the subpaths of a package at more than one version.
// The one lock of an importing package cannot hold those, so a freeze operation
// resolves each of its subpath imports through its own pin, whatever their
// order. Installs and updates keep one lock for the importer.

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
async function generate(opts, { range = '^2.0.0', order }, scopes, run) {
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    // The importer is not published, so an update holds it at its version
    resolutions: { 'flattened-pins-importer': '1.0.0' },
    ...opts,
    inputMap: { imports: { 'flattened-pins-importer': `${importer}index.js` }, scopes }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'flattened-pins-importer',
      version: '1.0.0',
      exports: './index.js',
      dependencies: { 'date-fns': range }
    }),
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

    // An import that no pin matches takes an install of its own in any
    // position, and its lock for the importer does not take over the pinned
    // imports, nor do their pins lock it
    for (const order of [
      ['differenceInDays', 'addDays', 'subMonths'],
      ['addDays', 'differenceInDays', 'subMonths'],
      ['subMonths', 'differenceInDays', 'addDays'],
      ['addDays', 'subMonths', 'differenceInDays']
    ]) {
      const importerOpts = { order: imports(order) };
      const map = await generate(
        opts,
        importerOpts,
        {
          [cdn]: {
            'date-fns/addDays': pinned('2.30.0', 'addDays'),
            'date-fns/subMonths': pinned('2.28.0', 'subMonths')
          }
        },
        link
      );
      assertVersions(
        map,
        {
          'date-fns/addDays': '2.30.0',
          'date-fns/differenceInDays': '2.30.0',
          'date-fns/subMonths': '2.28.0'
        },
        JSON.stringify({ ...opts, order })
      );
      assert.deepStrictEqual(await generate(opts, importerOpts, map.scopes, link), map);
    }
  }
}

// An update takes the importer to the latest version of its range, over its
// split pins, also when it follows a link on the same generator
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

// An install replaces the out of range lock of the importer's own scope by
// the first in range pin for all of its imports, as a fixed point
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
    { 'date-fns/addDays': '2.29.0', 'date-fns/differenceInDays': '2.29.0' },
    `installed over ${own}`
  );
  assert.deepStrictEqual(await generate({}, importerOpts, map.scopes, install), map);
}
