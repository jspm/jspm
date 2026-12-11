/**
 * Copyright 2022-2025 Guy Bedford
 *
 *    Licensed under the Apache License, Version 2.0 (the "License");
 *    you may not use this file except in compliance with the License.
 *    You may obtain a copy of the License at
 *
 *        http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an "AS IS" BASIS,
 *    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *    See the License for the specific language governing permissions and
 *    limitations under the License.
 */

import type { UnpublishFlags } from './cli.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import c from 'picocolors';
import { loadConfig } from './config.ts';
import { withType } from './logger.ts';
import { getGenerator, JspmError, startSpinner, stopSpinner } from './utils.ts';

export async function unpublish(flags: UnpublishFlags = {}) {
  const log = withType('unpublish/unpublish');

  console.warn(
    `${c.yellow(
      'Warning:'
    )} jspm unpublish is experimental and should only be used for prototyping. Unlike the https://ga.jspm.io/ CDN which is stable, reliability guarantees are not provided for publishing on https://jspm.io/.`
  );

  // Use initProject to get validated project configuration
  const { initProject } = await import('./init.ts');

  try {
    const projectConfig = await initProject(flags);
    log(`Project initialized: ${projectConfig.name}`);

    if (projectConfig.private) {
      throw new JspmError(`Unable to unpublish. Package has "private": true in the package.json.`);
    }

    const name = flags.name || projectConfig.name;
    const version = flags.version || projectConfig.version;

    if (!version) {
      throw new JspmError(
        'No version or tag specified. Please provide a version in package.json or use the --version flag.'
      );
    }

    return unpublishOnce(name, version, projectConfig.projectPath, flags);
  } catch (error) {
    if (error instanceof JspmError) throw error;
    throw new JspmError(`Failed to initialize project: ${error.message}`);
  }
}

async function unpublishOnce(
  name: string,
  version: string,
  directory: string,
  flags: UnpublishFlags
) {
  const log = withType('unpublish');

  const config = await loadConfig();
  log(
    `Loaded config with ${
      config.providers ? Object.keys(config.providers).length : 0
    } provider configurations`
  );

  const provider = flags.provider || config.defaultPublishProvider;

  if (!provider) {
    throw new JspmError(
      `No publish provider specified. Please provide a provider with the --provider flag (e.g., jspm unpublish -p jspm.io) or set a default provider in your config.`
    );
  }

  let stubHtml: string | undefined;
  if (flags.stub) {
    try {
      stubHtml = await fs.readFile(path.resolve(flags.stub), 'utf8');
    } catch (error) {
      throw new JspmError(`Unable to read stub HTML file ${flags.stub}: ${error.message}`);
    }
  }

  startSpinner(`Unpublishing ${c.bold(`${name}@${version}`)} from ${provider}...`);

  const generator = await getGenerator(flags, {
    mapUrl: pathToFileURL(`${directory}/`)
  });

  try {
    const result = await generator.unpublish({
      package: pathToFileURL(directory).href,
      name,
      version,
      provider,
      stubHtml
    });

    stopSpinner();

    if (result.html) {
      console.log(`${c.green('Ok:')} Removed page uploaded for ${c.green(`${name}@${version}`)}`);
    } else {
      console.log(
        `${c.green('Ok:')} Package ${c.green(`${name}@${version}`)} unpublished from ${provider}`
      );
    }

    return result;
  } catch (error) {
    stopSpinner();
    throw new JspmError(`Failed to unpublish: ${error.message}`);
  }
}
