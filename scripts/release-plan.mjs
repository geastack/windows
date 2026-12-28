import { join } from 'node:path'

export function prepare({ root, build }) {
  build(join(root, 'packages/geastack-windows'), 'dist/index.js')
}

export default function register({ checkout, workspace, compiler, output, add, hostOnly }) {
  if (process.platform !== 'win32') hostOnly.push('windows: counter-jsx app build and run (needs Windows)')
  else {
    const examples = checkout('examples', 'apps/counter-jsx/package.json')
    const driver = join(
      checkout('windows', 'packages/geastack-windows/package.json'),
      'packages/geastack-windows/targets/win32/build-windows.mjs'
    )
    const appOutput = join(output, 'windows-app')
    const binary = join(appOutput, 'counter-jsx', 'Counter.exe')
    const screenshot = join(appOutput, 'counter-jsx.png')
    add('windows', 'counter-jsx app build + run', examples, [
      'node',
      '-e',
      [
        `const { rmSync, existsSync, statSync } = require('node:fs')`,
        `const { spawnSync } = require('node:child_process')`,
        `rmSync(${JSON.stringify(appOutput)}, { recursive: true, force: true })`,
        `const env = { ...process.env, GEA_CLI_BIN: ${JSON.stringify(join(workspace, 'cli/bin/gea.mjs'))}, ` +
          `GEA_GEATSC_BIN: ${JSON.stringify(join(compiler, 'dist/cli.js'))}, GEA_WINDOWS_OUTPUT_DIR: ${JSON.stringify(appOutput)} }`,
        `if (spawnSync(process.execPath, [${JSON.stringify(driver)}, 'counter-jsx'], { stdio: 'inherit', env }).status !== 0) process.exit(1)`,
        `const run = spawnSync(${JSON.stringify(binary)}, [], { stdio: 'inherit', timeout: 60000, env: { ...env, GEA_WINDOWS_SCREENSHOT: ${JSON.stringify(screenshot)}, GEA_WINDOWS_EXIT_AFTER_MS: '4000' } })`,
        `if (run.status !== 0) { console.error('counter-jsx exited with', run.status, run.error?.message ?? ''); process.exit(1) }`,
        `if (!existsSync(${JSON.stringify(screenshot)}) || statSync(${JSON.stringify(screenshot)}).size === 0) { console.error('counter-jsx drew no screenshot'); process.exit(1) }`
      ].join('\n')
    ])
  }
}
