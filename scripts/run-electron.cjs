// Launches Electron for `npm run electron`/`npm run app`.
// On Linux the GPU process must start on X11: overlays only position with setBounds there and Electron 45 was
// crashing the GPU process on Wayland. The flag goes on the command line (setting it inside main.cjs is too
// late for the GPU process). On Windows/macOS the launch is unchanged.
const { spawn } = require('node:child_process');

const electron = require('electron');
const args = ['.', ...process.argv.slice(2)];
if (process.platform === 'linux') args.push('--ozone-platform=x11');

const child = spawn(electron, args, { stdio: 'inherit', env: process.env });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
