import { Generator } from '@jspm/generator';
import assert from 'assert';

const site = 'https://site.com/';
const files = {
  'package.json': '{}',
  'app.js': `import './a.js'; import './dep.js';`,
  'dep.js': `import './a.js';`,
  'a.js': 'export default "a";',
  'b.js': 'export default "b";'
};

// A URL mapping of the input map that the trace follows is part of the generated map
for (const [opts, parentUrl] of [
  [{ inputPins: false }],
  [{ inputPins: false, scopedLink: true }],
  // a parent that is not the map URL
  [{ inputPins: false }, `${site}page.html`]
]) {
  const generator = new Generator({
    env: ['production', 'browser'],
    inputMap: { imports: { [`${site}a.js`]: `${site}b.js` } },
    ...opts
  });
  generator.setVirtualSourceData(site, files);
  const { staticDeps } = await generator.link(`${site}app.js`, parentUrl);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}app.js`, `${site}b.js`, `${site}dep.js`]);
  assert.deepStrictEqual(generator.getMap(), {
    imports: { [`${site}a.js`]: `${site}b.js` }
  });
}

// The second importer of a mapped URL follows the mapping with input pins as well
{
  const generator = new Generator({
    env: ['production', 'browser'],
    inputMap: { imports: { [`${site}a.js`]: `${site}b.js` } }
  });
  generator.setVirtualSourceData(site, files);
  const { staticDeps } = await generator.link(`${site}app.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}app.js`, `${site}b.js`, `${site}dep.js`]);
  assert.deepStrictEqual(generator.getMap(), {
    imports: { [`${site}a.js`]: `${site}b.js` }
  });
}

// A URL that the resolver completes is mapped in the same way, for each of its importers
for (const inputPins of [true, false]) {
  const generator = new Generator({ env: ['production', 'browser'], inputPins });
  generator.setVirtualSourceData(site, {
    'package.json': '{}',
    'app.js': `import './x'; import './dep.js';`,
    'dep.js': `import './x';`,
    'x.js': 'export default "x";'
  });
  const { staticDeps } = await generator.link(`${site}app.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}app.js`, `${site}dep.js`, `${site}x.js`]);
  assert.deepStrictEqual(generator.getMap(), { imports: { [`${site}x`]: `${site}x.js` } });
}

// A URL mapping in a scope of the input map only applies to the importers in that scope.
// Flattening is covered by @jspm/import-map, which the browser tests load as published.
for (const inputPins of [true, false]) {
  const generator = new Generator({
    env: ['production', 'browser'],
    inputPins,
    flattenScopes: false,
    inputMap: { scopes: { [`${site}sub/`]: { [`${site}a.js`]: `${site}b.js` } } }
  });
  generator.setVirtualSourceData(site, {
    ...files,
    'app.js': `import './a.js'; import './sub/x.js';`,
    'sub/x.js': `import '../a.js';`
  });
  const { staticDeps } = await generator.link(`${site}app.js`);
  assert.deepStrictEqual(staticDeps.sort(), [
    `${site}a.js`,
    `${site}app.js`,
    `${site}b.js`,
    `${site}sub/x.js`
  ]);
  assert.deepStrictEqual(generator.getMap(), {
    scopes: { [`${site}sub/`]: { [`${site}a.js`]: `${site}b.js` } }
  });
}
