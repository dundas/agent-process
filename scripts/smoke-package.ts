import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const consumer = mkdtempSync(join(tmpdir(), 'agent-process-package-smoke-'));

async function run(command: string[], cwd = consumer): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${command.join(' ')} exited with ${exitCode}`);
}

try {
  await run(['npm', 'pack', '--pack-destination', consumer, '--silent'], root);
  const tarballs = [...new Bun.Glob('*.tgz').scanSync({ cwd: consumer, absolute: true })];
  if (tarballs.length !== 1) throw new Error(`Expected one tarball, found ${tarballs.length}`);

  await Bun.write(join(consumer, 'package.json'), JSON.stringify({
    name: 'agent-process-package-smoke',
    version: '1.0.0',
    private: true,
    type: 'module',
  }));
  await run(['npm', 'install', tarballs[0], 'typescript@5.9.2', '--silent']);
  await run(['npm', 'exec', '--', 'agent', '--version']);

  await Bun.write(join(consumer, 'index.ts'), `
import { createAgent } from '@derivativelabs/agent-process';
import { ScheduledService } from '@derivativelabs/agent-process/services';
import { ADMPTransport } from '@derivativelabs/agent-process/transports';
import { PM2 } from '@derivativelabs/agent-process/process';
void createAgent; void ScheduledService; void ADMPTransport; void PM2;
`);
  await Bun.write(join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      strict: true,
      noEmit: true,
    },
    include: ['index.ts'],
  }));
  await run(['npm', 'exec', '--', 'tsc']);
  if (process.argv.includes('--audit')) {
    await run(['npm', 'audit', '--audit-level=high']);
  }
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
