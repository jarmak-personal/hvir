import { createConnection, createServer, type Server, type Socket } from 'node:net'

interface RelayPair {
  readonly client: Socket
  readonly upstream: Socket
}

/**
 * Contributor-only local TCP relay for real-host SSH outage exercises.
 *
 * Sits strictly outside production code so `SshHost` speaks genuine SSH over
 * real TCP with zero fault-control hooks while the acceptance runner can
 * blackhole traffic past `SshHost`'s 30s keepalive/teardown interval or inject
 * an abrupt TCP reset.
 */
export class RealHostSshOutageRelay {
  private readonly server: Server
  private readonly pairs = new Set<RelayPair>()
  private blackholed = false
  private closed = false
  private boundPort = 0

  private constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {
    this.server = createServer((client) => this.handleClient(client))
  }

  static async start(
    targetHost: string,
    targetPort: number,
  ): Promise<RealHostSshOutageRelay> {
    const relay = new RealHostSshOutageRelay(targetHost, targetPort)
    await new Promise<void>((resolve, reject) => {
      relay.server.once('error', reject)
      relay.server.listen(0, '127.0.0.1', () => {
        relay.server.off('error', reject)
        const address = relay.server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('Outage relay failed to bind a loopback TCP port'))
          return
        }
        relay.boundPort = address.port
        resolve()
      })
    })
    return relay
  }

  get port(): number {
    return this.boundPort
  }

  /**
   * Silently stop forwarding traffic on active connections (without FIN/RST)
   * and hold new connections blackholed so `ssh2` experiences a real silent
   * outage until its keepalive/teardown deadline expires.
   */
  blackhole(): void {
    this.blackholed = true
    for (const pair of this.pairs) {
      pair.client.pause()
      pair.upstream.pause()
      pair.client.unpipe(pair.upstream)
      pair.upstream.unpipe(pair.client)
      // Drop upstream half so remote sshd cannot send stray keepalive replies
      // while the local client socket stays silently open until ssh2 times out.
      pair.upstream.destroy()
    }
  }

  /** Abruptly reset every active TCP connection (simulating NAT/network reset). */
  abruptReset(): void {
    this.blackholed = false
    for (const pair of [...this.pairs]) {
      pair.client.destroy()
      pair.upstream.destroy()
      this.pairs.delete(pair)
    }
  }

  /** Resume accepting and forwarding new TCP connections. */
  restore(): void {
    this.blackholed = false
    for (const pair of [...this.pairs]) {
      pair.client.destroy()
      pair.upstream.destroy()
      this.pairs.delete(pair)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.blackholed = false
    for (const pair of [...this.pairs]) {
      pair.client.destroy()
      pair.upstream.destroy()
      this.pairs.delete(pair)
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  private handleClient(client: Socket): void {
    if (this.closed) {
      client.destroy()
      return
    }
    if (this.blackholed) {
      // Reject new TCP attempts while the network is unavailable.
      client.destroy()
      return
    }
    const upstream = createConnection({
      host: this.targetHost,
      port: this.targetPort,
    })
    const pair: RelayPair = { client, upstream }
    this.pairs.add(pair)

    const cleanup = (): void => {
      this.pairs.delete(pair)
      if (!this.blackholed) {
        if (!client.destroyed) client.destroy()
        if (!upstream.destroyed) upstream.destroy()
      }
    }

    client.on('error', cleanup)
    client.on('close', () => {
      this.pairs.delete(pair)
      if (!upstream.destroyed) upstream.destroy()
    })
    upstream.on('error', () => {
      if (!this.blackholed) cleanup()
    })
    upstream.on('close', () => {
      if (!this.blackholed) cleanup()
    })

    client.pipe(upstream)
    upstream.pipe(client)
  }
}
