import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

function option(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? null : process.argv[index + 1];
}

register('./concurrency-loader.mjs', import.meta.url, {
  data: {
    root: fileURLToPath(new URL('../../', import.meta.url)),
    mutation: option('--mutation'),
    cacheDir: option('--cache-dir'),
  },
});
