// core/errors.js — typed error kinds shared by every hangar module.
//
// House pattern: IIFE assigning to root.HangarXxx with a dual module.exports so
// the pure logic is directly loadable by `node --test` without a DOM.
//
// The whole point of this module is that a failure becomes an ACTION in the UI,
// not a toast. `kind` drives which remediation the user is offered, so kinds are
// deliberately narrow and exhaustive rather than free-form strings.
'use strict';
(function (root) {
    // Exhaustive set. Anything unmapped becomes UNKNOWN — never a silent success.
    const KIND = {
        OK: 'OK',
        GENERIC: 'GENERIC',
        GO_RUNTIME: 'GO_RUNTIME',
        READ_ERRORS: 'READ_ERRORS',
        REPO_MISSING: 'REPO_MISSING',
        REPO_LOCKED: 'REPO_LOCKED',
        WRONG_PASSWORD: 'WRONG_PASSWORD',
        CANCELLED: 'CANCELLED',
        NO_SPACE: 'NO_SPACE',
        NETWORK: 'NETWORK',
        // A cloud destination whose OAuth authorisation has lapsed: the refresh
        // token expired, was revoked, or (Box) timed out after 60 days of
        // inactivity. Deliberately its own kind rather than a flavour of NETWORK
        // or GENERIC, because it is the only failure here that a user can fix
        // completely in two minutes — and because retrying it, which is what
        // NETWORK invites, will fail every night until someone re-authorises.
        AUTH_EXPIRED: 'AUTH_EXPIRED',
        // Cockpit is running this page with limited access, so every read of
        // /etc/hangar is refused. Its own kind because it is indistinguishable
        // from "nothing is configured yet" at the call site, and reporting it as
        // that told a user with a working repository that they had none — the
        // worst possible lie for a backup tool to tell.
        ADMIN_REQUIRED: 'ADMIN_REQUIRED',
        UNKNOWN: 'UNKNOWN'
    };

    // READ_ERRORS is deliberately not fatal: restic exit 3 means the snapshot was
    // written but some files could not be read. Reporting that as "failed" would
    // train users to ignore real failures.
    const NON_FATAL = new Set([KIND.OK, KIND.READ_ERRORS, KIND.CANCELLED]);

    // Remediation offered in the UI for each kind. `null` means "no one-click fix".
    const REMEDIATION = {
        [KIND.REPO_LOCKED]: 'unlock',
        [KIND.WRONG_PASSWORD]: 'reprompt',
        [KIND.REPO_MISSING]: 'init',
        [KIND.READ_ERRORS]: 'list-unreadable',
        [KIND.NO_SPACE]: 'free-space',
        [KIND.NETWORK]: 'retry',
        // AUTH_EXPIRED is fatal — the backup did not happen — but it is the most
        // recoverable failure hangar has, so the remediation carries more weight
        // than the severity: the user signs in again and the next run works.
        // Note this is NOT 'retry': re-running a backup against a destination
        // whose token has expired fails identically, every night, in silence.
        [KIND.AUTH_EXPIRED]: 'reauthorize',
        // Not 'retry': the next read is refused exactly like the last one until
        // the user turns on administrative access in Cockpit's own header.
        [KIND.ADMIN_REQUIRED]: 'grant-access'
    };

    function create(kind, message, detail) {
        const e = new Error(message || kind);
        e.name = 'HangarError';
        e.kind = KIND[kind] ? kind : KIND.UNKNOWN;
        e.detail = detail === undefined ? null : detail;
        e.fatal = !NON_FATAL.has(e.kind);
        e.remediation = REMEDIATION[e.kind] || null;
        return e;
    }

    function isHangarError(e) {
        return !!e && e.name === 'HangarError' && typeof e.kind === 'string';
    }

    function isFatal(e) {
        if (!isHangarError(e)) return true;   // unknown failures are fatal by default
        return e.fatal;
    }

    function remediationFor(e) {
        return isHangarError(e) ? e.remediation : null;
    }

    // ---- console / runtime error capture (for Settings -> Debug) ----------

    const MAX_CONSOLE_ERRORS = 200;
    const consoleErrors = [];
    let nextErrorId = 1;
    let captureInstalled = false;
    let forwardingError = false;

    function redactText(text) {
        const S = root.HangarSecrets;
        if (S && typeof S.redact === 'function') {
            try { return S.redact(text); } catch (_e) { /* fall through */ }
        }
        return text;
    }

    function formatConsoleArg(arg) {
        if (arg === null) return 'null';
        if (arg === undefined) return 'undefined';
        if (typeof arg === 'string') return arg;
        if (arg instanceof Error) {
            const head = (arg.name || 'Error') + (arg.message ? ': ' + arg.message : '');
            return head;
        }
        if (typeof arg === 'object') {
            if (typeof arg.message === 'string' && arg.message !== '') {
                const prefix = typeof arg.name === 'string' && arg.name ? arg.name + ': ' : '';
                const problem = typeof arg.problem === 'string' && arg.problem ? ' (' + arg.problem + ')' : '';
                return prefix + arg.message + problem;
            }
            try { return JSON.stringify(arg); } catch (_e) { /* circular */ }
        }
        try { return String(arg); } catch (_e) { return '[unprintable]'; }
    }

    function extractStack(args) {
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a && typeof a === 'object' && typeof a.stack === 'string' && a.stack.trim() !== '')
                return a.stack.trim();
        }
        return '';
    }

    function notifyConsoleError(entry) {
        if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function') {
            try {
                root.dispatchEvent(new root.CustomEvent('hangar:console-error', { detail: entry }));
            } catch (_e) { /* ignore dispatch errors in synthetic environments */ }
        }
    }

    function recordConsoleError(source, args, opts) {
        const list = Array.isArray(args) ? args : [args];
        const o = opts || {};
        const message = redactText(list.map(formatConsoleArg).filter(Boolean).join(' ') || 'Unknown error');
        const stack = redactText(o.stack !== undefined ? String(o.stack || '') : extractStack(list));
        const entry = {
            id: nextErrorId++,
            time: typeof o.time === 'string' && o.time ? o.time : new Date().toISOString(),
            source: String(source || 'console.error'),
            message: message,
            stack: stack
        };
        consoleErrors.push(entry);
        if (consoleErrors.length > MAX_CONSOLE_ERRORS)
            consoleErrors.splice(0, consoleErrors.length - MAX_CONSOLE_ERRORS);
        notifyConsoleError(entry);
        return entry;
    }

    function logPluginError(context, err) {
        const label = context ? '[hangar:' + context + ']' : '[hangar]';
        const args = err === undefined ? [label] : [label, err];
        const entry = recordConsoleError('plugin', args);
        if (typeof root.document !== 'undefined' && root.console && typeof root.console.error === 'function') {
            forwardingError = true;
            try {
                root.console.error.apply(root.console, args);
            } finally {
                forwardingError = false;
            }
        }
        return entry;
    }

    function getConsoleErrors() {
        return consoleErrors.slice();
    }

    function clearConsoleErrors() {
        consoleErrors.length = 0;
        notifyConsoleError(null);
    }

    function formatConsoleErrors(entries) {
        const list = Array.isArray(entries) ? entries : consoleErrors;
        if (!list.length) return 'No console errors captured in this session.';
        return list.map(function (e) {
            const header = '[' + (e.time || 'unknown') + '] [' + (e.source || 'console.error') + '] ' + (e.message || '');
            return e.stack ? header + '\n' + e.stack : header;
        }).join('\n\n') + '\n';
    }

    function installConsoleCapture(target) {
        const host = target || root;
        if (!host) return function () {};
        if (host === root && captureInstalled) return function () {};

        const con = host.console;
        const origError = con && typeof con.error === 'function' ? con.error : null;
        let wrappedError = null;

        if (origError) {
            wrappedError = function () {
                const args = Array.prototype.slice.call(arguments);
                if (!forwardingError) recordConsoleError('console.error', args);
                return origError.apply(con, args);
            };
            con.error = wrappedError;
        }

        const onError = function (ev) {
            const err = ev && ev.error;
            const msg = (ev && ev.message) || (err && err.message) || 'Uncaught error';
            const loc = ev && ev.filename ? ' (' + ev.filename + (ev.lineno ? ':' + ev.lineno : '') + ')' : '';
            recordConsoleError('window.error', [msg + loc], {
                stack: err && err.stack ? err.stack : ''
            });
        };

        const onRejection = function (ev) {
            const reason = ev && ev.reason;
            recordConsoleError('unhandledrejection',
                reason !== undefined ? [reason] : ['Unhandled promise rejection']);
        };

        if (typeof host.addEventListener === 'function') {
            host.addEventListener('error', onError);
            host.addEventListener('unhandledrejection', onRejection);
        }

        if (host === root) captureInstalled = true;

        return function uninstall() {
            if (origError && con && con.error === wrappedError) con.error = origError;
            if (typeof host.removeEventListener === 'function') {
                host.removeEventListener('error', onError);
                host.removeEventListener('unhandledrejection', onRejection);
            }
            if (host === root) captureInstalled = false;
        };
    }

    if (typeof root.window !== 'undefined' && typeof root.document !== 'undefined') {
        installConsoleCapture(root);
    }

    const HangarErrors = {
        KIND, NON_FATAL, REMEDIATION, MAX_CONSOLE_ERRORS,
        create, isHangarError, isFatal, remediationFor,
        formatConsoleArg, recordConsoleError, logPluginError,
        getConsoleErrors, clearConsoleErrors, formatConsoleErrors,
        installConsoleCapture
    };
    root.HangarErrors = HangarErrors;
    if (typeof module !== 'undefined' && module.exports) module.exports = HangarErrors;
})(typeof window !== 'undefined' ? window : globalThis);
