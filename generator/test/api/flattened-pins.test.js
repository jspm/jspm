import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A flattened scope can pin the subpaths of a package at more than one version.
// A pin speaks for the specifiers it matches, where the one lock of an
// importing package speaks for the whole package. So the pins are split into
// that lock, which only the pin of the package itself gives, and the retained
// pins of its subpaths, which stand for their own subpaths, whatever the order
// of the imports. An update takes the retained pins along.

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

    // The pin of a specifier in the flattened scope comes before a top-level
    // mapping of it, as the map resolves it for an importer under that scope,
    // whether the pin is retained or the lock, and whatever the order of the
    // imports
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
      const locked = await generate(
        opts,
        {
          order: imports(order),
          imports: {
            'date-fns': `${cdn}npm:date-fns@2.29.0/esm/index.js`,
            'date-fns/addDays': pinned('2.28.0', 'addDays')
          }
        },
        { [cdn]: { 'date-fns/addDays': pinned('2.30.0', 'addDays') } },
        link
      );
      assertVersions(
        locked,
        { 'date-fns/addDays': '2.30.0', 'date-fns/subMonths': '2.29.0' },
        JSON.stringify({ ...opts, order })
      );
    }

    // A retained prefix pin resolves through the exports of its version
    {
      const map = await generate(
        opts,
        { order: ['date-fns', 'date-fns/addDays'] },
        {
          [cdn]: {
            'date-fns': `${cdn}npm:date-fns@2.29.0/esm/index.js`,
            'date-fns/': `${cdn}npm:date-fns@2.28.0/`
          }
        },
        link
      );
      const resolver = new ImportMap({ map, mapUrl: 'about:blank' });
      assert.strictEqual(
        resolver.resolve('date-fns', `${importer}index.js`),
        `${cdn}npm:date-fns@2.29.0/esm/index.js`
      );
      assert.strictEqual(
        resolver.resolve('date-fns/addDays', `${importer}index.js`),
        pinned('2.28.0', 'addDays')
      );
    }

    // A pin speaks only for the specifiers it matches, so a pin of a subpath or
    // of the subpaths of a package does not lock the package itself. Its import
    // resolves as it does without the pin, here to the top-level lock, in
    // either order of the imports, for a link and for an install
    for (const pins of [
      { 'date-fns/addDays': pinned('2.30.0', 'addDays') },
      { 'date-fns/': `${cdn}npm:date-fns@2.30.0/` }
    ]) {
      for (const order of [
        ['date-fns', 'date-fns/addDays'],
        ['date-fns/addDays', 'date-fns']
      ]) {
        for (const run of [link, generator => generator.install('flattened-pins-importer')]) {
          const map = await generate(
            opts,
            { order, imports: { 'date-fns': `${cdn}npm:date-fns@2.29.0/esm/index.js` } },
            { [cdn]: pins },
            run
          );
          assertVersions(
            map,
            { 'date-fns': '2.29.0', 'date-fns/addDays': '2.30.0' },
            JSON.stringify({ ...opts, pins, order, run: run === link ? 'link' : 'install' })
          );
        }
      }
    }

    // An import that no pin matches takes an install of its own by the range
    // of the importer, here the highest version of the map in it, in any
    // position, and its lock does not take over the pinned imports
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
        'date-fns/differenceInDays': '2.30.0',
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

    // The pin of a subpath does not lock an import that no pin matches, nor
    // does that import's lock take over the pinned subpath, in either order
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
        { 'date-fns/addDays': '2.28.0', 'date-fns/differenceInDays': '2.30.0' },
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

// A retained pin resolves its export by the conditions of the importing
// module, as the lock does
{
  const dual = version => ({
    'package.json': JSON.stringify({
      name: 'flattened-pins-dual',
      version,
      exports: {
        '.': { require: './index.cjs', default: './index.mjs' },
        './x': { require: './x.cjs', default: './x.mjs' }
      }
    }),
    'index.cjs': 'module.exports = 1;',
    'index.mjs': 'export default 1;',
    'x.cjs': 'module.exports = 2;',
    'x.mjs': 'export default 2;'
  });
  const generator = new Generator({
    mapUrl: 'about:blank',
    defaultProvider: 'jspm.io',
    env: ['production', 'browser', 'module'],
    resolutions: { 'flattened-pins-importer': '1.0.0' },
    inputMap: {
      imports: { 'flattened-pins-importer': `${importer}index.js` },
      scopes: {
        [cdn]: {
          'flattened-pins-dual': `${cdn}npm:flattened-pins-dual@1.0.0/index.cjs`,
          'flattened-pins-dual/x': `${cdn}npm:flattened-pins-dual@1.1.0/x.cjs`
        }
      }
    }
  });
  generator.setVirtualSourceData(importer, {
    'package.json': JSON.stringify({
      name: 'flattened-pins-importer',
      version: '1.0.0',
      exports: { '.': './index.js', './index.js!cjs': './index.js' },
      dependencies: { 'flattened-pins-dual': '^1.0.0' }
    }),
    'index.js': `import 'flattened-pins-dual/x';`
  });
  for (const version of ['1.0.0', '1.1.0'])
    generator.setVirtualSourceData(`${cdn}npm:flattened-pins-dual@${version}/`, dual(version));
  await link(generator);
  assert.strictEqual(
    new ImportMap({ map: generator.getMap(), mapUrl: 'about:blank' }).resolve(
      'flattened-pins-dual/x',
      `${importer}index.js`
    ),
    `${cdn}npm:flattened-pins-dual@1.1.0/x.cjs`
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
