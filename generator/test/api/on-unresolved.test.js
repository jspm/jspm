import { Generator, lookup } from '@jspm/generator';
import assert from 'assert';

const site = 'https://site.com/';
const files = {
  'package.json': '{}',
  'app.js': `
    import './dep.js';
    import './bad-again.js';
    import './missing.js';
    import './bad.js';
    import 'bun:test';
    import('./missing-dynamic.js');
  `,
  'dep.js': `import './missing.js'; export default 1;`,
  'bad-again.js': `import './bad.js';`,
  'bad.js': 'import {{{ from "x";',
  'empty.js': 'export default {};',
  'empty-missing-dep.js': `import './missing-too.js';`
};

function createGenerator(onUnresolved, opts) {
  const calls = [];
  const generator = new Generator({
    env: ['production', 'browser'],
    onUnresolved(specifier, parentUrl, error) {
      calls.push({ specifier, parentUrl, code: error.code });
      return onUnresolved(specifier, parentUrl, error);
    },
    ...opts
  });
  generator.setVirtualSourceData(site, files);
  return { generator, calls };
}

// Without a decision the first failure rejects with its own error
for (const decision of [undefined, false, null]) {
  const { generator, calls } = createGenerator(() => decision);
  let error;
  await assert.rejects(generator.link(`${site}dep.js`), e => ((error = e), true));
  assert.strictEqual(error.code, 'MODULE_NOT_FOUND');
  assert.deepStrictEqual(calls, [
    { specifier: './missing.js', parentUrl: `${site}dep.js`, code: 'MODULE_NOT_FOUND' }
  ]);
}

// true leaves the import out and continues, asking once per import, and
// once per URL for a URL import, whichever of its importers is visited first
for (const inputPins of [true, false]) {
  const { generator, calls } = createGenerator(() => true, { inputPins });
  const { staticDeps, dynamicDeps } = await generator.link(`${site}app.js`);
  assert.deepStrictEqual(staticDeps.sort(), [
    `${site}app.js`,
    `${site}bad-again.js`,
    `${site}dep.js`
  ]);
  assert.deepStrictEqual(dynamicDeps, []);
  assert.deepStrictEqual(generator.getMap(), {});
  assert.deepStrictEqual(
    calls
      .map(({ specifier, parentUrl, code }) => `${new URL(specifier, parentUrl)} ${code}`)
      .sort(),
    [
      'bun:test UNSUPPORTED_SCHEME',
      `${site}bad.js MODULE_PARSE_ERROR`,
      `${site}missing-dynamic.js MODULE_NOT_FOUND`,
      `${site}missing.js MODULE_NOT_FOUND`
    ]
  );

  // an import is only decided once
  calls.length = 0;
  await generator.link(`${site}dep.js`);
  assert.deepStrictEqual(calls, []);
}

// A URL is the resolution of the import, resolved to the map URL, and is traced
for (const inputPins of [true, false]) {
  const { generator, calls } = createGenerator(
    (specifier, parentUrl) => (parentUrl === `${site}dep.js` ? './empty.js' : true),
    { mapUrl: site, inputPins }
  );
  const { staticDeps } = await generator.link(`${site}dep.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}dep.js`, `${site}empty.js`]);
  // a URL import is mapped by the URL it resolves to
  assert.deepStrictEqual(generator.getMap(), { imports: { './missing.js': './empty.js' } });
  assert.strictEqual(calls.length, 1);
}

// The imports of a replacement are offered in turn, but its own failure rejects
{
  const { generator, calls } = createGenerator((specifier, parentUrl) =>
    parentUrl === `${site}dep.js` ? `${site}empty-missing-dep.js` : true
  );
  const { staticDeps } = await generator.link(`${site}dep.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}dep.js`, `${site}empty-missing-dep.js`]);
  assert.deepStrictEqual(calls, [
    { specifier: './missing.js', parentUrl: `${site}dep.js`, code: 'MODULE_NOT_FOUND' },
    {
      specifier: './missing-too.js',
      parentUrl: `${site}empty-missing-dep.js`,
      code: 'MODULE_NOT_FOUND'
    }
  ]);
}
{
  const { generator, calls } = createGenerator(() => `${site}missing-replacement.js`);
  await assert.rejects(generator.link(`${site}dep.js`), /missing-replacement\.js/);
  assert.strictEqual(calls.length, 1);
}

// Explicit targets and custom resolver errors always reject
{
  const { generator, calls } = createGenerator(() => true);
  await assert.rejects(generator.link(`${site}missing.js`), { code: 'MODULE_NOT_FOUND' });
  await assert.rejects(generator.link('bun:test'), { code: 'UNSUPPORTED_SCHEME' });
  assert.deepStrictEqual(calls, []);
}
{
  const { generator, calls } = createGenerator(() => true, {
    customResolver(specifier) {
      if (specifier === './missing.js') throw new Error('custom');
    }
  });
  await assert.rejects(generator.link(`${site}dep.js`), /Custom resolver error/);
  assert.deepStrictEqual(calls, []);
}

// Node.js builtins without a browser module, and packages and exports that do not exist
{
  const builtins = {
    'package.json': '{}',
    'app.js': `
      import 'node:fs';
      import 'node:test';
      import 'node:test/reporters';
      import 'node:readline/promises';
      import 'node:trace_events';
      import '@jspm/core/nope';
      import 'this-package-does-not-exist-jspm';
      import '@invalid';
    `
  };
  const core = `https://ga.jspm.io/npm:@jspm/core@${(await lookup('@jspm/core')).resolved.version}/`;

  // left out, to fail at their own import site
  {
    const { generator, calls } = createGenerator(() => true);
    generator.setVirtualSourceData(site, builtins);
    await generator.link(`${site}app.js`);
    assert.deepStrictEqual(generator.getMap(), {
      imports: { 'node:fs': `${core}nodelibs/browser/fs.js` }
    });
    assert.deepStrictEqual(calls.map(({ specifier }) => specifier).sort(), [
      '@invalid',
      '@jspm/core/nope',
      'node:readline/promises',
      'node:test',
      'node:test/reporters',
      'node:trace_events',
      'this-package-does-not-exist-jspm'
    ]);
    assert.ok(calls.every(({ code }) => code === 'MODULE_NOT_FOUND'));
  }

  // or stubbed by an empty module
  {
    const { generator } = createGenerator(specifier =>
      specifier.startsWith('node:') ? `${core}nodelibs/@empty.js` : true
    );
    generator.setVirtualSourceData(site, builtins);
    await generator.link(`${site}app.js`);
    assert.deepStrictEqual(generator.getMap(), {
      imports: {
        'node:fs': `${core}nodelibs/browser/fs.js`,
        'node:readline/promises': `${core}nodelibs/@empty.js`,
        'node:test': `${core}nodelibs/@empty.js`,
        'node:test/reporters': `${core}nodelibs/@empty.js`,
        'node:trace_events': `${core}nodelibs/@empty.js`
      }
    });
  }
}

// A map with replacements is an input map that needs no further decisions
for (const opts of [{}, { inputPins: false, scopedLink: true }]) {
  const { generator } = createGenerator(() => './empty.js', { mapUrl: site, ...opts });
  await generator.link(`${site}dep.js`);
  const map = generator.getMap();
  assert.deepStrictEqual(map, { imports: { './missing.js': './empty.js' } });

  const { generator: roundtrip, calls } = createGenerator(() => false, {
    mapUrl: site,
    inputMap: map,
    ...opts
  });
  const { staticDeps } = await roundtrip.link(`${site}dep.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}dep.js`, `${site}empty.js`]);
  assert.deepStrictEqual(roundtrip.getMap(), map);
  assert.deepStrictEqual(calls, []);
}

// A replacement of a scheme that cannot be fetched is a mapping like any other
for (const opts of [{}, { inputPins: false, scopedLink: true }]) {
  const { generator, calls } = createGenerator(() => './empty.js', { mapUrl: site, ...opts });
  generator.setVirtualSourceData(site, {
    ...files,
    'scheme.js': `import 'bun:test'; import './scheme-dep.js';`,
    'scheme-dep.js': `import 'bun:test';`
  });
  await generator.link(`${site}scheme.js`);
  const map = generator.getMap();
  assert.deepStrictEqual(map, { imports: { 'bun:test': './empty.js' } });
  assert.strictEqual(calls.length, 1);

  const { generator: roundtrip, calls: roundtripCalls } = createGenerator(() => false, {
    mapUrl: site,
    inputMap: map,
    ...opts
  });
  roundtrip.setVirtualSourceData(site, {
    ...files,
    'scheme.js': `import 'bun:test'; import './scheme-dep.js';`,
    'scheme-dep.js': `import 'bun:test';`
  });
  await roundtrip.link(`${site}scheme.js`);
  assert.deepStrictEqual(roundtrip.getMap(), map);
  assert.deepStrictEqual(roundtripCalls, []);
}

// A replacement that fails leaves no mapping behind
{
  const { generator } = createGenerator(() => `${site}missing-replacement.js`);
  await assert.rejects(generator.link(`${site}dep.js`));
  assert.deepStrictEqual(generator.getMap(), {});
}

// A URL ending in "/" is a prefix mapping, so cannot be replaced by a module
{
  const { generator } = createGenerator(() => `${site}empty.js`);
  generator.setVirtualSourceData(site, { ...files, 'slash.js': `import './dir/';` });
  await assert.rejects(generator.link(`${site}slash.js`), /ending in "\/"/);
}

// An empty string is not a URL
{
  const { generator } = createGenerator(() => '');
  await assert.rejects(generator.link(`${site}dep.js`), { code: 'MODULE_NOT_FOUND' });
}

// Virtual sources may use any scheme
{
  const generator = new Generator({ env: ['production', 'browser'] });
  generator.setVirtualSourceData('memory://app/', { 'x.js': 'export default 1;' });
  generator.setVirtualSourceData(site, { ...files, 'memory.js': `import 'memory://app/x.js';` });
  const { staticDeps } = await generator.link(`${site}memory.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}memory.js`, 'memory://app/x.js']);
}

// Overlapping operations share the decision of an import
{
  const { generator, calls } = createGenerator(() => true);
  await Promise.all([generator.link(`${site}dep.js`), generator.link(`${site}app.js`)]);
  assert.strictEqual(calls.filter(({ parentUrl }) => parentUrl === `${site}dep.js`).length, 1);
}

// A URL import has one replacement, whichever of its importers the hook answers for
for (const inputPins of [true, false]) {
  let replacements = 0;
  const { generator, calls } = createGenerator(() => `./e${++replacements}.js`, {
    mapUrl: site,
    inputPins
  });
  generator.setVirtualSourceData(site, {
    'package.json': '{}',
    'app.js': `import './gone.js'; import './d1.js'; import './d2.js'; import './d3.js';`,
    'd1.js': `import './gone.js';`,
    'd2.js': `import './gone.js';`,
    'd3.js': `import './gone.js';`,
    'e1.js': 'export default 1;',
    'e2.js': 'export default 2;'
  });
  const { staticDeps } = await generator.link(`${site}app.js`);
  assert.strictEqual(calls.length, 1);
  assert.ok(staticDeps.includes(`${site}e1.js`) && !staticDeps.includes(`${site}e2.js`));
  assert.deepStrictEqual(generator.getMap(), { imports: { './gone.js': './e1.js' } });
}

// An error of the hook rejects as its own error
{
  const { generator } = createGenerator(() => {
    throw new Error('hook failure');
  });
  await assert.rejects(generator.link(`${site}dep.js`), /onUnresolved error.*hook failure/);
}

// A mapping of the URL for an importer comes before the decision of that URL,
// whichever of its importers is visited first
for (const inputPins of [true, false]) {
  for (const decision of [true, './empty.js']) {
    for (const scopedFirst of [false, true]) {
      const { generator } = createGenerator(() => decision, {
        mapUrl: site,
        inputPins,
        flattenScopes: false,
        inputMap: { scopes: { './sub/': { './gone.js': './real.js' } } }
      });
      generator.setVirtualSourceData(site, {
        'package.json': '{}',
        'app.js': `import './gone.js'; import './sub/in.js';`,
        'sub/in.js': `import '../gone.js';`,
        'real.js': 'export default 1;',
        'empty.js': 'export default {};'
      });
      if (scopedFirst) await generator.link(`${site}sub/in.js`);
      const { staticDeps } = await generator.link(`${site}app.js`);
      const replaced = decision !== true;
      assert.deepStrictEqual(
        staticDeps.sort(),
        [
          `${site}app.js`,
          ...(replaced ? [`${site}empty.js`] : []),
          `${site}real.js`,
          `${site}sub/in.js`
        ],
        `${inputPins} ${decision} ${scopedFirst}`
      );
      assert.deepStrictEqual(
        generator.getMap(),
        {
          ...(replaced ? { imports: { './gone.js': './empty.js' } } : {}),
          scopes: { './sub/': { './gone.js': './real.js' } }
        },
        `${inputPins} ${decision} ${scopedFirst}`
      );
    }
  }
}

// A mapping whose target fails is decided for that mapping, in its scope,
// and not for the importers that the URL itself resolves for
for (const inputPins of [true, false]) {
  for (const decision of [true, './empty.js']) {
    const { generator, calls } = createGenerator(() => decision, {
      mapUrl: site,
      inputPins,
      flattenScopes: false,
      inputMap: { scopes: { './sub/': { './a.js': './v-missing.js' } } }
    });
    generator.setVirtualSourceData(site, {
      'package.json': '{}',
      'app.js': `import './a.js'; import './sub/in.js';`,
      'sub/in.js': `import '../a.js'; import './in2.js';`,
      'sub/in2.js': `import '../a.js';`,
      'a.js': 'export default "a";',
      'empty.js': 'export default {};'
    });
    const { staticDeps } = await generator.link(`${site}app.js`);
    const replaced = decision !== true;
    assert.strictEqual(calls.length, 1, `${inputPins} ${decision}`);
    assert.deepStrictEqual(
      staticDeps.sort(),
      [
        `${site}a.js`,
        `${site}app.js`,
        ...(replaced ? [`${site}empty.js`] : []),
        `${site}sub/in.js`,
        `${site}sub/in2.js`
      ],
      `${inputPins} ${decision}`
    );
    assert.deepStrictEqual(
      generator.getMap(),
      replaced
        ? { scopes: { './sub/': { './a.js': './empty.js' } } }
        : inputPins
          ? { scopes: { './sub/': { './a.js': './v-missing.js' } } }
          : {},
      `${inputPins} ${decision}`
    );
  }
}

// A package subpath ending in "/" is not a module
{
  const { generator, calls } = createGenerator(() => true, {
    resolutions: { pkg: `${site}pkg/` }
  });
  generator.setVirtualSourceData(site, {
    'package.json': '{}',
    'slash-pkg.js': `import 'pkg/';`,
    'pkg/package.json': '{}',
    'pkg/index.js': 'export default 1;'
  });
  await generator.link(`${site}slash-pkg.js`);
  assert.deepStrictEqual(calls, [
    { specifier: 'pkg/', parentUrl: `${site}slash-pkg.js`, code: 'MODULE_NOT_FOUND' }
  ]);
}
