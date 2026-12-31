import { JspmError } from '../common/err.js';
import { importedFrom } from '../common/url.js';
import type { ExactPackage, LatestPackageTarget } from '../install/package.js';
import type { ProviderContext } from './index.js';
import { fetchVersions } from './jspm.js';
import { SemverRange } from 'sver';
// @ts-ignore
import { fetch } from '../common/fetch.js';

const cdnUrl = 'https://unpkg.com/';

export function pkgToUrl(pkg: ExactPackage): `${string}/` {
  return `${cdnUrl}${pkg.name}@${pkg.version}/`;
}

const exactPkgRegEx = /^((?:@[^/\\%@]+\/)?[^./\\%@][^/\\%@]*)@([^\/]+)(\/.*)?$/;

export function parseUrlPkg(url: string) {
  if (!url.startsWith(cdnUrl)) return;
  const [, name, version] = url.slice(cdnUrl.length).match(exactPkgRegEx) || [];
  if (name && version) {
    return { registry: 'npm', name, version };
  }
}

export async function resolveLatestTarget(
  this: ProviderContext,
  target: LatestPackageTarget,
  layer: string,
  parentUrl: string
): Promise<ExactPackage | null> {
  const { registry, name, range, unstable } = target;
  const versions = await fetchVersions.call(this, name);
  const semverRange = new SemverRange(String(range) || '*');
  const version = semverRange.bestMatch(versions, unstable);
  if (version) {
    return { registry, name, version: version.toString() };
  }
  throw new JspmError(
    `Unable to resolve ${registry}:${name}@${range} to a valid version${importedFrom(parentUrl)}`,
    'MODULE_NOT_FOUND'
  );
}

export async function getFileList(
  this: ProviderContext,
  pkgUrl: string
): Promise<Set<string> | undefined> {
  const res = await fetch(`${pkgUrl}?meta`, this.fetchOpts);
  if (!res.ok) return;
  const { files } = await res.json();
  return new Set(files.map((file: { path: string }) => file.path.slice(1)));
}
