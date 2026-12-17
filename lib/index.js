/**
 * dsh-diff-review — host half.
 *
 * Gates mutating file tools (`write`, `edit`) behind a user review in the
 * sidebar: the call parks on a `tools/pre-execute` waterfall until the user
 * accepts or rejects the pending change, then either delegates to `next()`
 * (the tool really runs) or denies it.
 *
 * Transport to the browser half is a small same-origin HTTP surface fenced by
 * the host connection's own admission — `connection.admit` since DSH 0.2.3,
 * `connection.requestRejection` before it — mirroring the official
 * `dsh-better-sidebar` pattern. No typert descriptors, no profile surgery.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createHistory, sha256 } from './history.js'
import { createSwitches } from './switches.js'

const NS = 'diff-review'
const API_PREFIX = '/diff-review/api'
const MAX_BODY_BYTES = 1 << 20
/**
 * The ceiling for `applyEdited`, which carries a whole file's new text.
 *
 * `MAX_STORED_CHARS` is a character count and this is a byte count of JSON, so
 * the two are not comparable directly: 800k CJK characters escape to roughly
 * 2.4MB. 8MB covers the whole stored range with room for the escaping.
 */
const MAX_EDIT_BODY_BYTES = 8 << 20
const MAX_STORED_CHARS = 800_000
const MAX_DIFF_CELLS = 4_000_000
const CONTEXT_LINES = 3

/**
 * Tools this plugin draws a precise diff for.
 *
 * These keep their own branches because they can be read exactly: `write` hands
 * over the new text, `edit` hands over both sides of a replacement, and `pwsh`
 * can be parsed. Every other tool is judged by {@link mutatingIntent} instead of
 * by name, so a filesystem MCP server — whose tool names this plugin has never
 * heard of — is still reviewed.
 */
const DIFFABLE_TOOLS = new Set(['write', 'edit', 'pwsh'])

/* ------------------------------------------------- unknown tools by shape -- */

/**
 * Verbs that mean "this call changes a file".
 *
 * An unknown tool is described only by its name and arguments, so the question
 * "does this write?" has to be answered from those two things. A tool that
 * merely mentions a path — `read`, `present`, a viewer, a diff — names none of
 * these verbs and is let through untouched.
 */
const MUTATING_VERBS = new Set([
  'write', 'create', 'delete', 'remove', 'edit', 'update', 'append', 'rename',
  'move', 'copy', 'mkdir', 'rmdir', 'truncate', 'save', 'put', 'upload',
  'patch', 'insert', 'replace', 'overwrite', 'unlink', 'touch', 'set', 'drop',
  'trash', 'erase', 'wipe', 'extract', 'unzip', 'chmod', 'chown', 'mkdirp',
])

/** Verbs that remove rather than rewrite, so the panel can word the badge. */
const REMOVAL_VERBS = new Set([
  'delete', 'remove', 'unlink', 'rmdir', 'drop', 'trash', 'erase', 'wipe', 'rm', 'del',
])

/** Argument keys whose value is the thing being acted on, not a description. */
const PATH_ARG_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filepath', 'file_path', 'target',
  'targets', 'destination', 'dest', 'source', 'src', 'dir', 'directory',
  'folder', 'output', 'outfile', 'out_file', 'to', 'from', 'name',
  'absolute_path', 'relative_path', 'new_path', 'old_path',
])

/**
 * Argument keys that carry the new text rather than a location.
 *
 * An MCP filesystem server names these the same way everywhere, so a write it is
 * about to make can be shown as a real diff instead of "the file will change,
 * contents unknown". `source` is deliberately absent: on a copy call it is a
 * path, and reading it as text would diff a file against its own name.
 */
const CONTENT_ARG_KEYS = new Set([
  'content', 'contents', 'text', 'data', 'body', 'new_content', 'new_text',
  'newtext', 'value', 'payload', 'source_code',
])

/**
 * Argument keys whose value names the operation itself.
 *
 * Only these may spell out a mutating verb. Scanning every string value was the
 * obvious version and it was wrong: `grep({pattern: "write", path: …})` reads as
 * a write, so a search would have been parked for approval. A one-word verb in
 * `op` / `action` / `mode` is how MCP servers actually spell the operation; a
 * verb anywhere else is prose.
 */
const OPERATION_ARG_KEYS = new Set([
  'op', 'operation', 'action', 'mode', 'type', 'method',
])

/** Split a name or a key into lowercase word tokens (`sftp_write` → sftp, write). */
function verbTokens(text) {
  return String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== '')
}

/** True for a string that is plausibly a filesystem path rather than prose. */
function looksLikePath(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '' || text.length > 4096) return false
  if (/^[A-Za-z]:[\\/]/.test(text)) return true
  if (text.startsWith('\\\\')) return true
  if (/^\.{1,2}[\\/]/.test(text)) return true
  if (/^[\\/]/.test(text)) return true
  // `sub/dir/file.ext` — a separator plus an extension is specific enough not
  // to catch prose, which is what every false positive here would have to be.
  return /[\\/]/.test(text) && /\.[A-Za-z0-9]{1,8}$/.test(text)
}

/**
 * Every string value in an arguments object, one level of nesting included.
 *
 * Kept for the diagnostic shape report; deciding whether a call mutates is done
 * from the tool name and the operation argument only, because a verb in prose is
 * not an operation.
 */
function argumentStrings(value, out = [], depth = 0) {
  if (depth > 3 || value === null || value === undefined) return out
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) argumentStrings(item, out, depth + 1)
    return out
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) argumentStrings(item, out, depth + 1)
  }
  return out
}

/**
 * Describe what an unrecognised tool is about to do, or `undefined` to let it be.
 *
 * The gate cannot know a third-party tool's semantics, so it decides from shape:
 * a mutating verb somewhere in the name or the argument keys, plus at least one
 * path-shaped argument value. Both halves are required — a verb with no path is
 * `db_execute("DELETE FROM …")`, a path with no verb is `read`, and neither of
 * those is a file change this panel could show.
 */
function mutatingIntent(name, args) {
  if (args === null || typeof args !== 'object') return undefined
  const nameMutation = verbTokens(name).some((token) => MUTATING_VERBS.has(token))
  // `{"op": "write", "path": …}` — a mutating verb as the *value* of the
  // operation argument is how most MCP servers spell it. Only that one key is
  // read: a one-word verb in `type: "write"` is an operation, while the same
  // word in `pattern: "write"` is a search target, and treating the two alike
  // parked a `grep` for approval.
  const valueMutation = Object.entries(args).some(([key, value]) => {
    if (!OPERATION_ARG_KEYS.has(key.toLowerCase())) return false
    return verbTokens(value).every((token) => MUTATING_VERBS.has(token)) && verbTokens(value).length > 0
  })
  if (!nameMutation && !valueMutation) return undefined

  const paths = []
  for (const [key, value] of Object.entries(args)) {
    const lower = key.toLowerCase()
    const looksTarget = PATH_ARG_KEYS.has(lower)
      || lower.includes('path') || lower.includes('file') || lower.includes('dir')
    const candidates = Array.isArray(value) ? value : [value]
    for (const candidate of candidates) {
      if (!looksTarget || !looksLikePath(candidate)) continue
      const text = candidate.trim()
      if (!paths.includes(text)) paths.push(text)
    }
  }
  // A verb with no path is `db_execute("DELETE FROM …")` or a log write to a
  // stream: nothing here could draw a before/after, so it is not this gate's work.
  if (paths.length === 0) return undefined

  // The new text, when the call carries it. An MCP `write_file` passes the whole
  // file body, so the panel can show the real diff; a call that only says "here
  // is the path I am going to change" leaves `content` undefined and the panel
  // says so instead of guessing.
  let content
  for (const [key, value] of Object.entries(args)) {
    if (!CONTENT_ARG_KEYS.has(key.toLowerCase())) continue
    if (typeof value !== 'string') continue
    content = value
    break
  }

  const tokens = [...verbTokens(name), ...Object.entries(args).flatMap(([key, value]) =>
    OPERATION_ARG_KEYS.has(key.toLowerCase()) ? verbTokens(value) : [],
  )]
  const verb = tokens.find((token) => MUTATING_VERBS.has(token)) ?? ''
  return { op: REMOVAL_VERBS.has(verb) ? 'delete' : 'write', paths, verb, content }
}

/** PowerShell statements that destroy or rewrite a file without a `fs` call. */
// Cmdlets after which the path it names no longer holds what it did: the file is
// gone, or it now lives somewhere else. Both stay gated even inside an exempt
// request — a file that moved cannot be found by looking where it was.
const SHELL_DELETE_CMDLETS = new Set([
  'remove-item',
  'ri',
  'rm',
  'del',
  'erase',
  'rd',
  'rmdir',
  'rename-item',
  'ren',
  'rni',
  'move-item',
  'mi',
  'move',
  'mv',
  'restore-item',
  'clear-recyclebin',
])
// Cmdlets that empty a file's contents while leaving the file in place. They are
// edits, not removals: `Clear-Content x.txt` is how a script deletes every line
// of a file, and the outcome is a known empty string, so it gets a diff.
const SHELL_TRUNCATE_CMDLETS = new Set(['clear-content', 'clc', 'clear-item', 'cli'])
const SHELL_WRITE_CMDLETS = new Set([
  'set-content',
  'sc',
  'out-file',
  'add-content',
  'ac',
  'set-item',
  'si',
  'new-item',
  'ni',
  'set-itemproperty',
  'sp',
  'copy-item',
  'cpi',
  'copy',
  'cp',
  'tee-object',
  'tee',
  'export-csv',
  'epcsv',
  'export-clixml',
  'epcxml',
  'compress-archive',
  'expand-archive',
  'set-acl',
  'save-module',
  'start-transcript',
  'mkdir',
  'md',
])
/** Of the write cmdlets, the ones that extend the file instead of replacing it. */
const SHELL_APPEND_CMDLETS = new Set(['add-content', 'ac'])

/**
 * Cmdlets that write a file only when they are told where to write it.
 *
 * `Invoke-WebRequest https://example.com` reads a page and prints it; the same
 * command with `-OutFile a.html` writes one. Treating the cmdlet as a write
 * either way was wrong in both directions, so the flag decides — and the URL,
 * which is not a file, is never mistaken for one.
 */
const SHELL_FLAG_WRITE_VERBS = new Set(['invoke-webrequest', 'iwr'])
/**
 * Cmdlets whose second positional argument is a destination, not content.
 *
 * `Copy-Item a.txt b.txt` names the place the copy goes to; the text that lands
 * there is `a.txt`'s. Reading the second argument as the content made the panel
 * offer to write the text "b.txt" into "a.txt" — the opposite of what the
 * command does. A move and a rename have the same shape: the source goes away
 * and the destination comes into being.
 */
const SHELL_COPY_CMDLETS = new Set(['copy-item', 'cpi', 'copy', 'cp'])
const SHELL_MOVE_CMDLETS = new Set(['move-item', 'mi', 'move', 'mv'])
const SHELL_RENAME_CMDLETS = new Set(['rename-item', 'ren', 'rni'])

/**
 * Programs that only launch another program.
 *
 * `sudo rm a.txt` and `rm a.txt` are the same command, and only the first one
 * used to slip through: the parser read the first word, found a program it did
 * not know, and let the whole thing go. The wrapper is skipped, and the command
 * it wraps is judged as if it had been typed on its own.
 */
const SHELL_WRAPPER_PREFIXES = new Set([
  'sudo',
  'doas',
  'env',
  'command',
  'nohup',
  'nice',
  'ionice',
  'time',
  'busybox',
  'xargs',
  'wsl',
  'not',
  'then',
  'do',
  'else',
])

/** A file that is a script when it is the thing being run. */
const SHELL_SCRIPT_FILE_RE = /\.(?:ps1|psm1|bat|cmd|sh|bash|zsh)$/i

/**
 * Hosts that run a script file named on the command line.
 *
 * `powershell -File deploy.ps1` and `bash deploy.sh` are the same program as
 * `.\deploy.ps1`, handed to a host instead of named directly. The host list is
 * deliberately short: the file has to be one this plugin would have caught when
 * it was run directly, and only the hosts that take a file that way qualify.
 */
const SHELL_SCRIPT_FILE_HOSTS = new Set(['powershell', 'pwsh', 'bash', 'sh', 'zsh'])

/**
 * The script file a host was told to run, when the file is named as an argument
 * rather than as the command itself.
 *
 * `powershell -File deploy.ps1` and `bash deploy.sh` are the same program as
 * `.\deploy.ps1`, handed to a host instead of named directly: the text is in the
 * file, not on the command line, so the command has to be confirmed as a whole.
 * Only the hosts that take a file that way qualify, and only a file this plugin
 * would have caught when it was run directly.
 */
function scriptFileArgumentOf(tokens) {
  if (tokens.length < 2) return null
  if (!SHELL_SCRIPT_FILE_HOSTS.has(commandWordOf(tokens[0]))) return null
  const lowered = tokens.map((token) => token.toLowerCase())
  // Source text on the command line is read as text by the host-unwrapping path;
  // there is no file in that form, and its payload is judged there.
  if (lowered.slice(1).some((token) => SHELL_INLINE_CODE_FLAGS.has(token))) return null
  // `-File` names the script that follows it.
  const flagAt = lowered.findIndex((token) => token === '-file')
  if (flagAt !== -1) {
    const named = tokens[flagAt + 1]
    if (named === undefined) return null
    const path = stripQuotes(named)
    return SHELL_SCRIPT_FILE_RE.test(path) ? path : null
  }
  // Otherwise the script is the first argument that is not a flag.
  for (let i = 1; i < tokens.length; i += 1) {
    if (tokens[i].startsWith('-')) continue
    const path = stripQuotes(tokens[i])
    return SHELL_SCRIPT_FILE_RE.test(path) ? path : null
  }
  return null
}

/** Flags whose following token is a value; only path-ish ones count as targets. */
const SHELL_VALUE_FLAGS = new Set([
  '-path',
  '-literalpath',
  '-filepath',
  '-destination',
  '-value',
  '-filter',
  '-include',
  '-exclude',
  '-credential',
  '-erroraction',
  '-stream',
  '-encoding',
  '-name',
  '-itemtype',
  '-delimiter',
  '-width',
  '-inputobject',
  // Flags that carry a file name this file did not know about. `Invoke-WebRequest
  // -OutFile a.html` writes a file; `Expand-Archive -DestinationPath dir` puts one
  // there. They were read as ordinary values, so the file the command names was
  // never the one that was reviewed.
  '-outfile',
  '-destinationpath',
  '-outputpath',
  '-file',
  '-literal',
  // An ACL is a value, not a path: without it the object was mistaken for the
  // second file of the command and the panel showed `a.txt, $acl`.
  '-aclobject',
  '-acl',
])
const SHELL_PATH_FLAGS = new Set([
  '-path',
  '-literalpath',
  '-filepath',
  '-destination',
  '-outfile',
  '-destinationpath',
  '-outputpath',
])

/**
 * Everything below widens the net from "cmdlets we listed" to "anything that
 * looks like it writes".
 *
 * A whitelist of cmdlets can never cover PowerShell: `Set-Item`, `New-Item`,
 * `Tee-Object`, `Export-Csv`, `Rename-Item`, `Move-Item`, `Copy-Item`,
 * `[IO.File]::WriteAllText`, `cmd /c del`, `iex`, `git clean` and an open-ended
 * tail of community modules each rewrite files without mentioning a name we
 * happened to list. That is why the same class of report kept coming back after
 * every single-name patch. The rules now key off *shape* instead of inventory:
 * PowerShell's own verb-noun convention, .NET member calls, programs that take
 * code as a string, and the handful of external tools that mutate in place.
 */
const SHELL_MUTATING_PREFIXES = [
  'set-',
  'new-',
  'remove-',
  'clear-',
  'rename-',
  'move-',
  'copy-',
  'add-',
  'out-',
  'tee-',
  'write-',
  'save-',
  'export-',
  'import-',
  'compress-',
  'expand-',
  'restore-',
  // `Block-File` and `Unblock-File` are deliberately absent: they only add or
  // remove the "downloaded from the internet" mark that lives beside the file,
  // and no byte of it changes. Asking the reviewer about them was a prompt about
  // something they cannot see in the diff.
  'mount-',
  // `Format-*` is deliberately absent too. Every `Format-` cmdlet — `Format-Table`,
  // `Format-List`, `Format-Volume`, `Format-Hex` — shapes something for a person to
  // look at, and `Format-Volume` writes to a volume, not to a file. Asking about
  // `Format-Volume -DriveLetter D` was a prompt about a disk that the diff could
  // not show and that the reviewer could not refuse in any useful way.
]

/**
 * Verbs that carry a mutating prefix but only touch the pipeline or the session.
 * Kept as an explicit list so every exemption is a decision, not an accident.
 */
const SHELL_HARMLESS_VERBS = new Set([
  'write-host',
  'write-output',
  'write-verbose',
  'write-information',
  'write-debug',
  'write-progress',
  'write-warning',
  'out-host',
  'out-string',
  'out-null',
  'out-gridview',
  'out-default',
  'format-table',
  'format-list',
  'format-wide',
  'format-custom',
  'format-hex',
  'start-sleep',
  'stop-transcript',
  'set-location',
  'set-variable',
  'set-strictmode',
  'push-location',
  'pop-location',
  'invoke-command',
  'invoke-webrequest',
  'invoke-restmethod',
  // In-memory only: they build objects, variables or aliases in the session.
  'add-member',
  'add-type',
  'add-history',
  'new-object',
  'new-variable',
  'set-alias',
  'set-psdebug',
  'write-error',
  'clear-host',
  'remove-variable',
  'remove-module',
  'remove-job',
  'remove-psdrive',
  'remove-alias',
  'import-module',
  'import-csv',
  'import-clixml',
  'import-localizeddata',
])

/**
 * A .NET member call named like a write: `[IO.File]::WriteAllText(...)` and friends.
 *
 * `new` belongs here for the same reason `create` does: `[IO.StreamWriter]::new('a')`
 * opens a file for writing, and the owning type — not the member name — decides
 * whether the call can reach the disk at all.
 */
const SHELL_MUTATING_MEMBER_RE = /::\s*(?:write|append|create|delete|move|copy|replace|open|truncate|save|remove|rename|set|new)\w*\s*\(/i
/** The subset of those that removes the target rather than filling it. */
const SHELL_MEMBER_DELETE_RE = /::\s*(?:delete|remove)\w*\s*\(/i
/** The subset of those that extend the target instead of replacing it. */
const SHELL_MEMBER_APPEND_RE = /::\s*append\w*\s*\(/i

/**
 * The only .NET types whose members can reach the disk.
 *
 * A member name alone says nothing: `SHA256]::Create()` and `File]::Create('a')`
 * were both read as "creates something", and the first one is a hash object held
 * in memory. The owning type is the part that decides, so a call is a write only
 * when it comes from one of these — or when it is handed a path.
 */
const SHELL_DISK_MEMBER_OWNER = /file|directory|streamwriter|zipfile|ziparchive|filesystem|isolatedstorage/i

/**
 * Verbs that execute or launch whatever they are handed, so the files they touch
 * only exist at run time: `iex $code`, `cmd /c del x`, `Start-Process x`.
 */
const SHELL_EXEC_ALWAYS = new Set([
  'iex',
  'invoke-expression',
  'invoke-item',
  'start-process',
  'saps',
  'mshta',
  'rundll32',
  'regsvr32',
])

/** Hosts that run supplied code only when one of the flags below is present. */
const SHELL_CODE_HOSTS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'wsl',
  'cscript',
  'wscript',
  'node',
  'nodejs',
  'python',
  'python3',
  'py',
  'perl',
  'ruby',
  'php',
])
/** Flags that turn a host into `program "<code>"`. */
const SHELL_INLINE_CODE_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '-command',
  '-com',
  '-encodedcommand',
  '-ec',
  '-enc',
  '/c',
  '/k',
])

/**
 * Interpreters whose `-e`-style payload is ordinary source text this parser can
 * read. Deliberately short: `cmd /c del x` and `bash -c 'rm …'` also hand over a
 * string, but that string is *shell*, and judging it with the words below would
 * wave through a deletion spelled with a verb this file never lists.
 */
const SHELL_SCRIPT_HOSTS = new Set(['node', 'nodejs', 'python', 'python3', 'py'])
/** The flags those hosts use to take source text on the command line. */
const SHELL_SCRIPT_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c'])

/**
 * Words that mean the script touched the disk, written without underscores and
 * matched against identifiers with their underscores removed as well, so
 * `writeFileSync`, `write_file` and `to_csv` all hit.
 *
 * This list decides when the read-only shortcut is *withdrawn*, and its failure
 * mode is asymmetric on purpose: a writing word it misses means a write is
 * reviewed as if it were harmless, so every ordinary way a script produces a
 * file has to be here — Node's `fs`, Python's builtins and `shutil`, numpy and
 * pandas. A straggler that only appears inside a string literal costs one extra
 * prompt instead, which is the cheap direction to be wrong in.
 */
const SHELL_SCRIPT_WRITE_WORDS = new Set([
  'write', 'writeline', 'writelines', 'writefile', 'writesync', 'writetext',
  'writebytes', 'writefilesync', 'appendfile', 'appendfilesync', 'createwritestream',
  'fdopen', 'unlink', 'unlinksync', 'rm', 'rmsync', 'rmdir', 'rmdirsync', 'rmtree',
  'remove', 'removesync', 'rename', 'renamesync', 'copytree',
  'copyfile', 'copyfilesync', 'cp', 'cpsync', 'mkdir',
  'mkdirsync', 'mkdtemp', 'mkdtempsync', 'truncate', 'truncatesync', 'ftruncate',
  'chmod', 'chown', 'utimes', 'symlink', 'dump', 'save', 'savez',
  'savetxt', 'savefig', 'imsave', 'tocsv', 'toexcel', 'tojson', 'tohtml',
  'topickle', 'tofile', 'extractall', 'extract', 'fsync', 'writealltext',
  'writealllines', 'writeallbytes', 'appendalltext',
])

/**
 * Write calls whose name is also an everyday method on something else.
 *
 * `list.copy()` and `text.replace()` are among the most common things a read-only
 * script does, so these only count when a disk module is spelled out in front of
 * them — `shutil.copy`, `os.replace`, `path.touch`. Flagging the bare name kept
 * ordinary report scripts behind the panel, which is the noise this recognition
 * exists to remove; the module prefix is what makes the call about a file.
 */
const SHELL_SCRIPT_CONTEXT_WORDS = new Set(['replace', 'move', 'copy', 'link', 'touch'])

/** The receivers that turn one of the words above into a filesystem call. */
const SHELL_SCRIPT_CONTEXT_RE =
  /\b(?:fs|fsp|fse|os|shutil|path|pathlib|io|np|numpy|pd|pandas|plt|matplotlib|cv2|PIL|Image|zipfile|tarfile|gzip|sh|glob|tempfile|subprocess)\s*\.\s*(?:replace|move|copy|link|touch)\b/i

/** String literals, so a word inside a message is not read as a call. */
const SHELL_SCRIPT_STRING_RE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g

/**
 * `open` is the one call whose meaning depends on its mode: without a writing
 * mode it only reads. Rather than gate every Python script that opens a file for
 * reading, the call is recognised by the mode literal next to it — and only
 * *there*, so `print('a')` in a report script does not read as a write mode.
 *
 * The gap between the parenthesis and the mode is written as "up to a semicolon"
 * because the path argument is usually a call itself (`open(os.path.join(a, b),
 * 'w')`), and stopping at the first `)` would never reach the mode.
 */
const SHELL_SCRIPT_WRITE_OPEN_RE =
  /\b\w*open\w*\s*\([^;\n]{0,200}?[`'"](?:w|wb|wt|a|ab|at|x|xb|r\+|w\+|a\+)[b+]*[`'"]/i

/**
 * Words that hand control to something this parser cannot follow at all. A
 * script that launches a program can do anything, so the read-only shortcut is
 * withdrawn the moment one of these appears.
 */
const SHELL_SCRIPT_OPAQUE_WORDS = new Set([
  'childprocess', 'execsync', 'execfile', 'execfilesync', 'spawn', 'spawnsync',
  'fork', 'eval', 'workerthreads',
])

/** Identifiers in a piece of source text, underscores and dollars removed. */
function scriptWords(text) {
  const out = []
  const found = String(text).toLowerCase().match(/[a-z0-9_$]+/g)
  if (found === null) return out
  for (const word of found) out.push(word.replace(/[_$]/g, ''))
  return out
}

/**
 * Whether an inline script can only read.
 *
 * This is the answer to a concrete complaint: a `node -e` that loaded a YAML file
 * and printed two numbers was shown as "the result is not knowable up front" with
 * thirty lines of code to read. The script's text *is* readable, so the decision
 * is made on what it names — a disk-writing call, a writing `open()` mode, or a
 * way to launch another program withdraws the shortcut, and nothing else does.
 *
 * The order matters. Strings go first so a message that mentions "write" is not
 * mistaken for a call, then the harmless sinks (`console.log`, `process.stdout
 * .write`) are erased so printing is never read as writing. Only then are
 * identifiers compared against the writing words. A script whose payload is not
 * even a string (built at run time from variables) returns `false`: unknown
 * is not the same as harmless.
 */
function scriptReadsOnly(payload) {
  if (typeof payload !== 'string' || payload.trim() === '') return false
  // A writing `open()` mode is the one signal that lives inside a string literal,
  // so it is checked before the literals are stripped.
  if (SHELL_SCRIPT_WRITE_OPEN_RE.test(payload)) return false
  const code = payload
    .replace(SHELL_SCRIPT_STRING_RE, ' ')
    .replace(SHELL_SCRIPT_HARMLESS_SINKS, ' ')
  const words = scriptWords(code)
  // Nothing left once the literals and the printing calls are gone: the script
  // computes nothing and writes nothing.
  if (words.length === 0) return true
  for (const word of words) {
    if (SHELL_SCRIPT_OPAQUE_WORDS.has(word)) return false
    if (SHELL_SCRIPT_WRITE_WORDS.has(word)) return false
  }
  // The everyday method names only count with a disk module spelled out in front.
  if (SHELL_SCRIPT_CONTEXT_RE.test(code)) return false
  return true
}

/**
 * The source text a statement hands to an interpreter, or `null`.
 *
 * `node -e '…'`, `python -c '…'`, `py -3 -c '…'`. The flag is looked up anywhere
 * after the host name because `python -3 -c` puts an option in between.
 */
function inlineScriptOf(statement) {
  const tokens = tokenize(statement)
  if (tokens.length < 2) return null
  const lowered = tokens.map((token) => token.toLowerCase())
  let verb = lowered[0]
  if (verb.includes('/') || verb.includes('\\')) return null
  verb = verb.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')
  if (!SHELL_SCRIPT_HOSTS.has(verb)) return null
  for (let i = 1; i < tokens.length; i += 1) {
    if (!SHELL_SCRIPT_FLAGS.has(lowered[i])) continue
    const payload = tokens[i + 1]
    if (payload === undefined) return null
    const whole = wholeQuoted(payload)
    return whole === null ? stripQuotes(payload) : whole
  }
  return null
}

/**
 * Shells that take a whole command line as one argument.
 *
 * `cmd /c del x`, `bash -c 'rm y'`, `powershell -Command 'Remove-Item z'`: the
 * host name says nothing about what happens, and the string after the flag is
 * *shell* rather than source text, so `SHELL_SCRIPT_HOSTS` deliberately leaves
 * these out. They are listed here instead, where the payload is handed back to
 * the command parser rather than to the script reader.
 *
 * `cscript`, `wscript` and `mshta` are absent on purpose: what follows them is a
 * file name, not a command line, so unwrapping would invent a command.
 */
const SHELL_SHELL_HOSTS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
])

/**
 * The flags those shells use to take the command line on the command line.
 *
 * `-encodedcommand` is missing on purpose: its payload is base64 and cannot be
 * read before the fact, so it has to stay a command-level review.
 */
const SHELL_SHELL_FLAGS = new Set(['/c', '/k', '-c', '-command', '-com', '--command'])

/**
 * The shells whose short options may be written in one bundle.
 *
 * `bash -lc 'rm a.txt'` is `-l` (login shell) plus `-c` (command), and the
 * command line is the argument that follows. Only the exact `-c` used to be
 * recognised, so the bundled form handed over its payload to nothing at all:
 * the statement looked like a plain `bash` with no write in it, and the gate
 * let it through.
 */
const SHELL_BUNDLED_FLAG_HOSTS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish'])

/**
 * Whether a token is the flag that hands a shell its command line.
 *
 * The answer depends on the host, because the same spelling means different
 * things to different shells: `-c` is the command flag for `bash`, and `-enc`
 * is the base64 payload flag for PowerShell, which cannot be read before the
 * fact and therefore has to stay a command-level review.
 */
function shellCommandFlagOf(host, token) {
  if (SHELL_SHELL_FLAGS.has(token)) return true
  if (!SHELL_BUNDLED_FLAG_HOSTS.has(host)) return false
  // The bundled options are read left to right and `c` takes the argument, so
  // it has to be the last of them: `bash -lc 'x'` is `-l` then `-c`.
  return /^-[a-z]*c$/.test(token)
}

/**
 * How many shells may nest before the look-through stops.
 *
 * `cmd /c "bash -c 'node x.mjs'"` is legal and the innermost statement is what
 * matters, but every level costs a parse and a loop of shells is not a shape worth
 * following. Past this depth the wrapper is judged on its own, which is the
 * conservative answer.
 */
const SHELL_UNWRAP_DEPTH = 3

/**
 * Drop the quotes around a leading quoted run, keeping whatever follows it.
 *
 * `"del x" 2>&1` is one command line whose quoted part is only the command.
 * `wholeQuoted` requires the closing quote to be the token's last character, so
 * the redirect tail made it give up, and `stripQuotes` then did nothing at all:
 * the token begins with a quote but does not end with one, so the whole line
 * stayed quoted and `shellOpsOf` read it as a program path. Unquoting just the
 * first run keeps the tail the way the shell would, without inventing a payload
 * out of mixed fragments. An unclosed quote returns the token unchanged, which
 * keeps the conservative path.
 */
function unquoteLeadingRun(token) {
  const quote = token[0]
  if (quote !== "'" && quote !== '"') return stripQuotes(token)
  let out = ''
  for (let i = 1; i < token.length; i += 1) {
    const ch = token[i]
    if (ch !== quote) {
      out += ch
      continue
    }
    if (quote === "'" && token[i + 1] === "'") {
      out += "'"
      i += 1
      continue
    }
    return out + token.slice(i + 1)
  }
  return token
}

/**
 * The shell host a statement runs, plus the command line it was handed.
 *
 * The host name matters as much as the payload: `cmd` expands `%TEMP%` and
 * PowerShell expands `$env:TEMP`, so a payload can only be judged disposable
 * against the flavour of the shell that will actually run it.
 *
 * Everything after the flag is taken, not just the next token: `cmd /c del a.txt`
 * is five words in a row with no quotes, and only the first of them is the flag.
 */
function shellHostOf(statement) {
  const tokens = tokenize(statement)
  if (tokens.length < 3) return null
  const lowered = tokens.map((token) => token.toLowerCase())
  let verb = lowered[0]
  // A group around the whole command puts a parenthesis flush against the host
  // name: `(cmd /c "del x")` arrives as `(cmd`. Without this the host was not
  // recognised, so a disposable payload went on being reviewed as unknowable.
  // The same stripping happens in `shellOpsOf`; both read a verb out of the first
  // token, so both have to survive the same wrappers.
  verb = verb.replace(/^[(`]+/, '').replace(/[),]+$/, '')
  // `C:\Windows\System32\cmd.exe /c …` is the same shell; the directory is not
  // a verb, so the basename is what gets compared.
  const cut = Math.max(verb.lastIndexOf('/'), verb.lastIndexOf('\\'))
  if (cut !== -1) verb = verb.slice(cut + 1)
  verb = verb.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')
  if (!SHELL_SHELL_HOSTS.has(verb)) return null
  for (let i = 1; i < tokens.length; i += 1) {
    if (!shellCommandFlagOf(verb, lowered[i])) continue
    if (i + 1 >= tokens.length) return null
    const payload = tokens.slice(i + 1).join(' ')
    // Close the group before looking at the quotes. `(cmd /c "del x")` leaves the
    // bracket on the last token — `x")` — so the payload no longer ends in a quote
    // and the quoted form went unrecognised. Only unbalanced closers are dropped:
    // a `)` that has a matching `(` before it belongs to the payload, not to the
    // wrapper, and removing it could shorten a real file name.
    const closed = payload.trim().replace(/\)+$/, (run) => {
      const opens = (payload.match(/\(/g) ?? []).length
      const closes = (payload.match(/\)/g) ?? []).length
      // Keep only as many closers as there are openers; the surplus belongs to the
      // wrapper. `run.length - surplus` — not `surplus` — is the count to keep.
      const surplus = Math.min(run.length, closes - opens)
      return surplus > 0 ? run.slice(0, run.length - surplus) : run
    })
    const whole = wholeQuoted(closed)
    // A redirect tail after the quoted command — `cmd /c "del x" 2>&1` — made
    // `wholeQuoted` fail, because the token no longer *ends* in a quote. Falling
    // back to `stripQuotes` then did nothing (first character quote, last not),
    // so the whole line stayed one quoted token. `shellOpsOf` read that token as
    // a program path — it contains a backslash — and let the removal through
    // unreviewed. Peel the quotes off the first run instead, keeping whatever
    // followed it: the payload is a command line, not necessarily one quoted word.
    const text = whole === null ? unquoteLeadingRun(closed) : whole
    const trimmed = text.trim()
    if (trimmed === '') return null
    return { host: verb, payload: trimmed }
  }
  return null
}

/** The command line a shell host was handed, or `null`. */
function unwrappedShellOf(statement) {
  const found = shellHostOf(statement)
  return found === null ? null : found.payload
}

/** Command words that only move the working directory. */
const SHELL_CD_VERBS = new Set([
  'cd', 'chdir', 'set-location', 'sl', 'push-location', 'pushd', 'pop-location', 'popd',
])

/** One readable line for a statement: whitespace collapsed, length capped. */
function statementText(statement, limit = 200) {
  const flat = String(statement).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * How many brackets a fragment opens, counting only the ones outside quotes.
 *
 * `splitStatements` breaks at `|`, `&`, `{` and `}`, which is right for the gate —
 * a delete hidden inside `if (...) { ... }` has to be seen on its own — but wrong
 * for reading. One `($sha.ComputeHash($b) | ForEach-Object { … }) -join ''` came out
 * as four separate "steps", so the panel listed twelve lines for what the reviewer
 * would have read as one expression. The count says whether a fragment can stand
 * alone or is the middle of something.
 */
function bracketDelta(text) {
  let delta = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') delta += 1
    else if (ch === ')' || ch === ']' || ch === '}') delta -= 1
  }
  return delta
}

/**
 * How the boundary that ended the previous statement reads when two fragments are
 * put back together.
 *
 * Gluing fragments with a bare space is how `(… | ForEach-Object { … }) -join ''`
 * came back out as `(… ForEach-Object … ) -join ''`: the pipes were the separators,
 * and the separators had been dropped. Nothing but spacing changes here, so a step
 * that never needed folding is unaffected.
 */
function separatorText(sep) {
  if (sep === ';' || sep === '\n' || sep === '\r') return ';'
  if (sep === '|' || sep === '||' || sep === '&' || sep === '&&') return ` ${sep}`
  if (sep === '{') return ' {'
  if (sep === '}') return '}'
  return ' '
}

/**
 * A command broken into the steps it performs, for commands with no diff to show.
 *
 * The panel used to answer "the result is not knowable up front" with the whole
 * command in one block — thirty lines of one-liner that had to be read as code to
 * find out whether anything was even being written. The statement boundaries are
 * already known here (`splitStatements`), and so is the destructive intent of each
 * one, so the panel can list "switch directory → set a variable → write this file"
 * instead. The raw text stays available underneath for the cases where the summary
 * is not enough.
 *
 * Fragments that do not balance are held and folded into the one that completes
 * them: a step that ends in the middle of a parenthesis is not a step a reader can
 * judge. When they are folded, the separator that had split them is put back, so
 * the merged line still reads as the pipeline it was.
 */
function describeSteps(command) {
  const steps = []
  const vars = new Map()
  let count = 0
  let open = 0
  let held = null
  let pendingSep = null
  const pieces = splitStatementPieces(command)
  const flush = () => {
    if (held === null) return
    steps.push(held.step)
    held = null
  }
  for (let index = 0; index < pieces.length; index += 1) {
    const statement = pieces[index].text
    count += 1
    // Past the cap the parser stops reading, and a list of steps that covers only
    // part of the command would read as if that were all of it.
    if (count > SHELL_MAX_STATEMENTS) break
    trackAssignment(statement, vars)
    const ops = shellOpsOf(statement, vars)
    const tokens = tokenize(statement)
    let verb = tokens.length === 0 ? '' : tokens[0].toLowerCase()
    const moduleCut = verb.lastIndexOf('\\')
    if (moduleCut !== -1) verb = verb.slice(moduleCut + 1)
    verb = verb.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')
    const flags = held === null ? new Set() : held.flags
    if (SHELL_CD_VERBS.has(verb)) flags.add('cd')
    if (ops.some((item) => item.shape === true)) flags.add('opaque')
    if (ops.some((item) => item.op === 'delete')) flags.add('delete')
    else if (ops.length > 0) flags.add('write')
    if (flags.size === 0 && (verb.startsWith('$') || verb === 'set-variable')) flags.add('note')

    const target = ops.find((item) => item.shape !== true && typeof item.path === 'string' && item.path !== '' && !isShellExpanded(item.path) && !item.path.includes('('))
    // An inline script is the part worth reading, so it gets its own line rather
    // than being buried in the middle of the statement that launched it.
    const payload = inlineScriptOf(statement)

    if (held === null) {
      held = { text: statement, flags, step: { kind: 'run', text: '' } }
      if (target !== undefined) held.step.path = target.path
      if (payload !== null) held.step.code = statementText(payload, 400)
    } else {
      held.text += separatorText(pendingSep) + statement
      if (target !== undefined && held.step.path === undefined) held.step.path = target.path
      if (payload !== null && held.step.code === undefined) held.step.code = statementText(payload, 400)
    }

    open = Math.max(0, open + bracketDelta(statement))
    pendingSep = pieces[index].sep
    if (open === 0) {
      held.step.text = statementText(held.text)
      held.step.kind = held.flags.has('opaque')
        ? 'opaque'
        : held.flags.has('delete')
          ? 'delete'
          : held.flags.has('write')
            ? 'write'
            : held.flags.has('cd')
              ? 'cd'
              : held.flags.has('note')
                ? 'note'
                : 'run'
      flush()
    }
  }
  if (held !== null) {
    held.step.text = statementText(held.text)
    flush()
  }
  return steps
}


/**
 * Whether every inline script in a command only reads.
 *
 * `'none'` when the command has no inline script at all — that is the ordinary
 * case and the caller keeps its existing wording. `'writes'` as soon as one
 * script cannot be cleared, so a read-only script followed by a writing one is
 * still reviewed.
 */
function inlineScriptVerdict(command) {
  let seen = 0
  let count = 0
  for (const statement of splitStatements(command)) {
    count += 1
    // Past the cap `parseShellCommand` gives up and reviews nothing, so a
    // read-only verdict over the first forty statements would be a guess about
    // the rest. Refuse to clear a command this parser does not finish reading.
    if (count > SHELL_MAX_STATEMENTS) return 'unknown'
    const payload = inlineScriptOf(statement)
    if (payload === null) continue
    seen += 1
    if (!scriptReadsOnly(payload)) return 'writes'
  }
  return seen === 0 ? 'none' : 'read-only'
}

/**
 * Write calls that do not touch the disk.
 *
 * `process.stdout.write` and `console.log` are how every script reports what it
 * did, and counting them as a write kept every read-only one-liner behind the
 * panel — the exact complaint this recognition exists to answer. They are
 * blanked out before the identifier scan.
 */
const SHELL_SCRIPT_HARMLESS_SINKS =
  /(?:process\s*\.\s*(?:stdout|stderr)|console|sys\s*\.\s*(?:stdout|stderr)|stdout|stderr)\s*\.\s*(?:write|writelines?|log|error|warn|info|debug)\b/g

/**
 * `git` subcommands that rewrite the working tree or the index, whatever the flags say.
 *
 * `checkout` and `switch` belong here: changing branches rewrites every file that
 * differs between them, and `git checkout a.txt` puts the index version straight
 * over the working copy. There is no flag combination that makes either read-only,
 * and whether it destroys anything depends on uncommitted state that cannot be
 * read before the fact — so the answer is always yes.
 *
 * The subcommands that only *record* what is already there are deliberately not
 * on this list: `commit`, `add`, `tag`, `config` and `notes` write the
 * repository's own bookkeeping under `.git/` and change no file the user works
 * with. Asking about them would put a command with no file list in front of the
 * reviewer on every commit, which is the noise this gate was built to avoid.
 * The rule is therefore not "anything that writes a byte" but "anything that
 * changes the files in the working tree". A file *written* under `.git/` — a
 * hook script, say — is still gated, because that write names a path and the
 * path is what the reviewer is shown.
 *
 * One gap is left open on purpose: `git commit` runs the hooks in `.git/hooks/`,
 * and a hook is free to rewrite files in the working tree. The plugin cannot
 * read the hook's text before the fact, so there is nothing to show.
 */
const SHELL_GIT_ALWAYS_MUTATING = new Set([
  'clean',
  'checkout',
  'reset',
  'restore',
  'rm',
  'mv',
  'switch',
  'gc',
  'prune',
  'update-ref',
  'submodule',
  'worktree',
  // The commands that bring another history into the working tree. A merge, a
  // pull, a rebase, a cherry-pick and a revert all write files the reviewer
  // cannot predict, exactly as a branch switch does — and a switch was already
  // on this list, so leaving these off it meant the same change was reviewed
  // under one name and waved through under another.
  'merge',
  'pull',
  'rebase',
  'cherry-pick',
  'revert',
  'apply',
  'am',
  'read-tree',
  'checkout-index',
])

/**
 * Subcommands that sometimes write and sometimes only read: `git branch` lists
 * branches and also creates them, `git stash` lists stashes and also saves one.
 * The tokens after the subcommand decide, and anything not on the read-only list
 * below counts as a write.
 */
const SHELL_GIT_SOMETIMES_MUTATING = new Set(['branch', 'stash'])

/**
 * The only options that keep `git branch` read-only.
 *
 * Deliberately narrow: every option that takes a value (`--sort`, `--format`,
 * `--set-upstream-to`, `-m`, `-D`) is absent, because reading their arguments
 * would mean re-implementing git's parser, and guessing wrong here means a branch
 * gets created or deleted without being asked about.
 */
const SHELL_GIT_BRANCH_READ_ONLY = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '-l',
  '--list',
  '--show-current',
  '--column',
  '--no-column',
  '--color',
  '--no-color',
  '-q',
  '--quiet',
])

/** The `git stash` forms that only read. */
const SHELL_GIT_STASH_READ_ONLY = new Set(['list', 'show'])

/**
 * The `git` subcommands that take files away rather than rewrite them.
 *
 * `git clean -fdx` removes files and `git rm` takes them out of the tree; the
 * other mutating subcommands rewrite the files they touch. The badge has to
 * tell the two apart — a pull is not a deletion, and showing it as one would
 * have the reader believing the command removes what it only rewrites.
 */
const SHELL_GIT_REMOVERS = new Set(['clean', 'rm'])

/** The `git` subcommand a command line names, skipping the options in front. */
function gitSubcommandOf(tokens) {
  for (const item of tokens.slice(1)) {
    if (item.startsWith('-')) continue
    return item
  }
  return ''
}

/**
 * Whether these `git` tokens mutate.
 *
 * `tokens` starts with `git` itself. A subcommand that always writes decides it;
 * otherwise the read-only list does, and a positional argument anywhere after
 * `branch` counts as a write because a bare name creates a branch.
 */
function gitMutates(tokens) {
  const rest = tokens.slice(1)
  for (let index = 0; index < rest.length; index += 1) {
    const item = rest[index]
    if (SHELL_GIT_ALWAYS_MUTATING.has(item)) return true
    if (!SHELL_GIT_SOMETIMES_MUTATING.has(item)) continue
    const after = rest.slice(index + 1)
    if (item === 'stash') return !SHELL_GIT_STASH_READ_ONLY.has(after[0])
    return after.some((token) => !SHELL_GIT_BRANCH_READ_ONLY.has(token))
  }
  return false
}

/**
 * Unix tools that rewrite or remove files in place.
 *
 * The unpackers are here for the same reason the writers are: `tar -xf out.tar
 * -C dir` and `unzip out.zip -d dir` write a set of files whose names and
 * contents are only known once the archive has been opened. They are confirmed
 * as a command — the reviewer sees the archive, not a file list that could only
 * be guessed at.
 */
const SHELL_UNIX_MUTATORS = new Set([
  'truncate',
  'dd',
  'shred',
  'unlink',
  'touch',
  'tar',
  'unzip',
  '7z',
  'jar',
  'cp',
  'mv',
  'ln',
  'mklink',
  'xcopy',
  'robocopy',
])

/**
 * Prefixes that remove rather than fill. `clear-` is deliberately absent: emptying
 * a file is an edit, and a shape-level match on it must not claim the file dies.
 */
const SHELL_DELETE_PREFIXES = ['remove-']
/** The unix tools that take a file away rather than rewrite it. */
const SHELL_UNIX_REMOVERS = new Set(['unlink', 'shred', 'rm'])

/**
 * Package runners that execute the tool named after them.
 *
 * `npx prettier --write src/a.ts` rewrites exactly what `prettier --write
 * src/a.ts` rewrites. Looking only at the first word meant the runner was judged
 * (not a known cmdlet) and the tool behind it was never seen at all.
 */
const SHELL_RUNNER_VERBS = new Set(['npx', 'bunx', 'pnpx'])

/** Package managers whose `exec`/`dlx` subcommand runs a tool the same way. */
const SHELL_RUNNER_MANAGERS = new Set(['pnpm', 'yarn', 'npm', 'bun'])
const SHELL_RUNNER_SUBCOMMANDS = new Set(['exec', 'dlx', 'x'])

/** A command word reduced to the name this file compares (`prettier.cmd` → `prettier`). */
function commandWordOf(token) {
  let word = stripQuotes(token).toLowerCase()
  word = word.replace(/^[(`]+/, '').replace(/[),]+$/, '')
  const cut = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\'))
  if (cut !== -1) word = word.slice(cut + 1)
  return word.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')
}

/** Whether one of these flags is present. */
function hasAnyFlag(rest, flags) {
  return rest.some((token) => flags.includes(token))
}

/**
 * Whether a short flag cluster asks for an in-place rewrite.
 *
 * `sed -i`, `sed -Ei`, `sed -i.bak`, `perl -pi -e …` all rewrite their input. The
 * cluster is checked instead of the exact spelling because the letter rides along
 * with the others, and a `.bak` suffix is part of the same argument. `-I` and `-M`
 * are excluded because perl uses them for an include path and a module name: those
 * take an argument, so the `i` inside them is part of a path, not a flag.
 */
function inplaceCluster(token) {
  if (!token.startsWith('-') || token.startsWith('--')) return false
  const body = token.slice(1).replace(/\..*$/, '')
  if (body === '') return false
  if (body.includes('I') || body.includes('M')) return false
  return body.includes('i')
}

/**
 * Tools that rewrite the files they are handed, and the flag that makes them do it.
 *
 * These name no `-Path`/`-Value` and print no redirection, so `npx prettier
 * --write src/a.ts`, `eslint --fix` and `sed -i s/a/b/ a.txt` arrived with no ops
 * at all and were let through — a real write that the gate could not see, which is
 * the one direction that loses data. The flag matters more than the tool: the same
 * command without it only reads its input and prints, so linting and `--check`
 * runs stay silent. The list stays short on purpose — it holds the rewriters this
 * harness actually runs, and an unknown tool keeps the behaviour it had.
 *
 * The predicate answers "does this invocation rewrite?", not "is it safe to skip".
 * Whether the files it rewrites are disposable is decided afterwards, by
 * `rewriterFiles`: a tool left to work on the whole working tree names no path at
 * all, and that is the widest write of the lot.
 */
const SHELL_INPLACE_TOOLS = new Map([
  ['prettier', (rest) => hasAnyFlag(rest, ['--write', '-w'])],
  ['eslint', (rest) => hasAnyFlag(rest, ['--fix'])],
  ['stylelint', (rest) => hasAnyFlag(rest, ['--fix'])],
  ['standard', (rest) => hasAnyFlag(rest, ['--fix'])],
  ['oxlint', (rest) => hasAnyFlag(rest, ['--fix'])],
  ['biome', (rest) => hasAnyFlag(rest, ['--write', '--apply'])],
  ['dprint', (rest) => rest.some((token) => token === 'fmt')],
  ['ruff', (rest) => hasAnyFlag(rest, ['--fix']) || rest.some((token) => token === 'format')],
  ['rubocop', (rest) => hasAnyFlag(rest, ['-a', '-A', '--auto-correct', '--autocorrect', '--fix-layout'])],
  ['php-cs-fixer', (rest) => rest.some((token) => token === 'fix')],
  ['sed', (rest) => rest.some(inplaceCluster) || hasAnyFlag(rest, ['--in-place'])],
  ['perl', (rest) => rest.some(inplaceCluster) || hasAnyFlag(rest, ['--in-place'])],
  ['gofmt', (rest) => hasAnyFlag(rest, ['-w'])],
  ['goimports', (rest) => hasAnyFlag(rest, ['-w'])],
  ['clang-format', (rest) => hasAnyFlag(rest, ['-i', '--in-place'])],
  ['autopep8', (rest) => hasAnyFlag(rest, ['-i', '--in-place'])],
  // These rewrite by default, so the read-only flags are what has to be excluded.
  ['black', (rest) => !hasAnyFlag(rest, ['--check', '--diff'])],
  ['isort', (rest) => !hasAnyFlag(rest, ['--check', '--check-only', '--diff'])],
  ['rustfmt', (rest) => !hasAnyFlag(rest, ['--check'])],
  ['swiftformat', (rest) => !hasAnyFlag(rest, ['--lint'])],
])

/**
 * Tools that read standard input when nothing is named.
 *
 * `sed -i 's/a/b/'` with no file has nothing to rewrite; `eslint --fix` with no
 * file lints the whole working tree. Skipping the first group is right, and for
 * the second it is exactly wrong — so the sweep below needs to know which one it
 * is looking at.
 */
const SHELL_INPLACE_STDIN_TOOLS = new Set([
  'sed',
  'perl',
  'gofmt',
  'goimports',
  'clang-format',
  'autopep8',
  'black',
  'isort',
  'rustfmt',
  'swiftformat',
])

/**
 * The files a rewriter was pointed at, with the script it was given removed.
 *
 * `sed -i 's/a/b/' x.txt` has two positional words and only the second is a file;
 * treating the substitution as a path made every scratch-only `sed -i` look like a
 * rewrite outside scratch and kept the noise. `perl -pi -e 's/a/b/' x.txt` hides
 * its script behind `-e` instead, so that argument is stepped over too.
 */
function rewriterFiles(tool, rest) {
  const files = []
  let skipNext = false
  let scriptTaken = tool === 'sed' || tool === 'perl'
  for (const token of rest) {
    if (skipNext) {
      skipNext = false
      continue
    }
    // A redirect tail is plumbing, not a file name. `npx prettier --write a.js 2>&1`
    // hands the tool one path and the shell one token; keeping the token made the
    // record carry `2>&1` as a second target, so the panel showed a file by that
    // name and the real path inherited the garbage.
    if (/^\d*>>?/.test(token) || /^&>/.test(token) || /^\d*>&/.test(token)) continue
    if (token.startsWith('-')) {
      // `perl -pi -e 's/a/b/' x.txt` names its script after `-e`, so the script
      // slot is already spoken for: without clearing the flag here the first
      // positional word (the substitution) is skipped as the script and the real
      // file is skipped as the script instead — leaving no file at all and no
      // record to name.
      if ((tool === 'perl' || tool === 'ruby') && (token === '-e' || token === '-E')) {
        skipNext = true
        scriptTaken = false
      }
      continue
    }
    if (scriptTaken) {
      scriptTaken = false
      continue
    }
    // The names go straight into the record, so the quoting the shell strips at
    // run time has to be stripped here too — `'D:\w\a.js'` with its quotes became
    // a file the panel claimed to be reviewing.
    files.push(stripQuotes(token))
  }
  return files
}

/** Whether every location a rewriter names is disposable. */
function allTargetsDisposable(files) {
  if (files.length === 0) return false
  for (const token of files) {
    const plain = stripQuotes(token)
    if (plain === '' || plain === '.' || plain === '..') return false
    const looksLikePath = plain.includes('/')
      || plain.includes('\\')
      || /^[A-Za-z]:/.test(plain)
      || /\.[A-Za-z0-9]{1,6}$/.test(plain)
    // A bare word (`src`, `main`) is a path relative to the working directory,
    // which is never scratch or temp — so it is not disposable either.
    if (!looksLikePath) return false
    if (!(isScratchPath(plain) || isTempPath(plain))) return false
  }
  return true
}

/**
 * The tool this command line runs, and the arguments after its name, or `null`.
 *
 * A runner is stepped over so the tool behind it is what gets looked up:
 * `npx prettier --write x` and `pnpm exec prettier --write x` are the same rewrite.
 */
function inplaceToolAt(lowered, raw) {
  if (lowered.length === 0) return null
  let at = 0
  if (SHELL_RUNNER_VERBS.has(commandWordOf(lowered[0]))) {
    at = 1
    while (at < lowered.length && lowered[at].startsWith('-')) at += 1
  } else if (SHELL_RUNNER_MANAGERS.has(commandWordOf(lowered[0]))) {
    const sub = lowered.length > 1 ? commandWordOf(lowered[1]) : ''
    if (!SHELL_RUNNER_SUBCOMMANDS.has(sub)) return null
    at = 2
    while (at < lowered.length && lowered[at].startsWith('-')) at += 1
  }
  if (at >= lowered.length) return null
  // The lookup runs on the lower-cased words, but the file names handed back keep
  // the case the command used: Windows paths are case-preserving and printing
  // `d:/w/a.txt` for `D:/w/a.txt` makes the review point at a different spelling
  // than the file on disk.
  const rest = (Array.isArray(raw) ? raw : lowered).slice(at + 1)
  return { tool: commandWordOf(lowered[at]), rest }
}

/** The rewriting tool this command line runs, or `null` when it only reads. */
function inplaceRewriter(lowered, raw) {
  const found = inplaceToolAt(lowered, raw)
  if (found === null) return null
  const check = SHELL_INPLACE_TOOLS.get(found.tool)
  if (typeof check !== 'function') return null
  return check(found.rest.map((item) => item.toLowerCase())) ? found.tool : null
}

/** Defaults, overridable from `cordis.patch.yml` via `config:`. */
const DEFAULT_SETTINGS = {
  files: true,
  shell: true,
  skipTemp: true,
  skipScratch: true,
  skipSelf: true,
  skipNoise: true,
  history: true,
  trace: true,
  timeoutMs: 300_000,
  shellTimeoutMs: 120_000,
}

/**
 * The plugin must never gate its own source. A broken sidebar half would
 * otherwise lock the only path to repairing it, which is a deadlock, not a
 * review. Both the checkout and any profile copy carry this segment.
 */
const SELF_SEGMENT = 'dsh-diff-review'

/** Absolute package root of this module (undefined when it cannot be derived). */
const SELF_ROOT = (() => {
  try {
    const here = fileURLToPath(import.meta.url).replace(/\\/g, '/').toLowerCase()
    const cut = here.lastIndexOf('/lib/index.js')
    return cut === -1 ? undefined : here.slice(0, cut)
  } catch {
    return undefined
  }
})()

/** True for paths inside this plugin's own package (checkout or profile copy). */
function isSelfPath(displayPath) {
  const normalised = String(displayPath).replace(/\\/g, '/').toLowerCase()
  const insideRoot = SELF_ROOT !== undefined
    && (normalised === SELF_ROOT || normalised.startsWith(`${SELF_ROOT}/`))
  if (insideRoot) return true
  return normalised.includes(`/node_modules/${SELF_SEGMENT}/`)
}

/**
 * A review gate is only armed while a browser half is actually alive.
 *
 * Without this the plugin would happily park a `write` forever whenever the
 * sidebar is not mounted (plugin failed to load, page reloaded, window closed),
 * deadlocking the agent on a decision nobody can make. The browser half pings
 * `heartbeat` on every poll tick; a missing ping means "nobody is watching, let
 * the tool through".
 *
 * The window has to survive background throttling: a Chromium page that is not
 * visible clamps `setInterval` to roughly one tick per minute, so a short window
 * (the original 8s) read as "nobody is watching" the moment the user switched
 * windows — the panel then never appeared at all, which is exactly the failure
 * this constant used to cause. Anything above the clamp keeps the gate armed
 * across a hidden window while still going quiet once the page is really gone.
 */
const HEARTBEAT_TTL_MS = 180_000

/** An unanswered review never wedges the session: `DEFAULT_SETTINGS.timeoutMs`. */

/**
 * Append-only trace file, because the panel is not always observable.
 *
 * The diagnostics inside the sidebar only exist while that tab is mounted and
 * readable, which is exactly what fails when the gate misbehaves. A plain log
 * line per gate call is the only evidence that survives a reload, and it costs
 * nothing when tracing is off.
 */
const TRACE_FILE = (() => {
  try {
    // A test that rolls the file over must not append to the real one, and a
    // user who wants the log somewhere else should not need a code change.
    const override = process.env.DSH_DIFF_REVIEW_TRACE_FILE
    if (typeof override === 'string' && override.trim() !== '') return override
    const home = process.env.USERPROFILE ?? process.env.HOME
    if (typeof home !== 'string' || home.trim() === '') return undefined
    const dir = `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.dsh/logs`
    mkdirSync(dir, { recursive: true })
    return `${dir}/diff-review.log`
  } catch {
    return undefined
  }
})()

/**
 * How big the trace file may grow before it is rolled over once.
 *
 * Tracing is on by default and the file grew to 7.5MB on a real machine without
 * anyone noticing — an unbounded log in the user's home is a slow leak, not a
 * feature. One rolled copy is kept (`diff-review.log.1`), so the pair is bounded
 * at roughly twice this, and the newest evidence is always in the live file.
 */
const TRACE_MAX_BYTES = 5 * 1024 * 1024

/** Writes between two size checks: `stat` on every line would be wasteful. */
const TRACE_CHECK_EVERY = 500

/**
 * The check counter; module-level so every `trace` call shares it.
 *
 * Starts one short of the threshold so the very first line written by a process
 * also checks the size: a file that is already over the cap from a previous run
 * rolls over immediately rather than after five hundred more lines.
 */
let traceWrites = TRACE_CHECK_EVERY - 1

/**
 * Where whole-file snapshots live, so an accepted change can be taken back.
 *
 * Inside `~/.dsh/` for the same reason the trace file is: it is state the
 * plugin owns rather than a file in the workspace, and keeping it out of the
 * project tree means it never shows up in a diff or a build. `skipScratch`
 * already stops the gate from reviewing writes there.
 */
const HISTORY_ROOT = (() => {
  try {
    // The override exists so tests can point the store at a temporary directory
    // instead of filling the real home. It is not a documented user setting.
    const override = process.env.DSH_DIFF_REVIEW_HISTORY_ROOT
    if (typeof override === 'string' && override.trim() !== '') {
      return override.replace(/\\/g, '/').replace(/\/+$/, '')
    }
    const home = process.env.USERPROFILE ?? process.env.HOME
    if (typeof home !== 'string' || home.trim() === '') return undefined
    return `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.dsh/diff-review/history`
  } catch {
    return undefined
  }
})()

/**
 * Resolved at `apply()` time rather than import time.
 *
 * The gate test loads this module before it can set the override, so a value
 * frozen at import would send every snapshot into the real home directory. The
 * environment is read once per apply, which is also when the store is built.
 */
function historyRoot() {
  try {
    const override = process.env.DSH_DIFF_REVIEW_HISTORY_ROOT
    if (typeof override === 'string' && override.trim() !== '') {
      return override.replace(/\\/g, '/').replace(/\/+$/, '')
    }
  } catch {
    /* fall through to the frozen value */
  }
  return HISTORY_ROOT
}

/**
 * Where the per-conversation "do not review this one" list lives.
 *
 * A sibling of the per-conversation snapshot directories, never inside one: that
 * tree is deleted by "clear all" and by the size caps, and losing this list to a
 * sweep would start reviewing a conversation the reader silenced on purpose.
 */
function switchesFile() {
  const root = historyRoot()
  if (root === undefined) return undefined
  return `${root}/review-off.json`
}

/**
 * Where an undo must not land.
 *
 * The undo takes its target from the plugin's own store, and that store is a
 * file on disk. Whoever can write there can aim an undo wherever they like, so
 * the places an undo must never reach are checked before anything is resolved.
 * They are the places where a wrong write is unrecoverable, or would rewrite the
 * harness that is doing the reviewing: the Harness home (the plugin's own
 * snapshots, the profiles, the sessions, the credentials), the installation
 * the Harness runs from, a repository's own internals, and the operating
 * system's own directories.
 *
 * A path outside the working directory is deliberately allowed. A session may
 * legitimately write to a sibling folder, and refusing that would take the undo
 * away from a change the reader already saw and approved.
 */
function restoreTargetForbidden(...paths) {
  const roots = []
  const home = process.env.USERPROFILE ?? process.env.HOME
  if (typeof home === 'string' && home.trim() !== '') {
    roots.push(`${home.replace(/\//g, '\\')}\\.dsh`)
  }
  // The runtime the Harness runs from lives inside the installation; the
  // installation root is the directory above its `resources` folder.
  const exec = process.execPath
  if (typeof exec === 'string' && exec.trim() !== '') {
    const at = exec.replace(/\//g, '\\').toLowerCase().indexOf('\\resources\\')
    roots.push(at === -1 ? exec : exec.slice(0, at))
  }
  roots.push('c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata')
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const path = raw.replace(/\//g, '\\').toLowerCase()
    if (path === '') continue
    if (/(^|\\)\.git(\\|$)/.test(path)) return 'repository'
    for (const root of roots) {
      const lower = root.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      if (lower === '') continue
      if (path === lower || path.startsWith(`${lower}\\`)) return 'protected'
    }
  }
  return null
}

/**
 * Roll the trace file over once it outgrows its cap.
 *
 * One copy is kept, so the live file plus its predecessor stay bounded at about
 * twice the cap. Called before the line is written, so the line that pushed the
 * file over the cap lands in the fresh file rather than in the copy nobody opens.
 */
function rollTrace() {
  if (TRACE_FILE === undefined) return
  try {
    if (statSync(TRACE_FILE).size <= TRACE_MAX_BYTES) return
    renameSync(TRACE_FILE, `${TRACE_FILE}.1`)
  } catch {
    /* no file to roll, or a rename that lost a race: neither stops tracing */
  }
}

/** Never throws: a trace failure must not change a tool's fate. */
function trace(settings, event, fields) {
  if (settings === undefined || settings.trace !== true) return
  if (TRACE_FILE === undefined) return
  try {
    // The size is checked before the line is written, not after: rolling a file
    // that already holds the line the reader is looking for would bury it in the
    // kept copy. Checked every so often rather than per line, because the stat is
    // cheap but this runs on the gate's hot path.
    traceWrites += 1
    if (traceWrites >= TRACE_CHECK_EVERY) {
      traceWrites = 0
      rollTrace()
    }
    const stamp = new Date().toISOString()
    const detail = fields === undefined ? '' : ` ${JSON.stringify(fields)}`
    appendFileSync(TRACE_FILE, `${stamp} ${event}${detail}\n`)
  } catch {
    /* tracing is a courtesy, not a contract */
  }
}

const inject = ['tools', 'webServer', 'connection', 'fs']

/* ------------------------------------------------------------------ diff -- */

/** LCS line diff over two string arrays; `null` when the pair is too large. */
function lcsOps(a, b) {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) return null
  const W = m + 1
  const dp = new Int32Array((n + 1) * W)
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * W
    const nextRow = row + W
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[row + j] = a[i] === b[j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[row + j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: 'equal', ai: i, bi: j })
      i += 1
      j += 1
    } else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) {
      ops.push({ t: 'del', ai: i })
      i += 1
    } else {
      ops.push({ t: 'add', bi: j })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ t: 'del', ai: i })
    i += 1
  }
  while (j < m) {
    ops.push({ t: 'add', bi: j })
    j += 1
  }
  return ops
}

function splitLines(text) {
  if (text === '') return []
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function buildRows(beforeText, afterText) {
  const a = splitLines(beforeText ?? '')
  const b = splitLines(afterText ?? '')

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix += 1

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  const rows = []
  for (let i = 0; i < prefix; i += 1) rows.push({ t: 'equal', a: i + 1, b: i + 1, text: a[i] })

  const ops = lcsOps(midA, midB)
  if (ops === null) {
    for (let i = 0; i < midA.length; i += 1) rows.push({ t: 'del', a: prefix + i + 1, b: null, text: midA[i] })
    for (let i = 0; i < midB.length; i += 1) rows.push({ t: 'add', a: null, b: prefix + i + 1, text: midB[i] })
  } else {
    for (const op of ops) {
      if (op.t === 'equal') {
        rows.push({ t: 'equal', a: prefix + op.ai + 1, b: prefix + op.bi + 1, text: midA[op.ai] })
      } else if (op.t === 'del') {
        rows.push({ t: 'del', a: prefix + op.ai + 1, b: null, text: midA[op.ai] })
      } else {
        rows.push({ t: 'add', a: null, b: prefix + op.bi + 1, text: midB[op.bi] })
      }
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    const ai = a.length - suffix + i
    const bi = b.length - suffix + i
    rows.push({ t: 'equal', a: ai + 1, b: bi + 1, text: a[ai] })
  }

  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.t === 'add') added += 1
    else if (row.t === 'del') removed += 1
  }
  return { rows, added, removed, oldLineCount: a.length, newLineCount: b.length }
}

/** Collapse long unchanged runs into `gap` rows, keeping CONTEXT_LINES around edits. */
function toHunks(rows) {
  const keep = new Array(rows.length).fill(false)
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].t === 'equal') continue
    const from = Math.max(0, i - CONTEXT_LINES)
    const to = Math.min(rows.length - 1, i + CONTEXT_LINES)
    for (let k = from; k <= to; k += 1) keep[k] = true
  }
  const out = []
  let skipped = 0
  for (let i = 0; i < rows.length; i += 1) {
    if (keep[i]) {
      if (skipped > 0) {
        out.push({ t: 'gap', count: skipped })
        skipped = 0
      }
      out.push(rows[i])
    } else {
      skipped += 1
    }
  }
  if (skipped > 0) out.push({ t: 'gap', count: skipped })
  return out
}

/* ------------------------------------------------------------------ shell -- */

/**
 * `pwsh` carries a single command string, so destructive shell work has to be
 * recognised from the text itself. The parsing below is deliberately
 * conservative: when a statement does not look like a delete/overwrite we let it
 * through, and when a target cannot be resolved we still ask, but without a diff.
 */
const SHELL_MAX_STATEMENTS = 40
const SHELL_MAX_TARGETS = 20
/**
 * How many statements the parser will read before it stops and confirms the
 * command as a whole.
 *
 * It is far above the number of files a command may name, because the two mean
 * different things: forty statements is a script, and a script that writes
 * something is worth confirming even when its files can be listed. The hard
 * stop is here so that a command of ten thousand lines cannot hold the gate
 * busy while it is parsed.
 */
const SHELL_SCAN_LIMIT = 400
/** Tokens a shell would expand; we cannot predict what they hit. */
const SHELL_WILDCARD_RE = /[*?[\]]/

/**
 * True for a path the shell expands *before* any cmdlet sees it: `$p`,
 * `$(Get-Item x)`, `${env:TEMP}\a.txt`, `$env:TEMP\a.txt`, `D:\$name\x`.
 *
 * This matters more than it looks. `Remove-Item -LiteralPath $p` used to arrive
 * here as the literal string `$p`, resolve to nothing, and be dropped by the
 * "nothing to delete" branch — so deleting a file through a variable went
 * through completely unreviewed. Anything we cannot resolve up front has to be
 * treated as an unknown target and reviewed as a command, never as a no-op.
 */
function isShellExpanded(displayPath) {
  const value = String(displayPath)
  if (value.startsWith('$')) return true
  if (value.includes('$(') || value.includes('${')) return true
  // A variable at the head of a path segment: `D:\$name\x`. A literal `$` inside
  // a file name (`a$b.txt`) has no separator in front of it and stays reviewable.
  return /[\\/]\$/.test(value)
}

const TEMP_ROOTS = [process.env.TEMP, process.env.TMP, '/tmp']
  .filter((value) => typeof value === 'string' && value.trim() !== '')
  .map((value) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())

/** True for paths the OS keeps for scratch space (never worth a review). */
function isTempPath(displayPath) {
  const normalised = String(displayPath).replace(/\\/g, '/').toLowerCase()
  return TEMP_ROOTS.some((root) => normalised === root || normalised.startsWith(`${root}/`))
}

/**
 * The workspace scratch directory, `.dsh`, is an extension of the same idea.
 *
 * The OS temp directory is not the only place scratch work lands: this harness
 * tells the agent to keep every throwaway script and export under
 * `<workspace>/.dsh/`, and a workspace can sit on any drive, so the path cannot
 * be predicted from an environment variable. Those files are produced and
 * deleted inside one turn, so parking them only taught the user to click through
 * their own scratch space — the exact noise `skipTemp` exists to prevent.
 *
 * The whole directory is covered, not just `.dsh/tmp`: the agent also drops
 * one-off scripts straight into `.dsh/`, and the harness keeps its own state
 * there (`vision-router` artifacts, logs). None of it is project source, and all
 * of it is documented as disposable. The segment is matched anywhere in the path
 * so nested folders are covered too, and a lookalike like `.dsh/tmpfoo` is not.
 */
function isScratchPath(displayPath) {
  const normalised = `/${String(displayPath).replace(/\\/g, '/').toLowerCase().replace(/^\/+/, '')}`
  return normalised.includes('/.dsh/') || normalised.endsWith('/.dsh')
}

/**
 * Directory names whose contents are produced, never authored.
 *
 * Reviewing a build artefact one file at a time is the largest single source of
 * noise the log has: of 799 gate calls on this machine, 188 landed inside one of
 * these directories, 152 of them in `__pycache__` alone — every one of them a
 * `delete` of something Python regenerates on the next import. The reviewer was
 * asked to approve removing a bytecode cache they never wrote, over and over.
 *
 * The list is deliberately short and every entry is unambiguous: a directory a
 * tool owns outright, matched as a whole segment so `dist` does not also catch
 * `distribution/` or `a-dist/`. Names that are *sometimes* source — `bin`, `lib`,
 * `public`, `static`, `docs`, `src` — are absent on purpose: a project can put
 * hand-written files there, and silently letting a write through is the one
 * failure this gate exists to prevent.
 *
 * Version-control directories are absent for a sharper reason: they are where the
 * *contents* are the danger. `.git/hooks/pre-commit` is a script that runs on the
 * next commit and `.git/objects` holds the history; both are writes a reviewer has
 * to see. Skipping the unreadable pack files would also skip those two, so the
 * whole tree stays gated.
 *
 * This is about the *path* a write names. The `git` commands that only record
 * what is already in the working tree — `commit`, `add`, `tag` — name no path at
 * all and change no file the user works with, so they are judged elsewhere; see
 * `SHELL_GIT_ALWAYS_MUTATING`.
 */
const NOISE_SEGMENTS = new Set([
  // Python bytecode and tool caches
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.ipynb_checkpoints',
  // Dependency trees
  'node_modules',
  '.venv',
  'venv',
  'vendor',
  // Build output
  'dist',
  'build',
  'out',
  'target',
  'obj',
  'coverage',
  '.nyc_output',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.turbo',
  '.gradle',
])

/**
 * True for paths that only exist because something generated them.
 *
 * The check is segment-wise rather than a substring test so `D:\a\dist` matches
 * and `D:\a\distro` does not. A trailing separator is tolerated because callers
 * pass both file paths and bare directory paths.
 */
function isNoisePath(displayPath) {
  const normalised = String(displayPath).replace(/\\/g, '/').toLowerCase()
  for (const segment of normalised.split('/')) {
    if (NOISE_SEGMENTS.has(segment)) return true
  }
  return false
}

/* ---------------------------------------------- binary / formatting noise -- */

/**
 * Extensions whose bytes have no lines to diff.
 *
 * Reading one of these as UTF-8 yields a screen of replacement characters, and
 * "which replacement character changed" is not a review: the useful fact is the
 * size. Anything not listed here is still read as text and demoted at runtime
 * when the read itself says it is not text, so this list only has to catch the
 * common cases before we pay for a failed read.
 */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.ico', '.tif', '.tiff', '.psd',
  '.pdf', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.db', '.sqlite', '.wasm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv', '.flac', '.ogg', '.webm',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.pyc', '.class', '.pdb',
])

/** `.map` files are JSON, but forty thousand rows of base64 help nobody. */
const SOURCE_MAP_SUFFIX = '.map'

/**
 * How the panel should describe a file: as lines, as bytes, or as a source map.
 *
 * A source map is text and a diff of it would be correct, which is exactly why
 * it needs its own answer: correct and useless looks like a bug.
 */
function contentKind(displayPath) {
  const lower = String(displayPath ?? '').replace(/\\/g, '/').toLowerCase()
  const base = lower.slice(lower.lastIndexOf('/') + 1)
  if (base.endsWith(SOURCE_MAP_SUFFIX)) return 'sourcemap'
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return 'text'
  return BINARY_EXTENSIONS.has(base.slice(dot)) ? 'binary' : 'text'
}

/** UTF-8 byte length, which is what "N → M bytes" has to count. */
function utf8Bytes(text) {
  return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0
}

/**
 * A bounded excerpt for a message the model has to read.
 *
 * The whole point of the takeover notice is that the model sees what is on disk
 * now, but a 20k-line file written back into a tool result would cost more than
 * the mistake does. Both limits are stated when either one cuts.
 */
function preview(text) {
  const lines = String(text ?? '').split('\n')
  const kept = lines.slice(0, 120)
  let out = kept.join('\n')
  let cut = lines.length > kept.length
  if (out.length > 6000) {
    out = out.slice(0, 6000)
    cut = true
  }
  return cut ? `${out}\n… (truncated)` : out
}

/** Line endings normalised to LF, everything else left alone. */
function withLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * True when the two texts differ only in how their lines end.
 *
 * A file rewritten by a tool that defaults to CRLF reads as "every line
 * changed" in a naive diff, which is the loudest possible way to report nothing.
 */
function lineEndingsOnly(before, after) {
  const a = String(before ?? '')
  const b = String(after ?? '')
  if (a === b) return false
  return withLf(a) === withLf(b)
}

/** Indentation and trailing spaces dropped, line structure kept. */
function squashIndent(text) {
  return withLf(text)
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, '').replace(/^[ \t]+/u, ''))
    .join('\n')
}

/**
 * True when the change is pure reformatting.
 *
 * Reported as its own category rather than folded into "no change": the bytes
 * did change and an undo still has to be possible, but a reviewer should not
 * hunt through four hundred re-indented lines for a real edit that is not there.
 */
function formattingOnly(before, after) {
  const a = String(before ?? '')
  const b = String(after ?? '')
  if (a === b) return false
  return squashIndent(a) === squashIndent(b)
}

/**
 * Where a here-string ends: the index just past `'@` / `"@`, or the end of the
 * text when it is never closed.
 *
 * The opener must sit at the end of a line and the terminator at the start of
 * one, which is why a `'@` in the middle of a line of text does not close it.
 */
function hereStringEnd(text, start) {
  const terminator = `${text[start + 1]}@`
  let index = start + 2
  while (index < text.length) {
    const at = text.indexOf(terminator, index)
    if (at === -1) return text.length
    if (at === 0 || text[at - 1] === '\n' || text[at - 1] === '\r') return at + 2
    index = at + 2
  }
  return text.length
}

/**
 * Split a PowerShell command into simple statements, honouring quotes.
 *
 * Braces separate statements too, because a script block (`if (...) { ... }`,
 * `foreach (...) { ... }`, `& { ... }`) is a *sequence* of statements that the
 * shell runs. Leaving them glued on made the whole block one token run whose
 * first token was `if(Test-Path`, which matches no cmdlet — so a delete hidden
 * inside an `if` that merely tested for existence went through unreviewed.
 * `${name}` is the one brace that belongs to its statement, so it is kept whole.
 *
 * A here-string (`@'...'@`, `@"..."@`) is copied out whole: its body spans
 * newlines and routinely contains `|`, `&`, braces and quotes — a markdown table
 * is enough. Tearing it apart would not only lose the content but invent
 * commands out of prose.
 */
function splitStatements(command) {
  return splitStatementPieces(command).map((piece) => piece.text)
}

/**
 * The same split, keeping the separator that ended each statement.
 *
 * The gate only ever wants the statements, so the separators were thrown away.
 * A reader does not: joining `(… | ForEach-Object { … }) -join ''` back together
 * without them produced `(… ForEach-Object  … ) -join ''` — a pipeline with its
 * pipes missing, which is not what the command says. Nothing here changes how the
 * command is cut; the pieces and their boundaries are identical.
 */
function splitStatementPieces(command) {
  const out = []
  let current = ''
  let quote = ''
  let expansions = 0
  const push = (sep) => {
    if (current.trim() !== '') out.push({ text: current, sep })
    current = ''
  }
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote !== '') {
      current += ch
      if (ch === '`' && quote === '"' && i + 1 < command.length) {
        current += command[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '@' && (command[i + 1] === "'" || command[i + 1] === '"')) {
      const end = hereStringEnd(command, i)
      current += command.slice(i, end)
      i = end - 1
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '{' && (current.endsWith('$') || current.endsWith('@'))) {
      expansions += 1
      current += ch
      continue
    }
    if (ch === '}' && expansions > 0) {
      expansions -= 1
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&' || ch === '{' || ch === '}') {
      // `>&` and `&>` are redirection operators, not separators. Splitting the line
      // at the `&` put the operator and its file name in two different statements,
      // so the write was never seen: `cmd >& out.txt` was read as `cmd >` plus a
      // stray `out.txt`, and neither half named a file to write.
      if (ch === '&') {
        const previous = current[current.length - 1]
        const follow = command[i + 1]
        if (previous === '>' || follow === '>') {
          current += ch
          continue
        }
      }
      let sep = ch
      if (ch === '|' || ch === '&') {
        const follow = command[i + 1]
        if (follow === ch) {
          sep += ch
          i += 1
        }
      }
      push(sep)
      continue
    }
    current += ch
  }
  push('')
  return out
}


/** Split one statement into tokens, keeping quoted strings intact. */
function tokenize(statement) {
  const tokens = []
  let current = ''
  let quote = ''
  let started = false
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]
    if (quote !== '') {
      current += ch
      if (ch === '`' && quote === '"' && i + 1 < statement.length) {
        current += statement[i + 1]
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '@' && (statement[i + 1] === "'" || statement[i + 1] === '"')) {
      // One token, however many lines it covers: the cmdlet receives the body
      // as a single string argument.
      const end = hereStringEnd(statement, i)
      current += statement.slice(i, end)
      started = true
      i = end - 1
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      started = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * The body of a here-string token, or `null` when the token is not one.
 *
 * PowerShell drops the newline that follows the opener and the one that precedes
 * the terminator; everything between them is the value. The quotes are the same
 * two forms as everywhere else: `@'` never expands, `@"` expands.
 */
function hereStringBody(token) {
  if (typeof token !== 'string' || token.length < 4) return null
  if (token[0] !== '@' || (token[1] !== "'" && token[1] !== '"')) return null
  if (!token.endsWith(`${token[1]}@`)) return null
  let body = token.slice(2, -2)
  body = body.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
  return { body, interpolates: token[1] === '"' }
}

function stripQuotes(token) {
  let value = token
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if (first === last && (first === "'" || first === '"')) value = value.slice(1, -1)
  }
  return value
}

/**
 * Remove the words that only launch another program.
 *
 * `sudo`, `env`, `nice` and their kin sit in front of the command that does the
 * work. `env` may carry assignments of its own (`env FOO=1 rm a.txt`), and the
 * call operator `&` sits in front of anything at all. What is left is the
 * command itself.
 */
function stripShellWrappers(tokens) {
  let index = 0
  while (index < tokens.length) {
    const word = stripQuotes(tokens[index]).toLowerCase()
    if (word === '&') {
      index += 1
      continue
    }
    if (!SHELL_WRAPPER_PREFIXES.has(word)) break
    index += 1
    // `env NAME=value …` hands its own assignments to the command it launches.
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(stripQuotes(tokens[index]))) {
      index += 1
    }
  }
  return tokens.slice(index)
}

/**
 * Split one `-Path`/positional argument into its target list.
 *
 * PowerShell also accepts a comma-separated list inside a single argument
 * (`Remove-Item 'a.txt','b.txt'`), and that comma sits *outside* the quotes, so
 * each element has to be unquoted on its own. Stripping the whole token first
 * left half a quote glued to every name, and the panel ended up showing
 * `a.txt'` and `'b.txt` as if those were the files about to be deleted.
 *
 * A comma inside a group is not a separator: `Remove-Item (Get-ChildItem
 * 'a.txt','b.txt')` is one argument, and splitting it put a comma and two halves
 * of a name where the panel should have shown the whole thing.
 */
function splitTargetList(text) {
  const parts = []
  let current = ''
  let quote = ''
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(' || ch === '[') {
      depth += 1
      current += ch
      continue
    }
    if (ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1)
      current += ch
      continue
    }
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts.map((part) => cleanTargetText(part)).filter((part) => part !== '')
}

/**
 * One argument, even when the shell wrote it as several words.
 *
 * `(Get-ChildItem 'a.txt')` is one argument, but the tokenizer works on spaces and
 * hands it over as two: `(Get-ChildItem` and `'a.txt')`. Read on their own they
 * look like two paths, and the panel showed `(Get-ChildItem` as a file that was
 * about to be deleted. The words are put back together until the brackets close,
 * so the argument is read as what it is: one expression.
 *
 * The result is `{ text, next }`, where `next` is the index after the last word
 * the argument occupies.
 */
function groupedArgumentAt(tokens, start) {
  let text = ''
  let depth = 0
  let quote = ''
  let index = start
  for (; index < tokens.length; index += 1) {
    const token = tokens[index]
    text = text === '' ? token : text + ' ' + token
    for (let i = 0; i < token.length; i += 1) {
      const ch = token[i]
      if (quote !== '') {
        if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        continue
      }
      if (ch === '(' || ch === '[') depth += 1
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1)
    }
    if (depth === 0) break
  }
  return { text, next: index + 1 }
}

/**
 * The paths an argument names, or the argument itself when it is an expression.
 *
 * A group is built while the command runs — `Remove-Item (Get-ChildItem '*.txt')`
 * names whatever the directory holds — so it is kept whole and marked by the
 * parentheses it carries. The panel then reads it as "the target is only known at
 * run time" instead of listing the fragments of an expression as if they were
 * files.
 */
function pathsOfArgument(text) {
  if (text.includes('(') || text.includes('[')) return [text]
  return splitTargetList(text)
}

/**
 * A name as the shell would read it.
 *
 * A name that came out of a group or a sub-expression still carries the
 * brackets around it: `(Remove-Item 'a.txt')` leaves `'a.txt')` behind. A name
 * that does not exist on disk is a name the gate cannot resolve — and a removal
 * of a name that cannot be resolved was read as "there is nothing to delete"
 * and let through.
 */
function cleanTargetText(text) {
  let value = text.trim()
  for (;;) {
    const last = value[value.length - 1]
    if (last !== ')' && last !== ']' && last !== '}') break
    value = value.slice(0, -1).trimEnd()
  }
  return stripQuotes(value)
}

/**
 * The argument tokens of the first `::Name(...)` call in a statement.
 *
 * A .NET call takes positionals only — `[IO.File]::WriteAllText('a.txt', 'body')` —
 * so there are no `-Path` flags to read and the parenthesis is the argument list.
 * Quotes are kept intact per argument (unlike `splitTargetList`) because the caller
 * needs `literalOf` to see whether an argument was a literal string or an expression.
 * Splitting only happens on commas outside quotes, since a JSON body inside a string
 * would otherwise be cut in half.
 */
function callArgumentsOf(statement) {
  const open = statement.indexOf('(', statement.search(SHELL_MUTATING_MEMBER_RE))
  if (open === -1) return []
  const args = []
  let current = ''
  let quote = ''
  let depth = 0
  for (let i = open + 1; i < statement.length; i += 1) {
    const ch = statement[i]
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(') {
      depth += 1
      current += ch
      continue
    }
    if (ch === ')') {
      if (depth === 0) {
        args.push(current.trim())
        break
      }
      depth -= 1
      current += ch
      continue
    }
    if (ch === ',' && depth === 0) {
      args.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  return args.filter((arg) => arg !== '')
}

/**
 * Substitute `$env:NAME` with the value this process actually sees.
 *
 * A script naming its scratch file as `$env:TEMP\out.txt` is naming a real
 * location, and the harness already knows it: `process.env.TEMP` is the same
 * value the child shell resolves. Left unexpanded, the path never matched
 * `isTempPath`, so deleting a throwaway file in the OS temp directory still
 * asked the user to approve it — the exact noise `skipTemp` promises to skip.
 *
 * An undefined variable is left untouched, so the gate falls back to confirming
 * the command instead of pointing at a path that does not exist.
 */
function expandEnvVars(text) {
  if (!text.includes('$env:')) return text
  return text.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (whole, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value !== '' ? value : whole
  })
}

/**
 * The same substitution for the shell that spells variables `%NAME%`.
 *
 * Only `cmd`-flavoured command lines are read with this one, and only where the
 * payload is being judged disposable. cmd expands `%TEMP%` before it ever sees the
 * command, so a throwaway delete written that way names the OS temp directory just
 * as `$env:TEMP` does in PowerShell. Left unexpanded it matched no known location,
 * so `cmd /c "del %TEMP%\a.txt"` stopped for approval on every cleanup. A `%` that
 * is not a well-formed variable — ForEach-Object's `%{…}` alias, a batch `%%i`, a
 * literal `50%` — does not match the pattern and is left exactly as it was.
 */
function expandCmdVars(text) {
  if (!text.includes('%')) return text
  return text.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name) => {
    const value = process.env[name]
    return typeof value === 'string' && value !== '' ? value : whole
  })
}

/** A bare `$name` or `${name}` token: the only form we treat as a variable. */
const VARIABLE_TOKEN_RE = /^\$([A-Za-z_][A-Za-z0-9_:]*)$/
const VARIABLE_BRACED_RE = /^\$\{([A-Za-z_][A-Za-z0-9_:]*)\}$/

/** The variable a whole token names, or `null` when the token is anything else. */
function variableNameOf(token) {
  if (typeof token !== 'string') return null
  const braced = VARIABLE_BRACED_RE.exec(token)
  if (braced !== null) return braced[1].toLowerCase()
  const plain = VARIABLE_TOKEN_RE.exec(token)
  return plain === null ? null : plain[1].toLowerCase()
}

/** Backtick escapes PowerShell honours inside a double-quoted string. */
const SHELL_ESCAPES = {
  0: '\0',
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
}

/** Resolve PowerShell backtick escapes: ``"a`nb"`` is the two-line string `a\nb`. */
function unescapeDouble(inner) {
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch !== '`' || i + 1 >= inner.length) {
      out += ch
      continue
    }
    const next = inner[i + 1]
    out += SHELL_ESCAPES[next] === undefined ? next : SHELL_ESCAPES[next]
    i += 1
  }
  return out
}

/**
 * The text a double-quoted body turns into, or `null` when the shell decides it.
 *
 * Escapes are resolved and every variable reference is substituted, so
 * `"$dir\out.txt"` and `"hello $name"` are exact whenever those variables were
 * assigned a literal earlier in the same command. One unknown reference makes
 * the whole string unknowable — half a path is worse than no path.
 */
function expandDouble(inner, vars) {
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '`' && i + 1 < inner.length) {
      const next = inner[i + 1]
      out += SHELL_ESCAPES[next] === undefined ? next : SHELL_ESCAPES[next]
      i += 1
      continue
    }
    if (ch !== '$') {
      out += ch
      continue
    }
    const rest = inner.slice(i)
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_:]*)\}|^\$([A-Za-z_][A-Za-z0-9_:]*)/.exec(rest)
    if (match === null) return null
    const name = String(match[1] === undefined ? match[2] : match[1]).toLowerCase()
    const known = vars === undefined ? undefined : vars.get(name)
    if (known === undefined) return null
    // A trailing `.`/`[` is property or index access, which we cannot replay.
    const after = rest[match[0].length]
    if (after === '.' || after === '[') return null
    out += known
    i += match[0].length - 1
  }
  return out
}

/**
 * The body of a token that is exactly one quoted string, else `null`.
 *
 * The closing quote has to be the token's last character. `'a'+'b'` begins and
 * ends with a quote yet is two literals the shell joins, and slicing off the
 * outer pair turned it into the garbage text `a'+'b` — content the reviewer was
 * shown as if it were about to be written. A doubled quote inside a
 * single-quoted string is an escaped quote, not a terminator.
 */
function wholeQuoted(token) {
  const quote = token[0]
  if (quote !== "'" && quote !== '"') return null
  let out = ''
  for (let i = 1; i < token.length; i += 1) {
    const ch = token[i]
    if (ch !== quote) {
      out += ch
      continue
    }
    if (quote === "'" && token[i + 1] === "'") {
      out += "'"
      i += 1
      continue
    }
    return i === token.length - 1 ? out : null
  }
  return null
}

/**
 * The text a token *literally* means, or `null` when the shell decides it.
 *
 * Three forms qualify: a quoted string whose variables are all known, a bare
 * word the shell would pass through unchanged, and a whole-token variable that
 * the same command assigned a literal earlier (`$t = 'a'` then `-Value $t`
 * writes exactly `a`). Everything else (`$(...)`, `Get-Date`, `$env:X`, a
 * variable built at run time) is state we cannot replay — guessing there would
 * show the reviewer content that is not what gets written.
 */
function literalOf(token, vars) {
  // An empty token is nothing; a single character is a perfectly good value.
  // The floor used to be two, which quietly threw away `echo x > a.txt` and
  // every one-character `-Value`: the text was knowable, but the length test
  // called it a run-time value, and the write then fell out of the review.
  if (typeof token !== 'string' || token.length < 1) return null
  const name = variableNameOf(token)
  if (name !== null) {
    const known = vars === undefined ? undefined : vars.get(name)
    return known === undefined ? null : known
  }
  // A here-string is one argument whose body spans lines: `@'...'@` is literal,
  // `@"..."@` expands exactly like a double-quoted string does.
  const here = hereStringBody(token)
  if (here !== null) return here.interpolates ? expandDouble(here.body, vars) : here.body
  const quoted = wholeQuoted(token)
  if (quoted !== null) {
    // Single quotes never expand; double quotes only when every variable in them
    // is one we watched being assigned.
    return token[0] === '"' ? expandDouble(quoted, vars) : quoted
  }
  // A bare word reaches the cmdlet as written, unless the shell can expand it.
  // The rejected characters are the expansion and scoping syntaxes: `$` (a
  // variable), `(`/`)` (a sub-expression), `@` (a here-string or splat), `{`/`}`
  // (a script block) and `;`/`|`/`,` (statement and list separators).
  // A leftover quote means the token was a *mix* of quoted and unquoted text
  // (`'a'+'b'`), i.e. an expression the shell still has to evaluate; a bare word
  // could never contain one.
  if (/[$(){};|,@'"]/.test(token)) return null
  return token.includes('`') ? unescapeDouble(token) : token
}

/**
 * The place a redirect operator sits in a token, when it sits outside quotes.
 *
 * A `>` inside a quoted string is part of the text, not an operator. The inner
 * shell of `cmd /c "node probe.mjs 2>&1"` reads that `>` as text, and the outer
 * shell reads the whole quoted word as one argument, so there is no file to
 * name: the shell that would write one never sees the operator. Only an
 * operator the shell itself reads counts.
 *
 * A quote only opens a quoted run when the token has a closing quote for it.
 * An apostrophe in a word (`don't>f`) is part of the name and leaves the
 * operator visible, while a real quoted string hides what is inside it. A
 * quote inside a quoted run is escaped with a backslash (`"a\"b"`) or a
 * backtick (PowerShell), and either one keeps the run open.
 */
function redirectOperatorAt(token) {
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === '"' || ch === "'") {
      const close = closingQuoteAt(token, i)
      if (close !== -1) {
        i = close
        continue
      }
      continue
    }
    if (ch === '>') {
      if (token[i + 1] === '>') return { index: i, op: '>>' }
      if (token[i + 1] === '|' && token[i + 2] === '>') return { index: i, op: '>|>' }
      return { index: i, op: '>' }
    }
  }
  return null
}

/**
 * Where the quoted run that starts at `start` ends, or -1 when there is none.
 *
 * The run ends at the next quote of the same kind that is not escaped. A
 * backslash or a backtick before the quote keeps the run open, which is how
 * `"a\"b"` and `` "a`"b" `` say "the quote in here is text".
 */
function closingQuoteAt(token, start) {
  const quote = token[start]
  for (let i = start + 1; i < token.length; i += 1) {
    const ch = token[i]
    if ((ch === '\\' || ch === '`') && quote === '"') {
      i += 1
      continue
    }
    if (ch === quote) return i
  }
  return -1
}

/**
 * The redirection a token carries, if any.
 *
 * `content` is the text written before the operator, when the token holds it
 * (`hello>file`, cmd's own spelling); `stream` is the file descriptor number
 * and `kind` the `*`/`&` that redirects every stream at once.
 *
 * A target that starts with `&` is two different things. `2>&1` and `>&2` merge
 * one stream into another and write no file at all, so they are read as no
 * redirection. `>&file` is the other spelling of `&>file`: every stream goes
 * into the file. Which of the two it is depends on whether a file descriptor
 * number follows the `&`, so the number is what this function looks at, and
 * `merged` tells the caller that the name may still be in the next word.
 */
function redirectionOf(token) {
  if (typeof token !== 'string' || token.length === 0) return null
  const operator = redirectOperatorAt(token)
  if (operator === null) return null
  // Everything in front of the operator reads as: the text being written, then
  // the stream number, then the `&`/`*` that redirects every stream at once.
  let head = token.slice(0, operator.index)
  let kind = ''
  if (head.endsWith('&') || head.endsWith('*')) {
    kind = head.slice(-1)
    head = head.slice(0, -1)
  }
  let stream = ''
  const digits = /\d{1,2}$/.exec(head)
  if (digits !== null) {
    stream = digits[0]
    head = head.slice(0, head.length - digits[0].length)
  }
  const content = head
  const target = token.slice(operator.index + operator.op.length)
  if (target.startsWith('&')) {
    const rest = target.slice(1)
    // `2>&1` and `>&2`: one stream is renamed into another, no file is written.
    // A quote left over from an unbalanced argument does not change what the
    // number means, so it is looked past.
    if (/^\d+["']*$/.test(rest)) return null
    // `>&file` writes the file. `>&` on its own leaves the name to the next
    // word, which may still turn out to be a descriptor number. Every stream
    // ends up in the file, so the text in it is nobody's guess: `kind` is `&`.
    return { content, stream, kind: '&', op: operator.op, target: rest, merged: true }
  }
  return { content, stream, kind, op: operator.op, target }
}

/**
 * What a redirection puts in the file, when it is knowable before it runs.
 *
 * Only the standard output of a command that says its words is knowable:
 * `echo hi > f` writes a word. A numbered stream (`2>`, `3>`) is whatever the
 * command complained about, `*>` and `&>` merge every stream into one, and a
 * program that prints what it computes (`node build.js > f`) says nothing about
 * the text before it runs. Reading the word in front of the redirect as the
 * content made the panel claim that `build.js` was about to be written into the
 * file.
 *
 * A statement that is nothing but a string is the other knowable shape:
 * `'redirected' > f` writes that string and nothing else, and there is no
 * program in front of it whose output it could be.
 */
function redirectValue(redirection, verb, previous, vars, bare) {
  if (redirection.stream !== '' && redirection.stream !== '1') return null
  if (redirection.kind !== '') return null
  if (!SHELL_LITERAL_WRITERS.has(verb) && bare !== true) return null
  return literalOf(previous, vars)
}

/**
 * The names a shell gives to "throw the output away".
 *
 * `> $null` in PowerShell and `> NUL` in cmd print nothing and write nothing.
 * Counting them as a written file asked the reviewer to approve the writing of
 * a file that is never made.
 */
const SHELL_DISCARD_TARGETS = new Set(['$null', 'nul', '/dev/null'])

/** The commands whose output is the word in front of them. */
const SHELL_LITERAL_WRITERS = new Set(['echo', 'printf', 'write-output', 'write-host'])

/**
 * Substitute the variables we watched being assigned, inside a longer string.
 *
 * `$dir\probe.js` is the ordinary way a script names its output file. Replacing
 * only *known* variables keeps the result exact; anything left over means the
 * shell still has work to do, so the caller keeps the raw text and the gate
 * stays at command level instead of pointing at a name full of `$`.
 *
 * A reference followed by `.` or `[` is property or index access (`$a.Length`),
 * which is not plain substitution, so it is left alone and reported incomplete.
 */
function expandVars(text, vars) {
  if (!text.includes('$')) return { text, complete: true }
  if (vars === undefined || vars.size === 0) return { text, complete: false }
  const replaced = text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_:]*)\}|\$([A-Za-z_][A-Za-z0-9_:]*)/g,
    (whole, braced, plain, offset) => {
      const name = String(braced === undefined ? plain : braced).toLowerCase()
      const known = vars.get(name)
      if (known === undefined) return whole
      const after = text[offset + whole.length]
      if (after === '.' || after === '[') return whole
      return known
    },
  )
  return { text: replaced, complete: !replaced.includes('$') }
}

/**
 * Remember `$name = <literal>` so a later `-Value $name` stays knowable.
 *
 * Scripts almost never inline their payload: they build it in a variable first,
 * then hand the variable to the cmdlet. Without tracking those assignments every
 * such write fell back to "the result is not knowable", which is what the panel
 * used to say for perfectly ordinary `Set-Content -Value $content` calls. Only a
 * single literal right-hand side qualifies — `$a = 'x' + $b` needs the shell.
 */
function trackAssignment(statement, vars) {
  let tokens = tokenize(statement)
  // `$t='D:\x'` has no spaces, so tokenizing leaves the assignment as one token.
  // That compact form is at least as common as the spaced one, and missing it
  // meant the very next `Remove-Item $t` fell back to command level.
  if (tokens.length === 1) {
    const compact = /^(\$[A-Za-z_][A-Za-z0-9_:]*)=(.+)$/s.exec(tokens[0])
    if (compact !== null) tokens = [compact[1], '=', compact[2]]
  }
  if (tokens.length !== 3) return
  const name = variableNameOf(tokens[0])
  if (name === null || tokens[1] !== '=') return
  // `$n = Get-Date` has the shape of an assignment but the right-hand side is a
  // *command call*: the variable ends up holding the output, not the word. A
  // bare `verb-noun` is how every cmdlet is spelled, and a bare word that looks
  // like one is far more likely a call than a filename.
  if (/^[a-z][a-z0-9]*-[a-z][a-z0-9]*$/i.test(tokens[2])) return
  const value = literalOf(tokens[2], vars)
  if (value === null) return
  vars.set(name, value)
}

/**
 * Whether the command line inside a shell host only touches disposable places.
 *
 * `cmd /c "D:\JavaInstall\nodejs\node.exe .dsh/tmp/probe.mjs 2>&1"` is how this
 * harness launches half of its own probes, and it arrived as "the result is not
 * knowable up front" purely because of the wrapper. Clearing it is only defensible
 * when the payload is *provably* inert: every argument that names a location sits
 * under the workspace scratch directory or the OS temp directory, and at least one
 * such location is present. Requiring the positive case keeps the wrapper honest —
 * `cmd /c evil.exe` and `cmd /c "echo hi"` name no location at all and go on being
 * confirmed, exactly as they are today.
 *
 * The first token is the program and is skipped. A bare `node x.mjs` is not
 * reviewed either, so the wrapper must not invent a stricter rule than the bare
 * form has — otherwise the interpreter's own path outside scratch would make every
 * probe fail the test.
 */
function inertShellPayload(inner, host) {
  const tokens = tokenize(inner)
  // cmd expands `%TEMP%` the way PowerShell expands `$env:TEMP`; a payload written
  // in cmd's spelling is read with cmd's substitution, everything else with the
  // PowerShell one. Both leave an unknown name alone, which the loop below then
  // rejects on the leftover `%` or `$`.
  const expand = (text) => (host === 'cmd' ? expandCmdVars(expandEnvVars(text)) : expandEnvVars(text))
  let disposable = 0
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = stripQuotes(tokens[i])
    if (raw === '') continue
    // An environment variable the harness can replay (`$env:TEMP`, `%TEMP%`) names
    // a real location, so it is expanded before the location is judged — that is
    // what keeps `cmd /c "del %TEMP%\a.txt"` quiet. Anything still carrying a `$`
    // or a `%` afterwards (`$f`, `$(Get-Date)`, `%UNSET%`) is a name the shell
    // builds at run time and could point anywhere, so the payload is never inert
    // just because the visible words look harmless. `..` is refused for the same
    // reason: `D:\WP\.dsh\..\real.txt` reads as scratch until the segments are
    // walked, and walking them here would only be guessing again.
    const token = expand(raw)
    if (token.includes('$') || token.includes('%') || token.includes('..')) return false
    const looksLikePath = token.includes('/')
      || token.includes('\\')
      || /^[A-Za-z]:/.test(token)
      || /\.[A-Za-z0-9]{1,6}$/.test(token)
    if (!looksLikePath) continue
    if (!(isScratchPath(token) || isTempPath(token))) return false
    disposable += 1
  }
  return disposable > 0
}

/**
 * Whether every statement of a command is a shell host running disposable work.
 *
 * The gate-side twin of `inertShellPayload`: `parseShellCommand` already returns no
 * ops for such a command, and this is what lets the log say *why* instead of
 * reusing the wording for "nothing destructive was recognised".
 */
function inertShellCommand(command) {
  let count = 0
  let wrapped = 0
  for (const statement of splitStatements(command)) {
    count += 1
    if (count > SHELL_MAX_STATEMENTS) return false
    const found = shellHostOf(statement)
    if (found === null) return false
    if (!inertShellPayload(found.payload, found.host)) return false
    wrapped += 1
  }
  return wrapped > 0
}

/** Destructive intents of one statement: `{ op, path, value, append }`. */
function shellOpsOf(statement, vars, depth = 0) {
  let tokens = tokenize(statement)
  if (tokens.length === 0) return []
  // A wrapper that only launches another program does not change what that
  // program does. The wrapper is skipped here so that the command it wraps is
  // judged exactly as if it had been typed on its own.
  tokens = stripShellWrappers(tokens)
  if (tokens.length === 0) return []
  const ops = []

  // A script that is run directly is a program whose text is not on the command
  // line: `.\build.ps1` may write anything at all. The parser cannot read it
  // from here, so the command is confirmed as a whole rather than waved through
  // because the first word looked like a path.
  const launched = tokens.length > 0 ? stripQuotes(tokens[0]) : ''
  if (SHELL_SCRIPT_FILE_RE.test(launched)) {
    ops.push({
      op: 'write',
      path: commandWordOf(launched),
      shape: true,
      wildcard: true,
      value: null,
      append: false,
    })
    return ops
  }

  // The same program handed to a host instead of named directly:
  // `powershell -File deploy.ps1`, `bash deploy.sh`. The file is a script, so
  // its text is not on the command line and the command is confirmed as a whole.
  const handedScript = scriptFileArgumentOf(tokens)
  if (handedScript !== null) {
    ops.push({
      op: 'write',
      path: commandWordOf(handedScript),
      shape: true,
      wildcard: true,
      value: null,
      append: false,
    })
    return ops
  }

  const lowered = tokens.map((token) => token.toLowerCase())

  let verb = lowered[0]
  // A quoted command name is still that command: `'remove-item'` is
  // `remove-item`, and the quote used to stay glued to the name so that the
  // cmdlet was never recognised — a quoted `Remove-Item` was waved through.
  verb = stripQuotes(verb)
  // `Microsoft.PowerShell.Management\Remove-Item` is the same cmdlet with its
  // module spelled out; whatever sits in front of the backslash is not a path.
  const moduleCut = verb.lastIndexOf('\\')
  if (moduleCut !== -1 && /^[a-z][a-z0-9.]*$/.test(verb.slice(0, moduleCut))) {
    verb = verb.slice(moduleCut + 1)
  }
  // `cmd.exe`, `node.EXE`, `x.ps1`: the extension never changes what the tool does.
  verb = verb.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')
  // Grouping parentheses are not part of a cmdlet name, but they sit flush against
  // it when the group has no inner spaces: `(Get-Process | Out-String)` splits on
  // `|` into `(Get-Process` and `Out-String)`. The trailing `)` made the harmless
  // lookup miss, so `Out-String` — a verb that only formats the pipeline — fell
  // through to the mutating-prefix branch and asked the reviewer to approve
  // formatting a table. The same shape made `Select-Object x | Format-Table |
  // Out-String)` a command-level review. Strip them before anything is matched.
  //
  // The `$` of a sub-expression goes with them: `$(Remove-Item 'a.txt')` is the
  // same removal as `Remove-Item 'a.txt'`, and the name used to keep its `$` and
  // match nothing at all.
  verb = verb.replace(/^[$(`]+/, '').replace(/[),]+$/, '')
  // A program named by its full path is the same program: `C:\Windows\System32\
  // cmd.exe` is `cmd.exe`. Without this the check further down read any
  // backslash as "the program is a path" and gave up, so `cmd.exe /c del a.txt`
  // was reviewed while `C:\Windows\System32\cmd.exe /c del a.txt` was not:
  // whether a write was caught depended on whether the command had been typed
  // with a directory in it.
  const programAt = Math.max(verb.lastIndexOf('\\'), verb.lastIndexOf('/'))
  if (programAt !== -1) verb = verb.slice(programAt + 1)
  verb = verb.replace(/\.(?:exe|com|bat|cmd|ps1)$/, '')

  // Redirection is destructive no matter which command produces the stream.
  // The left-hand token is only knowable when it is a literal: `$js > f` is
  // produced at run time, `'text' > f` is not.
  //
  // The operator comes in more shapes than the four that used to be read. `1>`,
  // `2>>`, `3>`, `*>` and `&>` all write a file just as `>` does, and the stream
  // number is part of the operator rather than the first character of the name:
  // `2>err.txt` writes `err.txt`. A tokenizer that does not split the operator
  // from its target is why the joined form was invisible: `cmd 2> err.txt` was
  // caught and `cmd 2>err.txt` was not.
  //
  // `2>&1` merges one stream into another and writes no file, so it is read as
  // no redirection at all. `>&file` is the other spelling of `&>file` and does
  // write one, so the two are told apart by the number that follows the `&`.
  for (let i = 0; i < tokens.length; i += 1) {
    const redirection = redirectionOf(tokens[i])
    if (redirection === null) continue
    const target = redirection.target !== '' ? redirection.target : tokens[i + 1]
    if (target === undefined) continue
    // `>& 2` renames one stream into another, and so does `2>& 1`: the name
    // that follows is a descriptor, not a file.
    if (redirection.merged === true && /^\d+$/.test(stripQuotes(target))) continue
    // The name a shell gives to "throw the output away" is not a file: `> $null`
    // in PowerShell and `> NUL` in cmd print nothing and write nothing.
    if (SHELL_DISCARD_TARGETS.has(stripQuotes(target).toLowerCase())) continue
    const written = redirection.content !== '' && redirection.merged !== true
      ? redirection.content
      : redirectValue(redirection, verb, tokens[i - 1], vars, i === 1)
    ops.push({
      op: 'write',
      path: stripQuotes(target),
      value: written,
      append: redirection.op.startsWith('>>'),
      // A redirect whose text nobody can read is the same shape as a file a
      // formatter rewrites: the name is worth the prompt, the text is the
      // command's own decision.
      opaque: written === null,
    })
  }

  // `-WhatIf` means nothing is touched; never gate a dry run.
  if (lowered.includes('-whatif') || lowered.includes('-wi')) return ops

  // A .NET member call writes through the framework: `[IO.File]::WriteAllText(…)`.
  // Nothing about it follows the cmdlet conventions, so the call shape is the only
  // signal, and the arguments are positional rather than flagged.
  if (SHELL_MUTATING_MEMBER_RE.test(statement)) {
    const args = callArgumentsOf(statement)
    const deleting = SHELL_MEMBER_DELETE_RE.test(statement)
    // The first argument is a positional path, so it goes through the same
    // literal test as a flagged one would. `WriteAllText($env:TEMP + '\x', 'y')`
    // passes an *expression*; stripping its quotes left the text `…\Temp + '\x'`
    // and the panel showed that as the file about to be written. An expression
    // means the name is unknowable, so it falls back to the command-level review.
    const target = args.length > 0 ? literalOf(args[0], vars) : null
    // ...but the member name is only half the story. `[SHA256]::Create()` shares
    // its name with `[File]::Create('a')` and creates nothing on disk; reviewing
    // it meant stopping the reviewer over a hash object held in memory. The type
    // in front of `::` decides, and a call that neither comes from a disk type nor
    // names a path cannot be about a file at all.
    const memberAt = statement.search(SHELL_MUTATING_MEMBER_RE)
    const owner = memberAt === -1 ? '' : statement.slice(0, memberAt)
    if (target === null && !SHELL_DISK_MEMBER_OWNER.test(owner)) return ops
    const memberValue = deleting || args.length < 2 ? null : literalOf(args[1], vars)
    ops.push({
      op: deleting ? 'delete' : 'write',
      path: target === null ? verb : target,
      shape: true,
      wildcard: target === null,
      value: memberValue,
      // A .NET write whose text nobody can read names the file but not its
      // content: `[IO.File]::WriteAllText('a.txt', $body)` replaces the whole
      // file with something the gate cannot show. That is the same shape as a
      // formatter's rewrite — the file is worth the prompt, the text is the
      // tool's own decision — and it used to arrive as a write with no content
      // and no hint that the content was unknown.
      opaque: !deleting && memberValue === null,
      append: SHELL_MEMBER_APPEND_RE.test(statement),
    })
    return ops
  }

  // `./tool`, `C:\tool.exe`: a program path, not a cmdlet name.
  if (verb.includes('/') || verb.includes('\\')) return ops

  // A directory is a place to put files, not file content: `mkdir out` and
  // `New-Item -ItemType Directory` never replace a byte that already exists.
  // Counting them as writes put a phantom file in the strip — "this file was left
  // unchanged" for a path that is not a file — and asked the reviewer to approve a
  // directory it could say nothing about.
  if (verb === 'mkdir' || verb === 'md') return ops
  if (verb === 'new-item' || verb === 'ni') {
    const at = lowered.indexOf('-itemtype')
    const kind = at === -1 ? undefined : lowered[at + 1]
    if (kind === 'directory' || kind === 'dir') return ops
  }

  // A formatter or linter asked to rewrite in place names no `-Path`/`-Value` and
  // prints no redirection, so `npx prettier --write src/a.ts`, `eslint --fix` and
  // `sed -i s/a/b/ a.txt` arrived with no ops at all and were let through — a real
  // write the gate could not see. The tool is looked up here, before the
  // fall-through that lets unrecognised verbs pass untouched, and the record is a
  // shape: the file list only exists once the tool has run.
  const rewriter = inplaceRewriter(lowered, tokens)
  if (rewriter !== null) {
    // Only a rewriter that was pointed at specific, disposable files can be
    // skipped: rewriting scratch is what `skipScratch`/`skipTemp` already drop for
    // every other command. A tool left to work on the whole tree — `eslint --fix`
    // with no file, `prettier --write .` — names nothing usable, and that is the
    // widest write of the lot, so it is confirmed. The record has no file list to
    // filter later (it is a shape), which is why the decision happens here.
    const found = inplaceToolAt(lowered, tokens)
    if (found !== null) {
      const files = rewriterFiles(found.tool, found.rest)
      const sweep = files.length === 0 && !SHELL_INPLACE_STDIN_TOOLS.has(found.tool)
      if (sweep === false && allTargetsDisposable(files)) return ops
      // The tool's own output is not knowable before it runs, but *which files it
      // was handed* is right there on the command line. Recording only the tool
      // name made the panel show a command-level review with no file at all —
      // the reviewer could not tell what was about to change. Each name becomes
      // its own target so the gate can resolve it, stat it, and say "this one
      // exists, that one is new"; `opaque` keeps the content labelled unknown.
      if (sweep === false) {
        for (const item of files) {
          ops.push({
            op: 'write',
            path: item,
            shape: false,
            wildcard: false,
            opaque: true,
            value: null,
            append: false,
          })
        }
        return ops
      }
    }
    ops.push({
      op: 'write',
      path: rewriter,
      shape: true,
      wildcard: true,
      opaque: true,
      value: null,
      append: false,
    })
    return ops
  }

  const isDelete = SHELL_DELETE_CMDLETS.has(verb)
  // Emptying a file is an edit, not a removal: the path survives and the result
  // is a known empty string. Conflating the two made `Clear-Content` read as
  // "the file is about to be deleted" and kept it gated inside an exempt request,
  // even though the panel could show the whole content as removed lines.
  const isTruncate = SHELL_TRUNCATE_CMDLETS.has(verb)
  const isWrite = SHELL_WRITE_CMDLETS.has(verb)
  // A cmdlet that writes a file only when it is told where to write it:
  // `Invoke-WebRequest https://x` reads a page, `Invoke-WebRequest https://x
  // -OutFile a.html` writes one. The flag decides, and the URL is never
  // mistaken for a file name.
  const flagWrite = SHELL_FLAG_WRITE_VERBS.has(verb)
    && lowered.some((item) => SHELL_PATH_FLAGS.has(item))
  const known = isDelete || isTruncate || isWrite || flagWrite
  const prefixed = !known
    && SHELL_MUTATING_PREFIXES.some((prefix) => verb.startsWith(prefix))
    && !SHELL_HARMLESS_VERBS.has(verb)
  const codeHost = SHELL_CODE_HOSTS.has(verb)
    && lowered.some((item) => SHELL_INLINE_CODE_FLAGS.has(item) || shellCommandFlagOf(verb, item))
  // An interpreter running source text we can read does not have to be confirmed
  // as a whole: `node -e` that loads a YAML file and prints two numbers touches
  // nothing. Only the interpreters whose payload is ordinary source text are
  // cleared here (`cmd /c`, `bash -c` hand over *shell*, judged elsewhere), and
  // the shortcut is withdrawn the moment the text names a write, a writing open
  // mode, or a way to launch another program.
  if (codeHost && inlineScriptOf(statement) !== null) {
    let clear = false
    try {
      clear = scriptReadsOnly(inlineScriptOf(statement))
    } catch {
      clear = false
    }
    if (clear) return ops
  }
  // A shell host hands over a whole command line, not source text: `cmd /c` is
  // how this harness launches half its probes, and judging it as an opaque verb
  // meant every one of them arrived as "the result is not knowable up front".
  //
  // The wrapper is only looked through when the payload is provably inert — every
  // location it names sits under the workspace scratch directory or the OS temp
  // directory. Such a payload is not parsed at all: deleting or writing inside
  // scratch is what `skipScratch`/`skipTemp` already drop, so there is nothing
  // left to report. `cmd /c del D:/w/a.txt` is not inert and keeps the
  // command-level review it always had; unwrapping *everything* would have been a
  // change in the dangerous direction, since the payload is shell and this parser
  // reads cmdlets.
  if (codeHost) {
    const found = shellHostOf(statement)
    if (found !== null) {
      // Disposable first: every location inside scratch/temp is dropped by
      // `skipScratch`/`skipTemp` anyway, so there is nothing to report even though
      // the payload does name a removal.
      if (inertShellPayload(found.payload, found.host)) return ops
      // Otherwise the wrapper has to be exactly as strict as the command it wraps,
      // never stricter. `node test/gate.test.mjs` on its own is let through — the
      // verb is a program path or an interpreter with no write in sight — yet
      // `cmd /c "node test/gate.test.mjs"` used to arrive as an unnameable shell
      // record and stop for approval on every probe. Re-judging the payload with
      // the same rules the bare form gets makes the two agree; a payload that does
      // name a removal or a write keeps its ops and, with the wrapper, still parks
      // as the command it is.
      if (depth < SHELL_UNWRAP_DEPTH) {
        const inner = shellOpsOf(found.payload, vars, depth + 1)
        if (inner.length === 0) return ops
        // A formatter names its files on the command line, and the wrapper does not
        // take those names away — `cmd /c "npx prettier --write D:\a.js"` was parked
        // as an unnameable command while the identical bare form listed `a.js`.
        // When every op inside is one of those name-only writes, hand them up so the
        // wrapper's record is as informative as the bare one. A wrapped removal keeps
        // the command-level review it has always had: the shell, not this parser,
        // decides which file `del` reaches.
        if (inner.every((item) => item.opaque === true && item.shape !== true)) return ops.concat(inner)
      }
    }
  }
  const runsCode = SHELL_EXEC_ALWAYS.has(verb) || codeHost
  const gitMutating = verb === 'git' && gitMutates(lowered)
  const unixMutator = SHELL_UNIX_MUTATORS.has(verb)
  if (!known && !prefixed && !runsCode && !gitMutating && !unixMutator) return ops

  if (!known) {
    // Nothing here has flag conventions to read: the payload is a string handed to
    // another program, or git's own arguments. Confirm the command itself rather
    // than inventing a file list. A `remove-…` verb still counts as a removal even
    // without a readable target, so it keeps asking inside an exempt request.
    const removes = SHELL_UNIX_REMOVERS.has(verb)
      || SHELL_DELETE_PREFIXES.some((prefix) => verb.startsWith(prefix))
      || (gitMutating && SHELL_GIT_REMOVERS.has(gitSubcommandOf(lowered)))
    ops.push({
      op: removes ? 'delete' : 'write',
      path: verb,
      shape: true,
      wildcard: true,
      value: null,
      append: false,
    })
    return ops
  }

  // Emptying a file produces content like any other write — the known empty
  // string — so it takes the write path all the way through: `op: 'write'`, a
  // literal `''` value, and therefore a diff of "every line removed".
  const writes = isWrite || isTruncate || flagWrite
  const op = writes ? 'write' : 'delete'

  // A copy, a move and a rename name two files: the one the text comes from and
  // the one it goes to. The second argument is a destination, not content, so
  // it is read as a path of its own.
  const copies = SHELL_COPY_CMDLETS.has(verb)
  const moves = SHELL_MOVE_CMDLETS.has(verb)
  const renames = SHELL_RENAME_CMDLETS.has(verb)
  if (copies || moves || renames) {
    const named = []
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]
      const lower = lowered[i]
      if (token.startsWith('-')) {
        if (!SHELL_VALUE_FLAGS.has(lower)) continue
        const next = tokens[i + 1]
        let consumed = i + 1
        if (next !== undefined && !next.startsWith('-') && SHELL_PATH_FLAGS.has(lower)) {
          const grouped = groupedArgumentAt(tokens, i + 1)
          for (const part of pathsOfArgument(grouped.text)) named.push(part)
          consumed = grouped.next - 1
        }
        i = consumed
        continue
      }
      const grouped = groupedArgumentAt(tokens, i)
      i = grouped.next - 1
      for (const part of pathsOfArgument(grouped.text)) named.push(part)
    }
    const source = named[0]
    if (source === undefined) {
      // The source comes from the pipeline, so nothing can be named.
      ops.push({ op: 'write', path: verb, shape: true, wildcard: true, value: null, append: false })
      return ops
    }
    const destinations = named.slice(1)
    if (copies) {
      // The copy creates the destination; the source is left as it is. The text
      // that lands there is the source's, which cannot be read off the command
      // line, so the new file is marked as the tool's own decision.
      for (const destination of (destinations.length > 0 ? destinations : [source])) {
        ops.push({
          op: 'write',
          path: destination,
          shape: false,
          wildcard: false,
          opaque: true,
          value: null,
          append: false,
        })
      }
      return ops
    }
    // A move or a rename takes the source away and brings the destination into
    // being.
    ops.push({ op: 'delete', path: source, shape: false, wildcard: false, value: null, append: false })
    if (destinations[0] !== undefined) {
      let destination = destinations[0]
      if (renames) {
        // A rename gives a new *name*, not a new place: the file stays in the
        // directory it was in. `Rename-Item D:\x\a.txt b.txt` makes `D:\x\b.txt`,
        // and reading `b.txt` as a path would have pointed at the working
        // directory instead.
        const cut = Math.max(source.lastIndexOf('\\'), source.lastIndexOf('/'))
        destination = cut === -1 ? destination : source.slice(0, cut + 1) + destination
      }
      ops.push({
        op: 'write',
        path: destination,
        shape: false,
        wildcard: false,
        opaque: true,
        value: null,
        append: false,
      })
    }
    return ops
  }

  const paths = []
  // The content only matters for writes, and only when it is a literal: `-Value
  // $x` and `-Value (Get-Date)` are produced later, so the panel falls back to
  // confirming the command.
  let value = isTruncate ? '' : null
  let positionalSeen = false
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    const lower = lowered[i]
    if (token.startsWith('-')) {
      if (SHELL_VALUE_FLAGS.has(lower)) {
        const next = tokens[i + 1]
        let consumed = i + 1
        if (SHELL_PATH_FLAGS.has(lower) && next !== undefined && !next.startsWith('-')) {
          const grouped = groupedArgumentAt(tokens, i + 1)
          for (const part of pathsOfArgument(grouped.text)) paths.push(part)
          consumed = grouped.next - 1
        }
        if ((lower === '-value' || lower === '-inputobject') && writes && next !== undefined) {
          value = literalOf(next, vars)
        }
        i = consumed
      }
      continue
    }
    // Write cmdlets take `-Path` then `-Value` positionally: only the first
    // positional can be a target. Delete cmdlets accept a list of paths.
    if (!isDelete && positionalSeen) {
      if (writes && value === null) value = literalOf(token, vars)
      continue
    }
    positionalSeen = true
    // The URL of a download is not a file: `Invoke-WebRequest https://x` reads a
    // page, and only the `-OutFile` that follows names somewhere to put it.
    if (flagWrite) continue
    const grouped = groupedArgumentAt(tokens, i)
    i = grouped.next - 1
    for (const part of pathsOfArgument(grouped.text)) paths.push(part)
  }

  // `Add-Content` and `Out-File -Append` extend the file; the rest replace it.
  const append = SHELL_APPEND_CMDLETS.has(verb) || lowered.includes('-append')
  if (paths.length === 0) {
    // A mutating cmdlet with no target of its own takes its input from a pipeline:
    // `Get-ChildItem | Remove-Item -Force` deletes whatever the left side produced,
    // and that list only exists while the command runs. Confirm the command itself.
    ops.push({ op, path: verb, shape: true, wildcard: true, value: null, append })
    return ops
  }
  // A write whose text the command does not carry — the content arrives through a
  // pipeline — names a file the reviewer can point at but cannot read. It is the
  // same shape as a formatter that rewrites a file: the file is worth the
  // prompt, the text is the tool's own decision. Without this the whole command
  // was dropped as "a change nobody can see", and `Get-Process | Out-File a.txt`
  // wrote a file without ever being asked about.
  const unknownText = writes && value === null
  for (const path of paths) {
    ops.push({
      op,
      path,
      value: writes ? value : null,
      append,
      opaque: unknownText,
    })
  }
  return ops
}

/** All destructive intents of a command, in source order. */
function parseShellCommand(command) {
  const ops = []
  // Assignments are tracked in source order, so a script that builds its payload
  // in a variable and then writes it still yields the exact text being written.
  const vars = new Map()
  let statements = 0
  // A command that does more than the panel can list is confirmed as a whole.
  //
  // It used to return no ops at all, which let the command through unreviewed:
  // forty-one statements ending in `Remove-Item` were as invisible as one. The
  // scan now continues so that a long but harmless script is still let through,
  // and only a long script that actually writes something is confirmed.
  let overflow = false
  let sawOp = false
  for (const statement of splitStatements(command)) {
    statements += 1
    // Past this many statements the file names are not collected any more.
    if (statements > SHELL_SCAN_LIMIT) {
      overflow = true
      break
    }
    trackAssignment(statement, vars)
    for (const item of shellOpsOf(statement, vars)) {
      if (item.path === undefined || item.path === '') continue
      // A path that is itself a variable we watched being assigned resolves the
      // same way the value does: `$p = 'D:\a.txt'; Remove-Item $p` is reviewable.
      const pathVar = variableNameOf(item.path)
      const assigned = pathVar !== null && vars.has(pathVar) ? vars.get(pathVar) : item.path
      // `"$dir\probe.js"` is how scripts name their output; substituting the
      // variables we saw assigned turns it into the real file. `%TEMP%` is cmd's
      // spelling of the same thing and is resolved here too: a payload the wrapper
      // tightened a moment ago still names the OS temp directory, and leaving it
      // spelled `%TEMP%` meant the path matched no known location and skipped no
      // rule.
      const path = expandCmdVars(expandEnvVars(expandVars(assigned, vars).text))
      if (path === '') continue
      // A wildcard or variable target cannot be resolved up front: keep it, but
      // flag it so the gate confirms the command itself instead of pretending to
      // know the files. Without the variable case this silently allowed every
      // delete whose path was built in a variable.
      //
      // `item.wildcard` carries the shape verdict: a shape op whose payload is not
      // a path at all (`git clean -fdx`, `iex $code`) arrives already flagged, and
      // the check below cannot rediscover that from a token like `git`.
      // Two different kinds of "we cannot name the file":
      //  - `computed`: the shell builds the path at run time (`(Join-Path $dir
      //    'a.txt')`, `$dir\a.txt`). There is no file to look up at all, so the
      //    command itself is the only thing a reviewer can judge.
      //  - a wildcard inside a real path (`D:\w\*.txt`): the place is real even
      //    though the file list is not, so the path is still worth showing.
      // Keeping them apart is what stops a computed target from being read as a
      // file called `(Join-Path` and then dropped as "a change nobody can see".
      const computed = isShellExpanded(path) || path.includes('(')
      const unknown = item.wildcard === true
        || SHELL_WILDCARD_RE.test(path)
        || computed
      sawOp = true
      if (overflow) continue
      ops.push({
        op: item.op,
        path,
        wildcard: unknown,
        // A path the shell computes at run time is not a file name. The flag has
        // to survive the rebuild, or the record treats the leftover `(` of
        // `(Join-Path $dir 'a.txt')` as a file called `(Join-Path` — and then
        // drops the whole command as a change nobody can see.
        computed: computed,
        // A shape match carries the verb instead of a path: `iex` and `git` are not
        // files, so the record must be able to tell it apart from a wildcard like
        // `D:\x\*`, which is still a real location worth showing.
        shape: item.shape === true,
        // `value` is the literal text the command writes, when the shell does not
        // decide it. It stays attached to a wildcard target because the gate needs
        // to know a wildcard delete carries no content at all.
        value: item.value === undefined ? null : item.value,
        append: item.append === true,
        // A formatter names its files but writes text of its own choosing. The
        // flag has to survive this rebuild, or the record would read the current
        // bytes and report "no change" for a file about to be rewritten.
        opaque: item.opaque === true,
      })
      if (ops.length >= SHELL_MAX_TARGETS) {
        // The target list is full. The rest of the command is still read, but
        // the files are not listed one by one any more: the command is
        // confirmed as a whole so that nothing it does is reviewed in the dark.
        overflow = true
        ops.length = 0
      }
    }
    if (statements > SHELL_MAX_STATEMENTS) overflow = true
  }
  if (overflow && sawOp) {
    // The command does more than the panel can list. It is confirmed as a whole
    // — the reader sees the command that is about to run, even when the files
    // it touches cannot be named one by one.
    const words = tokenize(command)
    return [{
      op: 'write',
      path: words.length > 0 ? commandWordOf(words[0]) : 'command',
      shape: true,
      wildcard: true,
      value: null,
      append: false,
    }]
  }
  return ops
}

/* ------------------------------------------------------------------- http -- */

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function writeFail(res, status, code, message) {
  writeJson(res, status, { ok: false, error: { code, message } })
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buf.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(buf)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  const parsed = JSON.parse(text)
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

/* ------------------------------------------------------------------- main -- */

function apply(ctx, config) {
  /**
   * Settings live in `cordis.patch.yml` under `config:`; every key is optional
   * and falls back to `DEFAULT_SETTINGS`. The plugin stays dependency-free, so
   * the merge is plain and defensive instead of a schemastery schema.
   */
  const settings = { ...DEFAULT_SETTINGS }
  if (config !== null && typeof config === 'object') {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      const value = config[key]
      if (value === undefined || value === null) continue
      if (typeof value === typeof DEFAULT_SETTINGS[key]) settings[key] = value
    }
  }

  /**
   * Whole-file snapshots, so an accepted change can be taken back.
   *
   * `enabled` is read live rather than captured, because it is a setting a
   * reader can flip. The store swallows its own failures: a snapshot that could
   * not be written must never decide whether a tool runs.
   */
  // Named apart from the helper on purpose: `const historyRoot = historyRoot()`
  // would shadow the function and hit its own temporal dead zone.
  const snapshotRoot = historyRoot()
  const history = snapshotRoot === undefined
    ? undefined
    : createHistory({
      root: snapshotRoot,
      enabled: () => settings.history === true,
      // Folding a turn's writes to one file needs the net line counts, and only
      // this side knows how a change is compared. The store asked for the numbers
      // instead of importing a diff, so it stays usable on its own.
      diff: (beforeText, afterText) => {
        const built = buildRows(beforeText, afterText)
        return { added: built.added, removed: built.removed }
      },
    })

  const switches = createSwitches(switchesFile())

  /**
   * Collect what earlier runs left behind, once, at startup.
   *
   * The writers that replace a snapshot (`updateApplied`, the same-file merge, the
   * one-off compaction of old rows) collect their own garbage now, but a store
   * that grew under a version that did not do that keeps the dead copies forever:
   * on a real profile 46% of the bytes on disk named nothing. Sweeping here is the
   * only pass that sees every conversation at once, and it is also the only one
   * with no ordering against a second Harness window, so it waits out a grace
   * period before touching anything.
   */
  if (history !== undefined) {
    try {
      const swept = history.sweep()
      if (swept > 0) trace(settings, 'history-swept', { removed: swept })
    } catch {
      /* a store that cannot be swept is still a working store */
    }
  }

  /** @type {Map<string, object>} */
  const pending = new Map()

  /**
   * Writes the reviewer finished by hand, keyed by the host's call id.
   *
   * The tool call that was parked still runs after the reviewer applies their
   * own version: the model asked to write, the reviewer wrote, and the tool then
   * reports the write it never controlled. Left alone, the model reads "the file
   * changed" and either reports success or writes again — and writing again is
   * what erases the edit. This table is how `post-execute` recognises that call
   * and replaces its result with an instruction not to retry.
   *
   * Bounded, because it is bookkeeping: the oldest entry goes when it fills.
   */
  const takenOver = new Map()
  const MAX_TAKEN_OVER = 32
  let counter = 0
  let lastHeartbeat = 0

  /**
   * The turn each session is on, and which sessions have writes waved through.
   *
   * The switch is per session and stays on until it is turned off by hand (or
   * the process restarts): asking once per request turned out to be a promise
   * the reader could not keep track of — every new message silently re-armed the
   * gate, so "I already allowed this" and "why is it asking again" were both true
   * at once.
   *
   * It is keyed by session because one shared flag made two conversations
   * disagree about their own state: switching it off in the conversation on
   * screen also re-armed (or silenced) every other conversation, and the button
   * in a conversation with nothing pending then had no state of its own to show.
   * A switch belongs to the conversation whose writes it covers.
   *
   * `turns` is still tracked, but only for the diagnostics line: knowing which
   * turn a session is on is the difference between "the host reports turns" and
   * "something else is wrong", and that distinction has cost hours before.
   */
  const turns = new Map()
  /** Sessions whose writes are waved through. A Set, because the only state is on. */
  const allowed = new Set()

  /**
   * Conversations this Harness has told us about.
   *
   * The panel's switches are per conversation, and the route that carries them
   * is reachable by anything that can talk to the host's own origin. Knowing
   * which conversations actually exist means a switch cannot be aimed at a
   * stranger: a name that was never seen here is refused rather than silenced.
   *
   * A bounded, insertion-ordered set: the newest conversations are the ones a
   * reader is working in, and the list is not worth keeping forever.
   */
  const knownSessions = new Map()
  const rememberSession = (id) => {
    knownSessions.delete(id)
    knownSessions.set(id, true)
    while (knownSessions.size > 512) {
      const oldest = knownSessions.keys().next()
      if (oldest.done === true) break
      knownSessions.delete(oldest.value)
    }
  }

  ctx.on('session/event', (session, event) => {
    const id = session === null || session === undefined ? undefined : session.id ?? session.header?.id
    if (typeof id !== 'string') return
    rememberSession(id)
    if (event === null || typeof event !== 'object') return
    const data = event.data
    if (data === null || typeof data !== 'object') return
    // Every session event carries the turn it belongs to (`tool/call`,
    // `assistant/message`, `turn/start` …), so take the number from whichever
    // one arrives. Relying on `turn/start` alone made the button depend on an
    // event the host may not deliver to plugins at all, and a gate that can
    // never learn its turn can never offer the exemption.
    if (typeof data.turn === 'number') turns.set(id, data.turn)
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      // Turns no longer drive any behaviour, so this is purely a diagnostic —
      // and without it a missing turn number is indistinguishable from a host
      // that never reports turns at all.
      trace(settings, 'turn', { type: event.type, session: id, turn: data.turn ?? null })
    }
  })

  const nextId = () => {
    counter += 1
    return `c${Date.now().toString(36)}${counter.toString(36)}`
  }

  const armed = () => Date.now() - lastHeartbeat <= HEARTBEAT_TTL_MS

  /**
   * Record the poller without drowning the log.
   *
   * The browser polls every 1.2 s, so logging each tick would bury the gate
   * events. Log the first contact and every state change (no poller → poller,
   * and poller → gone), which is exactly the transition that arms or disarms
   * the gate.
   */
  let pollerLogged = false
  let pollerLastAt = 0
  const tracePoller = () => {
    const now = Date.now()
    const revived = pollerLastAt !== 0 && now - pollerLastAt > HEARTBEAT_TTL_MS
    if (!pollerLogged || revived) trace(settings, 'poller', { first: !pollerLogged, gapMs: pollerLastAt === 0 ? -1 : now - pollerLastAt })
    pollerLogged = true
    pollerLastAt = now
  }

  /**
   * Resolve the calling session and its directory.
   *
   * `SessionHeader.cwd` is optional on purpose — a session that never committed
   * a directory falls back to the deployment default — so reading the header
   * alone would silently disable the gate. The last resort below is the same
   * Service the host itself consults when it needs the effective directory.
   */
  const dirOf = (session) => {
    if (session === null || typeof session !== 'object') return undefined
    try {
      // Optional access: the Service is present in every shipped profile, but a
      // hard `inject` entry would make this plugin refuse to mount without it.
      const workingDirectory = ctx.get('workingDirectory')
      if (workingDirectory === undefined || workingDirectory === null) return undefined
      const value = workingDirectory.get(session)
      return typeof value === 'string' && value.trim() !== '' ? value : undefined
    } catch {
      return undefined
    }
  }

  /** Last resort: the deployment directory the host itself falls back to. */
  const defaultDir = () => {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const value = workingDirectory?.defaultDirectory
      return typeof value === 'string' && value.trim() !== '' ? value : undefined
    } catch {
      return undefined
    }
  }

  const usableDir = (value) => (typeof value === 'string' && value.trim() !== '' ? value : undefined)

  const sessionOf = (exec) => {
    const agent = exec?.agent
    const session = agent?.session
    const header = session?.header ?? session
    if (header === null || typeof header !== 'object') return undefined
    const cwdSource =
      usableDir(header.cwd) ??
      usableDir(session?.cwd) ??
      usableDir(agent?.cwd) ??
      dirOf(session) ??
      defaultDir()
    const idSource = header.id ?? session?.id
    return {
      id: typeof idSource === 'string' ? idSource : undefined,
      cwd: cwdSource,
    }
  }

  /**
   * The part of one reviewed file a list row and a pane header need.
   *
   * Kept separate from the record so a multi-file command can carry one of these
   * per file without the poller handing the browser every row of every diff.
   */
  const fileSummaryOf = (file) => ({
    path: file.path,
    op: file.op,
    kind: file.kind,
    note: file.note,
    directory: file.directory === true,
    computed: file.computed === true,
    truncated: file.truncated === true,
    opaque: file.opaque === true,
    added: file.added,
    removed: file.removed,
    oldLineCount: file.oldLineCount,
    newLineCount: file.newLineCount,
    bytesBefore: file.bytesBefore,
    bytesAfter: file.bytesAfter,
  })

  const summaryOf = (rec) => ({
    id: rec.id,
    sessionId: rec.sessionId,
    tool: rec.tool,
    path: rec.path,
    displayPath: rec.displayPath,
    fileless: rec.fileless === true,
    op: rec.op,
    added: rec.added,
    removed: rec.removed,
    oldLineCount: rec.oldLineCount,
    newLineCount: rec.newLineCount,
    createdAt: rec.createdAt,
    truncated: rec.truncated,
    reviewable: rec.reviewable,
    reason: rec.reason,
    command: rec.command,
    targets: rec.targets,
    // A command touching several files arrives as one reviewed call with one
    // entry per file: the panel lists them and switches between their diffs.
    files: Array.isArray(rec.files) ? rec.files.map(fileSummaryOf) : undefined,
    kind: rec.kind,
    note: rec.note,
    directory: rec.directory === true,
    bytesBefore: rec.bytesBefore,
    bytesAfter: rec.bytesAfter,
    // A command with no diff to show still gets read: the statements it performs
    // are listed instead of one thirty-line block of code.
    steps: Array.isArray(rec.steps) ? rec.steps : undefined,
    // A formatter names its files but not their new text. The panel says so in
    // its own words instead of the command-level sentence.
    opaque: rec.opaque === true,
  })

  const listForSession = (sessionId) => {
    const out = []
    for (const rec of pending.values()) {
      if (sessionId === undefined || rec.sessionId === sessionId) out.push(summaryOf(rec))
    }
    out.sort((a, b) => a.createdAt - b.createdAt)
    return out
  }

  /* ------------------------------------------------------------- gate ---- */

  /**
   * Keep a record of a change the manual switch waved through.
   *
   * The switch promises to stop interrupting, not to stop remembering. Nobody
   * reads the diff, but the bytes the tool is about to replace are still here
   * for this one instant, and a reviewer who later realises what went past can
   * still take it back. The entry is settled as `allowed`, not `accepted`: no
   * one ever looked at it, and the list must not pretend otherwise.
   */
  const rememberAllowed = (rec) => {
    try {
      history?.record(rec)
      history?.settle(rec.sessionId, rec.id, 'allow')
    } catch {
      /* bookkeeping only: it must never decide the tool's fate */
    }
  }

  /**
   * Park a record until the browser half answers it.
   *
   * Resolves with `'accept' | 'reject' | 'cancel' | 'timeout'`. `cancel` comes
   * from `exec.signal` (the user pressed Esc, the turn was interrupted);
   * `timeout` is the last-resort release so an unattended review never wedges
   * the agent.
   */
  const awaitDecision = async (rec, signal, timeoutMs) => {
    const decision = new Promise((resolve) => {
      rec.resolve = resolve
    })
    pending.set(rec.id, rec)
    trace(settings, 'park', {
      id: rec.id,
      tool: rec.tool,
      op: rec.op,
      path: rec.displayPath,
      added: rec.added,
      removed: rec.removed,
      pending: pending.size,
      timeoutMs,
    })
    try {
      return await new Promise((resolve) => {
        let settled = false
        let timer
        const cleanup = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
        }
        const finish = (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        }
        const onAbort = () => finish('cancel')
        if (signal.aborted) {
          finish('cancel')
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        // A review that expires in a blink is a review nobody can see: the panel
        // polls about once a second, so a shorter wait would be over before the
        // first poll reached it. A second is the floor; a timeout configured
        // below it is rounded up rather than honoured.
        timer = setTimeout(() => finish('timeout'), Math.max(1_000, timeoutMs))
        if (typeof timer.unref === 'function') timer.unref()
        decision.then((value) => finish(value))
      })
    } finally {
      pending.delete(rec.id)
    }
  }

  /**
   * Whether this change would take something away.
   *
   * The record's own `op` says "delete" only when the gate could name the file.
   * A delete whose path the shell computes while it runs (`Remove-Item $p`)
   * names no file at all, so its `op` reads "shell" — the target list still
   * carries the delete. Both are asked here, because the difference between
   * "nobody answered" and "somebody said yes" matters much more for a delete
   * than for a write.
   */
  const deletesFiles = (rec) => {
    if (rec?.op === 'delete') return true
    const targets = Array.isArray(rec?.targets) ? rec.targets : []
    return targets.some((item) => item?.op === 'delete')
  }

  /** Translate a parked record's verdict into a `tools/pre-execute` decision. */
  const settle = async (rec, exec, next) => {
    // Snapshot before asking, not after. An unanswered review times out and the
    // bytes the change replaced are gone by the time that verdict lands — the
    // one moment they can still be copied is now.
    try {
      history?.record(rec)
    } catch {
      /* a snapshot that cannot be taken must not decide the tool's fate */
    }
    const outcome = await awaitDecision(rec, exec.signal, rec.timeoutMs ?? settings.timeoutMs)
    // A delete that nobody answered is a delete that may happen, and the whole
    // promise of this plugin is that nothing leaves the disk without a yes. A
    // write nobody answered is only a lost interruption: the file is still
    // there, and refusing it would break work that was never in danger.
    const blocked = outcome === 'timeout' && deletesFiles(rec)
    try {
      history?.settle(rec.sessionId, rec.id, blocked ? 'blocked' : outcome)
    } catch {
      /* same: bookkeeping only */
    }
    trace(settings, 'verdict', {
      id: rec.id,
      tool: rec.tool,
      op: rec.op,
      path: rec.displayPath,
      outcome: blocked ? 'blocked' : outcome,
    })
    if (outcome === 'accept') return next()
    if (outcome === 'cancel') return { kind: 'cancel' }
    // Fail open: an unanswered review is not a refusal — except for a delete,
    // which is refused rather than performed.
    if (outcome === 'timeout' && !blocked) return next()
    if (outcome === 'timeout') {
      return {
        kind: 'deny',
        reason:
          rec.tool === 'pwsh'
            ? rec.displayPath === '' || rec.displayPath === undefined
              ? 'The delete was not confirmed in time, so it was not run.'
              : `The delete of ${rec.displayPath} was not confirmed in time, so it was not run.`
            : `The deletion of ${rec.displayPath} was not confirmed in time, so it was not run.`,
      }
    }
    return {
      kind: 'deny',
      reason:
        rec.tool === 'pwsh'
          ? rec.displayPath === '' || rec.displayPath === undefined
            ? 'The user rejected the shell command.'
            : `The user rejected the shell command that touches ${rec.displayPath}.`
          : `The user rejected the change to ${rec.displayPath}.`,
    }
  }

  /**
   * One reviewable file: what it holds now, what it will hold, and how to word it.
   *
   * Every branch in `buildShellRecord` used to compute this inline for the single
   * case, which is exactly why a command touching two files fell back to "the
   * result is not knowable". Splitting it out makes a multi-file command the same
   * calculation repeated, not a special case.
   */
  const describeFile = async ({ path, existed, target, ops, size, directory }, exec) => {
    const kind = directory === true ? 'directory' : contentKind(path)
    const entry = {
      path,
      existed,
      op: 'update',
      kind,
      before: '',
      after: '',
      rows: [],
      added: 0,
      removed: 0,
      oldLineCount: 0,
      newLineCount: 0,
      truncated: false,
      computed: false,
      // Whether the size after the command is knowable at all. A binary file is
      // reported by size alone, so this is its whole diff.
      understood: false,
      bytesBefore: typeof size === 'number' ? size : 0,
      bytesAfter: typeof size === 'number' ? size : 0,
      note: '',
    }
    const anyDelete = ops.some((item) => item.op === 'delete')
    // A removal is a removal whether or not the file was there: a wildcard that
    // matched nothing still deletes nothing, but the badge has to say what the
    // command does. Reading it the other way round made every wildcard delete
    // of a file that did not exist claim to be a creation.
    entry.op = anyDelete ? 'delete' : existed ? 'update' : 'create'

    // A directory has no content and no line diff, but removing one is a real
    // loss the panel must state in words: "the whole directory goes away".
    if (kind === 'directory') {
      entry.op = existed ? 'delete' : 'create'
      entry.bytesBefore = 0
      entry.bytesAfter = 0
      entry.understood = true
      entry.directory = true
      return entry
    }

    // A formatter or linter was handed this file, but its output is its own
    // decision — `prettier --write` may reflow a line, `eslint --fix` may rewrite
    // an expression. Reading the file now and pretending that text is the result
    // would show a diff of "no change" for a file that is about to change. The
    // name is what the reviewer is asked about, so it is kept and the content is
    // labelled unknown.
    if (ops.some((item) => item.opaque === true)) {
      entry.opaque = true
      entry.bytesAfter = null
      // The *content* is the tool's decision, but the text the file holds right now
      // is not: it is still on disk and still readable. Capturing it costs one read
      // and buys the row an honest size and an undo of the turn's earlier text —
      // without it the stored `before` is an empty string, and the snapshot store
      // would put a blank file back. `computed` stays false so nothing claims to
      // know what the formatter will write.
      if (existed && target !== undefined) {
        try {
          let before = await ctx.fs.readText(target, exec.signal)
          if (before.length > MAX_STORED_CHARS) {
            before = before.slice(0, MAX_STORED_CHARS)
            entry.truncated = true
          }
          entry.before = before
          entry.bytesBefore = utf8Bytes(before)
        } catch {
          /* unreadable now: the name is still worth the review */
        }
      }
      return entry
    }

    // A binary file has no lines to compare: the useful fact is the size, and
    // reading it as UTF-8 would only produce a screen of replacement characters.
    // The size after the command is knowable only when the last operation writes
    // a literal or removes the file; `null` says so instead of claiming 0 bytes.
    if (kind !== 'text') {
      let afterBytes = null
      const last = ops[ops.length - 1]
      if (last !== undefined && last.op === 'delete') {
        afterBytes = 0
      } else if (last !== undefined && last.op === 'write' && typeof last.value === 'string') {
        afterBytes = last.append && entry.bytesBefore !== 0
          ? entry.bytesBefore + utf8Bytes(last.value)
          : utf8Bytes(last.value)
      }
      entry.bytesAfter = afterBytes
      // The bytes are known even though the text is not: `understood` is what
      // separates "a binary file, 24 → 1 bytes" from "the shell decides later".
      // `computed` stays false because no line diff exists, and history must not
      // offer a text restore for it.
      entry.understood = afterBytes !== null
      return entry
    }

    // A wildcard target is expanded by the shell, so nothing about the file is
    // knowable: naming it is still worth the prompt, inventing a diff is not.
    // The flag lets the panel say "the target is unknown" instead of the far
    // worse "this file was left unchanged" — the file may not even exist.
    if (target === undefined) {
      entry.unknown = true
      return entry
    }

    let before = ''
    if (existed) {
      try {
        before = await ctx.fs.readText(target, exec.signal)
      } catch {
        return entry
      }
      if (before.length > MAX_STORED_CHARS) {
        before = before.slice(0, MAX_STORED_CHARS)
        entry.truncated = true
      }
    }
    let next = before
    for (const item of ops) {
      if (item.op === 'delete') {
        next = ''
        continue
      }
      if (typeof item.value !== 'string') return entry
      next = item.append ? next + item.value : item.value
    }
    if (next.length > MAX_STORED_CHARS) {
      next = next.slice(0, MAX_STORED_CHARS)
      entry.truncated = true
    }

    const built = buildRows(before, next)
    entry.before = before
    entry.after = next
    entry.rows = toHunks(built.rows)
    entry.added = built.added
    entry.removed = built.removed
    entry.oldLineCount = built.oldLineCount
    entry.newLineCount = built.newLineCount
    entry.bytesBefore = utf8Bytes(before)
    entry.bytesAfter = utf8Bytes(next)
    entry.computed = true
    // The bytes changed, but only in ways no reviewer needs to hunt through:
    // say which way, then let the reader open the panes if they care.
    if (lineEndingsOnly(before, next)) entry.note = 'line-endings'
    else if (formattingOnly(before, next)) entry.note = 'formatting'
    return entry
  }

  /**
   * Reviewable record for a tool this plugin does not know by name.
   *
   * Only the shape is known: a mutating verb and one or more paths. The paths are
   * resolved and read the same way a file tool's would be, so a third-party
   * filesystem server gets a real before/after whenever its arguments carry the
   * new text. When they do not, the file is still named and the panel says the
   * content is not knowable — which is the truth, and better than a guess.
   */
  const buildIntentRecord = async (exec, session, intent) => {
    const groups = []
    const seen = new Map()
    for (const raw of intent.paths) {
      let resolved
      try {
        resolved = await ctx.fs.resolve(raw, { cwd: session.cwd, signal: exec.signal })
      } catch {
        continue
      }
      const displayPath = resolved.displayPath
      if (settings.skipTemp && isTempPath(displayPath)) continue
      if (settings.skipScratch && isScratchPath(displayPath)) continue
      if (settings.skipSelf && isSelfPath(displayPath)) continue
      if (settings.skipNoise && isNoisePath(displayPath)) continue
      let info
      try {
        info = await ctx.fs.stat(resolved, exec.signal)
      } catch {
        continue
      }
      const existed = info !== undefined
      // Removing what is not there changes nothing, and asking about it would be
      // a prompt with no file behind it.
      if (intent.op === 'delete' && !existed) continue
      if (existed && info.type !== 'file') continue
      if (seen.has(displayPath)) continue
      seen.set(displayPath, true)
      // The content argument, when the call carries exactly one path. Reusing it
      // for several paths would claim the same bytes were written to every one of
      // them, which is a different change from the one being made.
      const value = intent.paths.length === 1 && typeof intent.content === 'string' ? intent.content : null
      groups.push({
        path: displayPath,
        existed,
        target: resolved,
        size: info === undefined ? 0 : info.size,
        ops: [{ op: intent.op, value, append: false }],
      })
    }
    if (groups.length === 0) return undefined

    const files = []
    for (const group of groups) files.push(await describeFile(group, exec))
    const first = files[0]
    const pathList = files.map((item) => item.path).join(', ')
    // Only a call that named one path and carried its new text can be diffed. A
    // call that named a path and nothing else is still worth a prompt — the file
    // is about to change — but the bytes are genuinely unknown, so the panel says
    // exactly that rather than inventing an empty new file.
    const shown = files.length === 1 && first.computed === true

    return {
      id: nextId(),
      sessionId: session.id,
      tool: exec.name,
      path: pathList,
      displayPath: pathList,
      fileless: false,
      op: files.some((item) => item.op === 'delete') ? 'delete' : first.op,
      intent: intent.verb,
      before: shown ? first.before : '',
      after: shown ? first.after : '',
      rows: shown ? first.rows : [],
      added: shown ? first.added : 0,
      removed: shown ? first.removed : 0,
      oldLineCount: shown ? first.oldLineCount : 0,
      newLineCount: shown ? first.newLineCount : 0,
      files: files.length === 1 ? undefined : files,
      createdAt: Date.now(),
      truncated: files.some((item) => item.truncated),
      reviewable: shown || files.some((item) => item.understood === true),
      reason: shown ? undefined : 'shell-command',
      // Nothing was derived here: the arguments never said what the new text
      // would be, so neither an undo nor a diff could be trusted.
      known: false,
      // Same reason as the file path below: without the turn the panel files
      // this change under "unannotated" even though the host did tell us.
      turn: typeof turns.get(session.id) === 'number' ? turns.get(session.id) : undefined,
      cwd: session.cwd,
      timeoutMs: settings.timeoutMs,
      resolve: undefined,
    }
  }

  /**
   * Reviewable record for a `pwsh` command that deletes or overwrites files.
   *
   * Shell work is confirmed at command level because the resulting bytes are not
   * knowable up front. Two cases are knowable and get a real diff instead:
   * deleting one text file (we can read what is about to be lost) and writing one
   * file from a quoted literal (the text is right there in the command). Anything
   * else reports `reason: 'shell-command'`, which the panel words as "the result
   * is not knowable up front" — a different statement from "too large to show".
   */
  const buildShellRecord = async (exec, session, args) => {
    const command = args.command
    if (typeof command !== 'string' || command.trim() === '') return undefined
    const ops = parseShellCommand(command)
    if (ops.length === 0) return undefined

    const targets = []
    // A write whose destination is a directory (`Copy-Item a.txt -Destination dir`,
    // `Move-Item … dir`) lands in a file we cannot name, so the whole call stays
    // command-level even though the directory itself is dropped from the file list.
    // The directories are kept aside rather than thrown away: when the directory
    // is the *only* thing the command touches, it is the review — dropping it
    // silently let `Copy-Item a.txt -Destination dir` through without a word.
    const directoryTargets = []
    let intoDirectory = false
    for (const item of ops) {
      if (item.wildcard) {
        // The shell expands it and we cannot: review the command, not the files.
        targets.push({
          op: item.op,
          path: item.path,
          existed: false,
          size: 0,
          target: undefined,
          // A target the shell computes at run time names no file at all, so it is
          // a shape like `iex $code`: the command is the review. A wildcard inside
          // a real path keeps its path, because the place is real even though the
          // file list is not.
          shape: item.shape === true || item.computed === true,
          // Whether the target had to be computed. The panel words that apart
          // from a wildcard: "we know the place, not the files" is not the same
          // as "we do not even know the place".
          computed: item.computed === true,
          value: item.value === undefined ? null : item.value,
          append: item.append === true,
        })
        continue
      }
      let resolved
      try {
        resolved = await ctx.fs.resolve(item.path, { cwd: session.cwd, signal: exec.signal })
      } catch {
        continue
      }
      if (settings.skipTemp && isTempPath(resolved.displayPath)) continue
      if (settings.skipScratch && isScratchPath(resolved.displayPath)) continue
      if (settings.skipSelf && isSelfPath(resolved.displayPath)) continue
      if (settings.skipNoise && isNoisePath(resolved.displayPath)) continue
      let info
      try {
        info = await ctx.fs.stat(resolved, exec.signal)
      } catch {
        continue
      }
      if (item.op === 'delete' && info === undefined) continue
      // A directory is not a file to diff: it has no text to read and no bytes to
      // count, so it used to be pushed as a target, fail to read, and then sit in
      // the file strip saying "this file was left unchanged" — the opposite of why
      // it was listed. Removing a directory is still worth a prompt, so it is not
      // dropped here; `buildShellRecord` names it as a whole-directory removal
      // instead of pretending to diff it.
      if (info !== undefined && info.type !== 'file' && item.op !== 'delete') {
        if (item.op !== 'create') intoDirectory = true
        directoryTargets.push(item)
        continue
      }
      targets.push({
        op: item.op,
        path: resolved.displayPath,
        existed: info !== undefined,
        size: info === undefined ? 0 : info.size,
        // A directory is named as a whole, not diffed line by line. The flag is
        // what lets `describeFile` skip the read that would fail anyway.
        directory: info !== undefined && info.type !== 'file',
        target: resolved,
        shape: false,
        value: item.value === undefined ? null : item.value,
        append: item.append === true,
        // A formatter's new text is its own decision: the file is named, the
        // result is not read off the command. `describeFile` refuses to invent a
        // diff for it and the panel says so in words.
        opaque: item.opaque === true,
      })
    }
    if (targets.length === 0) {
      if (directoryTargets.length === 0) return undefined
      // The command writes into a directory and names no file: which file it
      // creates is the shell's business, so the command itself is the review.
      // The target is a shape: the panel shows the command, not a file name.
      targets.push({
        op: directoryTargets[0].op,
        path: directoryTargets[0].path,
        existed: false,
        size: 0,
        target: undefined,
        shape: true,
        value: null,
        append: directoryTargets[0].append === true,
        // The content is not the tool's own decision here — it is the copy's
        // source, in a file whose name nobody knows. The panel words it as a
        // command whose result is not knowable, not as an in-place rewrite.
        opaque: false,
      })
    }

    // A shape-level match has no file of its own: `iex $code` and `git clean -fdx`
    // touch whatever they touch at run time. Their `path` is the verb, a synthetic
    // marker that keeps the op in the queue — it must never be shown as a file name.
    // A wildcard target (`D:\x\*`) is different: the location is real even though
    // the file list is not, so it keeps its path.
    const fileless = targets.every((item) => item.shape === true)

    // Group the operations by file, keeping first-seen order. One file touched
    // twice is ordinary (`WriteAllText` to seed it, then `Set-Content`), and the
    // outcome has to be replayed in command order — not read off one op.
    const groups = []
    const byPath = new Map()
    for (const item of targets) {
      let group = byPath.get(item.path)
      if (group === undefined) {
        group = {
          path: item.path,
          existed: item.existed,
          target: item.target,
          size: item.size ?? 0,
          directory: item.directory === true,
          ops: [],
        }
        byPath.set(item.path, group)
        groups.push(group)
      }
      // A file created earlier in the same command starts out empty, and a file
      // that already existed keeps its size until it is read.
      group.existed = group.existed || item.existed
      if (item.target !== undefined) group.target = item.target
      if (typeof item.size === 'number' && item.size > 0) group.size = item.size
      group.ops.push({ op: item.op, value: item.value, append: item.append, opaque: item.opaque === true })
    }

    const files = []
    for (const group of groups) files.push(await describeFile(group, exec))

    const first = files[0]
    const multi = files.length > 1
    // A folder among the targets is named as a whole: it has no lines to diff and
    // no bytes worth counting, and a strip cell reading "this file was left
    // unchanged" was the opposite of what happened to it.
    const directory = files.some((item) => item.directory === true)
    // Two different questions, deliberately kept apart:
    //  - `computed`: is there a text diff? Only this may drive `known`, because a
    //    snapshot is a copy of the text and a binary file has none to copy.
    //  - `visible`: is there anything at all to show? A binary file qualifies on
    //    its byte counts, which is the whole review for a file with no lines.
    const textDiff = multi
      ? files.every((item) => item.computed === true)
      : first.computed === true
    const visible = multi
      ? files.every((item) => item.computed === true || item.understood === true)
      : first.computed === true || first.understood === true
    const truncated = files.some((item) => item.truncated)
    // A formatter names the files it was given but decides their new text itself.
    // That is a third state: the *files* are known and worth listing, the content
    // is not. It has to survive the "invisible change" rule below, and it needs
    // its own wording so the panel does not claim the bytes were unknown. A tool
    // left to sweep the whole tree names nothing, so it stays command-level.
    const opaque = !fileless && files.some((item) => item.opaque === true)
    // A target the shell computes at run time is a case of its own: the command
    // writes something real, but not even the place is known while it runs.
    const computedTarget = targets.some((item) => item.computed === true)
    const reviewable = multi || (visible && first.added + first.removed <= 4000)
    let reason
    // Only the case "we never saw the content" earns the shell-command wording;
    // a literal write that is simply too large keeps the oversized wording.
    //
    // A computed target earns its own wording: the panel does not show a file,
    // and the reason is not that the content is unreadable but that the place
    // the command writes to only exists while the command runs.
    if (!visible) {
      reason = computedTarget ? 'computed-target' : opaque ? 'inplace' : 'shell-command'
    }

    // With no diff to show, the command text is the whole review — so it is worth
    // breaking into the steps it performs: switch directory, set a variable, write
    // this file, launch that script. Nothing here is new information: the
    // statement boundaries and their intent were already computed above.
    let steps
    if (!visible) {
      try {
        steps = describeSteps(command)
      } catch {
        steps = undefined
      }
    }

    // A change nobody can see is not worth interrupting for: asking the reviewer
    // to approve bytes that only exist once the shell runs is a prompt they
    // cannot answer. What is left of that case is a file we could not read — a
    // binary file, a file the host refused to open — whose text the command does
    // carry; there the command itself is the review.
    //
    // Everything that names no file at all stays gated, because "this command
    // writes somewhere" is exactly what a reviewer has to be told about:
    //  - a delete (it cannot be undone, and the *file* is worth naming even when
    //    the content is not),
    //  - a command touching several files (naming them is the whole review),
    //  - a write whose destination is a directory (`Copy-Item a.txt -Destination
    //    lib`) — the new file has no name to show, so the command is all there is,
    //  - a fileless match — `iex $code`, `node -e "…"`, `powershell -EncodedCommand`
    //    — where not even the target is knowable, so the effect could be anything,
    //  - a target the shell computes at run time — `(Join-Path $dir 'a.txt')` —
    //    which used to be dropped right here and ran unreviewed: the command
    //    wrote a file and the reviewer was never told about it.
    if (
      !visible &&
      !fileless &&
      !opaque &&
      !intoDirectory &&
      !targets.some((item) => item.op === 'delete') &&
      files.length === 1
    ) {
      return undefined
    }

    // A command that only touches files which do not exist yet creates them; the
    // badge has to say so, or a brand-new file reads as an edit of nothing.
    const anyDelete = files.some((item) => item.op === 'delete')
    const anyCreate = files.every((item) => item.op === 'create')

    const pathList = files.map((item) => item.path).join(', ')

    return {
      id: nextId(),
      sessionId: session.id,
      tool: 'pwsh',
      // A fileless match has no file to name, and printing the verb there would read
      // as a path the user is about to create. The panel shows the command instead.
      path: fileless ? '' : pathList,
      displayPath: fileless ? '' : pathList,
      fileless,
      // A shape match is neither a create nor an edit of anything nameable, so it
      // gets its own badge rather than claiming the file is new.
      op: fileless ? 'shell' : anyDelete ? 'delete' : anyCreate ? 'create' : 'update',
      command,
      // One entry per file, each carrying its own before/after. The flat fields
      // below stay for the single-file case, which is what most commands are and
      // what every existing panel path reads.
      //
      // A fileless record has no files to list: its "files" are the pieces of a
      // path the shell builds at run time (`(Join-Path`, `$pwd`), and a strip that
      // called them files would name things that do not exist. The command is the
      // review, and the panel shows it as such.
      files: multi && !fileless ? files : undefined,
      targets: files.map((item) => ({ op: item.op, path: item.path, existed: item.existed })),
      before: multi ? '' : first.before,
      after: multi ? '' : first.after,
      rows: multi ? [] : first.rows,
      added: multi ? 0 : first.added,
      removed: multi ? 0 : first.removed,
      oldLineCount: multi ? 0 : first.oldLineCount,
      newLineCount: multi ? 0 : first.newLineCount,
      kind: multi ? undefined : first.kind,
      note: multi ? undefined : first.note,
      // A folder among the targets is not a file with zero lines: the panel says
      // "the whole folder goes away" instead of drawing an empty diff.
      directory: directory || undefined,
      bytesBefore: multi ? undefined : first.bytesBefore,
      bytesAfter: multi ? undefined : first.bytesAfter,
      createdAt: Date.now(),
      truncated,
      reviewable,
      reason,
      // The files are named but their new text is the formatter's decision, not
      // something the gate could read. Carried to the panel so it can say "these
      // files, rewritten in place" instead of "unknown command".
      opaque: opaque || undefined,
      steps: steps !== undefined && steps.length > 0 ? steps : undefined,
      // Whether the bytes after this command were derived, not guessed. The
      // snapshot store needs the distinction: only a known outcome can be
      // verified before an undo, and an unverified undo could revert work done
      // after the change being taken back. A multi-file command is only known
      // when every file in it was, and a binary file never is — nothing was read.
      known: textDiff && truncated === false && files.length === 1,
      // Which turn asked for this. Both other record builders carry it; a shell
      // command without one lands under "unannotated" and cannot be cleared a
      // turn at a time, which is the one thing this field exists for.
      turn: typeof turns.get(session.id) === 'number' ? turns.get(session.id) : undefined,
      cwd: session.cwd,
      timeoutMs: settings.shellTimeoutMs,
      resolve: undefined,
    }
  }

  /**
   * Why the last gated call went through untouched.
   *
   * A gate that silently allows everything looks exactly like a gate that is
   * not installed, so every early return records itself here and `list` hands
   * the record to the panel. Without that the only symptom is "nothing
   * happens", which is unreadable on a live UI.
   */
  const diag = {
    gateCalls: 0,
    postCalls: 0,
    tools: [],
    lastTool: '',
    lastReason: '',
    lastAt: 0,
    lastKeys: [],
    lastSession: '',
    lastError: '',
    lastArmed: false,
    lastHeartbeatAge: -1,
    lastShape: null,
    recent: [],
  }

  /**
   * What the plugin needs from the host, checked once when it loads.
   *
   * The plugin's job is to stop a write until a person has looked at it. If the
   * host moves and one of the pieces it needs is gone, the plugin cannot do
   * that job, and the worst way to find that out is to notice one day that
   * nothing was ever asked. So the pieces are checked at load and the answer
   * travels with the diagnostics, where the panel shows it.
   */
  /**
   * Request admission across host generations.
   *
   * Up to 0.2.2 the only call was `connection.requestRejection(req)`, which
   * answered anything but `undefined` for a refused request. DSH 0.2.3 deleted
   * it; `connection.admit(req)` now answers `{ peer }` or `{ rejection: status }`
   * and verifies the browser login through `connection.authentication`, a
   * nested service Cordis only lets a context that declares it read. A child
   * scope with that declaration is where the call belongs. On a host that has
   * no such service the scope never warms up and `requestRejection` below is
   * used exactly as before.
   */
  let admissionScope
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection', 'connection.authentication'], (loginCtx) => {
        admissionScope = loginCtx
        return () => { if (admissionScope === loginCtx) admissionScope = undefined }
      })
    } catch {
      /* a host too old to know the nested service: requestRejection below */
    }
  }

  /**
   * The request facts `connection.admit` expects. The host builds them from
   * its normalized Web request when it runs the same check itself; a raw
   * `node:http` request only carries a path in `url`, and a credential
   * provider that parses it as a URL would fail on that. Rebuild the absolute
   * href from the Host header, keep the Node carrier facts alongside it.
   */
  const admissionFacts = (req) => {
    const source = req !== null && typeof req === 'object' ? req : {}
    const headers = source.headers !== null && typeof source.headers === 'object' ? source.headers : {}
    const hostHeader = headers.host
    const host = typeof hostHeader === 'string' && hostHeader !== '' ? hostHeader : 'localhost'
    const secure = source.socket !== null && typeof source.socket === 'object' && source.socket.encrypted === true
    const scheme = secure ? 'https' : 'http'
    let url
    try {
      url = new URL(typeof source.url === 'string' && source.url !== '' ? source.url : '/', `${scheme}://${host}`).href
    } catch {
      url = `${scheme}://localhost/`
    }
    const facts = {
      method: typeof source.method === 'string' && source.method !== '' ? source.method : 'GET',
      headers,
      url,
    }
    if (source.socket !== null && typeof source.socket === 'object') facts.socket = source.socket
    if (source.signal !== undefined) facts.signal = source.signal
    return facts
  }

  /**
   * The status a refused request must be answered with, or `undefined` when
   * the host admits it. Fails closed (403) whenever the connection cannot be
   * read or its check throws: an unreviewed write is worse than a dead panel.
   */
  const refusalOf = (req) => {
    for (const scope of [admissionScope, ctx]) {
      if (scope === null || scope === undefined) continue
      let connection
      if (typeof scope.get === 'function') {
        try {
          connection = scope.get('connection')
        } catch {
          connection = undefined
        }
      }
      // Some hosts (and test doubles) throw from `get` for every name they do
      // not expect; the root context still carries the connection directly.
      if (connection === undefined && scope === ctx) {
        try {
          connection = ctx.connection
        } catch {
          connection = undefined
        }
      }
      if (connection === null || connection === undefined) continue
      if (typeof connection.requestRejection === 'function') {
        try {
          return connection.requestRejection(req) === undefined ? undefined : 403
        } catch {
          return 403
        }
      }
      if (typeof connection.admit === 'function') {
        try {
          const verdict = connection.admit(admissionFacts(req))
          if (verdict !== null && typeof verdict === 'object' && 'rejection' in verdict) {
            return typeof verdict.rejection === 'number' ? verdict.rejection : 403
          }
          return undefined
        } catch {
          return 403
        }
      }
    }
    return 403
  }

  const hostCheck = (() => {
    const missing = []
    const fs = ctx.fs
    if (fs === undefined || fs === null) {
      missing.push('ctx.fs')
    } else {
      for (const name of ['resolve', 'stat', 'readText', 'writeText', 'deleteFile']) {
        if (typeof fs[name] !== 'function') missing.push(`ctx.fs.${name}`)
      }
    }
    if (typeof ctx.get !== 'function') missing.push('ctx.get')
    if (typeof ctx.effect !== 'function') missing.push('ctx.effect')
    if (typeof ctx.on !== 'function') missing.push('ctx.on')
    if (typeof ctx.webServer?.register !== 'function') missing.push('ctx.webServer.register')
    let hasAdmission = false
    try {
      hasAdmission = typeof ctx.connection?.requestRejection === 'function' || typeof ctx.connection?.admit === 'function'
    } catch {
      hasAdmission = false
    }
    if (!hasAdmission) missing.push('ctx.connection.admit')
    return { ok: missing.length === 0, missing }
  })()

  /**
   * Whether the host is still delivering the event the gate depends on.
   *
   * The gate listens on `tools/pre-execute`. The plugin also listens on
   * `tools/post-execute`, which every finished tool call reaches. If calls
   * arrive at the second and none at the first, the host has moved the event
   * the gate stands on, and the gate is watching nothing while looking armed.
   */
  const gateBlind = () => diag.gateCalls === 0 && diag.postCalls > 0
  const pass = (reason, next) => {
    diag.lastReason = reason
    diag.lastAt = Date.now()
    // A single "last reason" cannot show a sequence: an unanswered test needs
    // to see that the gate ran, which early return it took, and whether the
    // heartbeat moved between two calls. Keep a short ring buffer instead.
    diag.recent.push({ tool: diag.lastTool, reason, at: diag.lastAt, armed: Date.now() - lastHeartbeat <= HEARTBEAT_TTL_MS })
    if (diag.recent.length > 12) diag.recent.shift()
    trace(settings, 'pass', {
      tool: diag.lastTool,
      reason,
      armed: Date.now() - lastHeartbeat <= HEARTBEAT_TTL_MS,
      heartbeatAgeMs: lastHeartbeat === 0 ? -1 : Date.now() - lastHeartbeat,
      keys: diag.lastKeys,
      session: diag.lastSession,
    })
    return next()
  }
  const diagSnapshot = () => ({
    calls: diag.gateCalls,
    tools: diag.tools.slice(0, 24),
    tool: diag.lastTool,
    reason: diag.lastReason,
    at: diag.lastAt,
    heartbeatAgeMs: diag.lastHeartbeatAge,
    armed: diag.lastArmed,
    pending: pending.size,
    keys: diag.lastKeys,
    session: diag.lastSession,
    shape: diag.lastShape,
    error: diag.lastError,
    recent: diag.recent.slice(),
    // Without this the empty panel cannot tell "the host never reported a turn"
    // apart from "the panel looked in the wrong place", and those two have
    // completely different fixes. Turns drive no behaviour now, so it is purely
    // a diagnostic.
    turns: Object.fromEntries(turns),
    allowAll: Object.fromEntries(Array.from(allowed).map((id) => [id, true])),
    settings,
    selfRoot: SELF_ROOT ?? '',
    tempRoots: TEMP_ROOTS,
    // What the plugin needs from the host, and whether the gate is standing on
    // an event the host still delivers. Both are things a reader cannot see
    // from the outside, and both mean the same thing: nothing is being asked.
    host: { ok: hostCheck.ok, missing: hostCheck.missing, blind: gateBlind() },
  })

  ctx.effect(
    () =>
      ctx.on('tools/pre-execute', async (exec, next) => {
        diag.gateCalls += 1
        diag.lastTool = exec.name
        diag.lastAt = Date.now()
        if (diag.tools.length < 24) diag.tools.push(exec.name)
        const rawArgs = exec.arguments
        diag.lastKeys = rawArgs !== null && typeof rawArgs === 'object' ? Object.keys(rawArgs).slice(0, 12) : []
        // The shape of the execution is the one thing the panel cannot infer:
        // if the gate reads "not-gated" for a name we expected, or "no-session"
        // for a live turn, these fields say why without another restart.
        diag.lastShape = {
          exec: exec !== null && typeof exec === 'object' ? Object.keys(exec).slice(0, 16) : null,
          hasAgent: exec.agent !== undefined && exec.agent !== null,
          agentKeys: exec.agent !== null && typeof exec.agent === 'object' ? Object.keys(exec.agent).slice(0, 10) : null,
          sessionKeys:
            exec.agent?.session !== null && typeof exec.agent?.session === 'object'
              ? Object.keys(exec.agent.session).slice(0, 12)
              : null,
        }
        // Decide what kind of call this is before anything else, because the
        // three diffable tools and everything else are answered differently:
        // the known ones are read exactly, an unknown one is judged by shape.
        const args = exec.arguments
        const hasArgs = args !== null && typeof args === 'object'
        const shellTool = exec.name === 'pwsh'
        const fileTool = DIFFABLE_TOOLS.has(exec.name) && !shellTool
        const intent = hasArgs && !shellTool && !fileTool ? mutatingIntent(exec.name, args) : undefined
        // A tool whose name and arguments carry neither a mutating verb nor a
        // path is not changing a file: `read`, `grep`, `web_fetch`, a viewer, a
        // database query. Those must not be interrupted — asking about a call
        // that cannot touch the disk is exactly the noise this gate exists to
        // avoid.
        if (!shellTool && !fileTool && intent === undefined) return pass('not-mutating', next)
        if (!armed()) {
          diag.lastHeartbeatAge = lastHeartbeat === 0 ? -1 : Date.now() - lastHeartbeat
          return pass('not-armed', next)
        }
        const session = sessionOf(exec)
        diag.lastSession = session === undefined ? 'none' : `${session.id ?? '?'}@${session.cwd ?? '?'}`
        if (session === undefined || session.cwd === undefined) return pass('no-session', next)

        // This conversation was silenced from the panel: no panel, no record, no
        // snapshot — the promise is "do not interrupt me here", and a record the
        // reader never asked for would be a quieter kind of interruption.
        if (session.id !== undefined && switches.isOff(session.id)) return pass('session-off', next)

        // Reviewer flipped the manual switch in this conversation: every later
        // write here goes straight through until it is flipped back or the
        // process restarts. A delete is still asked about — the switch promises
        // to stop interrupting for writes, and a removal cannot be undone, so
        // silence there would overrun the promise.
        //
        // Read from the session, not from one shared flag: a switch flipped in
        // the conversation on screen must not silently cover the others.
        const turnAllowed = session.id !== undefined && allowed.has(session.id)

        if (args === null || typeof args !== 'object') return pass('no-args', next)

        if (exec.name === 'pwsh') {
          if (!settings.shell) return pass('shell-disabled', next)
          const command = typeof args.command === 'string' ? args.command : ''
          // With the switch on, a command whose text contains neither a removal nor
          // a shape-level match needs no disk work at all: it can only write.
          const ops = parseShellCommand(command)
          // A `cmd /c` wrapper around disposable work is the shape of every probe
          // this harness runs; it is cleared above, and the log says so instead of
          // reusing the wording for "nothing destructive was recognised".
          if (ops.length === 0 && inertShellCommand(command)) {
            return pass('shell-scratch', next)
          }
          // Nothing was recognised as destructive. When the reason is an inline
          // script that only reads, say so: the log distinguishes "this command
          // never touched a file" from "this command could not be read".
          if (ops.length === 0 && inlineScriptVerdict(command) === 'read-only') {
            return pass('script-read-only', next)
          }
          const inspect = ops.some((item) => item.op === 'delete' || item.shape === true)
          // Even when the switch lets a write through, the record is built first:
          // the panel shows nothing, but the history keeps what was replaced and
          // the change can still be taken back after the fact. Building it is the
          // only chance — once the tool runs, those bytes are gone.
          let rec
          try {
            rec = await buildShellRecord(exec, session, args)
          } catch {
            rec = undefined
            if (turnAllowed === true && !inspect) return pass('allow-all', next)
            return pass('shell-error', next)
          }
          if (rec === undefined) {
            if (turnAllowed === true && !inspect) return pass('allow-all', next)
            return pass('shell-not-destructive', next)
          }
          // The switch is judged on the record, not on the raw text. A command that
          // writes a file and removes it again leaves the workspace exactly as it
          // was: `buildShellRecord` drops a removal whose path did not exist when
          // the command started, so the record still reads `create` or `update`.
          // Keying off the text alone made every "write a scratch file, run it,
          // delete it" command stop for approval although nothing could be lost —
          // and the prompt still carried a diff, so it read as a write being
          // reviewed a second time right after "allow all writes".
          //
          // Only `create` and `update` are waved through here. A removal is gated
          // by definition, and a fileless record (`op: 'shell'` — `iex $code`,
          // `node -e "…"`) has no knowable effect at all, so silence there would
          // overrun what the switch promises.
          if (turnAllowed === true && (rec.op === 'create' || rec.op === 'update')) {
            rememberAllowed(rec)
            return pass('allow-all', next)
          }
          return settle(rec, exec, next)
        }

        // The switch no longer short-circuits here. Each branch below builds its
        // record first and only then decides whether to ask: a change that is
        // waved through still has its previous bytes copied into the history, so
        // "allow all writes" means "stop asking", never "stop remembering".
        //
        // A tool this plugin was not written for, judged only by its shape. The
        // path was named, so the review can at least name the file; the new text
        // is only shown when the call carries it as a string argument, because
        // inventing a diff out of a parameter this plugin does not understand
        // would be worse than saying it is unknown.
        if (intent !== undefined) {
          if (!settings.files) return pass('files-disabled', next)
          let rec
          try {
            rec = await buildIntentRecord(exec, session, intent)
          } catch {
            if (turnAllowed === true) return pass('allow-all', next)
            return pass('intent-error', next)
          }
          if (rec === undefined) {
            if (turnAllowed === true) return pass('allow-all', next)
            return pass('intent-skipped', next)
          }
          if (turnAllowed === true) {
            rememberAllowed(rec)
            return pass('allow-all', next)
          }
          return settle(rec, exec, next)
        }

        if (!settings.files) return pass('files-disabled', next)
        const filePath = args.file_path
        if (typeof filePath !== 'string' || filePath.trim() === '') return pass('no-file-path', next)

        let target
        try {
          target = await ctx.fs.resolve(filePath, { cwd: session.cwd, signal: exec.signal })
        } catch {
          return pass('resolve-failed', next)
        }
        if (settings.skipTemp && isTempPath(target.displayPath)) return pass('temp-skipped', next)
        if (settings.skipScratch && isScratchPath(target.displayPath)) return pass('scratch-skipped', next)
        if (settings.skipSelf && isSelfPath(target.displayPath)) return pass('self-skipped', next)
        if (settings.skipNoise && isNoisePath(target.displayPath)) return pass('noise-skipped', next)

        let existed = false
        let beforeText = ''
        // The version is what makes an edit safe to write back: the host refuses
        // a `replaceIfVersion` write whose version moved, so an edit made while
        // something else changed the file cannot silently win. It has to outlive
        // the `try` below, because the write happens after the review.
        let version
        try {
          const info = await ctx.fs.stat(target, exec.signal)
          if (info !== undefined) {
            if (info.type !== 'file') return pass('not-a-file', next)
            existed = true
            version = info.version
            beforeText = await ctx.fs.readText(target, exec.signal)
          }
        } catch {
          return pass('stat-failed', next)
        }

        let afterText
        if (exec.name === 'write') {
          if (typeof args.content !== 'string') return pass('no-content', next)
          afterText = args.content
          if (existed && beforeText === afterText) return pass('identical', next)
        } else {
          const oldString = args.old_string
          const newString = args.new_string
          if (typeof oldString !== 'string' || typeof newString !== 'string') return pass('no-edit-strings', next)
          if (oldString === newString) return pass('edit-identical', next)
          if (!existed) return pass('edit-missing-file', next)
          const replaceAll = args.replace_all === true
          const occurrences = oldString === '' ? 0 : beforeText.split(oldString).length - 1
          if (occurrences === 0) return pass('edit-no-match', next)
          if (!replaceAll && occurrences > 1) return pass('edit-ambiguous', next)
          afterText = replaceAll
            ? beforeText.split(oldString).join(newString)
            : beforeText.replace(oldString, () => newString)
          if (afterText === beforeText) return pass('edit-no-change', next)
        }

        let truncated = false
        let storedBefore = beforeText
        let storedAfter = afterText
        if (storedBefore.length > MAX_STORED_CHARS) {
          storedBefore = storedBefore.slice(0, MAX_STORED_CHARS)
          truncated = true
        }
        if (storedAfter.length > MAX_STORED_CHARS) {
          storedAfter = storedAfter.slice(0, MAX_STORED_CHARS)
          truncated = true
        }

        const built = buildRows(storedBefore, storedAfter)
        // A file tool names its path exactly, so the panel can say what kind of
        // file this is and whether the change is only formatting. Without it a
        // re-indented file reads as four hundred real edits, which is the
        // loudest possible way to report nothing.
        const kind = contentKind(target.displayPath)
        let note = ''
        if (kind === 'text' && truncated === false) {
          if (lineEndingsOnly(storedBefore, storedAfter)) note = 'line-endings'
          else if (formattingOnly(storedBefore, storedAfter)) note = 'formatting'
        }
        const rec = {
          id: nextId(),
          sessionId: session.id,
          tool: exec.name,
          path: target.displayPath,
          displayPath: target.displayPath,
          op: existed ? 'update' : 'create',
          before: storedBefore,
          after: storedAfter,
          rows: toHunks(built.rows),
          added: built.added,
          removed: built.removed,
          oldLineCount: built.oldLineCount,
          newLineCount: built.newLineCount,
          kind,
          note,
          bytesBefore: utf8Bytes(storedBefore),
          bytesAfter: utf8Bytes(storedAfter),
          createdAt: Date.now(),
          truncated,
          reviewable: built.added + built.removed <= 4000,
          // A file tool names its bytes exactly, and both sides were read or
          // computed here, so an undo of this change can be verified before it
          // overwrites anything. Truncation is the one exception: the stored
          // text is then not the file, and the snapshot store refuses the undo.
          known: truncated === false,
          cwd: session.cwd,
          timeoutMs: settings.timeoutMs,
          resolve: undefined,
          // Everything below is what an in-panel edit needs to write the
          // reviewer's version back safely, and what "changes this turn" needs to
          // group entries. `target` is the resolved handle (not the string the
          // tool passed), `version` is the one `stat` returned before the review,
          // `callId` is the host's id for this call — the plugin's own `id` is
          // minted here and would not match a later `post-execute`.
          target,
          version,
          existed,
          turn: typeof turns.get(session.id) === 'number' ? turns.get(session.id) : undefined,
          callId: typeof exec.callId === 'string' ? exec.callId : undefined,
          // Restoring the reviewer's line endings matters more than it sounds: a
          // file written back with the other convention is a whole-file diff for
          // everyone who looks at it next.
          eol: storedBefore.includes('\r\n'),
        }

        // Same rule as the shell path: the record is already built, so a waved
        // through write is still recorded and stays restorable.
        if (turnAllowed === true) {
          rememberAllowed(rec)
          return pass('allow-all', next)
        }

        return settle(rec, exec, next)
      }),
    'dsh-diff-review: file change gate',
  )

  /**
   * Tell the model its write was superseded, instead of letting it retry.
   *
   * The parked call still completes after the reviewer applies their own version:
   * the tool runs, writes the model's text over the reviewer's, or reports a
   * result the model did not cause. This listener only has an opinion about calls
   * it recognises in `takenOver`; everything else is passed straight through with
   * `next()`, which is the contract for a waterfall event a plugin does not own.
   *
   * `block` is the only lever here that reaches the model's view of the result,
   * and it always arrives as an error. That is acceptable: the model should treat
   * "someone else wrote this" as a failure to act, not as success.
   */
  ctx.effect(
    () =>
      ctx.on('tools/post-execute', async (exec, _result, next) => {
        diag.postCalls += 1
        const callId = typeof exec.callId === 'string' ? exec.callId : ''
        const takeover = callId === '' ? undefined : takenOver.get(callId)
        if (takeover === undefined) return next()
        takenOver.delete(callId)
        trace(settings, 'takeover', { callId, path: takeover.path })
        return {
          kind: 'block',
          feedback: [
            {
              type: 'text',
              text: [
                'Your write was superseded: the user edited this change in the review panel,',
                `and their version was already written to disk at ${takeover.path}.`,
                'Do not write this file again — repeating the call would overwrite their edit.',
                'Current content (truncated):',
                preview(takeover.content),
              ].join('\n'),
            },
          ],
        }
      }),
    'dsh-diff-review: takeover notice',
  )

  /* ------------------------------------------------------------- routes -- */

  const api = {
    async list(payload) {
      // Capture the heartbeat state BEFORE this call refreshes it: the panel
      // must be able to show whether the poller was actually alive a moment
      // ago, and reporting the just-refreshed value would always read healthy.
      diag.lastArmed = armed()
      diag.lastHeartbeatAge = lastHeartbeat === 0 ? -1 : Date.now() - lastHeartbeat
      lastHeartbeat = Date.now()
      tracePoller()
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
      const turn = sessionId === undefined ? undefined : turns.get(sessionId)
      // Which conversations the panel is asking about. The answer is about these
      // and about nothing else: the size of every conversation on the machine is
      // not one panel's business, and asking for all of them is how the bar's
      // figures stopped matching the history screen underneath it.
      const asked = []
      const remember = (value) => {
        if (typeof value !== 'string' || value === '') return
        if (!asked.includes(value)) asked.push(value)
      }
      if (Array.isArray(payload.sessionIds)) {
        for (const item of payload.sessionIds) remember(item)
      }
      remember(payload.sessionId)
      const sizes = {}
      const turnMap = {}
      for (const id of asked) {
        sizes[id] = history?.stats(id) ?? { entries: 0, bytes: 0, corrupt: false }
        const value = turns.get(id)
        if (typeof value === 'number') turnMap[id] = value
      }
      return {
        changes: listForSession(sessionId),
        timeoutMs: settings.timeoutMs,
        armed: diag.lastArmed,
        // The switch is per session, so the answer is a table the panel can look
        // its own conversation up in. A single boolean could not carry this: it
        // made every open conversation render the state of whichever one was
        // toggled last, which is exactly how a button came to vanish in a
        // conversation nobody had touched.
        allowAll: Object.fromEntries(Array.from(allowed).map((id) => [id, true])),
        // What the history screen is holding for this conversation, so the bar
        // can say "12 changes · 240 KB" without opening it. Measured here rather
        // than in the panel: only the host can see the blobs.
        history: sessionId === undefined ? { entries: 0, bytes: 0, corrupt: false } : (history?.stats(sessionId) ?? { entries: 0, bytes: 0, corrupt: false }),
        // The same figures for every conversation the panel named, and the turn
        // each one is on. The panel asks about its own conversation and gets
        // that one's numbers; the flat `history` above stays for the tools that
        // ask about one conversation by name.
        historyBySession: sizes,
        turns: turnMap,
        turn: typeof turn === 'number' ? turn : null,
        // Whether this conversation is silenced, as a table keyed by conversation
        // for the same reason `allowAll` is one: two open panels must not read
        // each other's switch.
        off: Object.fromEntries(switches.list().map((id) => [id, true])),
        diag: diagSnapshot(),
      }
    },
    async detail(payload) {
      const id = typeof payload.id === 'string' ? payload.id : ''
      const rec = pending.get(id)
      if (rec === undefined) return { missing: true }
      // One panel exists per Session, and a change belongs to exactly one of
      // them. The id alone is not a permission: a tab showing Session B must
      // not be able to read Session A's diff just because it learned the id
      // from the shared poll. Requests that name no Session stay permissive so
      // the routes remain usable from tools and tests, but every panel names
      // its own.
      const owner = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
      if (owner !== undefined && rec.sessionId !== owner) return { missing: true }
      // A command touching several files is one decision with several diffs.
      // The flat fields describe the whole call; `files` carries one full diff
      // per file so the panel can show them one at a time instead of pretending
      // a five-file command has one before/after.
      if (Array.isArray(rec.files) && rec.files.length > 1) {
        return {
          change: summaryOf(rec),
          files: rec.files.map((file) => ({
            path: file.path,
            op: file.op,
            kind: file.kind,
            note: file.note,
            before: file.before,
            after: file.after,
            rows: file.rows,
            added: file.added,
            removed: file.removed,
            oldLineCount: file.oldLineCount,
            newLineCount: file.newLineCount,
            bytesBefore: file.bytesBefore,
            bytesAfter: file.bytesAfter,
            computed: file.computed === true,
            // Whether the shell builds this path at run time, and whether the text
            // is the tool's own decision. Without them the strip said "this file
            // was left unchanged" about a file nobody has seen.
            unknown: file.unknown === true,
            opaque: file.opaque === true,
          })),
        }
      }
      return {
        change: summaryOf(rec),
        rows: rec.rows,
        before: rec.before,
        after: rec.after,
      }
    },
    async decide(payload) {
      lastHeartbeat = Date.now()
      const id = typeof payload.id === 'string' ? payload.id : ''
      const rec = pending.get(id)
      // The manual switch: turned on or off for one conversation, reported as a
      // table, and kept ahead of the pending lookup because switching off must
      // work from the empty panel too — that is where a reader lands right
      // after allowing everything.
      if (payload.action === 'setAllowAll') {
        const owner = typeof payload.sessionId === 'string' ? payload.sessionId : ''
        if (owner === '') return { missing: true }
        // A switch is aimed at one conversation. A name this Harness has never
        // seen is not one of ours, and silencing a stranger is not a thing the
        // panel can mean.
        if (!knownSessions.has(owner)) return { error: 'unknown-session' }
        if (payload.value === true) allowed.add(owner)
        else allowed.delete(owner)
        trace(settings, 'allow-all', { value: payload.value === true, session: owner })
        return { ok: true, allowAll: Object.fromEntries(Array.from(allowed).map((id) => [id, true])) }
      }
      // Silence one conversation, or start reviewing it again. Kept ahead of the
      // pending lookup like `setAllowAll`: the switch has to work from an empty
      // panel, which is exactly what a silenced conversation looks like.
      if (payload.action === 'setSessionOff') {
        const owner = typeof payload.sessionId === 'string' ? payload.sessionId : ''
        if (owner === '') return { missing: true }
        if (!knownSessions.has(owner)) return { error: 'unknown-session' }
        const result = switches.setOff(owner, payload.value === true)
        trace(settings, 'session-off', { value: result.off, saved: result.saved, session: owner })
        // A switch that did not reach the disk is not a switch. Saying it did
        // would leave the reader believing the conversation is silenced, and the
        // next poll would bring it back.
        if (!result.saved) return { error: 'not-saved', off: result.off }
        return { ok: true, off: result.off }
      }
      if (rec === undefined) return { missing: true }
      // Same ownership rule as `detail`: a panel decides only what it shows.
      // Without this the UI filter was the only thing preventing Session B from
      // answering Session A's prompt, and a filter is a display rule, not an
      // authorization rule.
      const owner = typeof payload.sessionId === 'string' ? payload.sessionId : undefined
      if (owner !== undefined && rec.sessionId !== owner) return { missing: true }
      // Flipping the switch on also accepts the change on screen: the reviewer saw
      // enough right here and should not have to answer a second dialog for the
      // very change they just approved. One action so the two cannot disagree.
      // The switch belongs to the record's own session — pressing it in a tab
      // must never wave through some other conversation's writes.
      if (payload.action === 'allowTurn') {
        allowed.add(rec.sessionId)
        trace(settings, 'allow-all', { value: true, id: rec.id, session: rec.sessionId })
        rec.resolve('accept')
        return { ok: true, allowAll: Object.fromEntries(Array.from(allowed).map((id) => [id, true])) }
      }
      const action = payload.action === 'accept' ? 'accept' : 'reject'
      rec.resolve(action)
      return { ok: true }
    },
    /**
     * Changes this conversation already reviewed, newest first.
     *
     * Separate from `list`, which reports what is still waiting: the history
     * outlives the prompt it came from, because the thing a reader wants back
     * is usually the change they accepted a moment ago.
     */
    async history(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId === '') return { entries: [], stats: { entries: 0, bytes: 0 } }
      return {
        entries: history?.list(sessionId) ?? [],
        stats: history?.stats(sessionId) ?? { entries: 0, bytes: 0 },
      }
    },
    /**
     * Drop history, all of it or one turn's worth.
     *
     * Named by the panel's own conversation, and never by a path: the store is
     * keyed per session, so a request cannot reach another conversation's
     * snapshots even if it knows the turn number.
     */
    async historyClear(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId === '') return { missing: true }
      const turn = payload.turn === null
        ? null
        : typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : undefined
      const result = history?.clear(sessionId, turn) ?? { entries: 0, bytes: 0 }
      trace(settings, 'history-clear', { turn: turn === undefined ? 'all' : String(turn), removed: result.removed ?? 0 })
      return {
        ok: true,
        removed: typeof result.removed === 'number' ? result.removed : 0,
        entries: history?.list(sessionId) ?? [],
        stats: history?.stats(sessionId) ?? { entries: 0, bytes: 0 },
      }
    },
    /**
     * Put one file back the way it was before the reviewed change.
     *
     * Every check here exists because the alternative is destructive: the file
     * on disk may have been written again since, by this conversation or by
     * anything else. Restoring without verifying would silently throw that work
     * away, so a mismatch is refused rather than forced.
     */
    async restore(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      const id = typeof payload.id === 'string' ? payload.id : ''
      if (sessionId === '' || id === '') return { missing: true }
      const found = history?.read(sessionId, id)
      if (found === undefined) return { missing: true }
      const { entry, before } = found
      // The store is laid out one directory per conversation, so a foreign id
      // is not in there to begin with. The check is repeated anyway: it costs a
      // line and turns a layout detail into a rule.
      if (entry.sessionId !== sessionId) return { missing: true }
      if (entry.restorable !== true) return { error: 'not-restorable' }
      // No verification basis means no safe undo: without it, the only thing
      // between the reader and a newer version of the file is hope.
      if (entry.verify === null || entry.verify === undefined) return { error: 'not-restorable' }
      // A rejected change never reached the disk, and a pending one may not have
      // yet: undoing either would revert bytes this change never wrote. A change
      // the manual switch waved through did reach the disk, so it can be undone
      // like an accepted one — the only difference is that no one read it first.
      // `applied` means the reviewer rewrote the change and their version is what
      // reached the disk; it is as applied as it gets.
      const applied = entry.state === 'accepted'
        || entry.state === 'timeout'
        || entry.state === 'allowed'
        || entry.state === 'applied'
      if (!applied) return { error: 'not-applied' }
      if (entry.restoredAt !== null && entry.restoredAt !== undefined) return { error: 'already-restored' }
      if (entry.existed === true && typeof before !== 'string') return { error: 'not-restorable' }

      let target
      try {
        target = await ctx.fs.resolve(entry.path, entry.cwd === '' ? {} : { cwd: entry.cwd })
      } catch {
        return { error: 'resolve-failed' }
      }
      // Checked against both the stored path and the resolved one: the first is
      // what the store says, the second is where the host would really write.
      const forbidden = restoreTargetForbidden(entry.path, target?.displayPath)
      if (forbidden !== null) {
        trace(settings, 'restore-refused', { id, path: entry.path, zone: forbidden })
        return { error: 'target-forbidden' }
      }
      let info
      try {
        info = await ctx.fs.stat(target)
      } catch {
        info = undefined
      }
      if (entry.verify.kind === 'absent') {
        // The change removed the file. Undo means creating it again, which is
        // only honest while nothing has taken its place.
        if (info !== undefined) return { error: 'stale' }
      } else {
        if (info === undefined) return { error: 'stale' }
        let current
        try {
          current = await ctx.fs.readText(target)
        } catch {
          return { error: 'stale' }
        }
        if (sha256(current) !== entry.verify.sha) return { error: 'stale' }
      }

      try {
        if (entry.existed === true) {
          // Guarded by the version observed above: the host rejects the write
          // when the file changed between the check and the write, which is the
          // window an unguarded write leaves open.
          const guard = info === undefined
            ? { kind: 'createIfAbsent' }
            : { kind: 'replaceIfVersion', version: info.version }
          await ctx.fs.writeText(target, before ?? '', guard)
        } else {
          // The change created the file, so the undo removes it. The filesystem
          // contract has no guarded delete, so the file is looked at once more
          // right before it goes: one that changed since the check above is
          // somebody else's work and is left alone.
          let fresh
          try {
            fresh = await ctx.fs.stat(target)
          } catch {
            fresh = undefined
          }
          if (fresh === undefined) return { error: 'stale' }
          if (info !== undefined && fresh.version !== info.version) return { error: 'stale' }
          await ctx.fs.deleteFile(target)
        }
      } catch (error) {
        trace(settings, 'restore-error', { id, message: error instanceof Error ? error.message : String(error) })
        return { error: 'write-failed' }
      }
      history?.markRestored(sessionId, id)
      trace(settings, 'restore', { id, path: entry.path, existed: entry.existed === true })
      return { ok: true }
    },
    /**
     * Write the reviewer's own version of the change instead of the model's.
     *
     * This is the one place the plugin ever writes a file the model asked to
     * write, so every refusal below is about not writing something the reviewer
     * did not actually see. The write itself is guarded: `replaceIfVersion`
     * carries the version `stat` reported before the review, so a file that
     * changed while the panel was open is refused rather than overwritten.
     */
    async applyEdited(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      const id = typeof payload.id === 'string' ? payload.id : ''
      if (sessionId === '' || id === '') return { missing: true, error: 'missing' }
      const rec = pending.get(id)
      // Not pending any more: the review already timed out or was answered from
      // another tab. Saying so is the only honest answer — the reviewer's text is
      // still in their browser, and quietly dropping it is worse than telling.
      //
      // It carries an error code as well as the flag, because the panel reads an
      // error as a refusal and shows the reader why their text was not written.
      // A plain `missing` read as success: the editor closed, the file did not
      // change.
      if (rec === undefined || rec.sessionId !== sessionId) return { missing: true, error: 'missing' }
      if (typeof payload.content !== 'string') return { error: 'empty' }
      // Only the two tools whose new text is known exactly. A shell record's
      // "after" is a reconstruction, and `edit`'s replacement strings are the
      // model's own text — neither is a whole file to hand back to the writer.
      if (rec.tool !== 'write' && rec.tool !== 'edit') return { error: 'not-editable' }
      if (rec.op === 'delete') return { error: 'delete-not-editable' }
      // The stored text is not the file: editing it would write a truncated file.
      if (rec.truncated === true) return { error: 'truncated' }
      if (rec.known !== true) return { error: 'unknown-content' }
      if (rec.target === undefined) return { error: 'stale' }
      if (rec.existed === true && rec.version === undefined) return { error: 'stale' }

      let content = payload.content
      // Writing back with the other line-ending convention turns a one-line edit
      // into a whole-file diff for everyone who opens the file next.
      if (rec.eol !== true) content = content.replace(/\r\n/g, '\n')
      else content = content.replace(/\r?\n/g, '\r\n')
      if (content === rec.before) return { error: 'unchanged' }

      const expected = rec.existed === true
        ? { kind: 'replaceIfVersion', version: rec.version }
        : { kind: 'createIfAbsent' }
      try {
        await ctx.fs.writeText(rec.target, content, expected)
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : ''
        trace(settings, 'apply-edited-error', { id, code, message: error instanceof Error ? error.message : String(error) })
        if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED') return { error: 'stale' }
        if (code === 'FS_PERMISSION_DENIED' || code === 'FS_SANDBOX_DENIED') return { error: 'denied' }
        if (code === 'FS_NOT_FOUND') return { error: 'missing-dir' }
        if (code === 'FS_NOT_TEXT' || code === 'FS_NOT_REGULAR_FILE') return { error: 'unknown-content' }
        return { error: 'write-failed' }
      }

      // Before `rec.resolve`, because resolving releases the tool call and the
      // history entry must already say what the disk says by then.
      try {
        history?.updateApplied(rec.sessionId, rec.id, content)
      } catch {
        /* bookkeeping only: the file is already written, and it is what counts */
      }
      if (typeof rec.callId === 'string') {
        takenOver.set(rec.callId, { path: rec.displayPath, content, at: Date.now() })
        while (takenOver.size > MAX_TAKEN_OVER) {
          const oldest = takenOver.keys().next()
          if (oldest.done === true) break
          takenOver.delete(oldest.value)
        }
      }
      trace(settings, 'apply-edited', { id, path: rec.displayPath, bytes: utf8Bytes(content) })
      rec.resolve('applied')
      return { ok: true }
    },
    /**
     * One past change, with both whole files — what "changes this turn" opens.
     *
     * The history list carries counts; reading it is a different question and a
     * different permission. `sessionId` is the credential, not a filter: a tab
     * showing one conversation must not be able to read another's file text by
     * naming a path it learned elsewhere.
     */
    async historyDetail(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      const id = typeof payload.id === 'string' ? payload.id : ''
      if (sessionId === '' || id === '') return { missing: true }
      const found = history?.read(sessionId, id)
      if (found === undefined) return { missing: true }
      const { entry, before, after } = found
      if (entry.sessionId !== sessionId) return { missing: true }
      const left = typeof before === 'string' ? before : ''
      const right = typeof after === 'string' ? after : ''
      const built = buildRows(left, right)
      return {
        entry,
        before: left,
        after: right,
        rows: built.rows,
        added: built.added,
        removed: built.removed,
        oldLineCount: built.oldLineCount,
        newLineCount: built.newLineCount,
      }
    },
  }

  /**
   * `/diff-review on | off | status`
   *
   * The panel carries the two switches and the composer carries none, which
   * leaves a hole exactly where it hurts: a conversation that was silenced
   * shows no panel, so the panel cannot be where it is woken up again. The
   * command reaches the same switch from the place the reader already is.
   *
   * Registered only when the host offers a command registry. An older Harness
   * has no such service, and a plugin that insisted on one would refuse to
   * start there; asking for it as an optional service keeps the plugin working
   * everywhere and gives the command where the host has one.
   */
  ctx.effect(() => {
    let commands
    try {
      commands = ctx.get('commands')
    } catch {
      // A host that throws when a service is missing is not a host to crash in:
      // the command is a convenience, and the plugin has to keep gating files
      // without it.
      return undefined
    }
    if (commands === undefined || commands === null || typeof commands.register !== 'function') return undefined
    return commands.register({
      name: 'diff-review',
      description:
        '开关本对话的改动审查 / Turn file-change review on or off for this conversation',
      input: { hint: 'on | off | status' },
      handler: (invocation) => {
        // The host's session id carries the working directory
        // (`session-…@D:\wp`); the gate and the panel key everything by the
        // bare id (`session-…`). The switch has to land on the key the gate
        // reads, so the directory part is cut off when it is there.
        const raw = invocation?.agent?.id
        if (typeof raw !== 'string' || raw === '') {
          return { kind: 'error', text: 'This conversation has no id, so there is nothing to switch.' }
        }
        const cut = raw.indexOf('@')
        const sessionId = cut === -1 ? raw : raw.slice(0, cut)
        // The reader's own conversation is a known one from here on, so the
        // panel can act on it even if it has not gated anything yet.
        rememberSession(sessionId)
        const argument = String(invocation?.rawInput ?? '').trim().toLowerCase()
        if (argument === 'on' || argument === 'off') {
          const off = argument === 'off'
          const result = switches.setOff(sessionId, off)
          // "Allow everything" is the other switch, and it answers for the
          // reader. Turning review on has to take it back, or the reader asks
          // to be asked and still is not.
          allowed.delete(sessionId)
          trace(settings, 'session-off', {
            value: result.off,
            saved: result.saved,
            session: sessionId,
            from: 'command',
          })
          // A switch that did not reach the disk is not a switch.
          if (!result.saved) {
            return { kind: 'error', text: 'The switch did not reach the disk, so nothing changed.' }
          }
          return {
            kind: 'success',
            text: off
              ? '已关闭本对话的改动审查：接下来的写入、修改和删除不再询问，也不会记录。\nReview is off for this conversation: writes, edits and deletes are no longer asked about, and nothing is recorded.'
              : '已打开本对话的改动审查：改动会先送到侧边栏等你确认。\nReview is on for this conversation: changes are sent to the sidebar for your confirmation first.',
          }
        }
        if (argument === '' || argument === 'status') {
          const off = switches.isOff(sessionId)
          const allowAll = allowed.has(sessionId)
          let waiting = 0
          for (const item of pending.values()) {
            if (item.sessionId === sessionId) waiting += 1
          }
          return {
            kind: 'success',
            text: `改动审查：${off ? '关着' : '开着'}；全部允许：${allowAll ? '开着' : '关着'}；待审 ${waiting} 项。\nReview: ${off ? 'off' : 'on'}. Allow everything: ${allowAll ? 'on' : 'off'}. Pending: ${waiting}.`,
          }
        }
        return {
          kind: 'error',
          text: '用法：/diff-review on | off | status\nUsage: /diff-review on | off | status',
        }
      },
    })
  }, 'dsh-diff-review: /diff-review command')

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: async (req, res) => {
          const refusal = refusalOf(req)
          if (refusal !== undefined) {
            // The fence says no: the most common reason a browser half looks
            // dead is that its requests never arrive, so record the refusal.
            trace(settings, 'route-rejected', { url: req.url ?? '', origin: req.headers?.origin ?? '', host: req.headers?.host ?? '', status: refusal })
            writeFail(res, refusal, 'forbidden', refusal === 403 ? 'forbidden' : 'request not admitted')
            return
          }
          if (req.method !== 'POST') {
            trace(settings, 'route-method', { method: req.method ?? '' })
            writeFail(res, 405, 'method-not-allowed', 'POST required')
            return
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const method = pathname.startsWith(`${API_PREFIX}/`)
            ? pathname.slice(API_PREFIX.length + 1)
            : undefined
          const handler = method !== undefined && Object.hasOwn(api, method) ? api[method] : undefined
          if (typeof handler !== 'function') {
            trace(settings, 'route-unknown', { method: String(method) })
            writeFail(res, 404, 'not-found', `unknown method: ${String(method)}`)
            return
          }
          try {
            // One route carries a whole file back to be written, so it needs a
            // ceiling that fits a file rather than a decision. `MAX_STORED_CHARS`
            // is counted in characters and this one in bytes of JSON: 800k CJK
            // characters are about 2.4MB once escaped, which the 1MB default
            // rejected during upload — before the handler could return the real
            // error. Keep the two numbers in step when either moves.
            const limit = method === 'applyEdited' ? MAX_EDIT_BODY_BYTES : MAX_BODY_BYTES
            const payload = await readJsonBody(req, limit)
            const value = await handler(payload)
            writeJson(res, 200, { ok: true, value })
          } catch (error) {
            trace(settings, 'route-error', { method, message: error instanceof Error ? error.message : String(error) })
            writeFail(res, 400, 'bad-request', error instanceof Error ? error.message : String(error))
          }
        },
      }),
    'dsh-diff-review: api routes',
  )
}

export { apply, inject, NS, API_PREFIX }
// The shell parser is exported so that its reading of a command line can be
// asserted directly, without a live session behind it. It is a pure function:
// the same command always yields the same operations.
export { parseShellCommand }
