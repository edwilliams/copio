#!/usr/bin/env node
/**
 * Validates all Allium specifications in specs/ using the `allium` CLI.
 * Runs both `allium check` (syntax/structural validation) and
 * `allium analyse` (reachability, data-flow, and conflict analysis).
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const specsDir = join(process.cwd(), 'specs');
const specFiles = readdirSync(specsDir)
  .filter((name) => name.endsWith('.allium'))
  .sort()
  .map((name) => join('specs', name));

if (specFiles.length === 0) {
  console.log('No .allium spec files found in specs/.');
  process.exit(0);
}

for (const specFile of specFiles) {
  for (const subcommand of ['check', 'analyse']) {
    let output;
    try {
      output = execFileSync('allium', [subcommand, specFile], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.error(
          'Error: `allium` CLI not found on PATH. Install from https://github.com/juxt/allium-tools/releases'
        );
        process.exit(1);
      }
      if (err.stdout) process.stdout.write(err.stdout);
      if (err.stderr) process.stderr.write(err.stderr);
      console.error(`FAIL: allium ${subcommand} ${specFile}`);
      process.exit(err.status || 1);
    }

    const report = JSON.parse(output);
    const diagnostics = report.diagnostics || [];
    const findings = report.findings || [];
    if (diagnostics.length > 0 || findings.length > 0) {
      console.error(`FAIL: allium ${subcommand} ${specFile} reported issues:`);
      console.error(JSON.stringify(report, null, 2));
      process.exit(1);
    }
    console.log(`PASS: allium ${subcommand} ${specFile}`);
  }
}
