import { Generator } from '@jspm/generator';
import { ImportMap } from '@jspm/import-map';
import assert from 'assert';

// A flattened scope can pin the subpaths of a package at more than one version.
// The one lock of an importing package cannot hold those, so each of its
// subpath imports resolves through its own pin, whatever their order.

const importer = 'https://ga.jspm.io/npm:flattened-pins-importer@1.0.0/';
const subpaths = ['addDays', 'differenceInDays', 'subMonths'];
const pinned = (version, subpath) =>
  `https://ga.jspm.io/npm:date-fns@${version}/esm/${subpath}/index.js`;

// Links the importer through the pins, checks the version of each of its
// imports, and that linking the output map again gives the same map
async function link(opts, order, pins, versions) {
  const linkMap = async inputMap => {
    const generator = new Generator({
      mapUrl: 'about:blank',
      defaultProvider: 'jspm.io',
      env: ['production', 'browser', 'module'],
      ...opts,
      inputMap
    });
    generator.setVirtualSourceData(importer, {
      'package.json': JSON.stringify({
        name: 'flattened-pins-importer',
        version: '1.0.0',
        exports: './index.js',
        dependencies: { 'date-fns': '^2.0.0' }
      }),
      // The later imports resolve only once the first has
      'index.js': `import 'date-fns/${order[0]}';\nimport './later.js';`,
      'later.js': order
        .slice(1)
        .map(subpath => `import 'date-fns/${subpath}';`)
        .join('\n')
    });
    await generator.link('flattened-pins-importer');
    return generator.getMap();
  };

  const map = await linkMap({
    imports: { 'flattened-pins-importer': `${importer}index.js` },
    scopes: { 'https://ga.jspm.io/': pins }
  });
  const resolver = new ImportMap({ map, mapUrl: 'about:blank' });
  for (const [subpath, version] of Object.entries(versions)) {
    assert.strictEqual(
      resolver.resolve(`date-fns/${subpath}`, `${importer}index.js`),
      pinned(version, subpath),
      `date-fns/${subpath} with ${JSON.stringify({ ...opts, order, pins })}`
    );
  }
  assert.deepStrictEqual(await linkMap(map), map);
}

for (const inputPins of [true, false]) {
  for (const flattenScopes of [true, false]) {
    // The exact pin of a first, middle and last import over a prefix pin
    for (const exact of subpaths) {
      await link(
        { inputPins, flattenScopes },
        subpaths,
        {
          'date-fns/': 'https://ga.jspm.io/npm:date-fns@2.28.0/',
          [`date-fns/${exact}`]: pinned('2.30.0', exact)
        },
        Object.fromEntries(
          subpaths.map(subpath => [subpath, subpath === exact ? '2.30.0' : '2.28.0'])
        )
      );
    }

    // An import that no pin matches takes an install of its own, whose lock
    // for the importer does not take over the pinned imports
    for (const order of [
      ['differenceInDays', 'addDays', 'subMonths'],
      ['addDays', 'differenceInDays', 'subMonths'],
      ['addDays', 'subMonths', 'differenceInDays']
    ]) {
      await link(
        { inputPins, flattenScopes },
        order,
        {
          'date-fns/addDays': pinned('2.30.0', 'addDays'),
          'date-fns/subMonths': pinned('2.28.0', 'subMonths')
        },
        { addDays: '2.30.0', subMonths: '2.28.0' }
      );
    }
  }
}
