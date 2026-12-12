// Check LLVM's reduction order as well as vectorization. A rounded benchmark
// checksum can hide a one-bit difference from fusion or reassociation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const build = readFileSync(new URL('../build-windows.mjs', import.meta.url), 'utf8')
const flags = build.match(/^const generatedCxxFlags = .*$/m)[0].match(/\/clang:[^']+/g)
assert.match(build, /isGenerated\(source\) \? generatedCxxFlags : cxxFlags/)
assert.match(build, /flags: generatedCxxFlags,.*\/Yc/)
const windows = process.platform === 'win32'
const installed = join(process.env.ProgramFiles || 'C:/Program Files', 'LLVM/bin/clang-cl.exe')
const command = windows ? process.env.GEA_WINDOWS_CLANG_CL || (existsSync(installed) ? installed : 'clang-cl.exe') : 'clang++'
const args = [
  ...(windows ? [] : ['--driver-mode=cl', '--target=x86_64-pc-windows-msvc']),
  '/nologo', '/O2', '/TP', ...flags, '/clang:-S', '/clang:-emit-llvm', '/clang:-o', '/clang:-', '-'
]
const ir = execFileSync(command, args, {
  encoding: 'utf8',
  input: `
    double dot(const double* a, const double* b, int n) {
      double sum = 0;
      for (int i = 0; i < n; ++i) sum += a[i] * b[i];
      return sum;
    }
  `
})
assert.match(ir, /fmul <\d+ x double>/)
assert.match(ir, /call double @llvm\.vector\.reduce\.fadd\./)
assert.doesNotMatch(ir, /\b(?:reassoc|contract|fast)\b|@llvm\.fm(?:a|uladd)\./)
