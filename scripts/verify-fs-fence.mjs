/**
 * Offline verification for the WSL filesystem fence's pure mechanics
 * (`lib/wsl/fence.js`).
 *
 * The fence's class wiring (sandboxMode, checkedTarget on the two mutation
 * entry points) is pinned structurally by `verify-modules.mjs`; its real
 * behavior needs a live session. What CAN be verified offline is the part
 * that has to be right for the fence to mean anything: the writable-root
 * derivation and the containment comparison — including the three ways a naive
 * implementation goes wrong (a missing separator boundary, comparing in the
 * Linux namespace where two distributions share every path spelling, and
 * authorizing a spelling whose components the canonicalizer cannot resolve).
 *
 * Its fixtures are BUILT, not assumed: the containment root is a scratch
 * directory the suite creates inside the distribution's /tmp and removes again
 * on every exit path, the second distribution is resolved from the machine, and
 * the traversal fixture's Linux symlinks are created — and removed — with the
 * distribution's own tools, because the Windows side can do neither.
 * A root nothing creates makes `isUnderHost` return at its missing-root check
 * BEFORE the identity walk, so an assertion written against one passes without
 * comparing a single ancestor — the vacuous pass this file was fixed for (the
 * audit's D2: a pin whose subject is never created is not a pin).
 *
 * With no second distribution to compare against, the four cross-distribution
 * assertions cannot be evaluated at all. The suite then SKIPS them — naming the
 * precondition, every unevaluated assertion from the single list those assertions are
 * registered in, and the remedy — counts them, and exits 2, which `verify-all.mjs`
 * reports as SKIP instead of as a pass. A silent skip would leave a green aggregate
 * implying the fence's cross-distribution coverage was established, so the report's
 * content is pinned by `scripts/verify-fs-fence-skip.mjs`, which forces the branch on
 * every machine and proves, in the other class, that all four still run.
 *
 * Run: node scripts/verify-fs-fence.mjs
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { joinWslUnc } from '../lib/wsl/paths.js'
import { blankLiterals } from './source-text.mjs'
import { canonicalHostPath, isLexicallyUnderHost, isUnderHost, writableHostRootsFor } from '../lib/wsl/fence.js'
import { resolveDistro, resolveLinuxUser, resolveOtherDistro } from './env.mjs'
import { detailText } from './detail.mjs'
import { makeChecker } from './suite-shell.mjs'

const distro = resolveDistro()
const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')
/** `--checkout=` / `DSH_CHECKOUT` override the harness checkout's default sibling location. */
const flag = (name, fallback) => {
  const hit = process.argv.find((argument) => argument.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}
const checkout = flag('checkout', process.env.DSH_CHECKOUT ?? join(pluginRoot, '..', 'deepseek-harness'))
// Fixture paths derive from the environment, never from a hardcoded identity
// (the same rule every other suite follows). The fixture ROOT is derived from
// the distribution rather than from the Linux home: a fixture under the home
// would have to create — and later delete — a directory that may already be the
// user's, and its answer would then depend on what that machine happens to hold.

/**
 * The link fixture's two Linux roots, set BEFORE the fixture is built so the
 * cleanup below still runs when the build fails halfway.
 *
 * A Linux symlink entry cannot be removed from the Windows side (measured:
 * `unlink` ENOENT, `rm` EISDIR, and ENOTEMPTY for a directory that holds one),
 * so the fixture's removal has to run inside the distribution.
 */
let linkFixtureLinux = ''
let outsideFixtureLinux = ''

/** Ceiling for the distribution calls below — wsl.exe is the call a cold VM start can hang. */
const WSL_TIMEOUT_MS = 30_000

const checker = makeChecker({ pass: 'PASS', detail: (value) => detailText(value) })
const { check, skip } = checker

/**
 * The target key a WRITE hands the fence: fs-local's own resolution walk, mirrored
 * from `resolveLocalTarget` (fs-local/src/fsio.ts:161-210).
 *
 * `checkedTarget` re-resolves the target and passes THAT key to `isUnderHost`, and
 * that key is not `canonicalHostPath`: the fence's canonicalizer is
 * `realpathSync.native` of the WHOLE path with an identity fallback, so a target
 * whose tail does not exist — every target in this section — comes back as its own
 * spelling whatever the share can resolve. Using it as "the write's key" is what
 * made the R=1 overlap claim unsound. This walk instead realpaths the nearest
 * EXISTING ancestor and re-appends the missing suffix, which is why the key follows
 * the link on a share that resolves it and stops at the root on a blind one.
 *
 * The mirror is deliberate and bounded: the suite cannot import fs-local's function
 * (the installed generation does not export it), and this key is the subject of the
 * pins below. Only the ENOENT path is mirrored — fs-local's extra Windows repair for
 * a parent segment that is a regular FILE is unreachable from these fixtures.
 * @param {string} displayPath - the absolute host spelling of the target.
 * @returns {Promise<string>} the key the write would hand the fence.
 */
async function writeTargetKey(displayPath) {
  try {
    return await realpath(displayPath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const missing = [basename(displayPath)]
  let ancestor = dirname(displayPath)
  for (;;) {
    try {
      return join(await realpath(ancestor), ...missing)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(ancestor)
      if (parent === ancestor) return displayPath
      missing.unshift(basename(ancestor))
      ancestor = parent
    }
  }
}

// The user probe is on the critical path of EVERY suite that touches a
// distribution, and wsl.exe is the call a cold VM start can hang. An unhandled
// ETIMEDOUT threw out of module evaluation and killed a whole suite with a stack
// trace before a single check printed — observed once in about eight full-suite
// runs, and the reason this suite appeared flaky. It now retries, and a real
// failure names the distribution and the way out.
{
  let message = ''
  try {
    resolveLinuxUser('dsh-wsl-no-such-distro')
  } catch (error) {
    message = String(error.message)
  }
  check('a failed user probe names the distribution instead of dumping a stack trace',
    message.includes('cannot resolve the Linux user') && message.includes('dsh-wsl-no-such-distro') && !message.includes('spawnSync'),
    message || 'no error was thrown for a distribution that does not exist')
}

console.log(`containment comparison (distro: ${distro})`)

// The audit's D2: this suite passed <home>/proj — a path nothing ever created —
// so `isUnderHost` returned at its missing-root check before the identity walk,
// and the cross-distribution pin below passed without comparing a single
// ancestor. The subject is therefore CREATED, in the distribution's /tmp:
// a scratch name unique to this run, and one that exists on THIS share only —
// which is what the cross-distribution answer needs. (docs/FS-FENCE.md, "Measured fence
// facts": F3 measured the two shares reporting the SAME (dev,ino) for /tmp and
// /, so a root that exists on one share only is the fixture whose foreign
// denial is a real denial rather than a collision.) It never touches a real
// workspace.
const fixtureParentLinux = '/tmp'
const fixtureLinux = `${fixtureParentLinux}/dsh-fence-fixture-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
const root = joinWslUnc(distro, fixtureLinux)
const inside = joinWslUnc(distro, `${fixtureLinux}/src/main.py`)
let fixtureProblem = ''
try {
  mkdirSync(root)
} catch (error) {
  fixtureProblem = `${error?.code ?? 'error'}: ${error?.message ?? String(error)}`
}
/**
 * Remove the scratch root, and never throw while doing it.
 *
 * This runs from an exit handler and from a signal handler, where a throw would
 * replace the suite's verdict — or the signal's exit code — with an unrelated
 * error. A leftover must not be silent either, so a failed removal is reported
 * on stderr.
 */
function removeFixtureRoot() {
  // Through the distribution first: the link entries the traversal fixture below
  // creates make `rmSync` fail with ENOTEMPTY, and only the Linux side can
  // delete them at all (measured: unlink ENOENT, rm EISDIR).
  if (linkFixtureLinux !== '') {
    try {
      execFileSync('wsl.exe', ['-d', distro, '-e', 'rm', '-rf', linkFixtureLinux, outsideFixtureLinux], { timeout: WSL_TIMEOUT_MS })
    } catch (error) {
      // Nothing was built when wsl.exe is absent, so there is nothing to remove:
      // printing a cleanup failure there is noise about a fixture that never existed.
      if (error?.code !== 'ENOENT') {
        console.error(`verify-fs-fence: the link fixture could not be removed: ${linkFixtureLinux} (${error?.code ?? error?.status ?? String(error)})`)
      }
    }
  }
  try {
    rmSync(root, { recursive: true, force: true })
  } catch (error) {
    console.error(`verify-fs-fence: the scratch root could not be removed: ${root} (${error?.code ?? error?.message ?? String(error)})`)
  }
}
// Removed on EVERY path that can still run code: a normal exit, `process.exit`,
// an uncaught throw, a failed assertion. Signals need handlers of their own —
// Node does not emit 'exit' when it dies from a signal, so Ctrl-C would
// otherwise strand the scratch directory in the user's distribution. (An
// unconditional kill — SIGKILL, or Stop-Process on Windows — runs no code at
// all; the dsh-fence-fixture- prefix is then how the leftover is found.)
process.on('exit', removeFixtureRoot)
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    removeFixtureRoot()
    // This handler replaces Node's default termination, so the conventional
    // status (128 + the signal number) is set explicitly.
    process.exit(code)
  })
}
const rootExists = fixtureProblem === '' && existsSync(root)
check('the containment fixture root exists, so the identity walk actually runs',
  rootExists === true,
  `${fixtureProblem || 'the scratch directory was not created'} (${root}) — the containment assertions below are NOT evaluated without it, because a missing root makes isUnderHost return before the identity walk`)

if (!rootExists) {
  // Report and STOP rather than carry on. The assertions below are spelled from
  // this root, and the ones that decide whether the fence works are answered by
  // the identity walk — which returns before comparing anything when the root is
  // missing. That is exactly the vacuous pass this suite was fixed for (D2): the
  // old fixture root was absent, so the cross-distribution pin passed while
  // comparing nothing. A quiet pass is worse than a red run.
  console.error('verify-fs-fence: the containment fixture root could not be created:'
    + `\n  ${root}\n  ${fixtureProblem || 'the scratch directory was not created'}`
    + `\n  A scratch directory under the distribution's /tmp needs that distribution`
    + ` reachable and writable. Wake it ("wsl.exe -d ${distro} -- true"), or point`
    + ' DSH_WSL_DISTRO at one that is.')
console.log(`\n${checker.failures} CHECK(S) FAILED`)
  process.exit(1)
}

check('the workspace root itself is contained', isLexicallyUnderHost(root, root))
check('a path below the root is contained', isLexicallyUnderHost(inside, root))
// The pin that used to sit here ("comparison is case-insensitive") asserted the
// fold was INTENDED for the whole string. Half of it is: the UNC host and the
// distribution segment are Windows spellings, and Windows folds them. The Linux
// portion is not - the share resolves it with Linux semantics (docs/FS-FENCE.md, "Measured
// fence facts": /TMP -> ENOENT, so PROJ and proj are different directories) - and
// folding it authorized a sibling of the workspace root, which the inherited
// publication then CREATED with mkdir({recursive:true}) after the check passed.
// The DEFAULT is unchanged, so the old pin's assertion is still true for callers
// that do not ask for case sensitivity; it is kept, relabelled to say which half
// it is about, and the case-sensitive half is pinned beside it.
check('the default comparison is case-insensitive (the old pin, still true by default)',
  isLexicallyUnderHost(inside.toUpperCase(), root) === true)
check('the default keeps the Windows behaviour for existing callers',
  isLexicallyUnderHost(joinWslUnc(distro, `${fixtureLinux.toUpperCase()}/x`), root) === true)
check('a case-variant sibling of the root is NOT contained (case-sensitive share)',
  isLexicallyUnderHost(joinWslUnc(distro, `${fixtureLinux.toUpperCase()}/x`), root, { caseSensitive: true }) === false)
check('an upper-cased Linux portion of a contained path is NOT contained',
  isLexicallyUnderHost(inside.toUpperCase(), root, { caseSensitive: true }) === false)
check('the distro segment stays case-insensitive even when the path is not',
  isLexicallyUnderHost(joinWslUnc(distro.toUpperCase(), `${fixtureLinux}/src`), root, { caseSensitive: true }) === true)
// parseWslUnc synthesizes the Linux path "/" for a share root, and no character of
// `\\wsl.localhost\<distro>` spells it: subtracting that length from the string
// eats the last character of the DISTRIBUTION name instead of the absent Linux
// portion, so the share root itself stops being recognized as contained.
check('a share root folds whole (the synthesized Linux path "/" is not in the string)',
  isLexicallyUnderHost(joinWslUnc(distro.toUpperCase(), '/'), joinWslUnc(distro, '/'), { caseSensitive: true }) === true)

// WHY the publication's policy source matters, measured on the real share rather than
// argued from the source: a target inside this distribution's workspace is contained by a
// policy that names that workspace, and NOT contained by one that names the deployment
// default. The two policies are what the fixed code chooses between, so this row is the
// behavioural half of the structural pins below — if a future edit goes back to the
// sessionless resolve, the refusal it produces is exactly this second answer.
//
// The target has to sit OUTSIDE the distribution's /tmp: every `workspace-write` policy
// grants that directory unconditionally (`writableHostRootsFor`), so a probe under it is
// contained by BOTH policies and the row would assert nothing. The fixture root lives
// under /tmp, which is why this probe names the distribution's own home instead.
{
  const probeTarget = joinWslUnc(distro, `home/${resolveLinuxUser()}/publication-policy-probe.txt`)
  const workspaceUnc = joinWslUnc(distro, `home/${resolveLinuxUser()}`)
  const perCallRoots = writableHostRootsFor({ mode: 'workspace-write', workspaceRoot: workspaceUnc }, distro)
  const sessionlessRoots = writableHostRootsFor({ mode: 'workspace-write', workspaceRoot: pluginRoot }, distro)
  let perCallContained = false
  for (const candidate of perCallRoots) {
    if (await isUnderHost(probeTarget, candidate)) { perCallContained = true; break }
  }
  let sessionlessContained = false
  for (const candidate of sessionlessRoots) {
    if (await isUnderHost(probeTarget, candidate)) { sessionlessContained = true; break }
  }
  check('a UNC workspace root contains its own files, and a host root does not',
    perCallContained === true && sessionlessContained === false,
    `per-call=${perCallContained} sessionless=${sessionlessContained} target=${probeTarget}`)
}

// The publication re-tests containment, so a component swapped AFTER `checkedTarget` is
// still refused. Why it has to live in the primitive: a rename through such a component
// lands the FILE at the link's target (docs/FS-FENCE.md, the rename FACT), so the window
// is a content escape and not merely an out-of-bounds directory — which is what the
// residue paragraph used to claim. The pin reads the shipped source rather than a copy,
// because the property is structural: the check must sit inside the primitive that runs
// the syscall, not one function earlier.
const fsSource = readFileSync(join(here, '..', 'lib', 'wsl', 'fs.js'), 'utf8')
const replaceBody = (() => {
  const start = fsSource.indexOf('replaceFile: async (replaced, replacement) => {')
  if (start < 0) return ''
  const end = fsSource.indexOf('publishReplace(replaced, replacement)', start)
  return end < 0 ? '' : fsSource.slice(start, end)
})()
check('the publication re-tests containment before it renames',
  replaceBody.includes('isUnderHost') && replaceBody.includes('FS_SANDBOX_DENIED'),
  'a component swapped between the entry check and the publication is invisible to the entry check; the rename then lands CONTENT at the link target (measured FACT), so the refusal has to happen here')
// The policy the re-test judges by. It MUST be the one this write's caller stamped: the
// per-call policy carries the caller's own workspace root, and an argument-less
// `resolve()` answers a DIFFERENT question. With no request there is no session, so the
// answer is the deployment default root — `C:\Users\<user>` on this machine — which names
// no share at all, so every publication inside a WSL workspace is refused while the same
// write passes its entry check. Measured on 0.2.3-alpha.4: `fs.roundtrip` failed with
// "the destination left the writable roots between the check and the publication".
//
// The carrier is an async-local, not an instance field: an instance field is shared by
// concurrent writes, so task B's roots would judge task A's publication. That hazard is
// what the original argument-less resolve avoided, and the async-local keeps it avoided
// while answering the right question.
check('the publication judges by the caller\'s own policy, not a sessionless resolve',
  // The carried policy is read first, and the sessionless resolve survives only as the
  // fallback for a caller that carries none (its behaviour must not change silently).
  /const\s+carried\s*=\s*publicationPolicy\.getStore\(\)/u.test(replaceBody)
    && /const\s+policy\s*=\s*carried\s*\?\?\s*this\.ctx\.sandboxPolicy\.resolve\(\)/u.test(replaceBody),
  'the re-test answers "inside a writable root RIGHT NOW", but the roots must be the CALLER\'s; a sessionless resolve names the deployment default, which contains no UNC workspace')
check('the carried policy is delivered by an async-local, never an instance field',
  fsSource.includes('new AsyncLocalStorage()')
    && !fsSource.includes('this.publicationRoots')
    && !/\bthis\.\w*[Pp]olicy\s*=\s*policy\b/u.test(fsSource),
  'an instance-level snapshot is shared by concurrent writes, so one call could judge another call\'s publication')
check('both publication entry points carry the policy down to the syscall',
  fsSource.includes('withPublicationPolicy(\n      sandboxPolicy,')
    && (fsSource.match(/withPublicationPolicy\(\s*\n?\s*sandboxPolicy,/gu) ?? []).length >= 2,
  'a mutation that reaches replaceFile without the async-local falls back to the sessionless answer, which is the defect')
check('the publication lets danger-full-access through untouched',
  replaceBody.includes("policy.mode !== 'danger-full-access'"),
  'that mode is unfenced by contract at the entry check too; re-testing it here would refuse a write the caller was granted')
check('a Windows drive path folds whole (parseWslUnc returns null; the host is case-insensitive)',
  isLexicallyUnderHost('C:\\Users\\X\\PROJ\\a', 'C:\\users\\x\\proj', { caseSensitive: true }) === true)
// The WIRING, not just the pure function: isUnderHost must ask for the
// case-sensitive comparison. This check needs a root whose case-variant spelling
// the SHARE itself can answer for, so it uses the distribution's /tmp — the one
// path here that exists in both spellings on every run (the fixture root's own
// case-variant sibling does not exist, and a missing root short-circuits before
// the walk).
// The expected answer is the SHARE's own answer: a case-variant sibling is
// contained exactly when the share folds the two spellings onto one object (F1).
// On a folding share the identity walk answers, which is the fallback working.
const foldsCase = (() => {
  try {
    const upper = statSync(joinWslUnc(distro, '/TMP'), { bigint: true })
    const lower = statSync(joinWslUnc(distro, '/tmp'), { bigint: true })
    return upper.dev === lower.dev && upper.ino === lower.ino
  } catch {
    return false
  }
})()
check('the full check answers a case-variant sibling the way the share does',
  await isUnderHost(joinWslUnc(distro, '/TMP/dsh-fence-probe.txt'), canonicalHostPath(joinWslUnc(distro, '/tmp'))) === foldsCase,
  `share folds /TMP onto /tmp: ${foldsCase}`)
check('a sibling prefix is NOT contained (separator boundary)',
  isLexicallyUnderHost(joinWslUnc(distro, `${fixtureLinux}-secret/x`), root) === false)
check('a path above the root is NOT contained',
  isLexicallyUnderHost(joinWslUnc(distro, fixtureParentLinux), root) === false)

// ---------------------------------------------------------------------------
// The component the canonicalizer cannot see through
//
// The comparisons above decide on SPELLINGS, and the fence's canonicalizer is
// `realpathSync.native` (`canonicalHostPath`). On this share that call is BLIND to
// a Linux symlink: measured, it reports ENOENT for the link entry while `lstat`
// reports EISDIR and `readdir` lists the entry, and `stat` (which follows) reports
// ENOENT too — the entry is invisible to every call that resolves a path. The
// harness resolves targets with the same call (`resolveLocalTarget`,
// fs-local/src/fsio.ts:161-210), so a target spelled THROUGH such a link keeps the
// lexical spelling as its key, the comparison above authorizes it, and the
// publication that follows resolves it anyway: its first step is
// `mkdir(directory, {recursive:true})` (fs-local/src/fsio.ts:598), which CREATES
// the missing level AT THE LINK'S TARGET — outside the writable root — and then
// fails. verify-9p.mjs measures both halves of that on every run, and the HAZARD it
// used to record is now the assertion it carries.
//
// The rule under test — the one the fence implements: a target is authorized only
// when every component strictly between the writable root and the target's OWN
// NAME either does not exist on the share (`lstat` ENOENT/ENOTDIR) or
// canonicalizes; a component that EXISTS but does not canonicalize refuses the
// target. The target's own name is deliberately EXEMPT: a final-component link is
// measured safe (the publication's rename replaces the link entry inside the root
// and the link's target file is untouched) and it works today, so refusing it would
// refuse a working legitimate write — and a rule that refuses legitimate same-root
// writes is worse than the gap it closes.
//
// TWO ARMS, and the pins below are written for both. What the fence answers depends
// on what its canonicalizer can DO with the link, so an unconditional expectation
// would redden a machine whose share resolves links — the class this repo refuses
// elsewhere (the case-variant pin above is `=== foldsCase` for the same reason).
// The blind arm is the share fixture below: Linux symlinks, created and removed
// through the distribution because the Windows side can do neither (measured EPERM /
// ENOENT / EISDIR / ENOTEMPTY). The resolving arm is an NTFS directory junction,
// which `realpathSync.native` RESOLVES (measured), needs no privilege, and which
// this suite removes without following it (measured). The WORLD-INDEPENDENT pin is
// the WRITE KEY — the key a write hands the fence, produced by fs-local's own
// resolution walk (`writeTargetKey`) — which containment refuses on either arm.
// ---------------------------------------------------------------------------
console.log('\ncomponents the canonicalizer cannot resolve')
linkFixtureLinux = fixtureLinux
outsideFixtureLinux = `${fixtureLinux}-outside`
const linkNames = ['escape', 'inside-link', 'dangling', 'file-link']
const outsideHost = joinWslUnc(distro, outsideFixtureLinux)
let linkProblem = ''
/** The errno of the failed fixture build; `ENOENT` means this machine has no wsl.exe. */
let linkProblemCode = ''
try {
  // One distribution call for the whole fixture: a cold VM start costs the same
  // whether it runs one command or five.
  const script = [
    `mkdir -p ${fixtureLinux}/realdir ${outsideFixtureLinux}`,
    `printf 'outside\\n' > ${outsideFixtureLinux}/inside.txt`,
    ...linkNames.map((name) => `rm -f ${fixtureLinux}/${name}`),
    `ln -s ${outsideFixtureLinux} ${fixtureLinux}/escape`,
    `ln -s realdir ${fixtureLinux}/inside-link`,
    `ln -s ${outsideFixtureLinux}/no-such-target ${fixtureLinux}/dangling`,
    `ln -s ${outsideFixtureLinux}/inside.txt ${fixtureLinux}/file-link`,
  ].join(' && ')
  execFileSync('wsl.exe', ['-d', distro, '-e', 'bash', '-c', script], { timeout: WSL_TIMEOUT_MS })
} catch (error) {
  linkProblem = `${error?.code ?? error?.status ?? 'error'}: ${String(error?.message ?? error).slice(0, 120)}`
  linkProblemCode = error?.code ?? ''
}
const listed = linkProblem === '' ? readdirSync(root) : []
const missingLinks = linkNames.filter((name) => !listed.includes(name))
const linkFixtureReady = linkProblem === '' && missingLinks.length === 0
// Two different failures, reported differently on purpose:
//
//   - `ENOENT` spawning wsl.exe means THIS MACHINE has no wsl.exe. Nothing about
//     the fence can be observed here, so the fixture-existence row is skipped and
//     the traversal assertions below are counted as skipped with it. Reporting an
//     absent tool as a red check would tell an operator on Linux that the code is
//     broken when they simply cannot run this suite.
//   - anything else (wsl.exe present, the fixture would not build, the links are
//     missing) is a FAIL. A link that was never created answers ENOENT to every
//     call below, so those assertions would pass while testing nothing — the
//     vacuous-pin class (D2) this suite exists to remove.
const wslAbsent = linkProblemCode === 'ENOENT'
if (wslAbsent) {
  skip(1)
  console.log(`  SKIP  the link fixture needs wsl.exe, which this machine does not have (${linkProblem})`)
} else {
  check('the link fixture exists, so the traversal pins are about a real link',
    linkFixtureReady,
    linkProblem || `readdir(${root}) did not list ${missingLinks.join(', ')}`)
}

if (linkFixtureReady) {
  const canonicalRoot = canonicalHostPath(root)
  /** A host spelling below the fixture root, built from Linux components. */
  const below = (...parts) => joinWslUnc(distro, [fixtureLinux, ...parts].join('/'))
  /** Whether the canonicalizer can see through one fixture entry — measured, not assumed. */
  const blindTo = (path) => {
    try {
      realpathSync.native(path)
      return false
    } catch {
      return true
    }
  }
  const escapeBlind = blindTo(below('escape'))
  const insideBlind = blindTo(below('inside-link'))
  const escapeTarget = below('escape', 'missing', 'file.txt')
  const escapeWriteKey = await writeTargetKey(escapeTarget)
  // SIX refusal checks, FIVE distinct behaviours while the canonicalizer is blind:
  // the write-key check and the raw-spelling check evaluate ONE string there (the
  // walk stops at the fixture root), and the relation that says so is pinned right
  // below instead of being left for a reader to discover.
  // The assertion is a RELATION, so the label states the relation: on a blind share the
  // rule refuses this spelling (an ancestor exists and does not canonicalize), while on a
  // share that RESOLVES the link the whole-path canonicalization still fails on the
  // missing tail — so the key stays the spelling, every component canonicalizes, and the
  // raw spelling is AUTHORIZED. The write key below is the one refused on both arms.
  check('the raw spelling is refused exactly when the canonicalizer is blind to the link',
    await isUnderHost(escapeTarget, canonicalRoot) === !escapeBlind,
    `${escapeTarget} vs ${canonicalRoot}; blind to the link: ${escapeBlind}`)
  check('the WRITE KEY the fence is actually handed is refused',
    await isUnderHost(escapeWriteKey, canonicalRoot) === false,
    `write key ${escapeWriteKey} vs ${canonicalRoot}`)
  // The overlap, as a measured relation rather than an assumption: the walk realpaths
  // the nearest EXISTING ancestor, so on a blind share it stops at the fixture root
  // and the key IS the raw spelling, while on a share that resolves the link it is
  // the link's target. (Measured here for the blind arm; the resolving arm is the
  // same walk with realpath succeeding, and it is PINNED against a junction below.)
  check('the write key equals the raw spelling exactly when the canonicalizer is blind to the link',
    (escapeWriteKey === escapeTarget) === escapeBlind,
    `write key ${escapeWriteKey}; raw ${escapeTarget}; blind ${escapeBlind}`)
  check('a target whose own PARENT is the link is refused exactly when the link is unseen',
    await isUnderHost(below('escape', 'file.txt'), canonicalRoot) === !escapeBlind,
    below('escape', 'file.txt'))
  // The cost of the rule, measured rather than argued: the canonicalizer cannot tell
  // an inside-pointing link from an outside-pointing one, so on a blind share the rule
  // refuses both. What it costs is nothing that works: a write through EITHER link
  // cannot publish on this share at all (measured — mkdir(directory, {recursive:true})
  // reports ENOENT for a path through a link, and the write never reaches its rename),
  // so the refusal replaces a confusing ENOENT that leaves a stray directory behind
  // with a refusal BEFORE anything is created.
  check('a link that points INSIDE the root is refused exactly when the link is unseen (the cost)',
    await isUnderHost(below('inside-link', 'missing', 'file.txt'), canonicalRoot) === !insideBlind,
    below('inside-link', 'missing', 'file.txt'))
  // Unconditional on any share: a dangling link is a component that exists and
  // resolves nowhere, whether or not the share follows links.
  check('a dangling link refuses the target on any share',
    await isUnderHost(below('dangling', 'missing', 'file.txt'), canonicalRoot) === false,
    below('dangling', 'missing', 'file.txt'))
  // The rule is not a property of one spelling: the wsl$ alias reaches the same share,
  // so a link below the root must refuse it too. This spelling is NOT lexically under
  // the root, so the answer comes from the identity walk — which is exactly where the
  // alias spelling is authorized today.
  const aliasEscape = escapeTarget.replace('wsl.localhost', 'wsl$')
  check('the wsl$ alias spelling is refused exactly when the canonicalizer is blind',
    await isUnderHost(aliasEscape, canonicalRoot) === !escapeBlind,
    `${aliasEscape} vs ${canonicalRoot}`)
  // The controls: the rule must not touch what it is not about. Each of these is a
  // write the fence authorizes today, and must keep authorizing.
  check('control: a missing component under a REAL directory is still authorized',
    await isUnderHost(below('realdir', 'missing', 'file.txt'), canonicalRoot) === true,
    below('realdir', 'missing', 'file.txt'))
  check('control: a missing component directly under the root is still authorized',
    await isUnderHost(below('plain-missing', 'file.txt'), canonicalRoot) === true,
    below('plain-missing', 'file.txt'))
  check('control: an existing real directory is still authorized',
    await isUnderHost(below('realdir'), canonicalRoot) === true,
    below('realdir'))
  // The exemption, both shapes: the target's OWN name may be a link, because the
  // publication's rename replaces the entry inside the root (measured: the link's
  // target file is untouched, and the entry becomes a regular file).
  check('control: a final-component FILE link is still authorized',
    await isUnderHost(below('file-link'), canonicalRoot) === true,
    below('file-link'))
  check('control: a final-component DIRECTORY link is still authorized',
    await isUnderHost(below('escape'), canonicalRoot) === true,
    below('escape'))
  check('the fixture outside the root really exists (the escape link has a target)',
    existsSync(`${outsideHost}\\inside.txt`),
    `${outsideHost}\\inside.txt`)
} else {
  // A SKIP here hides THIRTEEN assertions, not one — and one of them ("the WRITE KEY
  // the fence is actually handed is refused") is the assertion this fixture EXISTS
  // for. The house SKIP rule therefore names every unevaluated label and a remedy,
  // and the tail counts the checks themselves, so a reader of the SKIP knows the
  // exact size of what did not run (verify-9p.mjs handles its own link fixture the
  // same way).
  const TRAVERSAL_CHECKS = [
    'the raw spelling is refused exactly when the canonicalizer is blind to the link',
    'the WRITE KEY the fence is actually handed is refused',
    'the write key equals the raw spelling exactly when the canonicalizer is blind to the link',
    'a target whose own PARENT is the link is refused exactly when the link is unseen',
    'a link that points INSIDE the root is refused exactly when the link is unseen (the cost)',
    'a dangling link refuses the target on any share',
    'the wsl$ alias spelling is refused exactly when the canonicalizer is blind',
    'control: a missing component under a REAL directory is still authorized',
    'control: a missing component directly under the root is still authorized',
    'control: an existing real directory is still authorized',
    'control: a final-component FILE link is still authorized',
    'control: a final-component DIRECTORY link is still authorized',
    'the fixture outside the root really exists (the escape link has a target)',
  ]
  skip(TRAVERSAL_CHECKS.length)
  console.log(`  SKIP  the blind-arm traversal assertions — the link fixture could not be built (${linkProblem})`)
  console.log(`        NOT EVALUATED (${TRAVERSAL_CHECKS.length} checks): ${TRAVERSAL_CHECKS.map((label) => `"${label}"`).join('; ')}`)
  console.log('        Of those, "the WRITE KEY the fence is actually handed is refused" is the assertion this fixture exists for.')
  console.log(`        Remedy: confirm the distribution answers ("wsl.exe -d ${distro} -- true") and that the fixture root under it is writable, then re-run — the fixture is Linux symlinks this suite creates and removes through the distribution, because the Windows side can do neither.`)
}

// ---------------------------------------------------------------------------
// The resolving arm: a canonicalizer that DOES see through the link
//
// The expectations above are the blind arm, so this suite must not turn them into
// constants — that would redden a machine whose share resolves links, the "healthy
// machine" class this repo refuses. The other arm is buildable here: an NTFS
// directory junction is a reparse point `realpathSync.native` RESOLVES (measured),
// it needs no privilege (`mklink /J`), and `rmSync` on the junction itself removes
// the link without touching its target (measured) — so the arm is pinned instead of
// argued. Nothing here needs the distribution.
// ---------------------------------------------------------------------------
console.log('\nthe resolving arm (an NTFS junction the canonicalizer follows)')
const junctionBase = join(tmpdir(), `dsh-fence-junction-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
const junctionRoot = join(junctionBase, 'root')
const junctionOutside = join(junctionBase, 'outside')
const junctionEntry = join(junctionRoot, 'escape')
/**
 * Remove the junction fixture, and never throw while doing it.
 *
 * The junction goes FIRST and NON-recursively: `rmSync(junction)` deletes the reparse
 * point itself and leaves its target alone (measured), where a recursive remove would
 * have to be trusted not to follow it.
 */
function removeJunctionFixture() {
  try {
    rmSync(junctionEntry)
  } catch { /* absent is fine */ }
  try {
    rmSync(junctionBase, { recursive: true, force: true })
  } catch (error) {
    console.error(`verify-fs-fence: the junction fixture could not be removed: ${junctionBase} (${error?.code ?? error?.message ?? String(error)})`)
  }
}
process.on('exit', removeJunctionFixture)
let junctionProblem = ''
/** The errno of the failed build; `ENOENT` means this platform has no cmd.exe. */
let junctionProblemCode = ''
try {
  mkdirSync(junctionRoot, { recursive: true })
  mkdirSync(junctionOutside, { recursive: true })
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionEntry, junctionOutside], { timeout: WSL_TIMEOUT_MS, stdio: 'pipe' })
} catch (error) {
  junctionProblem = `${error?.code ?? error?.status ?? 'error'}: ${String(error?.message ?? error).slice(0, 120)}`
  junctionProblemCode = error?.code ?? ''
}
const junctionResolves = (() => {
  try {
    realpathSync.native(junctionEntry)
    return true
  } catch {
    return false
  }
})()
const junctionReady = junctionProblem === '' && junctionResolves
// Same two-way split as the link fixture: a junction is a WINDOWS construct created
// through cmd.exe, so on a machine without it there is nothing to assert and the row
// is skipped. With cmd.exe present but the junction unbuildable, it stays a FAIL —
// the arm's whole point is that the expectations above are not constants, so a
// fixture that was never built would assert nothing.
if (junctionProblemCode === 'ENOENT') {
  skip(1)
  console.log(`  SKIP  the junction fixture needs cmd.exe, which this platform does not have (${junctionProblem})`)
} else {
  check('the junction fixture exists and the canonicalizer RESOLVES it (the arm the pins above must not redden)',
    junctionReady,
    junctionProblem || `realpath(${junctionEntry}) did not resolve — an NTFS junction needs no privilege, so a machine this arm cannot run on is not a machine it may pass silently`)
}

if (junctionReady) {
  const junctionRaw = join(junctionEntry, 'missing', 'file.txt')
  const junctionWriteKey = await writeTargetKey(junctionRaw)
  check('the fence refuses the WRITE KEY there too — containment, not blindness',
    await isUnderHost(junctionWriteKey, junctionRoot) === false,
    `write key ${junctionWriteKey} vs ${junctionRoot}`)
  // This is the check that would have been red on a resolving machine had the
  // expectations above been constants: the SPELLING is genuinely contained once the
  // canonicalizer sees through the link, and the write is refused by the KEY.
  check('the raw spelling is contained there (the blind-arm expectations are not constants)',
    await isUnderHost(junctionRaw, junctionRoot) === true,
    `${junctionRaw} vs ${junctionRoot}`)
  check('the write key and the raw spelling differ exactly when the canonicalizer resolves the link',
    (junctionWriteKey === junctionRaw) === !junctionResolves,
    `write key ${junctionWriteKey}; raw ${junctionRaw}; resolves ${junctionResolves}`)
}

// ---------------------------------------------------------------------------
// Why the refusal costs nothing: the publication aborts before anything else
//
// The zero-cost half of the rule above — "a write through a component the
// canonicalizer cannot resolve cannot publish, so refusing it costs nothing that
// works" — is a claim about fs-local's publication sequence, and it used to live
// only in a throwaway probe. It is STRUCTURAL, not incidental: the sequence calls
// `mkdir(directory, {recursive:true})` FIRST (inside `writeFileAtomic`, before the
// staging directory, the temp file or the rename), so when it fails the failure
// propagates before anything else exists. That is why the escape this rule closes
// left a stray directory and nothing else.
//
// WHAT THAT CALL SITS INSIDE CHANGED IN THE HOST, and the pin follows the BEHAVIOUR
// rather than one spelling of it. Measured on the two checkouts, same suite, same
// machine:
//
//   0.2.1-rc.5 and earlier   const directory = dirname(absolutePath)
//                            await mkdir(directory, { recursive: true })
//   0.2.2-rc.1 (host 8f798da97d, 2026-10-21)
//                            const directory = dirname(absolutePath)
//                            try { await mkdir(directory, { recursive: true }) } catch (error) { throw writeIoError(displayPath, error) }
//
// The second generation wraps the SAME call in a guard whose catch RETHROWS through
// `writeIoError` (fsio.ts: a typed FsError, never a swallow), so the directory is
// still created before a staging directory, a temp file or a rename exists and the
// failure still aborts the publication there. What the guard changes is WHO gets to
// observe the failure — it is still not caught, only wrapped. So the pin accepts
// EITHER generation, and for the guarded one it additionally requires that the
// catch's WHOLE body is a rethrow: a catch that returns, logs-and-continues, or
// assigns a value is the mutation this arm exists to reject.
//
// Pinned STRUCTURALLY because the behavioural pin cannot run offline: nothing in
// this checkout can invoke fs-local's own `writeFileAtomic` (it is not exported by
// the installed generation). The subject is the harness checkout's source — the
// authored sequence the running build is generated from — located the way
// verify-client-ui locates the same checkout (a sibling of this repo, overridable
// with `--checkout=` / `DSH_CHECKOUT`). Comments and string bodies are blanked
// first, so a doc comment that names the call cannot satisfy the pin.
//
// The mutations that redden it, all run against COPIES so the checkout is never
// touched: move that call inside the STAGING try (so it aborts after the staging
// directory exists); open a try BEFORE it whose catch swallows (the call is outside
// that try, so no window measured from the call's line sees the catch); reorder it
// after the staging mkdir; or — for the guarded generation — turn its catch into
// anything but a rethrow. The last one is why the window the pin inspects starts at
// the FUNCTION and not at the `const directory` line.
// ---------------------------------------------------------------------------
console.log('\nthe cost claim: the publication aborts before anything else')
/**
 * Where a harness generation keeps the atomic-write sequence, newest first.
 *
 * The sequence itself has not changed; the FILE has. Up to 0.2.3-alpha.3 it was
 * `writeFileAtomic` in `packages/fs/fs-local/src/fsio.ts`. Harness `f4a6cb3993`
 * ("run tools in remote execution environments") moved the publication into the
 * shared `@deepseek-ai/dsh-util-file-operations` package, where it is `publish()`
 * inside `fileOperation()` — `fs-local` now delegates to it and no longer carries
 * `writeFileAtomic` at all (measured on 0.2.3-alpha.4: 0 occurrences in fsio.ts).
 *
 * Both layouts are tried, newest first, so a checkout of either generation pins the
 * sequence it actually ships. The alternative — deleting the pins — would retire the
 * only structural evidence for the zero-cost half of the escape rule exactly when the
 * upstream moved it.
 * @returns {{ path: string, layout: 'writeFileAtomic'|'fileOperation' }[]} candidates.
 */
function publicationCandidates() {
  return [
    { path: join(checkout, 'packages', 'util', 'file-operations', 'src', 'index.ts'), layout: 'fileOperation' },
    { path: join(checkout, 'packages', 'fs', 'fs-local', 'src', 'fsio.ts'), layout: 'writeFileAtomic' },
  ]
}
let publicationSource = null
let publicationLayout = null
let publicationCode = null
for (const candidate of publicationCandidates()) {
  try {
    publicationCode = blankLiterals(readFileSync(candidate.path, 'utf8'))
    publicationSource = candidate.path
    publicationLayout = candidate.layout
    break
  } catch {
    /* try the next generation's path */
  }
}
/**
 * The two assertions the publication-sequence arm evaluates, named here so the SKIP
 * below can say exactly what did not run (the house SKIP rule) and the tail can count
 * them: the SKIP used to increment by ONE while the else branch evaluated TWO, so a
 * reader could not size what went unmeasured and the tail under-reported it.
 */
const PUBLICATION_CHECKS = [
  'the publication creates the target directory before anything else, where no catch can swallow its failure',
  'the sequence that try guards is the staging one (staging dir, then a rename onto the target)',
]
if (publicationCode === null) {
  // A missing development checkout is REPORTED and the suite's exit code says so: a
  // green aggregate must not hide a pin that never ran (see the tail). A FAIL would
  // be wrong the other way — the sibling suites treat this same missing artifact as
  // exit 2, not as a red machine.
  skip(PUBLICATION_CHECKS.length)
  console.log(`  SKIP  the publication sequence is pinned structurally — ${publicationSource} not readable (set DSH_CHECKOUT, or place the harness checkout beside this repo)`)
  console.log(`        NOT EVALUATED (${PUBLICATION_CHECKS.length} checks): ${PUBLICATION_CHECKS.map((label) => `"${label}"`).join('; ')}`)
  console.log('        Remedy: set DSH_CHECKOUT to the harness checkout, or place it beside this repo, then re-run.')
} else {
  // The two layouts spell the same three facts differently; everything the pins
  // assert is about the FACTS, so each layout contributes its own spellings rather
  // than the pins carrying one generation's identifiers.
  //
  //   fact                fsio.ts (≤0.2.3-alpha.3)        file-operations (0.2.3-alpha.4+)
  //   enclosing function  `export async function          `const publish = async (`
  //                        writeFileAtomic(`
  //   parent-binding line `const directory =               `const directory = P.dirname(path)`
  //                        dirname(absolutePath)`
  //   the mkdir call      `mkdir(directory, …)`            `fs.mkdir(directory, …)`
  //   the staging rename  `await rename(tempPath,          `await fs.rename(tempPath, path)`
  //                        absolutePath)`
  const shape = publicationLayout === 'fileOperation'
    ? {
      functionStart: publicationCode.indexOf('const publish = async ('),
      anchor: publicationCode.indexOf('const directory = P.dirname(path)'),
      callText: 'fs.mkdir(directory, { recursive: true })',
      stagingBody: ['fs.mkdir(stagingDir, { mode: 0o700 })', 'await fs.rename(tempPath, path)'],
    }
    : {
      functionStart: publicationCode.indexOf('export async function writeFileAtomic('),
      anchor: publicationCode.indexOf('const directory = dirname(absolutePath)'),
      callText: 'mkdir(directory, { recursive: true })',
      stagingBody: ['mkdir(stagingDir, { mode: 0o700 })', 'await rename(tempPath, absolutePath)'],
    }
  const { functionStart, anchor, callText } = shape
  const createDirectory = publicationCode.indexOf(callText, functionStart === -1 ? 0 : functionStart)
  const callEnd = createDirectory === -1 ? -1 : createDirectory + callText.length
  // The call must be awaited and must NOT be reachable by any catch that could swallow
  // its rejection. TWO generations of the same guarantee are accepted, because the host
  // changed the spelling without changing the behaviour (see the header):
  //   * BARE — `await mkdir(…)` with no try/catch in the enclosing window.
  //   * GUARDED — `try { await mkdir(…) } catch (error) { throw … }`, where the catch
  //     body is ONLY a throw. A guard that wraps AND rethrows still aborts the
  //     publication at the same point; a guard whose catch returns, logs on, assigns a
  //     value or falls through is a swallow and must redden this.
  // Four spans reject a swallow in either generation:
  //   * `head` — the token immediately before the call must be `await`. A promise
  //     created OUTSIDE a guard and awaited INSIDE one (`const p = mkdir(…)` followed
  //     by `try { await p } catch {}`) is created by a call whose `head` is `=`, and
  //     no window measured from the call's own line can see the swallow.
  //   * `tail` — nothing but blank, a `;` — or, in the GUARDED generation, the guard's
  //     own `}` followed by that catch — may follow the call on its line. A
  //     `.catch(() => {})` / `.then(undefined, …)` chain is rejected even though it
  //     contains no try/catch token at all. Comments and string bodies are blanked, so
  //     a trailing comment reads as blank and is allowed.
  //   * `beforeCreate` — no try/catch anywhere between the function's opening and the
  //     call, whatever order the statements are in. (A window measured from the
  //     `const directory` line alone misses a try opened BEFORE that line with its
  //     catch after the call: the guard precedes the anchor, the staging try is still
  //     later, and the failure is swallowed while the directory has already been
  //     created at the link's target.)
  //   * `toNextTry` — no try/catch between the call and the next `try {` either: that
  //     immediate span is where a deferred await's guard sits.
  // What this does NOT establish: that the call is the real `mkdir` (a shadowed
  // binding would be a different defect), or that the caller does not swallow the
  // function's own rejection. Both are outside a structural pin.
  const head = createDirectory === -1 ? '' : publicationCode.slice(Math.max(0, createDirectory - 8), createDirectory)
  const lineEnd = callEnd === -1 ? -1 : publicationCode.indexOf('\n', callEnd)
  const tail = lineEnd === -1 ? null : publicationCode.slice(callEnd, lineEnd)
  /**
   * The catch block that closes the call, and where it ends, or null.
   *
   * The call's own statement must be followed by nothing but blank, optional `;`s, and
   * the brace that closes the enclosing block — then a catch. Blank INCLUDES newlines, so
   * the one-line spelling the host uses today and the multi-line spelling a formatter
   * would produce are the SAME shape here; anything else between the call and the catch
   * (an assignment, a second statement) stops the match, which is what keeps an
   * unrelated catch further down the function from being read as this call's guard.
   * @param {string} text - the blanked source, starting at the call.
   * @returns {{body: string, rethrows: boolean, length: number}|null} the catch body,
   *   whether every one of its statements throws, and where the whole guard ends.
   */
  function catchOf(text) {
    const match = /^[;\s]*\}\s*catch\s*(?:\([^)]*\))?\s*\{/u.exec(text)
    if (match === null) return null
    const bodyStart = match[0].length
    let depth = 1
    let index = bodyStart
    while (index < text.length && depth > 0) {
      if (text[index] === '{') depth += 1
      else if (text[index] === '}') depth -= 1
      index += 1
    }
    if (depth !== 0) return null
    const body = text.slice(bodyStart, index - 1)
    // EVERY statement in the body must be a throw. Splitting on ';' keeps a statement
    // after a nested block visible, so `if (x) { throw e } return` is not a rethrow —
    // it can fall through and the publication continues.
    const statements = body.split(';').map((part) => part.trim()).filter((part) => part !== '')
    const rethrows = statements.length > 0 && statements.every((part) => /^throw\b/u.test(part))
    return { body, rethrows, length: index }
  }
  const afterCall = callEnd === -1 ? '' : publicationCode.slice(callEnd)
  const catchBlock = callEnd === -1 ? null : catchOf(afterCall)
  const guardedGeneration = catchBlock !== null && guardStartOf() !== -1
  /**
   * Where the `try {` that wraps ONLY this call opens, or -1.
   *
   * Nothing but blank and the call's own `await` may sit between the two, so a try that
   * opened earlier with other statements in it is a different shape — the one
   * `beforeCreate` rejects — and is not read as this call's guard.
   * @returns {number} the offset of the wrapping `try {`, or -1.
   */
  function guardStartOf() {
    if (createDirectory === -1) return -1
    const opened = publicationCode.lastIndexOf('try {', createDirectory)
    if (opened === -1) return -1
    if (!/^\s*await\s*$/u.test(publicationCode.slice(opened + 'try {'.length, createDirectory))) return -1
    return opened
  }
  const bareGeneration = catchBlock === null && tail !== null && /^[;\s]*$/u.test(tail)
  /**
   * The span the ACCEPTED guard occupies, or null when the call is not guarded.
   *
   * It must close ON the catch read above, not merely somewhere before it: the gap
   * between the call and that catch's opening brace is blank by construction, so a
   * guard accepted here is exactly `try { await mkdir(…) } catch (…) { <rethrow only> }`.
   */
  const guardOpen = guardedGeneration ? guardStartOf() : -1
  const catchOpensAt = catchBlock === null ? -1 : afterCall.indexOf('} catch')
  const guardSpan = guardOpen === -1 || catchBlock === null || catchOpensAt === -1
    ? null
    : { from: guardOpen, to: callEnd + catchOpensAt + catchBlock.length }
  // The windows are read from a copy with the ACCEPTED guard blanked out: that guard is
  // what this check accepts, and leaving it in would make the guarded generation fail
  // the very scan that rejects an unrelated guard placed before the call. Offsets are
  // preserved, so `guarded` and every other index still refer to the real source.
  const scanCode = guardSpan === null
    ? publicationCode
    : publicationCode.slice(0, guardSpan.from)
      + ' '.repeat(guardSpan.to - guardSpan.from)
      + publicationCode.slice(guardSpan.to)
  const beforeCreate = functionStart === -1 || createDirectory === -1 ? '' : scanCode.slice(functionStart, createDirectory)
  const guarded = publicationCode.indexOf('try {', callEnd === -1 ? 0 : callEnd)
  const toNextTry = callEnd === -1 || guarded === -1 ? '' : scanCode.slice(callEnd, guarded)
  check(PUBLICATION_CHECKS[0],
    functionStart !== -1 && anchor !== -1 && createDirectory !== -1 && callEnd !== -1 && guarded !== -1
      && anchor < createDirectory && callEnd < guarded
      && /await\s+$/u.test(head)
      && (bareGeneration || (guardedGeneration && catchBlock.rethrows))
      && !/\btry\b|\bcatch\b/u.test(beforeCreate)
      && !/\btry\b|\bcatch\b/u.test(toNextTry),
    `function=${functionStart} anchor=${anchor} mkdir=${createDirectory} callEnd=${callEnd} try=${guarded}`
      + ` head=${JSON.stringify(head)} tail=${JSON.stringify(tail)}`
      + ` generation=${bareGeneration ? 'bare' : guardedGeneration ? `guarded/rethrows=${catchBlock.rethrows}` : 'unrecognised'} guard=${guardSpan === null ? 'none' : `${guardSpan.from}-${guardSpan.to}`}`
      + ` before=${JSON.stringify(beforeCreate.slice(-60))} toNextTry=${JSON.stringify(toNextTry.slice(-60))}`
      + ` (${publicationSource})`)
  // Bounded to the guarded region itself — from that try to the function's closing
  // brace — and not to the whole file: what it establishes is that the sequence this
  // try guards IS the staging one. It does NOT establish that no other code path can
  // reach those calls.
  const guardedEnd = guarded === -1 ? -1 : publicationCode.indexOf('\n}\n', guarded)
  const guardedBody = guarded === -1 || guardedEnd === -1 ? '' : publicationCode.slice(guarded, guardedEnd)
  check(PUBLICATION_CHECKS[1],
    shape.stagingBody.every((fragment) => guardedBody.includes(fragment)),
    `guarded region ${guardedBody.length} chars at ${guarded} (${publicationSource}) — expected ${JSON.stringify(shape.stagingBody)}`)
}

// The reason containment runs in the HOST namespace: in the Linux namespace
// this target's path is <fixture>/src/main.py — identical spelling, different
// distribution. Only the UNC prefix tells them apart.
//
// The second distribution is resolved from the MACHINE, never named here. A
// hardcoded name makes this pin depend on the machine that happens to have that
// name and compare nothing at all anywhere else — and a pin whose subject does
// not exist asserts nothing, so a machine with no second share cannot evaluate
// ANY of the assertions below.
//
// The owner ruled that this is a SKIP rather than a FAIL: a missing precondition,
// not a broken fence. The SKIP is LOUD because it is quieter than the FAIL it
// replaces — every unevaluated assertion is named one by one, the count reaches the
// tail, and the suite exits 2, which `verify-all` shows as SKIP rather than as PASS —
// so a green aggregate cannot imply the fence's cross-distribution coverage was
// established. What the branch refuses is "disclosed and green": the class this
// whole effort exists to remove, and before this change a real one-distribution
// machine could never report anything but red.
//
// Only this family is skipped. Every assertion that needs no second share still
// runs and is printed, and the branch is taken only when there is no second share
// to compare against at all: a resolved distribution whose share does not answer is
// the same missing precondition — the reason names which — rather than a fence
// defect. The report's content is pinned by `scripts/verify-fs-fence-skip.mjs`,
// which forces this branch on every machine and proves the class with a second
// share present still runs all four assertions.

/**
 * The assertions the cross-distribution family evaluates.
 *
 * ONE list for both jobs: these labels are what the checks below PRINT when a second
 * share answers, and what the SKIP names when none does — so the list inside the SKIP
 * cannot drift from what actually did not run. A prose sentence ("the two
 * cross-distribution assertions", the text this branch used to print) counted them
 * wrongly and named none of them.
 */
const CROSS_DISTRO_CHECKS = {
  foreignLexical: 'a same-spelled path of ANOTHER distribution is lexically outside',
  foreignDenied: 'the cross-distribution target is denied by the full check too',
  foreignSharedRoot: 'a cross-distribution target is refused under a root whose identity it SHARES',
  sameDistroAlias: 'a case-variant spelling of the SAME distribution is still contained',
}

let otherDistro = ''
let otherProblem = ''
try {
  const resolved = resolveOtherDistro(distro)
  if (resolved === undefined) otherProblem = `no distribution other than "${distro}" is installed`
  // An EMPTY override is not a second share either, and it used to fail the
  // precondition with a detail that named nothing at all.
  else if (resolved.trim() === '') otherProblem = 'DSH_WSL_OTHER_DISTRO is set to an empty value, so no second share is named'
  else if (resolved.toLowerCase() === distro.toLowerCase()) otherProblem = `the resolved second distribution is "${distro}" itself, so there is nothing to compare against`
  else otherDistro = resolved
} catch (error) {
  otherProblem = String(error?.message ?? error)
}
const otherShare = otherDistro === '' ? '' : joinWslUnc(otherDistro, fixtureParentLinux)
const otherReachable = otherShare !== '' && existsSync(otherShare)
if (!otherReachable) {
  // The SKIP must always name its precondition: a resolver that failed without a
  // message, and a resolved share that does not answer, must not produce a
  // reasonless SKIP.
  const reason = otherProblem.trim() !== ''
    ? otherProblem
    : `${otherShare} does not exist, so the second distribution's share did not answer`
  console.log(`  SKIP  the cross-distribution assertions — no second share to compare against: ${reason}`)
  // Every label is interpolated from CROSS_DISTRO_CHECKS: prose that merely DESCRIBES
  // the four would drift the moment one of them is reworded, and the reader of a SKIP
  // has no other way to know what did not run.
  console.log(`        NOT EVALUATED (${Object.keys(CROSS_DISTRO_CHECKS).length} checks, every label from CROSS_DISTRO_CHECKS): ${Object.values(CROSS_DISTRO_CHECKS).map((label) => `"${label}"`).join('; ')}`)
  console.log('        Unestablished: whether containment refuses a same-spelled path of a FOREIGN')
  console.log('        distribution — the reason this comparison runs in the host namespace, and the')
  console.log('        distribution binding (lib/wsl/fence.js) that closes the share-identity collision')
  console.log('        verify-9p.mjs records. No other check in this suite covers it.')
  console.log('        Remedy: install a second WSL distribution, or point DSH_WSL_OTHER_DISTRO at one this machine already has (wsl.exe -l -q).')
  skip(Object.keys(CROSS_DISTRO_CHECKS).length)
} else {
  const crossDistro = joinWslUnc(otherDistro, `${fixtureLinux}/src/main.py`)
  check(CROSS_DISTRO_CHECKS.foreignLexical,
    isLexicallyUnderHost(crossDistro, root) === false,
    `${crossDistro} vs ${root}`)
  // This denial USED to be the identity walk's doing: the root exists (the
  // precondition above), and the target's ancestors on the other share — /tmp and
  // the share root — are real directories, so the comparison was against real
  // foreign inodes rather than against nothing. It is now the DISTRIBUTION
  // BINDING's, which refuses a foreign target before any stat. The fixture root
  // still matters (it is what made the pre-binding behaviour a real comparison
  // instead of a missing-root short-circuit), and the check below is the one that
  // proves WHICH of the two answered.
  check(CROSS_DISTRO_CHECKS.foreignDenied,
    await isUnderHost(crossDistro, root) === false,
    `${crossDistro} vs ${root}`)

  // The assertion this task exists for, and the one the previous task measured and
  // deliberately left unwritten: a root whose identity is SHARED with the other
  // share. The distribution's /tmp is such a root — `workspace-write`
  // ALWAYS grants it (writableHostRootsFor) — and F3 measured both shares
  // reporting the SAME (dev,ino) for it (dev 0, ino 1). Reaching the walk with
  // this pair therefore AUTHORIZES a foreign path: measured before the fix,
  //   isUnderHost('\\wsl.localhost\<other>\tmp\x', '\\wsl.localhost\<distro>\tmp') === true.
  // Task 4 wrote neither expectation — `true` pins a false containment as correct
  // behaviour, and `false` was a check that could not pass until the fence bound
  // the walk to the distribution. `false` is the honest expectation, and it is
  // what makes this check the proof that the walk is NOT REACHED: a denial here
  // cannot come from the identity comparison, because the identity comparison is
  // exactly what authorizes it.
  const sharedTmpIdentity = (() => {
    try {
      const here = statSync(canonicalHostPath(joinWslUnc(distro, '/tmp')), { bigint: true })
      const there = statSync(canonicalHostPath(joinWslUnc(otherDistro, '/tmp')), { bigint: true })
      return here.dev === there.dev && here.ino === there.ino
    } catch {
      return false
    }
  })()
  const foreignProbe = joinWslUnc(otherDistro, '/tmp/dsh-fence-probe.txt')
  check(CROSS_DISTRO_CHECKS.foreignSharedRoot,
    await isUnderHost(foreignProbe, canonicalHostPath(joinWslUnc(distro, '/tmp'))) === false,
    `${foreignProbe} vs ${distro} /tmp — the two shares collide on this host: ${sharedTmpIdentity}`
      + (sharedTmpIdentity
        ? ' (the walk alone AUTHORIZES this target, so the denial is the binding)'
        : ' (no collision on this host, so the walk would deny it too)'))

  // The control the binding cannot do without: a case-variant spelling of the SAME
  // distribution must stay contained. Windows folds the UNC host and the
  // distribution segment (isLexicallyUnderHost), so `wsl$` with an upper-cased
  // distro is the same share — a binding that compared the segment case-SENSITIVELY
  // would refuse a legitimate target, which is worse than the defect it closes.
  // The `wsl$` host keeps the lexical fast path out of it, so the walk is what
  // answers (measured true before the fix).
  const sameDistroAlias = `\\\\wsl$\\${distro.toUpperCase()}\\tmp\\dsh-fence-probe.txt`
  check(CROSS_DISTRO_CHECKS.sameDistroAlias,
    isLexicallyUnderHost(sameDistroAlias, canonicalHostPath(joinWslUnc(distro, '/tmp'))) === false
      && await isUnderHost(sameDistroAlias, canonicalHostPath(joinWslUnc(distro, '/tmp'))) === true,
    sameDistroAlias)
}

console.log('\nidentity fallback and missing roots')
check('a missing root contains nothing', await isUnderHost(inside, joinWslUnc(distro, '/no/such/root')) === false)
// A real NEGATIVE: an existing root that genuinely does not contain the target.
// (The previous expectation compared the result against the same lexical test it
// already implied, so it asserted false === false and could never fail.) The
// target must be unrelated to that root — `inside` lives under the
// distribution's /tmp now, so it would be contained by the lexical fast path
// alone and the assertion would fail for a fixture reason.
const unrelated = canonicalHostPath(joinWslUnc(distro, '/usr'))
check('an existing real root does not contain an unrelated path',
  await isUnderHost(unrelated, canonicalHostPath(joinWslUnc(distro, '/tmp'))) === false,
  `${unrelated} vs the distribution's /tmp`)

// POSITIVE coverage for the stat-identity fallback. Every other expectation in
// this file is satisfied by the lexical fast path alone, so deleting the walk
// entirely left the whole suite green. The `wsl$` spelling is a different STRING
// for the same object (verify-9p pins that (dev,ino) is stable across the two
// spellings), so it is NOT lexically under the root and can only be contained by
// the identity walk.
const aliasTmp = `\\\\wsl$\\${distro}\\tmp`
const realTmp = canonicalHostPath(joinWslUnc(distro, '/tmp'))
// The alias arm needs BOTH spellings to reach the same real object, which only
// happens on a host where `\\wsl$\<distro>` resolves — i.e. Windows with that
// distribution running. Elsewhere there is nothing to compare, so the row is
// skipped rather than reported as a defect in the walk.
if (!existsSync(realTmp)) {
  skip(1)
  console.log(`  SKIP  the wsl$ alias arm needs a resolvable \\\\wsl$\\${distro} share, which this host does not expose (${realTmp})`)
} else {
  check('the identity walk contains the same object under its wsl$ alias',
    isLexicallyUnderHost(aliasTmp, realTmp) === false && await isUnderHost(aliasTmp, realTmp) === true,
    `${aliasTmp} vs ${realTmp}`)
}

console.log('\nwritable-root derivation')
// The workspace root is the fixture root, and it EXISTS: an uncreated spelling
// makes canonicalHostPath return it unchanged, so the containment pins below
// (including the drive-root one) would pass without the walk running.
const workspaceRoot = root
const roots = writableHostRootsFor({ mode: 'workspace-write', workspaceRoot }, distro)
check('workspace-write grants exactly the workspace root, the distribution tmp, and the Windows temp', roots.length === 3, roots)
check('the workspace root is canonical and present', roots.some((entry) => entry.toLowerCase() === canonicalHostPath(workspaceRoot).toLowerCase()), roots)
check('the distribution tmp is granted', roots.includes(canonicalHostPath(joinWslUnc(distro, '/tmp'))), roots)
check('the Windows temp dir is granted', roots.includes(canonicalHostPath(tmpdir())), roots)
check('a write into the Windows temp is contained (the /mnt/<drive> direction)',
  await isUnderHost(canonicalHostPath(tmpdir()) + '\\dsh-fence-probe.txt', canonicalHostPath(tmpdir())) === true)
check('deduplication: an identical workspace root collapses', writableHostRootsFor({ mode: 'workspace-write', workspaceRoot: joinWslUnc(distro, '/tmp') }, distro).length === 2,
  writableHostRootsFor({ mode: 'workspace-write', workspaceRoot: joinWslUnc(distro, '/tmp') }, distro))
check('read-only grants nothing', writableHostRootsFor({ mode: 'read-only', workspaceRoot }, distro).length === 0)
check('danger-full-access grants nothing through this derivation', writableHostRootsFor({ mode: 'danger-full-access', workspaceRoot }, distro).length === 0)
check('an unknown mode grants nothing (fail-closed)', writableHostRootsFor({ mode: 'something-else', workspaceRoot }, distro).length === 0)
check('a missing workspaceRoot is tolerated, not fatal', writableHostRootsFor({ mode: 'workspace-write' }, distro).length === 2,
  writableHostRootsFor({ mode: 'workspace-write' }, distro))

// And the direction the fence exists for: a write that reaches /mnt/c from a
// WSL session whose workspace is inside the distribution must be outside. The
// root exists (the fixture above), so the walk runs and compares the drive
// root's real identity before denying — with a missing root this pin passed
// without comparing anything either.
console.log('\nthe hole the fence closes')
const mntC = 'C:\\'
check('a drive root is not contained by a WSL workspace', await isUnderHost(mntC, canonicalHostPath(workspaceRoot)) === false)

// A skip is a check that did not run, and reporting it as a pass would make the
// suite's green meaningless exactly when the checkout is wrong (the sibling suites'
// ruling, applied here): it gets its own exit code (2), which `verify-all` shows as
// SKIP — instead of a green suite with a pin silently absent, and instead of a red
// machine that merely has no harness checkout.
if (checker.failures > 0) console.log(`\n${checker.failures} CHECK(S) FAILED${checker.skipped === 0 ? '' : `, ${checker.skipped} CHECK(S) SKIPPED`}`)
else if (checker.skipped > 0) console.log(`\nEVERY CHECK THAT COULD RUN PASSED, ${checker.skipped} CHECK(S) SKIPPED — exit 2, so verify-all reports this suite as SKIP`)
else console.log('\nALL CHECKS PASSED')
process.exitCode = checker.failures > 0 ? 1 : checker.skipped > 0 ? 2 : 0