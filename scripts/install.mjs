// Copy the built plugin into a vault:  OBSIDIAN_VAULT=/path/to/vault npm run install-vault
// The previous plugin files are backed up next to them (data.json is never touched).
import { copyFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';

const vault = process.env.OBSIDIAN_VAULT || process.argv[2];
if (!vault) {
  console.error('Set OBSIDIAN_VAULT or pass the vault path as an argument.');
  process.exit(1);
}
const target = join(vault, '.obsidian', 'plugins', 'pocketbook-cloud-highlight-importer');
mkdirSync(target, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
for (const file of ['main.js', 'manifest.json', 'styles.css']) {
  const dest = join(target, file);
  if (existsSync(dest)) {
    const backups = join(target, '.backups', stamp);
    mkdirSync(backups, { recursive: true });
    copyFileSync(dest, join(backups, file));
  }
  copyFileSync(file, dest);
  console.log(`installed ${file} -> ${dest}`);
}
