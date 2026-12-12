/**
 * Typed failures the world probes raise.
 *
 * The route must turn a failure into a browser code WITHOUT reading a message: the
 * message may carry wsl.exe stderr and resolved paths, and matching on it is how a
 * wording change becomes a routing bug. These codes are the domain facts; the
 * protocol catalog owns the wire vocabulary the browser sees.
 *
 * It also owns {@link failureMessage}, the one place a WRAPPED failure is unwrapped:
 * an event dispatch reports the listener's real reason inside a container, and a
 * reader that stops at the outer message reports the transport instead of the cause.
 * @module dsh-wsl-desktop/wsl/errors
 */

/** The domain codes a `WslDomainError` may carry. */
export const DOMAIN_CODES = Object.freeze([
  'distro-unreachable',
  'user-unknown',
  'path-not-found',
  'path-not-directory',
  'path-denied',
])

/**
 * The most specific message a failure carries.
 *
 * A host that dispatches an event to several listeners cannot let one listener's
 * throw decide the shape of the failure — one listener failing must not stop the
 * others — so it reports them TOGETHER and the callee only sees a container. Since
 * DSH 0.2.3-alpha.4 (`ctx.emit()`, upgrade-guide `cordis-emit-error-isolation`) that
 * container is an `AggregateError` whose message is fixed spelling
 * (`one or more listeners of event "<name>" failed`) and whose `errors` holds the
 * throws in listener order.
 *
 * Reading `.message` of such a container therefore reports the DISPATCH, not the
 * reason. That is not a wording nicety: a guard that refused correctly ("close the
 * persistent terminal session first") and an unrelated listener crash ("the agent
 * fiber is dead") both read as the same sentence, so the evidence cannot tell a
 * working guard from a broken one. Measured on 0.3.0-alpha.1: the sandbox-mode
 * refusal reached the selftest as the fixed sentence while the guard had fired.
 *
 * The shape is detected on `errors` rather than on `instanceof AggregateError`,
 * because the throw crosses a plugin boundary and a container built by another copy
 * of the runtime is the same container while failing an `instanceof` test. Every
 * cause is joined, in listener order, so one message never hides another.
 * @param {unknown} error - the failure as caught.
 * @returns {string} the causes' messages, or the failure's own message.
 */
export function failureMessage(error) {
  const one = (value) => (value instanceof Error ? value.message : String(value))
  if (error !== null && typeof error === 'object'
    && Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.map(one).join('; ')
  }
  return one(error)
}


/**
 * A failure with a machine-readable domain code.
 */
export class WslDomainError extends Error {
  /**
   * @param {string} code - one of {@link DOMAIN_CODES}.
   * @param {string} message - the host-side diagnostic (never sent to the browser).
   * @param {{ cause?: unknown }} [options] - the underlying failure.
   */
  constructor(code, message, options = {}) {
    if (!DOMAIN_CODES.includes(code)) {
      throw new Error(`wsl: unknown domain code ${JSON.stringify(code)}`)
    }
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'WslDomainError'
    this.code = code
  }
}
