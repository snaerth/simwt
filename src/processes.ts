import os from 'node:os'
import path from 'node:path'
import { run, sleep } from './exec.ts'

export type Lingerer = { pid: number; command: string; cwd: string }

/**
 * Shells and agent sessions are what a person is sitting in. Orca closes the terminals that hold
 * them, and killing one from under someone is worse than leaving it, so they are never ours to stop.
 */
const NEVER_STOP = new Set(['zsh', 'bash', 'sh', 'fish', 'login', 'claude', 'codex'])

async function ancestors() {
  const result = await run('ps', ['-axo', 'pid=,ppid='])
  const parentOf = new Map<number, number>()

  for (const line of result.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)

    if (pid !== undefined && ppid !== undefined && !Number.isNaN(pid)) {
      parentOf.set(pid, ppid)
    }
  }

  const chain = new Set<number>()

  for (let pid: number | undefined = process.pid; pid !== undefined && pid > 1; ) {
    chain.add(pid)
    pid = parentOf.get(pid)
  }

  return chain
}

/**
 * Every process of ours whose working directory is inside `root`. A dev server started in a
 * worktree keeps running after the worktree is archived, writing `.expo` and `.vite` back into a
 * path that no longer exists and holding memory that ends up in swap. On this machine that was
 * days old Metro, nest and vite processes for worktrees long gone, and 29 GB of swap on disk.
 *
 * The hook itself runs inside the worktree, so this process and its parents are left out.
 */
export async function processesUnder(root: string): Promise<Lingerer[]> {
  const uid = String(os.userInfo().uid)
  // lsof exits 1 when any process could not be inspected, so the output is read regardless.
  const result = await run('lsof', ['-nP', '-a', '-u', uid, '-d', 'cwd', '-Fpcn'], {
    timeoutMs: 20_000,
  })
  const skip = await ancestors()
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  const found: Lingerer[] = []
  let current: Partial<Lingerer> = {}

  for (const line of result.stdout.split('\n')) {
    const value = line.slice(1)

    switch (line[0]) {
      case 'p':
        current = { pid: Number(value) }
        break
      case 'c':
        current.command = value
        break
      case 'n':
        current.cwd = value

        if (
          current.pid !== undefined &&
          !skip.has(current.pid) &&
          !NEVER_STOP.has(current.command ?? '') &&
          (value === root || value.startsWith(prefix))
        ) {
          found.push(current as Lingerer)
        }
        break
    }
  }

  return found
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

/** TERM first so Metro and friends can let go of their ports, KILL for whatever ignores it. */
export async function stopProcesses(lingerers: Lingerer[], graceMs = 3_000) {
  for (const { pid } of lingerers) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }

  const deadline = Date.now() + graceMs

  while (Date.now() < deadline && lingerers.some(({ pid }) => alive(pid))) {
    await sleep(200)
  }

  for (const { pid } of lingerers) {
    if (alive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
}
