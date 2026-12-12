import { mkdtemp, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, relative, sep } from 'node:path'
import { repository } from './artifacts.mts'
import { readDevelopmentRuntime } from './development-runtime.mts'
import { runDevelopmentProcess } from './development-process.mts'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (
    args.length !== 2 ||
    args[0] !== '--refresh-hz' ||
    !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(args[1] ?? '') ||
    !Number.isFinite(Number(args[1])) ||
    Number(args[1]) <= 0
  )
    throw new Error('Usage: npm run native:qualify -- --refresh-hz ACTUAL_MONITOR_HZ')
  const runtime = await readDevelopmentRuntime(repository)
  const output = await mkdtemp(join(homedir(), 'hvir-linux-native-results-'))
  const sourceRelative = relative(repository, resolve(output))
  if (!sourceRelative.startsWith(`..${sep}`))
    throw new Error('Qualification results must be outside the source checkout.')
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
  }
  if (
    !environment.HVIR_NATIVE_TERMINAL_OZONE &&
    ['x11', 'wayland'].includes(environment.XDG_SESSION_TYPE ?? '')
  )
    environment.HVIR_NATIVE_TERMINAL_OZONE = environment.XDG_SESSION_TYPE
  delete environment.HVIR_NATIVE_TERMINAL_LIBRARY
  const npm = process.env.npm_execpath
  if (!npm) throw new Error('Run this command through npm run native:qualify.')
  await writeFile(
    join(output, 'runtime.json'),
    JSON.stringify(runtime.receipt, null, 2) + '\n',
  )
  console.log(`Qualification results: ${output}`)
  console.log(
    'Close the dev app first; keep the desktop otherwise idle. Governance remains a separate authenticated CI/contributor check.',
  )
  const steps = [
    { name: 'baseline smoke', script: 'smoke', native: false },
    { name: 'native workbench smoke', script: 'smoke:native-terminal', native: true },
    { name: 'baseline absolute capacity', script: 'performance:capacity', native: false },
    { name: 'native absolute capacity', script: 'performance:capacity', native: true },
  ]
  for (const step of steps) {
    console.log(`Qualification: ${step.name}`)
    const selected = { ...environment }
    // The legacy smoke suite uses the desktop default. Its launcher only
    // accepts the explicit native Ozone selector for native smoke and capacity.
    if (step.script === 'smoke') delete selected.HVIR_NATIVE_TERMINAL_OZONE
    if (step.native) selected.HVIR_NATIVE_TERMINAL_LIBRARY = runtime.library
    await runDevelopmentProcess([npm, 'run', step.script], repository, selected)
  }
  // Capacity built the smoke app once; comparison owns its unmodified paired protocol.
  await runDevelopmentProcess(
    [
      npm,
      'run',
      'performance:terminal-comparison',
      '--',
      '--output',
      join(output, 'comparison'),
      '--native-library',
      runtime.library,
      '--refresh-hz',
      args[1]!,
    ],
    repository,
    environment,
  )
  console.log(`Credential-free runtime qualification complete: ${output}`)
}
main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
