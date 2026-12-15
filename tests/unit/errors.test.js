// Unit tests for js/core/errors.js — the typed-error contract every module relies on.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../../js/core/errors.js');

test('KIND is exhaustive and self-consistent', () => {
    const expected = ['OK', 'GENERIC', 'GO_RUNTIME', 'READ_ERRORS', 'REPO_MISSING',
        'REPO_LOCKED', 'WRONG_PASSWORD', 'CANCELLED', 'NO_SPACE', 'NETWORK',
        'AUTH_EXPIRED', 'ADMIN_REQUIRED', 'UNKNOWN'];
    assert.deepEqual(Object.keys(E.KIND).sort(), expected.slice().sort());
    // Every key maps to itself — callers pass kind strings around freely.
    for (const k of Object.keys(E.KIND)) assert.equal(E.KIND[k], k);
});

test('create() produces a HangarError carrying kind, detail and fatality', () => {
    const e = E.create('REPO_LOCKED', 'locked', { repo: 'main' });
    assert.equal(e.name, 'HangarError');
    assert.equal(e.kind, 'REPO_LOCKED');
    assert.deepEqual(e.detail, { repo: 'main' });
    assert.ok(e instanceof Error);
    assert.equal(e.fatal, true);
});

test('create() falls back to UNKNOWN for an unrecognised kind', () => {
    const e = E.create('NOT_A_REAL_KIND', 'x');
    assert.equal(e.kind, 'UNKNOWN');
});

test('create() defaults message to the kind and detail to null', () => {
    const e = E.create('NETWORK');
    assert.equal(e.message, 'NETWORK');
    assert.equal(e.detail, null);
});

test('READ_ERRORS is non-fatal — a partial backup must not read as failure', () => {
    // This is the single most important behavioural assertion in the module: restic
    // exit 3 means the snapshot WAS written. Treating it as failure trains users to
    // ignore real failures.
    const e = E.create('READ_ERRORS', 'some files unreadable');
    assert.equal(e.fatal, false);
    assert.equal(E.isFatal(e), false);
});

test('CANCELLED and OK are non-fatal; everything else is fatal', () => {
    for (const k of Object.keys(E.KIND)) {
        const e = E.create(k, k);
        const shouldBeFatal = !['OK', 'READ_ERRORS', 'CANCELLED'].includes(k);
        assert.equal(e.fatal, shouldBeFatal, k + ' fatality');
    }
});

test('isFatal() treats non-Hangar errors as fatal by default', () => {
    assert.equal(E.isFatal(new Error('plain')), true);
    assert.equal(E.isFatal(null), true);
    assert.equal(E.isFatal(undefined), true);
    assert.equal(E.isFatal('a string'), true);
    assert.equal(E.isFatal({ kind: 'OK' }), true);   // shape alone is not enough
});

test('isHangarError() only accepts genuine hangar errors', () => {
    assert.equal(E.isHangarError(E.create('OK')), true);
    assert.equal(E.isHangarError(new Error('x')), false);
    assert.equal(E.isHangarError({ name: 'HangarError' }), false);  // missing kind
    assert.equal(E.isHangarError({ name: 'HangarError', kind: 'OK' }), true);
    assert.equal(E.isHangarError(null), false);
    assert.equal(E.isHangarError(0), false);
});

test('remediation maps the kinds the UI can offer a one-click fix for', () => {
    assert.equal(E.create('REPO_LOCKED').remediation, 'unlock');
    assert.equal(E.create('WRONG_PASSWORD').remediation, 'reprompt');
    assert.equal(E.create('REPO_MISSING').remediation, 'init');
    assert.equal(E.create('READ_ERRORS').remediation, 'list-unreadable');
    assert.equal(E.create('NO_SPACE').remediation, 'free-space');
    assert.equal(E.create('NETWORK').remediation, 'retry');
    assert.equal(E.create('AUTH_EXPIRED').remediation, 'reauthorize');
    // No pretend fix for these.
    assert.equal(E.create('GENERIC').remediation, null);
    assert.equal(E.create('GO_RUNTIME').remediation, null);
    assert.equal(E.create('UNKNOWN').remediation, null);
});

// ----------------------------------------------------------- AUTH_EXPIRED

test('AUTH_EXPIRED is fatal — the backup did not happen', () => {
    // The remediation matters more than the severity here, but the severity is
    // still the truth: nothing was written. Reporting it as non-fatal would hide
    // a destination that has silently stopped receiving backups.
    const e = E.create('AUTH_EXPIRED', 'sign-in expired');
    assert.equal(e.fatal, true);
    assert.equal(E.isFatal(e), true);
    assert.equal(E.NON_FATAL.has('AUTH_EXPIRED'), false);
});

test('AUTH_EXPIRED offers reauthorize, and specifically not retry', () => {
    // Retrying a backup whose destination will not authorise fails identically,
    // every night, in a unit nobody reads. That is the failure mode this whole
    // kind exists to end, so the two must never be confused.
    const e = E.create('AUTH_EXPIRED', 'x');
    assert.equal(e.remediation, 'reauthorize');
    assert.notEqual(e.remediation, E.create('NETWORK').remediation);
    assert.equal(E.remediationFor(e), 'reauthorize');
});

test('AUTH_EXPIRED carries its detail like every other kind', () => {
    const e = E.create('AUTH_EXPIRED', 'sign-in expired', { remote: 'gdrive', code: 1 });
    assert.equal(e.kind, 'AUTH_EXPIRED');
    assert.deepEqual(e.detail, { remote: 'gdrive', code: 1 });
    assert.ok(e instanceof Error);
    assert.equal(e.name, 'HangarError');
});

test('every remediation is a distinct slug — a duplicate would route two kinds to one button', () => {
    const slugs = Object.keys(E.REMEDIATION).map((k) => E.REMEDIATION[k]);
    assert.equal(new Set(slugs).size, slugs.length, 'duplicate remediation slug: ' + slugs.join(', '));
    assert.ok(slugs.includes('reauthorize'));
});

test('every remediation belongs to a real kind', () => {
    // A remediation keyed on a kind that does not exist is a button that can
    // never appear, which is the quiet way this table rots.
    for (const k of Object.keys(E.REMEDIATION))
        assert.ok(E.KIND[k], 'remediation for unknown kind ' + k);
});

test('remediationFor() is null for foreign errors', () => {
    assert.equal(E.remediationFor(new Error('x')), null);
    assert.equal(E.remediationFor(null), null);
});

test('detail accepts falsy values without becoming null', () => {
    assert.equal(E.create('GENERIC', 'm', 0).detail, 0);
    assert.equal(E.create('GENERIC', 'm', '').detail, '');
    assert.equal(E.create('GENERIC', 'm', false).detail, false);
});

test('errors are throwable and catchable as ordinary Errors', () => {
    assert.throws(() => { throw E.create('REPO_MISSING', 'no repo'); }, (err) => {
        return err instanceof Error && err.kind === 'REPO_MISSING' && err.message === 'no repo';
    });
});

// ------------------------------------------------ console / runtime error log

test('formatConsoleArg handles errors, objects, primitives and circular structures', () => {
    assert.equal(E.formatConsoleArg(null), 'null');
    assert.equal(E.formatConsoleArg(undefined), 'undefined');
    assert.equal(E.formatConsoleArg('plain'), 'plain');
    assert.equal(E.formatConsoleArg(42), '42');
    assert.equal(E.formatConsoleArg(new TypeError('bad value')), 'TypeError: bad value');
    assert.equal(E.formatConsoleArg({ name: 'CockpitError', message: 'denied', problem: 'access-denied' }),
        'CockpitError: denied (access-denied)');
    assert.equal(E.formatConsoleArg({ a: 1 }), '{"a":1}');
    const circular = {};
    circular.self = circular;
    assert.equal(E.formatConsoleArg(circular), '[object Object]');
    const broken = Object.create(null);
    assert.equal(E.formatConsoleArg(broken), '{}');
});

test('recordConsoleError stores, redacts, caps and formats captured errors', () => {
    E.clearConsoleErrors();
    assert.equal(E.formatConsoleErrors(), 'No console errors captured in this session.');

    const savedSecrets = globalThis.HangarSecrets;
    globalThis.HangarSecrets = {
        redact: (s) => String(s).replace(/secret123/g, '***')
    };
    try {
        const err = new Error('boom with secret123');
        const entry = E.recordConsoleError('console.error', ['[hangar]', err], { time: '2026-12-15T22:00:00.000Z' });
        assert.equal(entry.source, 'console.error');
        assert.ok(!entry.message.includes('secret123'));
        assert.ok(entry.message.includes('***'));
        assert.ok(entry.stack.includes('***'));

        const formatted = E.formatConsoleErrors();
        assert.match(formatted, /^\[2026-12-15T22:00:00\.000Z\] \[console\.error\]/);
        assert.equal(E.getConsoleErrors().length, 1);

        // Ring buffer caps at MAX_CONSOLE_ERRORS
        for (let i = 0; i < E.MAX_CONSOLE_ERRORS + 10; i++) {
            E.recordConsoleError('plugin', ['entry ' + i]);
        }
        assert.equal(E.getConsoleErrors().length, E.MAX_CONSOLE_ERRORS);
        assert.match(E.getConsoleErrors()[E.MAX_CONSOLE_ERRORS - 1].message, /entry 209/);

        E.clearConsoleErrors();
        assert.deepEqual(E.getConsoleErrors(), []);
    } finally {
        if (savedSecrets === undefined) delete globalThis.HangarSecrets;
        else globalThis.HangarSecrets = savedSecrets;
    }
});

test('logPluginError records plugin errors without throwing when document is absent', () => {
    E.clearConsoleErrors();
    const entry = E.logPluginError('logbook:mount', E.create('GENERIC', 'mount failed'));
    assert.equal(entry.source, 'plugin');
    assert.match(entry.message, /\[hangar:logbook:mount\]/);
    assert.match(entry.message, /mount failed/);
    assert.equal(E.getConsoleErrors().length, 1);
    E.clearConsoleErrors();
});

test('installConsoleCapture intercepts console.error, window error and unhandledrejection cleanly', () => {
    E.clearConsoleErrors();
    const forwarded = [];
    const listeners = {};
    const fakeHost = {
        console: {
            error: function () { forwarded.push(Array.prototype.slice.call(arguments)); }
        },
        addEventListener: function (type, fn) { listeners[type] = fn; },
        removeEventListener: function (type, fn) { if (listeners[type] === fn) delete listeners[type]; }
    };

    const uninstall = E.installConsoleCapture(fakeHost);
    fakeHost.console.error('[hangar] failed', 'details');
    assert.equal(forwarded.length, 1);
    assert.deepEqual(forwarded[0], ['[hangar] failed', 'details']);

    listeners.error({ message: 'ReferenceError: x', filename: 'app.js', lineno: 42, error: new Error('x') });
    listeners.unhandledrejection({ reason: new Error('async boom') });
    listeners.unhandledrejection({});

    const captured = E.getConsoleErrors();
    assert.equal(captured.length, 4);
    assert.equal(captured[0].source, 'console.error');
    assert.match(captured[0].message, /\[hangar\] failed details/);
    assert.equal(captured[1].source, 'window.error');
    assert.match(captured[1].message, /app\.js:42/);
    assert.equal(captured[2].source, 'unhandledrejection');
    assert.match(captured[2].message, /async boom/);
    assert.equal(captured[3].message, 'Unhandled promise rejection');

    uninstall();
    assert.equal(listeners.error, undefined);
    assert.equal(listeners.unhandledrejection, undefined);
    fakeHost.console.error('after uninstall');
    assert.equal(E.getConsoleErrors().length, 4);
    E.clearConsoleErrors();
});
