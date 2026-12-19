import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const pane = 'src/components/VsCodeTerminalPane.tsx';
if (!existsSync('dist/index.html') ||
    (existsSync(pane) && statSync(pane).mtimeMs > statSync('dist/index.html').mtimeMs)) {
  if (!existsSync('node_modules/vite/package.json')) {
    console.error('Frontend dependencies missing. Run npm ci, then npm start.');
    process.exit(1);
  }
  const build = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0 || !existsSync('dist/index.html')) process.exit(1);
}
