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
for (const opts of [{ inputPins: false }, { inputPins: false, scopedLink: true }]) {
  const generator = new Generator({
    env: ['production', 'browser'],
    inputMap: { imports: { [`${site}a.js`]: `${site}b.js` } },
    ...opts
  });
  generator.setVirtualSourceData(site, files);
  const { staticDeps } = await generator.link(`${site}app.js`);
  assert.deepStrictEqual(staticDeps.sort(), [`${site}app.js`, `${site}b.js`, `${site}dep.js`]);
  assert.deepStrictEqual(generator.getMap(), {
    imports: { [`${site}a.js`]: `${site}b.js` }
  });
}
