import type { Readable, Writable } from 'node:stream';

/** Idle time after the last activity before a held session is closed. */
export const SSH_SESSION_IDLE_MS = 120_000;
/** Concurrent `exec` channels per held session (stays below sshd's MaxSessions). */
export const SSH_SESSION_MAX_EXEC = 2;
/**
 * Own exec slot(s) for IDE-agent commands (`ws_exec`, up to 600 s), so a long
 * agent command never holds the IDE's slots for search and git status
 * (T-543). With SFTP that makes at most 4 channels per connection.
 */
export const SSH_SESSION_MAX_AGENT_EXEC = 1;

/** Which exec slots a call uses: `ide` (default, short IDE calls) or `agent`. */
export type RemoteExecLane = 'ide' | 'agent';
/** Absolute timeout for one SFTP single operation and one `exec`. */
export const SSH_SESSION_OP_TIMEOUT_MS = 20_000;
/** Default per-stream output cap of `exec` (stdout and stderr each). */
export const SSH_EXEC_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface RemoteStat {
  size: number;
  mode: number;
  uid: number;
  gid: number;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
}

/** `stat` of a directory entry is lstat-like (links are not followed). */
export interface RemoteDirEntry { name: string; stat: RemoteStat }

export interface RemoteFs {
  /** Follows symlinks. */
  stat(p: string): Promise<RemoteStat>;
  lstat(p: string): Promise<RemoteStat>;
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<RemoteDirEntry[]>;
  /** Rejects with code `too_large` above `maxBytes`. */
  readFile(p: string, maxBytes: number): Promise<Buffer>;
  createReadStream(p: string): Readable;
  writeFile(p: string, data: Buffer, mode: number): Promise<void>;
  /** Emits `open` once the remote file is open (and thus truncated); a refused open errors instead. */
  createWriteStream(p: string, mode: number): Writable;
  /** Fails with code `exists` if the target exists. */
  rename(from: string, to: string): Promise<void>;
  /** `false` = the server does not offer posix-rename@openssh.com. */
  posixRename(from: string, to: string): Promise<boolean>;
  unlink(p: string): Promise<void>;
  mkdir(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
}

export interface RemoteExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface RemoteExecOpts {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /**
   * On timeout, ask the server to send SIGTERM to the command before the
   * channel is closed (default true). `false` for commands that must not be
   * interrupted halfway, e.g. a recursive delete.
   */
  terminateOnTimeout?: boolean;
  /**
   * Aborting it asks the server to send SIGTERM to the command and closes the
   * channel; the exec rejects with code `aborted`. A call still waiting for an
   * exec slot gives up its place without being sent.
   */
  signal?: AbortSignal;
  /**
   * `stop` (default): output beyond `maxOutputBytes` ends the command (TERM,
   * channel closed, code null). `headTail`: the command keeps running; each
   * stream keeps its head and a rolling tail (`HeadTailOutput`), `truncated`
   * means bytes were omitted and the exit code is kept.
   */
  outputMode?: 'stop' | 'headTail';
  /** Exec slots to use (default `ide`); see SSH_SESSION_MAX_AGENT_EXEC. */
  lane?: RemoteExecLane;
}

/** What the driver receives: every option resolved, `signal` stays optional. */
// The lane is the sessions service's business; drivers never see it.
export type RemoteDriverExecOpts = Required<Omit<RemoteExecOpts, 'signal' | 'lane'>> & Pick<RemoteExecOpts, 'signal'>;

/** `timeout`: a usable `timeout SECS CMD` exists, so a long command can be bounded on the server. */
export interface RemoteProbe { rg: boolean; git: boolean; timeout: boolean; base64: boolean; uid: number; gid: number }

export interface RemoteSession {
  fs: RemoteFs;
  exec(command: string, opts?: RemoteExecOpts): Promise<RemoteExecResult>;
  /** Cached per session. */
  probe(): Promise<RemoteProbe>;
}

export type RemoteErrorCode =
  | 'not_found'
  | 'exists'
  | 'denied'
  | 'too_large'
  | 'timeout'
  | 'aborted'
  | 'disconnected'
  | 'failure';

/** Output an exec had collected before it timed out or was aborted. */
export interface RemoteExecPartial {
  stdout: string;
  stderr: string;
  /** The output had already hit `maxOutputBytes`. */
  truncated?: boolean;
}

/** Error of a remote operation with a stable `code` (see `RemoteErrorCode`). */
export class RemoteError extends Error {
  constructor(
    public readonly code: RemoteErrorCode,
    message: string,
    /** Set by exec on `timeout` / `aborted`. */
    public readonly partial?: RemoteExecPartial,
  ) {
    super(message);
    this.name = 'RemoteError';
  }
}

export function isRemoteError(err: unknown): err is RemoteError {
  return err instanceof RemoteError;
}

/**
 * Raw per-connection operations produced by the driver factory. The sessions
 * service wraps it with activity tracking, timeouts, the exec cap and the
 * probe cache, so a driver only has to talk to the server.
 */
export interface RemoteSessionDriver {
  fs: RemoteFs;
  exec(command: string, opts: RemoteDriverExecOpts): Promise<RemoteExecResult>;
  /** Closes the driver's channels; the client itself is closed by the caller. */
  close(): void;
}

export interface RemoteDriverContext {
  /** The driver reports a lost channel (e.g. the SFTP subsystem closed). */
  onLost(err: Error): void;
}

/** Turns a ready ssh2 client into a driver; injected so checks can fake it. */
export type RemoteDriverFactory<C = unknown> = (
  client: C,
  ctx: RemoteDriverContext,
) => Promise<RemoteSessionDriver>;

/**
 * One exec: which of rg/git/base64 exist, whether `timeout` is usable, and the remote
 * uid/gid. Parsed by `parseProbeOutput`. `timeout` is tested by running it:
 * old busybox builds only accept `timeout -t SECS`, so their `timeout 1 true`
 * fails just like `timeout -s TERM 18 rg …` would. `base64` likewise: it
 * must decode with `-d` (old macOS only knows `-D`), which agent commands rely on.
 */
export const PROBE_COMMAND =
  'command -v rg >/dev/null 2>&1 && echo rg=1 || echo rg=0; '
  + 'command -v git >/dev/null 2>&1 && echo git=1 || echo git=0; '
  + 'timeout 1 true >/dev/null 2>&1 && echo timeout=1 || echo timeout=0; '
  + '[ "$(printf %s eA== | base64 -d 2>/dev/null)" = x ] && echo base64=1 || echo base64=0; '
  + 'echo "uid=$(id -u 2>/dev/null)"; '
  + 'echo "gid=$(id -g 2>/dev/null)"';

/** Tolerates shell noise (motd, CRLF); unknown values fall back to false / -1. */
export function parseProbeOutput(stdout: string): RemoteProbe {
  const flag = (name: string): boolean => new RegExp(`^${name}=1\\s*$`, 'm').test(stdout);
  const id = (name: string): number => {
    const m = new RegExp(`^${name}=(\\d+)\\s*$`, 'm').exec(stdout);
    const v = m ? Number(m[1]) : -1;
    return Number.isSafeInteger(v) ? v : -1;
  };
  return {
    rg: flag('rg'),
    git: flag('git'),
    timeout: flag('timeout'),
    base64: flag('base64'),
    uid: id('uid'),
    gid: id('gid'),
  };
}
