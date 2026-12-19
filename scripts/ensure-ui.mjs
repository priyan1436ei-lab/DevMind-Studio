import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

if (!existsSync('dist/index.html')) {
  if (!existsSync('node_modules/vite/package.json')) {
    console.error('Frontend dependencies missing. Run npm ci, then npm start.');
    process.exit(1);
  }
  const build = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0 || !existsSync('dist/index.html')) process.exit(1);
}
