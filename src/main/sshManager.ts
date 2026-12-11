import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import type { WebContents } from 'electron'
import { StringDecoder } from 'string_decoder'

export interface SshConfig {
  id?: string
  name: string
  host: string
  port: number
  username: string
  authType: 'password' | 'privateKey'
  password?: string
  privateKey?: string
  passphrase?: string
  remotePath: string
  readMode?: 'entire' | 'tail'
  tailLines?: number
}

export interface RemoteFileItem {
  name: string
  path: string
  isDirectory: boolean
  size: number
  mtime: number
}

export interface SshStatusEvent {
  tabId: string
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  message?: string
  host?: string
  remotePath?: string
}

export interface SshDataEvent {
  tabId: string
  data: string
}

interface SshSession {
  tabId: string
  client: Client
  stream: ClientChannel | null
  config: SshConfig
  isIntentionallyDisconnected: boolean
  hasTerminated: boolean
}

export class SshManager {
  private sessions = new Map<string, SshSession>()

  /**
   * Build ssh2 connect configuration object
   */
  private buildConnectConfig(config: SshConfig, enableKeepalive = false): ConnectConfig {
    const connConfig: ConnectConfig = {
      host: config.host,
      port: config.port || 22,
      username: config.username,
      readyTimeout: 10000
    }

    if (enableKeepalive) {
      connConfig.keepaliveInterval = 15000
      connConfig.keepaliveCountMax = 3
    }

    if (config.authType === 'password') {
      connConfig.password = config.password || ''
    } else if (config.authType === 'privateKey') {
      connConfig.privateKey = config.privateKey || ''
      if (config.passphrase) {
        connConfig.passphrase = config.passphrase
      }
    }

    return connConfig
  }

  /**
   * Check whether the given session is still the active session for its tab
   */
  private isCurrentSession(tabId: string, session: SshSession): boolean {
    return this.sessions.get(tabId) === session
  }

  /**
   * Safely close stream and client resources for a session
   */
  private closeSessionResources(session: SshSession): void {
    if (session.stream) {
      try {
        session.stream.signal('TERM')
      } catch {
        // Ignore if server does not support signal requests
      }
      try {
        session.stream.close()
      } catch {
        // Ignore close errors
      }
      session.stream = null
    }

    try {
      session.client.end()
    } catch {
      // Ignore client end errors
    }
  }

  /**
   * Test SSH connection with provided configuration
   */
  public async testConnection(config: SshConfig): Promise<{ success: boolean; message?: string }> {
    return new Promise((resolve) => {
      const testClient = new Client()
      let isSettled = false

      const timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true
          try {
            testClient.end()
          } catch {
            // ignore
          }
          resolve({ success: false, message: 'Connection timed out after 10 seconds' })
        }
      }, 10000)

      testClient
        .on('ready', () => {
          if (!isSettled) {
            isSettled = true
            clearTimeout(timer)
            testClient.end()
            resolve({ success: true, message: 'SSH Connection successful!' })
          }
        })
        .on('error', (err: Error) => {
          if (!isSettled) {
            isSettled = true
            clearTimeout(timer)
            resolve({ success: false, message: err.message || String(err) })
          }
        })

      try {
        testClient.connect(this.buildConnectConfig(config))
      } catch (err) {
        if (!isSettled) {
          isSettled = true
          clearTimeout(timer)
          resolve({
            success: false,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }
    })
  }

  /**
   * Connect to SSH server and start tailing the specified log file for a specific tab
   */
  public connectAndTail(tabId: string, config: SshConfig, webContents: WebContents): void {
    if (!tabId) {
      console.error('connectAndTail called without a valid tabId')
      return
    }

    // Disconnect only an existing session bound to the same tabId
    this.disconnect(tabId)

    const client = new Client()
    const session: SshSession = {
      tabId,
      client,
      stream: null,
      config,
      isIntentionallyDisconnected: false,
      hasTerminated: false
    }
    this.sessions.set(tabId, session)

    const cleanupDeadSession = (): void => {
      if (this.isCurrentSession(tabId, session)) {
        this.sessions.delete(tabId)
      }
      this.closeSessionResources(session)
    }

    const emitStatus = (event: Omit<SshStatusEvent, 'tabId'>): void => {
      if (!this.isCurrentSession(tabId, session) || session.isIntentionallyDisconnected) {
        return
      }
      try {
        if (webContents.isDestroyed()) {
          this.disconnect(tabId)
          return
        }
        webContents.send('remote-log-status', {
          tabId,
          ...event
        } satisfies SshStatusEvent)
      } catch (err) {
        console.error(`Failed to send SSH status for tab ${tabId}:`, err)
        this.disconnect(tabId)
      }
    }

    const emitData = (data: string): void => {
      if (!data || !this.isCurrentSession(tabId, session) || session.isIntentionallyDisconnected) {
        return
      }
      try {
        if (webContents.isDestroyed()) {
          this.disconnect(tabId)
          return
        }
        webContents.send('remote-log-data', {
          tabId,
          data
        } satisfies SshDataEvent)
      } catch (error) {
        console.error(`Failed to send remote log chunk for tab ${tabId}:`, error)
        this.disconnect(tabId)
      }
    }

    emitStatus({
      status: 'connecting',
      host: config.host,
      remotePath: config.remotePath
    })

    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    client
      .on('ready', () => {
        if (!this.isCurrentSession(tabId, session) || session.isIntentionallyDisconnected) {
          this.closeSessionResources(session)
          return
        }

        emitStatus({
          status: 'connected',
          host: config.host,
          remotePath: config.remotePath
        })

        const escapedPath = config.remotePath.replace(/'/g, `'\\''`)
        const readMode = config.readMode || 'entire'
        let command: string

        if (readMode === 'tail') {
          const tailCount = config.tailLines && config.tailLines > 0 ? config.tailLines : 1000
          command = `tail -n ${tailCount} -f '${escapedPath}'`
        } else {
          // Default: read the entire file from line 1 and follow updates
          command = `tail -n +1 -f '${escapedPath}'`
        }

        client.exec(command, (err, stream) => {
          if (!this.isCurrentSession(tabId, session) || session.isIntentionallyDisconnected) {
            if (stream) {
              try {
                stream.close()
              } catch {
                // ignore
              }
            }
            return
          }

          if (err) {
            session.hasTerminated = true
            emitStatus({
              status: 'error',
              message: `Failed to execute tail command: ${err.message}`,
              host: config.host,
              remotePath: config.remotePath
            })
            cleanupDeadSession()
            return
          }

          session.stream = stream

          stream.on('data', (chunk: Buffer) => {
            emitData(stdoutDecoder.write(chunk))
          })

          stream.stderr.on('data', (chunk: Buffer) => {
            const stderrStr = stderrDecoder.write(chunk)
            console.warn(`SSH tail stderr (${tabId}):`, stderrStr)
            emitData(stderrStr)
          })

          stream.on('close', (code: number | null, signal: string | null) => {
            const remainingOut = stdoutDecoder.end()
            if (remainingOut) emitData(remainingOut)
            const remainingErr = stderrDecoder.end()
            if (remainingErr) emitData(remainingErr)

            if (
              !this.isCurrentSession(tabId, session) ||
              session.isIntentionallyDisconnected ||
              session.hasTerminated
            ) {
              return
            }

            session.hasTerminated = true
            if (code !== null && code !== 0) {
              emitStatus({
                status: 'error',
                message: `Remote stream exited with code ${code}${signal ? ` (signal: ${signal})` : ''}`,
                host: config.host,
                remotePath: config.remotePath
              })
            } else {
              emitStatus({
                status: 'disconnected',
                message: `Remote stream closed${signal ? ` (signal: ${signal})` : ''}`,
                host: config.host,
                remotePath: config.remotePath
              })
            }
            cleanupDeadSession()
          })
        })
      })
      .on('error', (err: Error) => {
        if (
          !this.isCurrentSession(tabId, session) ||
          session.isIntentionallyDisconnected ||
          session.hasTerminated
        ) {
          return
        }
        session.hasTerminated = true
        emitStatus({
          status: 'error',
          message: err.message || 'SSH connection error',
          host: config.host,
          remotePath: config.remotePath
        })
        cleanupDeadSession()
      })
      .on('close', () => {
        if (
          !this.isCurrentSession(tabId, session) ||
          session.isIntentionallyDisconnected ||
          session.hasTerminated
        ) {
          return
        }
        session.hasTerminated = true
        emitStatus({
          status: 'disconnected',
          message: 'SSH connection closed',
          host: config.host,
          remotePath: config.remotePath
        })
        cleanupDeadSession()
      })

    try {
      client.connect(this.buildConnectConfig(config, true))
    } catch (err) {
      if (this.isCurrentSession(tabId, session) && !session.isIntentionallyDisconnected) {
        session.hasTerminated = true
        emitStatus({
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
          host: config.host,
          remotePath: config.remotePath
        })
        cleanupDeadSession()
      }
    }
  }

  /**
   * Disconnect an active SSH session for a specific tab
   */
  public disconnect(tabId: string): void {
    const session = this.sessions.get(tabId)
    if (!session) return

    this.sessions.delete(tabId)
    session.isIntentionallyDisconnected = true
    session.hasTerminated = true
    this.closeSessionResources(session)
  }

  /**
   * Disconnect all active SSH sessions
   */
  public disconnectAll(): void {
    for (const tabId of Array.from(this.sessions.keys())) {
      this.disconnect(tabId)
    }
  }

  /**
   * List files and directories on remote server using SFTP
   */
  public async listRemoteDirectory(
    config: SshConfig,
    dirPath?: string
  ): Promise<{ success: boolean; currentPath?: string; items?: RemoteFileItem[]; error?: string }> {
    return new Promise((resolve) => {
      const conn = new Client()
      let isSettled = false

      const cleanup = (): void => {
        try {
          conn.end()
        } catch {
          // ignore
        }
      }

      const timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true
          cleanup()
          resolve({ success: false, error: 'Directory listing timed out after 10 seconds' })
        }
      }, 10000)

      conn
        .on('ready', () => {
          conn.sftp((err, sftp) => {
            if (err) {
              if (!isSettled) {
                isSettled = true
                clearTimeout(timer)
                cleanup()
                resolve({ success: false, error: `SFTP initialization failed: ${err.message}` })
              }
              return
            }

            const initialTarget = dirPath && dirPath.trim() ? dirPath.trim() : '/var/log'

            const readPathWithFallback = (target: string, fallbackTried: boolean): void => {
              sftp.realpath(target, (realErr, resolvedPath) => {
                const workingPath = realErr || !resolvedPath ? target : resolvedPath

                sftp.readdir(workingPath, (readErr, list) => {
                  if (readErr) {
                    if (!fallbackTried && target !== '/') {
                      readPathWithFallback('/', true)
                      return
                    }
                    if (!isSettled) {
                      isSettled = true
                      clearTimeout(timer)
                      cleanup()
                      resolve({
                        success: false,
                        error: readErr.message || 'Failed to read directory'
                      })
                    }
                    return
                  }

                  if (!isSettled) {
                    isSettled = true
                    clearTimeout(timer)
                    cleanup()

                    const items: RemoteFileItem[] = list
                      .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
                      .map((entry) => {
                        const isDir =
                          (entry.attrs.mode & 0o170000) === 0o040000 ||
                          (entry.longname && entry.longname.startsWith('d'))
                        const normalizedWorkingPath = workingPath === '/' ? '' : workingPath
                        const itemPath = `${normalizedWorkingPath}/${entry.filename}`
                        return {
                          name: entry.filename,
                          path: itemPath,
                          isDirectory: Boolean(isDir),
                          size: entry.attrs.size || 0,
                          mtime: (entry.attrs.mtime || 0) * 1000
                        }
                      })
                      .sort((a, b) => {
                        if (a.isDirectory && !b.isDirectory) return -1
                        if (!a.isDirectory && b.isDirectory) return 1
                        return a.name.localeCompare(b.name)
                      })

                    resolve({
                      success: true,
                      currentPath: workingPath,
                      items
                    })
                  }
                })
              })
            }

            readPathWithFallback(initialTarget, false)
          })
        })
        .on('error', (err: Error) => {
          if (!isSettled) {
            isSettled = true
            clearTimeout(timer)
            cleanup()
            resolve({ success: false, error: err.message || String(err) })
          }
        })

      try {
        conn.connect(this.buildConnectConfig(config))
      } catch (err) {
        if (!isSettled) {
          isSettled = true
          clearTimeout(timer)
          cleanup()
          resolve({
            success: false,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      }
    })
  }

  /**
   * Get active SSH config for a specific tab
   */
  public getActiveConfig(tabId: string): SshConfig | null {
    return this.sessions.get(tabId)?.config ?? null
  }

  /**
   * Get all currently active remote tab IDs
   */
  public getActiveTabIds(): string[] {
    return Array.from(this.sessions.keys())
  }
}

export const sshManager = new SshManager()
