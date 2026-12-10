import { spawn } from 'node:child_process';
import electron from 'electron';
const args = ['.'];
// Linux: X11 for the overlays (setBounds is ignored on native Wayland) and to avoid the Electron 45 GPU crash.
if (process.platform === 'linux') args.push('--ozone-platform=x11');
const child = spawn(electron, args, { stdio: 'inherit', env: { ...process.env, ELECTRON_DEV_URL: 'http://localhost:4300' } });
child.on('exit', (code) => process.exit(code ?? 0));
