import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ProjectHost } from '../src/main/project-host/project-host'
import { SshHost } from '../src/main/project-host/ssh-host'
import { RemoteAgentClientOwner } from '../src/main/agent/remote-client-owner'
import { RemoteClientCache } from '../src/main/agent/remote-client-cache'
import { AgentStreamAdmission } from '../src/main/agent/stream-admission'
import { AgentForwardScopeOwner } from '../src/main/agent/forward-scope'
import { AgentWorkbenchCommandOwner } from '../src/main/agent/command-owner'
import { LocalAgentAccessOwner } from '../src/main/agent/access-owner'
import { ExtensionContextOwner } from '../src/main/extensions/context-owner'
import { AgentReportOwner } from '../src/main/viewer/agent-report-owner'
import { plainShellProvider } from '../src/main/harness/harness-provider'
import { PtySupervisor, type ManagedPty } from '../src/main/pty/pty-supervisor'
import { PersistentSshLifecycleCoordinator } from '../src/main/terminal/persistent-ssh-lifecycle'
import { TerminalSessionRegistry } from '../src/main/terminal/session-registry'
import { TerminalLifecyclePublication } from '../src/main/terminal/terminal-lifecycle-publication'
import { asHarnessProfileId, hostPath, localPath, type Disposer } from '../src/shared'
import { staticAgentReference } from '../src/shared/agent/commands'
import type { ProjectState } from '../src/shared/workspace-types'

export interface PersistentAgentProbeOptions {
  readonly target: string
  readonly binary: string
  readonly createHost: () => SshHost
  readonly rootPath: string
  readonly alias: string
}

/**
 * Real-host ADR-099 surviving-process probe using the compiled Rust `hvir-agent`
 * binary inside an actual persistent SSH tmux session.
 */
export async function runPersistentAgentSshProbe(
  options: PersistentAgentProbeOptions,
): Promise<void> {
  const bytes = await readFile(options.binary)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const registryDir = await mkdtemp(join(tmpdir(), 'hvir-agent-ssh-persist-'))
  const registryFile = localPath(join(registryDir, 'terminal-sessions.json'))

  const makeStack = async (initialEnabled: boolean) => {
    const localRegistryHost = {
      readTextFile: (file: { readonly path: string }) => readFile(file.path, 'utf8'),
      writeFile: (file: { readonly path: string }, content: string | Uint8Array) =>
        writeFile(file.path, content, 'utf8'),
    } as unknown as ProjectHost
    let host = options.createHost()
    await host.connect()
    const root = hostPath(host.hostId, options.rootPath)
    const workspace = `workspace:${options.alias}:${root.path}`
    const owner = { id: 1, generation: 1 }
    const lifetime = new AbortController()
    const state: ProjectState = {
      revision: 1,
      root,
      activeProjectId: 'fixture',
      activeWorkspaceId: workspace,
      connectionState: 'connected',
      watchTier: 'polling',
      projects: [
        {
          id: 'fixture',
          displayName: 'Fixture',
          registeredRoot: root,
          activeWorkspaceId: workspace,
          connectionState: 'connected',
          watchTier: 'polling',
          workspaces: [
            {
              id: workspace,
              root,
              name: 'Fixture',
              main: true,
              closed: false,
              missing: false,
              repository: false,
              changedFiles: 0,
            },
          ],
        },
      ],
    }
    const sessions = await TerminalSessionRegistry.load(localRegistryHost, registryFile)
    const supervisor = new PtySupervisor()
    const lifecycle = new TerminalLifecyclePublication()
    const coordinator = new PersistentSshLifecycleCoordinator({
      ptySupervisor: supervisor,
      sessions,
      lifecycle,
      getHost: (id) => (id === host.hostId ? host : undefined),
    })
    const contexts = new ExtensionContextOwner({
      projectState: () => state,
      observeProjects: () => () => undefined,
      sessions,
      ptys: supervisor,
    })
    const access = new LocalAgentAccessOwner(
      () => undefined,
      () => Promise.resolve(),
      { allowed: () => [], writable: () => true, signal: () => lifetime.signal },
    )
    await access.configure({ enabled: initialEnabled, confirmDestructive: false })
    const scopes = new AgentForwardScopeOwner(() => undefined)
    const reports = new AgentReportOwner(() => undefined)
    const commands = new AgentWorkbenchCommandOwner({
      access,
      contexts: () => contexts,
      activeInstallations: () => [],
      activeInstallation: () => undefined,
      openView: () => Promise.reject(new Error('Headless probe has no view host')),
      invokeAction: () => Promise.reject(new Error('Headless probe has no action host')),
      reports,
      presentationOwner: () => owner,
      assertOwner: () => lifetime.signal.throwIfAborted(),
      host: (id) => (id === host.hostId ? host : undefined),
      openDocument: () => undefined,
      forwardScopes: scopes,
      reference: (command) => Promise.resolve(staticAgentReference(command, () => ({}))!),
    })
    const admission = new AgentStreamAdmission((request, connection) =>
      commands.run(request, connection),
    )
    const cache = new RemoteClientCache()
    const remote = new RemoteAgentClientOwner(
      {
        instance: randomUUID(),
        enabled: () => access.snapshot().enabled,
        assets: () => Promise.resolve({ bytes, sha256, target: options.target }),
        admission,
        scopes,
        changed: () => undefined,
        lifecycle,
        hostById: (id) => (id === host.hostId ? host : undefined),
      },
      cache,
    )
    const disposeEnv = supervisor.agentEnvironment((target, signal) => {
      const defaults = contexts.launchTarget(target)
      const baseDefaults: Readonly<Record<string, string>> = defaults
        ? {
            HVIR_AGENT_WORKSPACE: defaults.workspace,
            HVIR_AGENT_SESSION: defaults.session,
          }
        : {}
      const persistent =
        target.persistent &&
        target.ownerLineage &&
        target.sessionId &&
        target.remoteIncarnation
          ? {
              ownerLineage: target.ownerLineage,
              terminalId: target.sessionId,
              remoteIncarnation: target.remoteIncarnation,
            }
          : undefined
      return remote
        .environment(host, signal, persistent)
        .then((env) => ({ ...env, env: { ...env.env, ...baseDefaults } }))
    })
    return {
      get host() {
        return host
      },
      async reconnectHost(): Promise<void> {
        await host.dispose().catch(() => undefined)
        host = options.createHost()
        await host.connect()
        remote.onHostConnected(host)
      },
      root,
      workspace,
      sessions,
      supervisor,
      lifecycle,
      coordinator,
      access,
      remote,
      async disposeRuntime(): Promise<void> {
        disposeEnv()
        lifetime.abort()
        coordinator.dispose()
        lifecycle.dispose()
        await supervisor.disposeAllAndWait(5_000)
        await sessions.flush()
        await remote.dispose()
        admission.dispose()
        reports.dispose()
        access.dispose()
        await host.dispose()
      },
    }
  }

  let stack = await makeStack(false)
  let sessionId: string = randomUUID()
  try {
    // 1. Launch persistent SSH shell with Agent Access OFF.
    const callbacks = stack.coordinator.buildSpawnCallbacks({
      id: sessionId,
      providerId: plainShellProvider.manifest.id,
      profileId: asHarnessProfileId('plain-shell-default'),
      launchRevision: 1,
      workspaceRoot: stack.root,
      cwd: stack.root,
      title: 'Persistent agent probe shell',
      position: 0,
      active: true,
    })
    let managed = await stack.supervisor.spawn({
      host: stack.host,
      provider: plainShellProvider,
      persistent: callbacks,
      cwd: stack.root,
      workspaceRoot: stack.root,
      ownerId: 1,
      ownerGeneration: 1,
      sessionId,
      cols: 120,
      rows: 24,
    })
    await stack.sessions.flush()
    await stack.remote.settle()

    const runInShell = async (
      current: ManagedPty,
      command: string,
    ): Promise<{ readonly exitCode: number; readonly output: string }> => {
      const tag = `HVIR_AGENT_PROBE_${randomUUID().slice(0, 8)}`
      let buf = ''
      let dispose: Disposer = () => undefined
      const done = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Shell command timed out: ${tag}`)),
          20_000,
        )
        dispose = stack.supervisor.attach(
          current.id,
          1,
          {
            onData: (chunk) => {
              buf += chunk
              const match = new RegExp(`${tag}:([0-9]+)`).exec(buf)
              if (match) {
                clearTimeout(timer)
                resolve(Number(match[1]))
              }
            },
          },
          current.ownerGeneration,
        )
      })
      try {
        await stack.supervisor.writeConfirmed(
          current.id,
          1,
          `(${command}); printf "\\n${tag}:%d\\n" "$?"\r`,
          current.ownerGeneration,
        )
        const exitCode = await done
        return { exitCode, output: buf }
      } finally {
        await dispose()
      }
    }

    // Verify stable HVIR_AGENT_DISCOVERY and lineage bin PATH prefix are set even when started with Access OFF.
    const envCheck = await runInShell(
      managed,
      'test -n "$HVIR_AGENT_DISCOVERY" && case ":$PATH:" in *":$(dirname "$(dirname "$HVIR_AGENT_DISCOVERY")")/bin:"*) true ;; *) false ;; esac',
    )
    if (envCheck.exitCode !== 0) {
      throw new Error(
        'HVIR_AGENT_DISCOVERY or lineage bin PATH prefix was not set in persistent SSH shell started with Access Off',
      )
    }
    const agentBin = '"$(dirname "$(dirname "$HVIR_AGENT_DISCOVERY")")/bin/hvir-agent"'
    const offLaunchCall = await runInShell(
      managed,
      `${agentBin} workspaces >/dev/null 2>&1`,
    )
    if (offLaunchCall.exitCode === 0) {
      throw new Error(
        'hvir-agent unexpectedly succeeded while Agent Access was Off at launch',
      )
    }

    // 2. Toggle Off -> On without restarting the surviving shell.
    await stack.access.configure({ enabled: true, confirmDestructive: false })
    stack.remote.onAccessEnabled()
    await stack.remote.settle()

    const pathLookup = await runInShell(
      managed,
      `test "$(command -v hvir-agent 2>/dev/null || true)" = ${agentBin}`,
    )
    const onCall = await runInShell(managed, `${agentBin} workspaces`)
    if (onCall.exitCode !== 0 || !onCall.output.includes(stack.workspace)) {
      throw new Error(
        `Off->On surviving shell hvir-agent call failed (code=${onCall.exitCode})`,
      )
    }

    // 3. Toggle On -> Off -> bounded unavailable failure from same surviving shell.
    await stack.access.configure({ enabled: false, confirmDestructive: false })
    await stack.remote.revoke()
    await stack.remote.settle()
    const revokedCall = await runInShell(
      managed,
      `${agentBin} workspaces >/dev/null 2>&1`,
    )
    if (revokedCall.exitCode === 0) {
      throw new Error(
        'hvir-agent unexpectedly succeeded after Agent Access On->Off revocation',
      )
    }

    // 4. Toggle Off -> On, disconnect SSH, reconnect + reattach without restarting shell.
    await stack.access.configure({ enabled: true, confirmDestructive: false })
    stack.remote.onAccessEnabled()
    await stack.remote.settle()

    stack.supervisor.disposeSessions()
    await stack.host.dispose()
    await stack.remote.settle()

    await stack.reconnectHost()
    await stack.coordinator.reconcileHost(stack.host)
    const reattached = await stack.coordinator.reattach({
      id: sessionId,
      workspaceRoot: stack.root,
      ownerId: 1,
      ownerGeneration: 2,
      cols: 120,
      rows: 24,
    })
    if (reattached.outcome !== 'started') {
      throw new Error(`Reattach after disconnect returned ${reattached.outcome}`)
    }
    await stack.remote.settle()
    managed = stack.supervisor.get(sessionId)!
    const afterReconnectCall = await runInShell(managed, `${agentBin} workspaces`)
    if (
      afterReconnectCall.exitCode !== 0 ||
      !afterReconnectCall.output.includes(stack.workspace)
    ) {
      throw new Error(
        `Surviving shell hvir-agent call after SSH reconnect failed (code=${afterReconnectCall.exitCode})`,
      )
    }

    // 5. Clean hvir restart (brand-new instance + reloaded registry) -> same surviving shell works!
    await stack.disposeRuntime()
    stack = await makeStack(true)
    await stack.coordinator.reconcileHost(stack.host)
    const afterRestart = await stack.coordinator.reattach({
      id: sessionId,
      workspaceRoot: stack.root,
      ownerId: 1,
      ownerGeneration: 1,
      cols: 120,
      rows: 24,
    })
    if (afterRestart.outcome !== 'started') {
      throw new Error(`Reattach after hvir restart returned ${afterRestart.outcome}`)
    }
    await stack.remote.settle()
    managed = stack.supervisor.get(sessionId)!
    const afterRestartCall = await runInShell(managed, `${agentBin} workspaces`)
    if (
      afterRestartCall.exitCode !== 0 ||
      !afterRestartCall.output.includes(stack.workspace)
    ) {
      throw new Error(
        `Surviving shell hvir-agent call after hvir restart failed (code=${afterRestartCall.exitCode})`,
      )
    }

    // 6. Explicit termination releases remote tmux session & client cache lease.
    const terminated = await stack.coordinator.terminate(sessionId, stack.root)
    if (terminated.outcome !== 'terminated' && terminated.outcome !== 'already-absent') {
      throw new Error(`Persistent agent probe termination returned ${terminated.outcome}`)
    }
    await stack.remote.settle()
    sessionId = ''

    console.log(
      JSON.stringify({
        marker: 'HVIR_REAL_SSH_PERSISTENT_AGENT_CLIENT_OK',
        target: options.target,
        sha256,
        pathPrefixPresent: true,
        bareCommandResolvedToLineageBin: pathLookup.exitCode === 0,
        offAtLaunchThenOnWithoutRestart: true,
        revokedOnOff: true,
        survivingReconnectWithoutNewLaunch: true,
        survivingAppRestartWithoutNewLaunch: true,
        exactTerminationAndLeaseRelease: true,
      }),
    )
  } finally {
    if (sessionId && stack.host.connectionState === 'connected') {
      await stack.coordinator.terminate(sessionId, stack.root).catch(() => undefined)
      await stack.remote.settle().catch(() => undefined)
    }
    await stack.disposeRuntime().catch(() => undefined)
    await rm(registryDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
