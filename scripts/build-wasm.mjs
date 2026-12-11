// Build the dependency-free codec with rustc. Always compile from a relative path.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];
if (mode && !['--check', '--test'].includes(mode)) throw new Error('Expected --check or --test');
const tmp = mkdtempSync(join(tmpdir(), 'via0-codec-'));
try {
  const flags = ['src/opticallink/lib.rs', '--edition=2021', '-C', 'opt-level=3'];
  if (mode === '--test') {
    const exe = join(tmp, process.platform === 'win32' ? 'tests.exe' : 'tests');
    execFileSync('rustc', [...flags, '--test', '-o', exe], { cwd: root, stdio: 'inherit' });
    execFileSync(exe, [], { cwd: tmp, stdio: 'inherit' });
  } else {
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { cwd: root, encoding: 'utf8' }).trim();
    const file = join(tmp, 'optical.wasm');
    execFileSync('rustc', [...flags, '--crate-type=cdylib', '-C', 'panic=abort',
      '--target', 'wasm32-unknown-unknown', '-C', 'target-feature=+simd128', '-C', 'strip=symbols',
      '--remap-path-prefix', sysroot + '=/rust', '--remap-path-prefix', root + '=./', '-o', file],
      { cwd: root, stdio: 'inherit' });
    const wasm = readFileSync(file);
    if (WebAssembly.Module.imports(new WebAssembly.Module(wasm)).length) throw new Error('Unexpected Wasm imports');
    if (/[a-z]:[\\/]|\/(Users|home|private|tmp)\/|\.rustup[\\/]/i.test(wasm.toString('latin1'))) {
      throw new Error('Local path in Wasm. Check rustc path remapping.');
    }
    const js = '// Generated from src/opticallink by npm run build:wasm.\n' +
      'globalThis.OpticalWasm = "' + wasm.toString('base64') + '";\n';
    const target = join(root, 'site', 'sdk', 'optical-wasm.js');
    if (mode === '--check') {
      if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== js) {
        throw new Error('Codec differs. Check the documented Rust toolchain and source revision.');
      }
    } else writeFileSync(target, js);
    console.log(wasm.length, 'bytes, SHA-256', createHash('sha256').update(wasm).digest('hex'));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
