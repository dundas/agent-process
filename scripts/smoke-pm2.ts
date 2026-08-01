import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PM2 } from '../dist/process/index.js';

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const names = [`agent-process-smoke-a-${process.pid}`, `agent-process-smoke-b-${process.pid}`];
const root = await mkdtemp(join(tmpdir(), 'agent-process-pm2-smoke-'));
const script = join(root, 'worker.js');
const outputs = names.map((name) => join(root, `${name}.out.log`));
const errors = names.map((name) => join(root, `${name}.err.log`));
const pm2 = new PM2();

process.env.PM2_HOME = join(root, 'pm2-home');

try {
  await writeFile(script, 'console.log("ready"); setInterval(() => console.log("tick"), 50);\n');
  await pm2.connect();

  for (let index = 0; index < names.length; index++) {
    await pm2.start({
      name: names[index],
      script,
      interpreter: process.execPath,
      output: outputs[index],
      error: errors[index],
    });
  }

  await delay(500);
  const running = await pm2.list();
  for (const name of names) {
    if (!running.some((entry) => entry.name === name && entry.pm2_env.status === 'online')) {
      throw new Error(`PM2 7 smoke did not observe ${name} online`);
    }
    const described = await pm2.describe(name);
    if (described[0]?.pm2_env.status !== 'online') {
      throw new Error(`PM2 7 describe did not report ${name} online`);
    }
  }

  for (const output of outputs) {
    if ((await readFile(output)).length === 0) throw new Error(`Expected log output in ${output}`);
  }

  for (const name of names) await pm2.stop(name);
  await pm2.flush();

  for (const output of outputs) {
    if ((await readFile(output)).length !== 0) throw new Error(`flush() did not truncate ${output}`);
  }

  for (const name of names) await pm2.delete(name);
  console.log('PM2 7 smoke passed: start/list/describe/stop/flush/delete');
} finally {
  if (pm2.isConnected) {
    for (const name of names) await pm2.delete(name).catch(() => {});
    await pm2.killDaemon().catch(() => {});
    pm2.disconnect();
  }
  await rm(root, { recursive: true, force: true });
}
