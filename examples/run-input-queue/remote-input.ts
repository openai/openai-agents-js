// Run a single mode and print just the final revision.
const [mode = 'sqlite', flag] = process.argv.slice(2);
const stream = flag === 'stream';
if (mode === 'local') await (await import('./local.ts')).main(stream);
else if (mode === 'sqlite')
  await (await import('./sqlite-queue.ts')).main(stream);
else if (mode === 'redis' || mode === 'polling')
  await (await import('./redis-queue.ts')).main(mode === 'polling', stream);
else throw new Error('Choose local, sqlite, redis or polling.');

export {};
