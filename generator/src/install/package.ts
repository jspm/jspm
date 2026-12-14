import { JspmError } from '../common/err.js';
import { baseUrl, isRelative } from '../common/url.js';
// @ts-ignore
import sver from 'sver';
const { Semver, SemverRange } = sver;
import { InstallTarget, PackageProvider } from './installer.js';
import { Resolver } from '../trace/resolver.js';
import { builtinSchemes } from '../providers/index.js';
import { Install } from '../generator.js';

/**
 * ExportsTarget defines specifier mappings for the public entry points of a
 * package, with support for conditionals.
 *   see https://nodejs.org/dist/latest-v19.x/docs/api/packages.html#exports
 */
export type ExportsTarget =
  | '.'
  | `./${string}`
  | null
  | { [condition: string]: ExportsTarget }
  | ExportsTarget[];

/**
 * ImportsTarget defines private specifier mappings that apply only to the
 * internal imports of a package, with support for conditionals.
 *   see https://nodejs.org/dist/latest-v19.x/docs/api/packages.html#imports
 */
export type ImportsTarget =
  | string
  | null
  | { [condition: string]: ExportsTarget }
  | ExportsTarget[];

/**
 * PackageConfig is a parsed version of a package's package.json file.
 *   see https://nodejs.org/dist/latest-v19.x/docs/api/packages.html
 */
export interface PackageConfig {
  registry?: string;
  name?: string;
  version?: string;
  main?: string;
  files?: string[];
  module?: string;
  browser?: string | Record<string, string | false>;
  imports?: Record<string, ExportsTarget>;
  exports?: ExportsTarget | Record<string, ExportsTarget>;
  type?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

// Fields of package.json actually consumed by the generator. Anything
// else (scripts, description, keywords, repository, bugs, engines,
// workspaces, license, readme, ...) is dropped to keep cached entries
// small.
const PCFG_USED_FIELDS: (keyof PackageConfig)[] = [
  'name',
  'version',
  'main',
  'files',
  'module',
  'browser',
  'imports',
  'exports',
  'type',
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
  'devDependencies'
];

export function trimPackageConfig(pcfg: PackageConfig): PackageConfig {
  const trimmed: PackageConfig = {};
  for (const field of PCFG_USED_FIELDS) {
    const value = pcfg[field];
    if (value !== undefined) (trimmed as any)[field] = value;
  }
  return trimmed;
}

/**
 * ExactPackage pins down an exact version of a package on an external registry,
 * such as npm or deno.
 */
export interface ExactPackage {
  name: string;
  registry: string;
  version: string;
}

/**
 * ExactModule pins down an exact version of a module in a package that can be
 * served by a PackageProvider.
 */
export interface ExactModule {
  pkg: ExactPackage;
  builtin: string | null;
  source: PackageProvider;
}

/**
 * PackageTarget pins down a particular version range of a package on an
 * external registry, such as npm or deno.
 */
export interface PackageTarget {
  registry: string;
  name: string;
  range: any;
  unstable: boolean;
}

/**
 * @deprecated Use PackageTarget directly — ranges are now singular.
 */
export type LatestPackageTarget = PackageTarget;

const supportedProtocols = ['https', 'http', 'data', 'file', 'pkg'];
export async function parseUrlTarget(
  resolver: Resolver,
  targetStr: string,
  parentUrl?: URL
): Promise<Install | undefined> {
  const registryIndex = targetStr.indexOf(':');
  if (
    isRelative(targetStr) ||
    (registryIndex !== -1 && supportedProtocols.includes(targetStr.slice(0, registryIndex))) ||
    builtinSchemes.has(targetStr.slice(0, registryIndex))
  ) {
    let subpath: '.' | `./${string}` = '.';
    const subpathIndex = targetStr.indexOf('|');
    if (subpathIndex !== -1) {
      subpath = `./${targetStr.slice(subpathIndex + 1)}` as `./${string}`;
      targetStr = targetStr.slice(0, subpathIndex);
    }
    const target = {
      pkgTarget: new URL(targetStr + (targetStr.endsWith('/') ? '' : '/'), parentUrl || baseUrl)
    };
    const pkgUrl = await resolver.getPackageBase((target.pkgTarget as URL).href);

    const alias =
      (pkgUrl ? await resolver.getPackageConfig(pkgUrl) : null)?.name ||
      ((target.pkgTarget as URL).pathname.split('/').slice(0, -1).pop() as string);
    return { alias, target, subpath };
  }
}

// ad-hoc determination of local path v remote package for eg "jspm deno react" v "jspm deno react@2" v "jspm deno ./react.ts" v "jspm deno react.ts"
const supportedRegistries = ['npm', 'github', 'deno', 'nest', 'denoland'];
export function isPackageTarget(targetStr: string): boolean {
  if (isRelative(targetStr)) return false;
  const registryIndex = targetStr.indexOf(':');
  if (registryIndex !== -1 && supportedRegistries.includes(targetStr.slice(0, registryIndex)))
    return true;
  const pkg = parsePkg(targetStr);
  if (!pkg) return false;
  if (pkg.pkgName.indexOf('@') !== -1) return true;
  if (targetStr.endsWith('.ts') || targetStr.endsWith('.js') || targetStr.endsWith('.mjs'))
    return false;
  return true;
}

export async function parseTarget(
  resolver: Resolver,
  targetStr: string,
  parentPkgUrl: URL,
  defaultRegistry: string
): Promise<Install> {
  const urlTarget = await parseUrlTarget(resolver, targetStr, parentPkgUrl);
  if (urlTarget) return urlTarget;

  // TODO: package aliases support as per https://github.com/npm/rfcs/blob/latest/implemented/0001-package-aliases.md
  const registryIndex = targetStr.indexOf(':');
  const versionOrScopeIndex = targetStr.indexOf('@');
  if (
    targetStr.indexOf(':') !== -1 &&
    versionOrScopeIndex !== -1 &&
    versionOrScopeIndex < registryIndex
  )
    throw new Error(`Package aliases not yet supported. PRs welcome.`);

  const pkg = parsePkg(registryIndex === -1 ? targetStr : targetStr.slice(registryIndex + 1));
  if (!pkg) throw new JspmError(`Invalid package name ${targetStr}`);

  let registry = null;
  if (registryIndex !== -1) registry = targetStr.slice(0, registryIndex);

  let alias = pkg.pkgName;
  const versionIndex = pkg.pkgName.indexOf('@', 1);
  if (versionIndex !== -1) alias = pkg.pkgName.slice(0, versionIndex);
  else alias = pkg.pkgName;

  // If no version is specified, we fallback to the constraints in the parent
  // package config if they exist:
  const pcfg = await resolver.getPackageConfig(parentPkgUrl.href);
  if (versionIndex === -1 && pcfg) {
    const dep =
      pcfg.dependencies?.[alias] ||
      pcfg.peerDependencies?.[alias] ||
      pcfg.optionalDependencies?.[alias] ||
      pcfg.devDependencies?.[alias];

    if (dep) {
      return {
        target: newPackageTarget(dep, parentPkgUrl, registry || defaultRegistry, pkg.pkgName),
        alias,
        subpath: pkg.subpath
      };
    }
  }

  // Otherwise we construct a package target from what we were given:
  return {
    target: newPackageTarget(pkg.pkgName, parentPkgUrl, registry || defaultRegistry),
    alias,
    subpath: pkg.subpath as '.' | `./{string}`
  };
}

export function newPackageTarget(
  target: string,
  parentPkgUrl: URL,
  defaultRegistry: string,
  pkgName?: string
): InstallTarget {
  if (target === '.') {
    // useful shorthand
    target = './';
  }

  let registry: string, name: string, range: any;
  const registryIndex = target.indexOf(':');
  if (
    target.startsWith('./') ||
    target.startsWith('../') ||
    target.startsWith('/') ||
    registryIndex === 1
  )
    return { pkgTarget: new URL(target, parentPkgUrl) };

  registry = registryIndex < 1 ? defaultRegistry : target.slice(0, registryIndex);

  if (registry === 'file')
    return {
      pkgTarget: new URL(target.slice(registry.length + 1), parentPkgUrl)
    };

  if (registry === 'https' || registry === 'http') return { pkgTarget: new URL(target) };

  const versionIndex = target.lastIndexOf('@');
  let unstable = false;
  let rangeStr = '*';
  if (versionIndex > registryIndex + 1) {
    name = target.slice(registryIndex + 1, versionIndex);
    const version = target.slice(versionIndex + 1);
    if (version === '') unstable = true;
    else rangeStr = version;
  } else if (registryIndex === -1 && pkgName) {
    name = pkgName;
    rangeStr = target;
  } else {
    name = target.slice(registryIndex + 1);
  }

  if (registryIndex === -1 && name.indexOf('/') !== -1 && name[0] !== '@') registry = 'github';

  // npm ignores a "v" prefix on versions, where for other registries it is a tag
  if (registry === 'npm' && rangeStr.startsWith('v') && Semver.isValid(rangeStr.slice(1)))
    rangeStr = rangeStr.slice(1);
  range = new SemverRange(rangeStr);

  const targetNameLen = name.split('/').length;
  if (targetNameLen > 2 || (targetNameLen === 1 && name[0] === '@'))
    throw new JspmError(`Invalid package target ${target}`);

  return {
    pkgTarget: { registry, name, range, unstable }
  };
}

export function pkgToStr(pkg: ExactPackage) {
  return `${pkg.registry ? pkg.registry + ':' : ''}${pkg.name}${
    pkg.version ? '@' + pkg.version : ''
  }`;
}

/**
 * Throws unless the given specifier is a valid npm-style package specifier.
 *
 * @param {string} specifier Specifier to validate.
 */
export function validatePkgName(specifier: string) {
  const parsed = parsePkg(specifier);
  if (!parsed || parsed.subpath !== '.')
    throw new Error(
      `"${specifier}" is not a valid npm-style package name. Subpaths must be provided separately to the installation package name.`
    );
}

/**
 * Whether a package name is the own name of the package, which resolves to the
 * package itself through its "exports".
 */
export function isOwnName(pcfg: PackageConfig | null, pkgName: string): boolean {
  return !!pcfg?.exports && pcfg.name === pkgName;
}

/**
 * Parses an npm-style module specifier, such as '@jspm/generator/index.js',
 * and splits it into the package name ('@jspm/generator') and module subpath
 * ('./index.js'). Returns undefined if the given specifier is invalid.
 *
 * @param {string} specifier Specifier to parse.
 * @returns {{ pkgName: string, subpath: '.' | `./${string}` } | undefined}
 */
export function parsePkg(
  specifier: string
): { pkgName: string; subpath: '.' | `./${string}` } | undefined {
  let sepIndex = specifier.indexOf('/');
  if (specifier[0] === '@') {
    if (sepIndex === -1) return;
    sepIndex = specifier.indexOf('/', sepIndex + 1);
  }
  // TODO: Node.js validations like percent encodng checks
  if (sepIndex === -1) return { pkgName: specifier, subpath: '.' };
  return {
    pkgName: specifier.slice(0, sepIndex),
    subpath: `.${specifier.slice(sepIndex)}` as '.' | `./${string}`
  };
}
