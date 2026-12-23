import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// OpenClaw disables an unselected memory provider, including its tools.
const pkg = JSON.parse(readFileSync('package.json'));
const manifest = JSON.parse(readFileSync('openclaw.plugin.json'));
pkg.name = '@streamient/openclaw-companion';
delete pkg.scripts;
delete manifest.kind;
manifest.id = 'streamient-companion';
manifest.name = 'Streamient Companion';
manifest.description = pkg.description = 'Add Streamient search and project knowledge alongside the active OpenClaw memory provider.';
const fields = manifest.configSchema.properties;
fields.sharedProjects = fields.projects;
mkdirSync('dist/companion/assets', { recursive: true });
for (const file of ['index.js', 'client.js', 'routing.js', 'scope.js', 'README.md', 'LICENSE', 'assets/icon.png']) copyFileSync(file, 'dist/companion/' + file);
for (const [file, data] of [['package.json', pkg], ['openclaw.plugin.json', manifest]]) {
  writeFileSync('dist/companion/' + file, JSON.stringify(data, null, 2) + '\n');
}
