import { JspmError } from '../common/err.js';
import { importedFrom } from '../common/url.js';
import { ExactPackage, LatestPackageTarget } from '../install/package.js';
import type { ProviderContext } from './index.js';
import { fetchVersions } from './jspm.js';
// @ts-ignore
import { SemverRange } from 'sver';
// @ts-ignore
import { fetch } from '../common/fetch.js';

const cdnUrl = 'https://cdn.jsdelivr.net/';

export function pkgToUrl(pkg: ExactPackage): `${string}/` {
  return `${cdnUrl}${pkg.registry}/${pkg.name}@${pkg.version}/`;
}

const exactPkgRegEx = /^([^\/]+)\/((?:@[^/\\%@]+\/)?[^./\\%@][^/\\%@]*)@([^\/]+)(\/.*)?$/;

export function parseUrlPkg(url: string) {
  if (!url.startsWith(cdnUrl)) return;
  const [, registry, name, version] = url.slice(cdnUrl.length).match(exactPkgRegEx) || [];
  return { registry, name, version };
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
  const { registry, name, version } = parseUrlPkg(pkgUrl) || {};
  if (!name) return;
  const res = await fetch(
    `https://data.jsdelivr.com/v1/packages/${registry}/${name}@${version}?structure=flat`,
    this.fetchOpts
  );
  if (!res.ok) return;
  const { files } = await res.json();
  return new Set(files.map((file: { name: string }) => file.name.slice(1)));
}
