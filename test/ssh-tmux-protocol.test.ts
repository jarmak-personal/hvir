import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES,
  PERSISTENT_TERMINAL_CAPTURE_MAX_LINES,
  type PersistentTerminalCreateSpec,
  type PersistentTerminalTarget,
} from '../src/main/project-host/persistent-terminal-port'
import {
  CAPTURE_BEGIN_MARKER,
  CAPTURE_MISMATCH_MARKER,
  META_LINE_PREFIX,
  REFRESH_DONE_MARKER,
  buildAttachChannelCommand,
  buildAtomicCaptureAndRefreshScript,
  buildCreateScript,
  buildIncarnationCondition,
  buildPaneShellCommand,
  buildProbeScript,
  buildTerminateExactScript,
  tmuxSessionNameForLaunchOp,
  validateCreateSpec,
  validateTarget,
  type ResolvedTmuxEndpoint,
} from '../src/main/project-host/ssh-tmux-commands'
import {
  parseAtomicCaptureOutput,
  parseCreateOutput,
  parseProbeOutput,
  parseQueryByLaunchOpOutput,
  parseQueryExactOutput,
  parseTerminateOutput,
  parseTmuxVersion,
} from '../src/main/project-host/ssh-tmux-parsers'
import { asHostId, hostPath } from '../src/shared'

const HOST = asHostId('ssh:work')
const OTHER_HOST = asHostId('ssh:other')

const ENDPOINT: ResolvedTmuxEndpoint = {
  tmuxPath: '/opt/homebrew/bin/tmux',
  socketPath: '/tmp/hvir-501/tmux.sock',
  namespaceDir: '/tmp/hvir-501',
  remoteUid: 501,
  tmuxVersion: 'tmux 3.5a',
  defaultTerminal: 'tmux-256color',
}

function baseSpec(
  overrides: Partial<PersistentTerminalCreateSpec> = {},
): PersistentTerminalCreateSpec {
  return {
    hostId: HOST,
    ownerLineage: 'lineage-main-1',
    terminalId: 'term-001',
    launchOperationId: 'op-001',
    incarnation: 'inc-001',
    file: '/bin/zsh',
    args: ['-i'],
    cwd: hostPath(HOST, '/home/dev/project'),
    ...overrides,
  }
}

function baseTarget(
  overrides: Partial<PersistentTerminalTarget> = {},
): PersistentTerminalTarget {
  return {
    hostId: HOST,
    ownerLineage: 'lineage-main-1',
    terminalId: 'term-001',
    incarnation: 'inc-001',
    serverPid: 1001,
    serverStartTime: 1_700_000_000,
    sessionId: '$0',
    paneId: '%0',
    ...overrides,
  }
}

describe('ssh-tmux-commands and ssh-tmux-parsers', () => {
  it('enforces the tmux >= 3.4 floor across supported and legacy versions', () => {
    expect(parseTmuxVersion('tmux 3.4')).toMatchObject({
      major: 3,
      minor: 4,
      supported: true,
    })
    expect(parseTmuxVersion('tmux 3.5a')).toMatchObject({
      major: 3,
      minor: 5,
      supported: true,
    })
    expect(parseTmuxVersion('tmux 3.6')).toMatchObject({
      major: 3,
      minor: 6,
      supported: true,
    })
    expect(parseTmuxVersion('tmux next-3.7')).toMatchObject({
      major: 3,
      minor: 7,
      supported: true,
    })
    expect(parseTmuxVersion('tmux 4.0')).toMatchObject({
      major: 4,
      minor: 0,
      supported: true,
    })
    expect(parseTmuxVersion('tmux 3.2a')).toMatchObject({
      major: 3,
      minor: 2,
      supported: false,
    })
    expect(parseTmuxVersion('tmux 3.3a')).toMatchObject({
      major: 3,
      minor: 3,
      supported: false,
    })
    expect(parseTmuxVersion('not tmux')).toBeUndefined()
  })

  it('rejects host mismatch, unsafe identifiers, bad env names, and NUL bytes', () => {
    expect(() => validateCreateSpec(HOST, baseSpec({ hostId: OTHER_HOST }))).toThrow(
      /belongs to host/,
    )
    expect(() =>
      validateCreateSpec(HOST, baseSpec({ cwd: hostPath(OTHER_HOST, '/tmp') })),
    ).toThrow(/belongs to host/)
    expect(() =>
      validateCreateSpec(
        HOST,
        baseSpec({ pathPrefix: hostPath(OTHER_HOST, '/tmp/bin') }),
      ),
    ).toThrow(/belongs to host/)
    expect(() =>
      validateCreateSpec(HOST, baseSpec({ incarnation: 'inc:bad,comma' })),
    ).toThrow(/Invalid persistent terminal incarnation/)
    expect(() => validateCreateSpec(HOST, baseSpec({ env: { 'BAD-KEY': '1' } }))).toThrow(
      /Invalid environment variable name/,
    )
    expect(() =>
      validateCreateSpec(HOST, baseSpec({ unsetEnv: ['$(rm -rf /)'] })),
    ).toThrow(/Invalid environment variable name/)
    expect(() => validateCreateSpec(HOST, baseSpec({ args: ['ok\0bad'] }))).toThrow(
      /Invalid persistent terminal argument/,
    )
    expect(() => validateTarget(HOST, baseTarget({ sessionId: 'my-session' }))).toThrow(
      /sessionId/,
    )
    expect(() => validateTarget(HOST, baseTarget({ paneId: '0' }))).toThrow(/paneId/)
    expect(() => validateTarget(HOST, baseTarget({ serverPid: 0 }))).toThrow(/serverPid/)
  })

  it('uses single-concat equality including paneId without variadic #{&&:...} for atomic incarnation checks', () => {
    const target = baseTarget()
    const cond = buildIncarnationCondition(target)
    expect(cond).toBe(
      '#{==:#{pid}:#{start_time}:#{session_id}:#{pane_id}:#{@hvir_owner_lineage}:#{@hvir_session_id}:#{@hvir_incarnation},1001:1700000000:$0:%0:lineage-main-1:term-001:inc-001}',
    )
    expect(cond).not.toContain('#{&&:')
  })

  it('quotes spaces, quotes, shell metacharacters, semicolons, and tmux formats safely', () => {
    const spec = baseSpec({
      cwd: hostPath(HOST, `/tmp/dir with spaces/a'b/#{pid}`),
      file: '/usr/local/bin/my tool',
      args: [
        ';',
        '$(touch /tmp/pwn)',
        '"quoted"',
        "'single'",
        '#{session_id}',
        'line1\nline2',
      ],
      unsetEnv: ['SECRET_VAR', 'OLD_KEY'],
      env: {
        CUSTOM: `val with 'quotes' and $(cmd) ; #{pid}`,
        PATH: '/custom/bin:/usr/bin',
      },
      pathPrefix: hostPath(HOST, '/tmp/hvir-501/a/lin/bin'),
    })
    const paneCmd = buildPaneShellCommand(spec)
    expect(paneCmd).toContain(`cd -- '/tmp/dir with spaces/a'"'"'b/#{pid}'`)
    expect(paneCmd).toContain('unset -v SECRET_VAR OLD_KEY')
    expect(paneCmd).toContain(
      `export CUSTOM='val with '"'"'quotes'"'"' and $(cmd) ; #{pid}'`,
    )
    expect(paneCmd).toContain(
      `PATH='/tmp/hvir-501/a/lin/bin':'/custom/bin:/usr/bin'; export PATH`,
    )
    expect(paneCmd).toContain(
      `exec -- '/usr/local/bin/my tool' ';' '$(touch /tmp/pwn)' '"quoted"' ''"'"'single'"'"'' '#{session_id}' 'line1\nline2'`,
    )

    const createScript = buildCreateScript(ENDPOINT, spec, { cols: 120, rows: 40 })
    // Isolated server starts cleanly without inheriting ~/.tmux.conf or ambient $TMUX.
    expect(createScript).toContain('env -u TMUX -u TMUX_PANE')
    expect(createScript).toContain('-f /dev/null -S')
    expect(createScript).toContain('-c /')
    expect(createScript).toContain('terminal-overrides ,xterm-256color:smcup@:rmcup@')
    expect(createScript).toContain('extended-keys always')
    expect(createScript).toContain('extended-keys-format csi-u')
    expect(createScript).toContain('window-size latest')
    expect(createScript).toContain('remain-on-exit on')
    expect(createScript).toContain('update-environment ""')
    expect(createScript).toContain(
      `pane-died "if-shell -t $hvir_sid -F '#{!=:#{session_attached},0}' 'detach-client -s $hvir_sid'"`,
    )
    expect(createScript).toContain(
      tmuxSessionNameForLaunchOp(spec.ownerLineage, spec.launchOperationId),
    )
  })

  it('builds probe, attach, atomic capture, and terminate scripts with required guards', () => {
    const probe = buildProbeScript()
    expect(probe).toContain('/opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux')
    expect(probe).toContain('/tmp/hvir-${hvir_uid}')

    const target = baseTarget()
    const attach = buildAttachChannelCommand(ENDPOINT, target)
    expect(attach).toContain('exec env -u TMUX -u TMUX_PANE')
    expect(attach).toContain(`if-shell -t '%0' -F`)
    expect(attach).toContain('attach-session -t $0')
    expect(attach).toContain(buildIncarnationCondition(target))

    const capture = buildAtomicCaptureAndRefreshScript(
      ENDPOINT,
      target,
      4242,
      '/dev/pts/7',
    )
    expect(capture).toContain(`if-shell -t '%0' -F`)
    expect(capture).toContain(
      `capture-pane -t %0 -p -e -J -S -${PERSISTENT_TERMINAL_CAPTURE_MAX_LINES} -E -1`,
    )
    expect(capture).toContain('refresh-client -t /dev/pts/7')
    expect(capture).toContain(REFRESH_DONE_MARKER)
    expect(capture).toContain('#{!=:#{history_size},0}')

    const term = buildTerminateExactScript(ENDPOINT, target)
    expect(term).toContain(`if-shell -t '%0' -F`)
    expect(term).toContain('kill-session -t $0 ; display-message -p HVIR_TERMINATED')
    expect(term).toContain(`"can't find session"`)
    expect(term).toContain(`"can't find pane"`)
    expect(term).toContain(buildIncarnationCondition(target))
  })

  it('parses probe outputs for available, missing, old version, terminfo, unsafe namespace, and incompatible server', () => {
    const ok = parseProbeOutput({
      code: 0,
      signal: null,
      stderr: '',
      stdout: [
        'HVIR_PROBE_UID=1000',
        'HVIR_PROBE_DIR=/tmp/hvir-1000',
        'HVIR_PROBE_SOCK=/tmp/hvir-1000/tmux.sock',
        'HVIR_PROBE_TMUX=/usr/bin/tmux',
        'HVIR_PROBE_VER=tmux 3.6',
        'HVIR_PROBE_TERM=tmux-256color',
        'HVIR_PROBE_SRV_STATE=none',
        'HVIR_PROBE_SRV_INFO=',
        'HVIR_PROBE_LINGER=yes',
        'HVIR_PROBE_KUP=no',
      ].join('\n'),
    })
    expect(ok.result).toEqual({
      available: true,
      tmuxVersion: 'tmux 3.6',
      defaultTerminal: 'tmux-256color',
      diagnostics: { remoteUid: 1000, lingerEnabled: true, killUserProcesses: false },
    })

    expect(
      parseProbeOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: 'HVIR_ERR:tmux-missing\n',
      }).result,
    ).toMatchObject({ available: false, code: 'tmux-missing' })

    expect(
      parseProbeOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: 'HVIR_ERR:namespace-unsafe:dir-mode-or-owner\n',
      }).result,
    ).toMatchObject({ available: false, code: 'namespace-unsafe' })

    expect(
      parseProbeOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: [
          'HVIR_PROBE_UID=1000',
          'HVIR_PROBE_DIR=/tmp/hvir-1000',
          'HVIR_PROBE_SOCK=/tmp/hvir-1000/tmux.sock',
          'HVIR_PROBE_TMUX=/usr/bin/tmux',
          'HVIR_PROBE_VER=tmux 3.2a',
          'HVIR_PROBE_TERM=tmux-256color',
          'HVIR_PROBE_SRV_STATE=none',
        ].join('\n'),
      }).result,
    ).toMatchObject({
      available: false,
      code: 'tmux-unsupported-version',
      detectedVersion: 'tmux 3.2a',
    })

    expect(
      parseProbeOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: [
          'HVIR_PROBE_UID=1000',
          'HVIR_PROBE_DIR=/tmp/hvir-1000',
          'HVIR_PROBE_SOCK=/tmp/hvir-1000/tmux.sock',
          'HVIR_PROBE_TMUX=/usr/bin/tmux',
          'HVIR_PROBE_VER=tmux 3.6',
          'HVIR_PROBE_TERM=',
          'HVIR_PROBE_SRV_STATE=none',
        ].join('\n'),
      }).result,
    ).toMatchObject({ available: false, code: 'terminfo-unavailable' })

    expect(
      parseProbeOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: [
          'HVIR_PROBE_UID=1000',
          'HVIR_PROBE_DIR=/tmp/hvir-1000',
          'HVIR_PROBE_SOCK=/tmp/hvir-1000/tmux.sock',
          'HVIR_PROBE_TMUX=/usr/bin/tmux',
          'HVIR_PROBE_VER=tmux 3.6',
          'HVIR_PROBE_TERM=xterm-256color',
          'HVIR_PROBE_SRV_STATE=error',
          'HVIR_PROBE_SRV_INFO=protocol version mismatch (client 8, server 7)',
        ].join('\n'),
      }).result,
    ).toMatchObject({ available: false, code: 'server-incompatible' })
  })

  it('retains the newest <= 1 MiB UTF-8 tail and discloses truncation or missing refresh completion', () => {
    const pad = 'é'.repeat(1000) // 2000 UTF-8 bytes per line
    const lines = Array.from(
      { length: 700 },
      (_, idx) => `LINE_${String(idx + 1).padStart(4, '0')}_${pad}\n`,
    )
    const huge = lines.join('') // ~1.4 MiB UTF-8
    const truncated = parseAtomicCaptureOutput(
      {
        code: 0,
        signal: null,
        stderr: '',
        stdout: `${META_LINE_PREFIX}2500\t5000\t0\t100\t30\t0\t\t\tmy title\n${CAPTURE_BEGIN_MARKER}\n${huge}${REFRESH_DONE_MARKER}\n`,
      },
      false,
    )
    expect(truncated.status).toBe('ok')
    if (truncated.status === 'ok') {
      expect(truncated.metadata).toEqual({
        title: 'my title',
        alternateScreen: false,
        historySize: 2500,
        historyLimit: 5000,
        cols: 100,
        rows: 30,
        paneDead: false,
      })
      expect(truncated.hydration.available).toBe(true)
      expect(truncated.hydration.historyTruncated).toBe(true)
      expect(
        Buffer.byteLength(truncated.hydration.scrollback, 'utf8'),
      ).toBeLessThanOrEqual(PERSISTENT_TERMINAL_CAPTURE_MAX_BYTES)
      expect(truncated.hydration.scrollback).toContain('LINE_0700_')
      expect(truncated.hydration.scrollback).not.toContain('LINE_0001_')
      expect(truncated.hydration.scrollback).not.toContain('\uFFFD')
    }

    expect(
      parseAtomicCaptureOutput(
        {
          code: 0,
          signal: null,
          stderr: '',
          stdout: `${META_LINE_PREFIX}10\t5000\t0\t80\t24\t0\t\t\ttitle\n${CAPTURE_BEGIN_MARKER}\nline1\n`,
        },
        false,
      ),
    ).toMatchObject({ status: 'unavailable' })

    const unavailablePayload = parseAtomicCaptureOutput(
      {
        code: 0,
        signal: null,
        stderr: '',
        stdout: `${META_LINE_PREFIX}10\t5000\t0\t80\t24\t0\t\t\ttitle\nmissing-sentinel\n`,
      },
      false,
    )
    expect(unavailablePayload.status).toBe('ok')
    if (unavailablePayload.status === 'ok') {
      expect(unavailablePayload.hydration).toMatchObject({
        available: false,
        scrollback: '',
        historyTruncated: true,
      })
    }

    expect(
      parseAtomicCaptureOutput(
        { code: 0, signal: null, stderr: '', stdout: `${CAPTURE_MISMATCH_MARKER}\n` },
        false,
      ),
    ).toEqual({ status: 'mismatch' })
  })

  it('uses printable pipe-delimited tmux fields and preserves pipes inside pane titles', () => {
    const spec = baseSpec()
    const target = baseTarget()
    const createScript = buildCreateScript(ENDPOINT, spec, { cols: 80, rows: 24 })
    expect(createScript).toContain('#{pid}|#{start_time}|#{session_id}|#{pane_id}|')
    expect(createScript).not.toContain('#{pid}\t#{start_time}')

    const created = parseCreateOutput(
      {
        code: 0,
        signal: null,
        stderr: '',
        stdout: `HVIR_CREATED\t4321|1700000123|$0|%0|4325|${spec.ownerLineage}|${spec.terminalId}|${spec.launchOperationId}|${spec.incarnation}\n`,
      },
      spec,
    )
    expect(created).toEqual({
      status: 'created',
      identity: {
        hostId: HOST,
        serverPid: 4321,
        serverStartTime: 1700000123,
        sessionId: '$0',
        paneId: '%0',
        panePid: 4325,
        ownerLineage: spec.ownerLineage,
        terminalId: spec.terminalId,
        launchOperationId: spec.launchOperationId,
        incarnation: spec.incarnation,
      },
    })

    const queried = parseQueryExactOutput(
      {
        code: 0,
        signal: null,
        stderr: '',
        stdout: [
          `HVIR_SRV:${target.serverPid}:${target.serverStartTime}`,
          `HVIR_PANE\t${target.serverPid}|${target.serverStartTime}|${target.sessionId}|${target.paneId}|4325|${target.ownerLineage}|${target.terminalId}|op-001|${target.incarnation}|15|5000|0|120|36|0|||Claude | repo | main`,
          'HVIR_QUERY_DONE:ok',
        ].join('\n'),
      },
      target,
    )
    expect(queried).toEqual({
      status: 'live',
      metadata: {
        paneDead: false,
        alternateScreen: false,
        cols: 120,
        rows: 36,
        historySize: 15,
        historyLimit: 5000,
        title: 'Claude | repo | main',
      },
    })

    const captured = parseAtomicCaptureOutput(
      {
        code: 0,
        signal: null,
        stderr: '',
        stdout: `${META_LINE_PREFIX}2|5000|0|100|30|0|||build | test | ok\n${CAPTURE_BEGIN_MARKER}\nline1\n${REFRESH_DONE_MARKER}\n`,
      },
      false,
    )
    expect(captured.status).toBe('ok')
    if (captured.status === 'ok') {
      expect(captured.metadata.title).toBe('build | test | ok')
    }
  })

  it('classifies nonzero if-shell can’t-find-session and can’t-find-pane exits accurately in terminateExact script', async () => {
    const syntheticUid = 990_000 + Math.floor(Math.random() * 9_000)
    const fakeNsDir = `/tmp/hvir-${syntheticUid}`
    const fakeSock = `${fakeNsDir}/tmux.sock`
    const sandbox = await mkdtemp(join(tmpdir(), 'hvir-term-script-'))
    const shimBin = join(sandbox, 'bin')
    const fakeTmux = join(shimBin, 'tmux')
    await mkdir(shimBin, { recursive: true })
    await mkdir(fakeNsDir, { mode: 0o700, recursive: true })
    await chmod(fakeNsDir, 0o700)
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(fakeSock, resolve))

    try {
      await writeFile(join(shimBin, 'id'), `#!/bin/sh\necho ${syntheticUid}\n`, 'utf8')
      await writeFile(
        join(shimBin, 'stat'),
        `#!/bin/sh\nif [ "$2" = "%u:%a" ] || [ "$2" = "%u:%Lp" ]; then echo "${syntheticUid}:700"; else echo "${syntheticUid}"; fi\n`,
        'utf8',
      )
      await writeFile(
        fakeTmux,
        [
          '#!/bin/sh',
          '# Skip -f /dev/null -S <sock>',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    -f|-S) shift 2 ;;',
          '    *) break ;;',
          '  esac',
          'done',
          'case "$1" in',
          '  if-shell)',
          '    case "$FAKE_MODE" in',
          `      missing-session) echo "can't find session: $0" >&2; exit 1 ;;`,
          `      missing-pane-replaced) echo "can't find pane: %0" >&2; exit 1 ;;`,
          `      replaced-server) echo "can't find session: $0" >&2; exit 1 ;;`,
          '      no-server) echo "no server running on /tmp/sock" >&2; exit 1 ;;',
          '    esac ;;',
          '  display-message)',
          '    if [ "$FAKE_MODE" = "replaced-server" ]; then echo "2002:1700009999"; else echo "1001:1700000000"; fi ;;',
          '  has-session)',
          '    if [ "$FAKE_MODE" = "missing-pane-replaced" ]; then exit 0; else exit 1; fi ;;',
          'esac',
        ].join('\n'),
        'utf8',
      )
      await chmod(join(shimBin, 'id'), 0o755)
      await chmod(join(shimBin, 'stat'), 0o755)
      await chmod(fakeTmux, 0o755)

      const script = buildTerminateExactScript(
        {
          ...ENDPOINT,
          tmuxPath: fakeTmux,
          socketPath: fakeSock,
          namespaceDir: fakeNsDir,
        },
        baseTarget(),
      )
      const runMode = (mode: string) => {
        const stdout = execFileSync('/bin/sh', ['-c', script], {
          encoding: 'utf8',
          env: {
            PATH: `${shimBin}:/usr/bin:/bin`,
            FAKE_MODE: mode,
          },
        })
        return parseTerminateOutput({ code: 0, signal: null, stdout, stderr: '' })
      }

      expect(runMode('missing-session')).toEqual({ status: 'already-absent' })
      expect(runMode('missing-pane-replaced')).toMatchObject({ status: 'mismatch' })
      expect(runMode('replaced-server')).toMatchObject({ status: 'mismatch' })
      expect(runMode('no-server')).toEqual({ status: 'already-absent' })
    } finally {
      server.close()
      await rm(fakeNsDir, { recursive: true, force: true })
      await rm(sandbox, { recursive: true, force: true })
    }
  })

  it('probes tmux-256color independently before falling back to xterm-256color', async () => {
    const syntheticUid = 980_000 + Math.floor(Math.random() * 9_000)
    const fakeNsDir = `/tmp/hvir-${syntheticUid}`
    const sandbox = await mkdtemp(join(tmpdir(), 'hvir-probe-ti-'))
    const shimBin = join(sandbox, 'bin')
    await mkdir(shimBin, { recursive: true })
    await mkdir(fakeNsDir, { mode: 0o700, recursive: true })
    await chmod(fakeNsDir, 0o700)

    try {
      await writeFile(join(shimBin, 'id'), `#!/bin/sh\necho ${syntheticUid}\n`, 'utf8')
      await writeFile(
        join(shimBin, 'stat'),
        `#!/bin/sh\nif [ "$2" = "%u:%a" ] || [ "$2" = "%u:%Lp" ]; then echo "${syntheticUid}:700"; else echo "${syntheticUid}"; fi\n`,
        'utf8',
      )
      await writeFile(join(shimBin, 'tmux'), '#!/bin/sh\necho "tmux 3.6"\n', 'utf8')
      await writeFile(
        join(shimBin, 'infocmp'),
        '#!/bin/sh\ncase ",$FAKE_TERMINFO," in *,"$1",*) exit 0 ;; *) exit 1 ;; esac\n',
        'utf8',
      )
      await writeFile(
        join(shimBin, 'tput'),
        '#!/bin/sh\ncase ",$FAKE_TERMINFO," in *,"$2",*) exit 0 ;; *) exit 1 ;; esac\n',
        'utf8',
      )
      for (const bin of ['id', 'stat', 'tmux', 'infocmp', 'tput']) {
        await chmod(join(shimBin, bin), 0o755)
      }

      const script = buildProbeScript()
      const runTerminfo = (availableEntries: string) => {
        const stdout = execFileSync('/bin/sh', ['-c', script], {
          encoding: 'utf8',
          env: { PATH: `${shimBin}:/usr/bin:/bin`, FAKE_TERMINFO: availableEntries },
        })
        return parseProbeOutput({ code: 0, signal: null, stdout, stderr: '' }).result
      }

      expect(runTerminfo('tmux-256color')).toMatchObject({
        available: true,
        defaultTerminal: 'tmux-256color',
      })
      expect(runTerminfo('xterm-256color')).toMatchObject({
        available: true,
        defaultTerminal: 'xterm-256color',
      })
      expect(runTerminfo('')).toMatchObject({
        available: false,
        code: 'terminfo-unavailable',
      })
    } finally {
      await rm(fakeNsDir, { recursive: true, force: true })
      await rm(sandbox, { recursive: true, force: true })
    }
  })

  it('parses create, queryByLaunchOp, queryExact, and terminateExact results accurately', () => {
    const spec = baseSpec()
    expect(
      parseCreateOutput(
        {
          code: 0,
          signal: null,
          stderr: '',
          stdout:
            'HVIR_CREATED\t1001\t1700000000\t$0\t%0\t2002\tlineage-main-1\tterm-001\top-001\tinc-001\n',
        },
        spec,
      ),
    ).toEqual({
      status: 'created',
      identity: {
        hostId: HOST,
        ownerLineage: 'lineage-main-1',
        terminalId: 'term-001',
        launchOperationId: 'op-001',
        incarnation: 'inc-001',
        serverPid: 1001,
        serverStartTime: 1_700_000_000,
        sessionId: '$0',
        paneId: '%0',
        panePid: 2002,
      },
    })

    expect(
      parseCreateOutput(
        {
          code: 0,
          signal: null,
          stderr: '',
          stdout:
            'HVIR_EXISTING\t1001\t1700000000\t$0\t%0\t2002\tlineage-main-1\tterm-other\top-001\tinc-other\n',
        },
        spec,
      ),
    ).toMatchObject({ status: 'conflict' })

    const target = baseTarget()
    expect(
      parseQueryExactOutput(
        {
          code: 0,
          signal: null,
          stderr: '',
          stdout: [
            'HVIR_SRV:9999:1700000999',
            'HVIR_PANE\t9999\t1700000999\t$0\t%0\t3003\tlineage-main-1\tterm-001\top-001\tinc-001\t0\t5000\t0\t80\t24\t0\t\t\tshell',
            'HVIR_EXACT_DONE:$0',
          ].join('\n'),
        },
        target,
      ),
    ).toMatchObject({ status: 'mismatch' })

    expect(
      parseQueryByLaunchOpOutput(
        {
          code: 0,
          signal: null,
          stderr: '',
          stdout: [
            'HVIR_PANE\t1001\t1700000000\t$0\t%0\t2002\tlineage-main-1\tterm-001\top-001\tinc-001\t5\t5000\t0\t80\t24\t1\t42\t\tbash',
            'HVIR_QUERY_DONE:lineage-main-1:op-001',
          ].join('\n'),
        },
        { hostId: HOST, ownerLineage: 'lineage-main-1', launchOperationId: 'op-001' },
      ),
    ).toMatchObject({
      status: 'found',
      metadata: { paneDead: true, exitCode: 42, historySize: 5, title: 'bash' },
    })

    expect(
      parseTerminateOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: 'HVIR_TERMINATED\n',
      }),
    ).toEqual({
      status: 'terminated',
    })
    expect(
      parseTerminateOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: 'HVIR_ABSENT\n',
      }),
    ).toEqual({
      status: 'already-absent',
    })
    expect(
      parseTerminateOutput({
        code: 0,
        signal: null,
        stderr: '',
        stdout: 'HVIR_MISMATCH\n',
      }),
    ).toMatchObject({
      status: 'mismatch',
    })
  })
})
