import { dirname, join, relative } from 'node:path';
import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = join(root, 'dist');

rmSync(outdir, { recursive: true, force: true });

const build = await Bun.build({
  entrypoints: [
    join(root, 'src/index.ts'),
    join(root, 'src/platform/index.ts'),
    join(root, 'src/services/index.ts'),
    join(root, 'src/transports/index.ts'),
    join(root, 'src/process/index.ts'),
    join(root, 'src/cli/index.ts'),
  ],
  outdir,
  target: 'node',
  external: ['pm2'],
});

if (!build.success) {
  for (const log of build.logs) console.error(log);
  process.exit(1);
}

const declarations = Bun.spawn(
  ['bun', 'x', 'tsc', '--project', 'tsconfig.build.json', '--emitDeclarationOnly'],
  { cwd: root, stdout: 'inherit', stderr: 'inherit' },
);
if (await declarations.exited !== 0) process.exit(1);

// TypeScript's bundler resolution preserves extensionless source imports in
// declarations. Rewrite them to their emitted paths so NodeNext consumers can
// resolve the package without relying on Bun-specific module resolution.
const declarationGlob = new Bun.Glob('**/*.d.ts');
for await (const path of declarationGlob.scan({ cwd: outdir, absolute: true })) {
  const declaration = Bun.file(path);
  const source = await declaration.text();
  const rewritten = source.replace(
    /(from\s+['"]|import\(['"])(\.{1,2}\/[^'"]+)(['"]\)?)/g,
    (match, prefix: string, specifier: string, suffix: string) => {
      if (/\.[a-z0-9]+$/i.test(specifier)) return match;
      const base = join(dirname(path), specifier);
      if (existsSync(`${base}.d.ts`)) return `${prefix}${specifier}.js${suffix}`;
      if (existsSync(join(base, 'index.d.ts'))) return `${prefix}${specifier}/index.js${suffix}`;
      throw new Error(`Cannot resolve declaration import ${specifier} from ${relative(root, path)}`);
    },
  );
  if (rewritten !== source) await Bun.write(path, rewritten);
}
