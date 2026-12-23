/**
 * Checks the Terraform without an AWS account: formatting, validity, and the tests in
 * infra/terraform/tests, which apply both profiles to a pretend AWS.
 *   node scripts/test-infra.mjs            uses `terraform` if it is installed, otherwise Docker
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const source = resolve('infra/terraform');
const installed = spawnSync('terraform', ['version'], { stdio: 'ignore' }).status === 0;
const image = 'hashicorp/terraform:1.14';

function terraform(dir, ...args) {
  const [cmd, all] = installed ? ['terraform', args] : ['docker', ['run', '--rm', '-e', 'TF_PLUGIN_CACHE_DIR=/plugins', '-v', 'cie-tf-plugins:/plugins', '-v', `${dir}:/w`, '-w', '/w', image, ...args]];
  const r = spawnSync(cmd, all, { cwd: dir, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`terraform ${args[0]} failed`);
}

const work = mkdtempSync(join(tmpdir(), 'cie-infra-'));
try {
  cpSync(source, work, { recursive: true, filter: (p) => !/[\\/]\.terraform$|\.tfstate|\.backend\.hcl$/.test(p) });
  terraform(work, 'fmt', '-check', '-recursive', '-diff');
  terraform(work, 'init', '-backend=false', '-input=false', '-no-color');
  terraform(work, 'validate', '-no-color');
  // The real module has just been validated; the tests run with its stand-in.
  cpSync(join(source, 'tests/passwords-stub.tf.txt'), join(work, 'modules/passwords/main.tf'));
  terraform(work, 'init', '-backend=false', '-input=false', '-no-color');
  terraform(work, 'test', '-no-color');
} finally {
  // Files made by the container can belong to another user on Linux; a leftover in the temp folder does no harm.
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    process.stderr.write(`could not remove ${work}\n`);
  }
}
