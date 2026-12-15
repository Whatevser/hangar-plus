// features/settings-ui.js — global settings, and the diagnostics a bug report needs.
//
// Two screens in one, deliberately. The settings themselves are a handful of
// fields; on their own they would not justify a tab. But Settings is where a user
// goes when something is wrong, so this is also where hangar answers "what does
// this machine actually have installed?" in a form that can be pasted into an issue.
//
// Everything that decides an answer — validation, dirty detection, the diagnostics
// report — is a pure function at the top of the file. The Alpine component below
// only fetches state and hands it to them, which is what keeps this testable under
// `node --test` with no DOM and no cockpit.
'use strict';
(function (root) {
    // Browser: index.html has already put the core modules on the global. Node:
    // require them relative to this file so the pure functions stand alone.
    const req = (typeof require !== 'undefined' && typeof module !== 'undefined' && module.exports)
        ? require : null;

    const Errors = root.HangarErrors || (req ? req('../core/errors.js') : null);
    const Config = root.HangarConfig || (req ? req('../core/config.js') : null);
    const Prov = root.HangarProvision || (req ? req('../core/provision.js') : null);
    const Secrets = root.HangarSecrets || (req ? req('../core/secrets.js') : null);
    const Logbook = root.HangarLogbook || (req ? req('../core/logbook.js') : null);

    // ------------------------------------------------------------------ pure

    // The settings a user may edit. `version` is in DEFAULT_GLOBAL too, but
    // it is a schema marker owned by core/config.js, not a preference.
    const EDITABLE = ['mountRoot', 'mountIdleTimeoutSec', 'notifyOnFailure',
        'repoSizeMaxAgeHours', 'allowLocalAccess', 'preventAutoMount',
        'logbookRequireMount'];

    // Bounds for the idle timeout, with reasons, because "absurd" has to mean
    // something specific to be testable:
    //   0        never unmount on idle — a legitimate choice, so it is allowed
    //   < 60s    unmounts while the user is still reading a directory listing
    //   > 24h    is not an idle timeout, it is a leak with extra steps
    const NEVER_IDLE = 0;
    const MIN_IDLE_SEC = 60;
    const MAX_IDLE_SEC = 86400;

    // Bounds for how long a measured repository size is trusted:
    //   0        never refresh on its own — the Measure now button still works,
    //            which is what makes this a legitimate choice rather than a way
    //            to end up with a number nobody can update
    //   < 15min  is not an interval for something that takes one to two minutes
    //            to run: it would measure continuously, which is the exact
    //            problem the remembered size exists to solve
    //   > 8760h  a year; past that the setting is indistinguishable from 0 and
    //            saying so is kinder than pretending it means something
    const NEVER_REFRESH_SIZE = 0;
    const MIN_SIZE_AGE_HOURS = 0.25;
    const MAX_SIZE_AGE_HOURS = 8760;

    // Linux PATH_MAX. A longer mountRoot cannot be created, so rejecting it here
    // beats a mount failing three screens later with an errno.
    const MAX_PATH_LEN = 4096;

    // Written by `make install`; a plain one-line string, not JSON, which is why
    // core/config.js (JSON only) has no reader for it.
    const VERSION_PATH = (Config ? Config.CONF_DIR : '/etc/hangar') + '/installed-version';

    function str(v) {
        if (v === null || v === undefined) return '';
        try { return String(v); } catch (e) { return ''; }
    }

    function trimmed(v) { return str(v).trim(); }

    // ------------------------------------------------------- pure: validation

    // A number the user typed. Alpine hands back strings from a text input and
    // numbers from `x-model.number`, so both have to arrive at the same answer;
    // anything else (empty, blank, "abc", a boolean, an object) is not a number
    // and must not silently become 0.
    function toNumber(v) {
        if (typeof v === 'number') return isFinite(v) ? v : null;
        const s = trimmed(v);
        if (s === '') return null;
        const n = Number(s);
        return isFinite(n) ? n : null;
    }

    function pathProblems(value) {
        const problems = [];
        const path = trimmed(value);

        if (path === '') {
            problems.push('Mount folder is required.');
            return problems;
        }
        if (path.charAt(0) !== '/')
            problems.push('Mount folder must be an absolute path, starting with "/".');
        if (path === '/')
            problems.push('Mount folder cannot be "/" — snapshots are mounted in a subfolder of it.');
        if (path.length > MAX_PATH_LEN)
            problems.push('Mount folder is longer than ' + MAX_PATH_LEN + ' characters.');
        if (path.split('/').indexOf('..') >= 0)
            problems.push('Mount folder must not contain "..".');
        // A NUL or a newline in a path is either a paste accident or an attempt to
        // smuggle a second line into a unit file. Neither is a folder name.
        if (/[\x00-\x1f\x7f]/.test(path))
            problems.push('Mount folder must not contain control characters.');
        return problems;
    }

    function timeoutProblems(value) {
        const problems = [];
        const n = toNumber(value);

        if (n === null) {
            problems.push('Idle timeout must be a number of seconds.');
            return problems;
        }
        if (!Number.isInteger(n)) {
            problems.push('Idle timeout must be a whole number of seconds.');
            return problems;
        }
        if (n < 0) {
            problems.push('Idle timeout cannot be negative.');
            return problems;
        }
        if (n === NEVER_IDLE) return problems;   // explicit "never unmount"
        if (n < MIN_IDLE_SEC)
            problems.push('Idle timeout must be at least ' + MIN_IDLE_SEC +
                ' seconds, or 0 to never unmount automatically.');
        if (n > MAX_IDLE_SEC)
            problems.push('Idle timeout must be at most ' + MAX_IDLE_SEC +
                ' seconds (24 hours), or 0 to never unmount automatically.');
        return problems;
    }

    // `restic stats` reads the whole repository — a minute or two against a NAS
    // over SFTP — so this is the interval at which the screen is allowed to spend
    // that. Fractions are permitted: half an hour is a reasonable answer for a
    // local repository, and rejecting 0.5 to keep the field tidy would be the
    // form dictating the policy.
    function sizeAgeProblems(value) {
        const problems = [];
        const n = toNumber(value);

        if (n === null) {
            problems.push('Size refresh must be a number of hours.');
            return problems;
        }
        if (n < 0) {
            problems.push('Size refresh cannot be negative.');
            return problems;
        }
        if (n === NEVER_REFRESH_SIZE) return problems;   // explicit "only on demand"
        if (n < MIN_SIZE_AGE_HOURS)
            problems.push('Size refresh must be at least 15 minutes (0.25 hours), ' +
                'or 0 to only measure when asked.');
        if (n > MAX_SIZE_AGE_HOURS)
            problems.push('Size refresh must be at most ' + MAX_SIZE_AGE_HOURS +
                ' hours (a year), or 0 to only measure when asked.');
        return problems;
    }

    function notifyProblems(value) {
        // The checkbox can only produce a boolean; anything else came from a
        // hand-edited config.json, and guessing its truthiness would silently turn
        // "notifyOnFailure": "no" into notifications being on.
        if (typeof value === 'boolean') return [];
        return ['Notify on failure must be true or false.'];
    }

    // Per-field problems, so the form can mark the field that is wrong rather than
    // showing one undifferentiated list.
    function fieldProblems(form) {
        const f = (form && typeof form === 'object') ? form : {};
        return {
            mountRoot: pathProblems(f.mountRoot),
            mountIdleTimeoutSec: timeoutProblems(f.mountIdleTimeoutSec),
            notifyOnFailure: notifyProblems(f.notifyOnFailure),
            repoSizeMaxAgeHours: sizeAgeProblems(f.repoSizeMaxAgeHours),
            allowLocalAccess: f.allowLocalAccess === undefined || typeof f.allowLocalAccess === 'boolean'
                ? [] : ['Allow local access must be true or false.'],
            preventAutoMount: f.preventAutoMount === undefined || typeof f.preventAutoMount === 'boolean'
                ? [] : ['Prevent automatic mounting must be true or false.'],
            logbookRequireMount: f.logbookRequireMount === undefined || typeof f.logbookRequireMount === 'boolean'
                ? [] : ['Only load Logbook contents when mounted must be true or false.']
        };
    }

    // The flat list, in field order. Empty means the form can be saved.
    function validateSettings(form) {
        const byField = fieldProblems(form);
        return EDITABLE.reduce(function (out, name) {
            return out.concat(byField[name]);
        }, []);
    }

    // -------------------------------------------------------- pure: form state

    // Settings -> form. The timeout stays a number here; the input is type=number
    // and Alpine's x-model.number gives it back as one.
    function formFromSettings(settings) {
        const merged = Config ? Config.mergeGlobal(settings) : Object.assign({}, settings || {});
        return {
            mountRoot: str(merged.mountRoot),
            mountIdleTimeoutSec: merged.mountIdleTimeoutSec,
            notifyOnFailure: !!merged.notifyOnFailure,
            repoSizeMaxAgeHours: merged.repoSizeMaxAgeHours,
            allowLocalAccess: merged.allowLocalAccess === true,
            preventAutoMount: merged.preventAutoMount === true,
            logbookRequireMount: merged.logbookRequireMount === true
        };
    }

    // Form -> the object handed to writeGlobal. Coercion happens exactly once,
    // here, and only for a form that already passed validateSettings.
    function settingsFromForm(form) {
        const f = (form && typeof form === 'object') ? form : {};
        const n = toNumber(f.mountIdleTimeoutSec);
        const h = toNumber(f.repoSizeMaxAgeHours);
        return {
            mountRoot: trimmed(f.mountRoot),
            mountIdleTimeoutSec: n === null ? null : n,
            notifyOnFailure: !!f.notifyOnFailure,
            repoSizeMaxAgeHours: h === null ? null : h,
            allowLocalAccess: f.allowLocalAccess === true,
            preventAutoMount: f.preventAutoMount === true,
            logbookRequireMount: f.logbookRequireMount === true
        };
    }

    // ------------------------------------------------------- pure: dirty check

    // Field-by-field, because the fields disagree about what "the same" means.
    // Trailing whitespace in a path is not a change; "900" and 900 are not a change
    // either, since the same value survives a round trip through an input as a
    // string. Anything unparseable compares as raw text, so a half-typed number
    // still reads as dirty instead of collapsing to "unchanged".
    function sameValue(name, a, b) {
        if (name === 'notifyOnFailure' || name === 'allowLocalAccess' ||
            name === 'preventAutoMount' || name === 'logbookRequireMount')
            return !!a === !!b;
        if (name === 'mountIdleTimeoutSec' || name === 'repoSizeMaxAgeHours') {
            const x = toNumber(a);
            const y = toNumber(b);
            if (x === null || y === null) return trimmed(a) === trimmed(b);
            return x === y;
        }
        return trimmed(a) === trimmed(b);
    }

    // Both sides fall back to the defaults for anything missing, so a form
    // compared against a config that was never written is dirty only where the
    // user actually changed something.
    function isDirty(form, saved) {
        const a = formFromSettings(form);
        const b = formFromSettings(saved);
        return EDITABLE.some(function (name) { return !sameValue(name, a[name], b[name]); });
    }

    function changedFields(form, saved) {
        const a = formFromSettings(form);
        const b = formFromSettings(saved);
        return EDITABLE.filter(function (name) { return !sameValue(name, a[name], b[name]); });
    }

    // -------------------------------------------------------- pure: diagnostics

    const UNKNOWN = 'unknown';

    // `make install` writes one line. Anything else — an empty file, a stray
    // newline, a whole changelog someone redirected in by accident — collapses to
    // the first non-empty line or to null, never to a lie.
    function parseVersionFile(text) {
        const lines = str(text).split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line !== '') return line.slice(0, 64);
        }
        return null;
    }

    function versionText(v) {
        if (!v) return '-';
        if (typeof v === 'string') return v.trim() || '-';
        if (Prov && typeof Prov.formatVersion === 'function') {
            try { return Prov.formatVersion(v); } catch (e) { return '-'; }
        }
        return '-';
    }

    // A tool banner is multi-line and can be long; one padded column per tool is
    // what makes the report skimmable in an issue comment.
    function bannerText(raw) {
        const one = str(raw).replace(/\s+/g, ' ').trim();
        if (one === '') return 'not installed';
        return one.length > 120 ? one.slice(0, 117) + '...' : one;
    }

    function toolStatus(probe) {
        if (!probe || typeof probe !== 'object') return 'unknown';
        if (!probe.present) return 'missing';
        return probe.ok ? 'ok' : 'too old';
    }

    // probeAll results -> table rows. Kept pure so the screen and the copyable
    // report render from exactly the same data.
    function toolRows(probes) {
        const list = Array.isArray(probes) ? probes : [];
        return list.filter(function (p) { return !!p && typeof p === 'object' && p.tool; })
            .map(function (p) {
                return {
                    tool: str(p.tool),
                    binary: str(p.binary),
                    optional: !!p.optional,
                    need: p.optional ? 'optional' : 'required',
                    present: !!p.present,
                    version: versionText(p.version),
                    status: toolStatus(p),
                    banner: bannerText(p.raw)
                };
            });
    }

    // Whether the Logbook can mount a snapshot, derived from the fuse3 probe
    // rather than by poking /dev/fuse: reading a character device from the browser
    // is not a probe, it is a hang.
    function fuseState(probes) {
        const rows = toolRows(probes);
        let fuse = null;
        for (let i = 0; i < rows.length; i++) if (rows[i].tool === 'fuse3') fuse = rows[i];

        if (!fuse)
            return { usable: false, label: UNKNOWN,
                detail: 'fuse3 was not checked, so hangar cannot say whether snapshots can be mounted.' };
        if (!fuse.present)
            return { usable: false, label: 'not available',
                detail: (fuse.binary || 'fusermount3') +
                    ' is not installed. The Logbook still works — it lists files instead of mounting them.' };
        if (fuse.status !== 'ok')
            return { usable: false, label: 'too old',
                detail: 'The installed FUSE is older than hangar needs. The Logbook falls back to listing files.' };
        return { usable: true, label: 'available',
            detail: 'Snapshots can be mounted and browsed as an ordinary file tree.' };
    }

    function pad(text, width) {
        const s = str(text);
        return s.length >= width ? s : s + ' '.repeat(width - s.length);
    }

    // The copyable bug report. Deliberately fixed-width plain text with no markup:
    // it is going into an issue, an email or a paste buffer, and it has to survive
    // all three. Snapshot-tested, so the shape cannot drift without a test failing.
    //
    // Only named fields are rendered — the whole `info` object is never dumped —
    // and the result is passed through the secrets redactor as a last line of
    // defence, because a user pastes this in public.
    function diagnosticsText(info) {
        const i = (info && typeof info === 'object') ? info : {};
        const lines = [];

        lines.push('hangar diagnostics');
        lines.push('==================');
        lines.push(pad('hangar version:', 22) + (trimmed(i.version) || UNKNOWN));
        lines.push(pad('distribution family:', 22) + (trimmed(i.family) || UNKNOWN));

        const fuse = (i.fuse && typeof i.fuse === 'object') ? i.fuse : fuseState(i.tools);
        lines.push(pad('FUSE:', 22) + fuse.label);
        lines.push(pad('generated:', 22) + (trimmed(i.generatedAt) || UNKNOWN));

        lines.push('');
        lines.push('tools');
        lines.push('-----');
        const rows = toolRows(i.tools);
        if (rows.length === 0) {
            lines.push('(no tools were probed)');
        } else {
            rows.forEach(function (r) {
                lines.push(pad(r.tool, 10) + pad(r.need, 10) + pad(r.version, 10) +
                    pad(r.status, 10) + r.banner);
            });
        }

        lines.push('');
        lines.push('settings');
        lines.push('--------');
        const s = (i.settings && typeof i.settings === 'object') ? formFromSettings(i.settings) : null;
        if (!s) {
            lines.push('(settings could not be read)');
        } else {
            lines.push(pad('mountRoot', 22) + s.mountRoot);
            lines.push(pad('mountIdleTimeoutSec', 22) + s.mountIdleTimeoutSec);
            lines.push(pad('notifyOnFailure', 22) + s.notifyOnFailure);
            lines.push(pad('repoSizeMaxAgeHours', 22) + s.repoSizeMaxAgeHours);
        }

        const notes = Array.isArray(i.notes)
            ? i.notes.map(trimmed).filter(function (n) { return n !== ''; }) : [];
        if (notes.length) {
            lines.push('');
            lines.push('notes');
            lines.push('-----');
            notes.forEach(function (n) { lines.push(n); });
        }

        const text = lines.join('\n') + '\n';
        return (Secrets && typeof Secrets.redact === 'function') ? Secrets.redact(text) : text;
    }

    // ---------------------------------------------------------- pure: labels

    const REMEDIATION_LABEL = {
        'unlock': 'Unlock repository',
        'reprompt': 'Enter the password again',
        'init': 'Initialise repository',
        'list-unreadable': 'Show unreadable files',
        'free-space': 'Show what to free',
        // Cockpit's header owns the switch; hangar cannot flip it from a page,
        // so the button says where to look rather than promising an escalation.
        'grant-access': 'How to grant access',
        'reauthorize': 'Sign in again',
        'retry': 'Try again'
    };

    function remediationLabel(r) { return REMEDIATION_LABEL[str(r)] || ''; }

    function errorText(e) {
        if (!e) return '';
        return str(e.message) || str(e);
    }

    // ------------------------------------------------- pure: failure routing

    // A non-fatal outcome — READ_ERRORS above all — is a PARTIAL SUCCESS: the
    // operation did what it could. Rendering it in the red box is exactly the
    // mistake that teaches an operator to ignore the red box, so this is the one
    // place that decides which of the two boxes an outcome lands in.
    function isPartial(err) {
        return !!Errors && Errors.isHangarError(err) && !Errors.isFatal(err);
    }

    // The producer decides the shape of `detail`; all of them are accepted so no
    // caller has to reshape a non-failure into a failure just to report it.
    // "Partial" without the list of files is unactionable.
    function unreadableFrom(err) {
        const d = err && err.detail;
        let list = null;
        if (Array.isArray(d)) list = d;
        else if (d && typeof d === 'object') {
            list = Array.isArray(d.errors) ? d.errors
                : Array.isArray(d.files) ? d.files
                    : Array.isArray(d.unreadable) ? d.unreadable : null;
        }
        if (!list) return [];

        const seen = Object.create(null);
        const out = [];
        list.forEach(function (f) {
            const text = trimmed(f && typeof f === 'object'
                ? (f.item || f.path || f.message) : f);
            if (text === '' || seen[text]) return;
            seen[text] = true;
            out.push(text);
        });
        return out;
    }

    function routeError(err) {
        if (!err) return { error: null, partial: null };
        return isPartial(err)
            ? { error: null, partial: err }
            : { error: err, partial: null };
    }

    // "900 seconds" means nothing at a glance; "15 minutes" does.
    function describeTimeout(value) {
        const n = toNumber(value);
        if (n === null || !Number.isInteger(n) || n < 0) return '';
        if (n === NEVER_IDLE) return 'Snapshots stay mounted until you unmount them.';
        if (n < 120) return 'Unmounts after ' + n + ' seconds of no activity.';
        if (n < 7200) return 'Unmounts after ' + Math.round(n / 60) + ' minutes of no activity.';
        const hours = n / 3600;
        const shown = Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
        return 'Unmounts after ' + shown + ' hours of no activity.';
    }

    // "24 hours" is already plain, but "0" and "0.5" are not, and the sentence
    // is where the button gets mentioned — a user who sets 0 should not have to
    // discover that sizes can still be measured on demand.
    function describeSizeAge(value) {
        const n = toNumber(value);
        if (n === null || n < 0) return '';
        if (n === NEVER_REFRESH_SIZE)
            return 'Sizes are only measured when you press Measure now.';
        if (n < 1) return 'Sizes are measured again after ' + Math.round(n * 60) + ' minutes.';
        if (n < 48) {
            const shown = Number.isInteger(n) ? String(n) : n.toFixed(1);
            return 'Sizes are measured again after ' + shown + ' hour' +
                (n === 1 ? '' : 's') + '.';
        }
        const days = n / 24;
        const shown = Number.isInteger(days) ? String(days) : days.toFixed(1);
        return 'Sizes are measured again after ' + shown + ' days.';
    }

    const STATUS_CLASS = {
        ok: 'text-bg-success',
        missing: 'text-bg-secondary',
        'too old': 'text-bg-warning',
        unknown: 'text-bg-secondary'
    };

    function statusClass(status) { return STATUS_CLASS[str(status)] || 'text-bg-secondary'; }

    // ------------------------------------------------------------- component

    function resolveDeps(deps) {
        const d = deps || {};
        return {
            errors: d.errors || Errors,
            config: d.config || Config,
            provision: d.provision || Prov,
            logbook: d.logbook || Logbook,
            // Injected in tests; in the browser this reads /etc/hangar/installed-version.
            readVersion: d.readVersion || readInstalledVersion,
            now: d.now || function () { return new Date().toISOString(); },
            clipboard: d.clipboard || null
        };
    }

    // core/config.js reads JSON and only JSON, and this file is a bare version
    // string, so this is the one filesystem read the screen makes for itself. It
    // is world-readable, hence no superuser, and a missing file is an ordinary
    // "installed by hand" answer rather than an error.
    function readInstalledVersion() {
        if (typeof cockpit === 'undefined' || !cockpit || typeof cockpit.file !== 'function')
            return Promise.resolve(null);
        return cockpit.file(VERSION_PATH).read()
            .then(function (text) { return parseVersionFile(text); })
            .catch(function () { return null; });
    }

    function hangarSettingsUi(deps) {
        const D = resolveDeps(deps);

        // An injected clock is still someone else's code. A throwing now() must
        // not be the reason the diagnostics spinner never stops.
        function nowText() {
            try { return str(D.now()); } catch (e) { return ''; }
        }

        return {
            loading: true,
            saving: false,
            remountBusy: false,
            unmountBusy: false,
            remountMessage: '',
            remountError: '',
            saved: null,            // last known on-disk settings
            form: formFromSettings(null),
            error: null,            // fatal load or save failure
            partial: null,          // non-fatal outcome — a warning, never a failure
            errorFrom: '',          // 'load' | 'save' — which operation the error belongs to
            savedAt: null,          // set on a successful write, cleared on edit
            diag: null,             // gathered diagnostics
            diagLoading: false,
            copyState: '',          // '' | 'copied' | 'failed'
            debugOpen: false,
            debugErrors: [],
            debugCopyState: '',     // '' | 'copied' | 'failed'
            updateState: { installed: '', latest: '', available: false, automatic: false },
            updateBusy: false,
            updateError: '',
            updateMessage: '',

            // Pure helpers the template calls directly.
            remediationLabel: remediationLabel,
            errorText: errorText,
            describeTimeout: describeTimeout,
            describeSizeAge: describeSizeAge,
            statusClass: statusClass,

            async init() {
                this.refreshDebugErrors();
                if (typeof root.addEventListener === 'function') {
                    root.addEventListener('hangar:console-error', () => {
                        this.refreshDebugErrors();
                    });
                }
                await this.load();
                await this.loadDiagnostics();
                await this.loadUpdateState();
            },

            async load() {
                this.loading = true;
                this.error = null;
                this.partial = null;
                try {
                    const settings = await D.config.readGlobal();
                    this.saved = settings;
                    this.form = formFromSettings(settings);
                } catch (e) {
                    // Unreadable settings are not a dead screen: defaults still let
                    // the user see what hangar would use, and fix it. A partial read
                    // lands in the warning slot, not the failure slot.
                    const routed = routeError(e);
                    this.error = routed.error;
                    this.partial = routed.partial;
                    this.errorFrom = 'load';
                    this.saved = formFromSettings(null);
                    this.form = formFromSettings(null);
                } finally {
                    this.loading = false;
                }
            },

            // --- derived -------------------------------------------------

            problems() { return validateSettings(this.form); },
            problemsFor(name) { return fieldProblems(this.form)[name] || []; },
            hasProblem(name) { return this.problemsFor(name).length > 0; },
            dirty() { return isDirty(this.form, this.saved); },
            changed() { return changedFields(this.form, this.saved); },
            canSave() { return !this.saving && this.dirty() && this.problems().length === 0; },
            canRevert() { return !this.saving && this.dirty(); },
            errorRemediation() { return this.error && D.errors ? D.errors.remediationFor(this.error) : null; },
            // Never empty, so the action button always has an accessible name even
            // if a future error kind arrives with a slug this screen has no word for.
            remediationText() { return remediationLabel(this.errorRemediation()) || 'Try again'; },
            unreadable() { return unreadableFrom(this.partial); },

            // --- actions -------------------------------------------------

            touched() {
                // The "Saved" confirmation belongs to the values that were saved,
                // not to the ones now in the form.
                this.savedAt = null;
                this.copyState = '';
            },

            // The remediation button retries the operation that actually failed.
            // Wiring it to load() unconditionally silently discarded the user's
            // unsaved edits every time a save failed, while the button's label
            // claimed to be doing something else entirely.
            async remediate() {
                if (this.errorFrom === 'save') return this.save();
                await this.load();
                return !this.error;
            },

            async save() {
                if (this.problems().length) return false;
                if (this.saving) return false;
                this.saving = true;
                this.error = null;
                this.partial = null;
                try {
                    const next = settingsFromForm(this.form);
                    await D.config.writeGlobal(next);
                    // Re-derive from mergeGlobal rather than trusting the form, so
                    // what the screen shows is what a reader of the file would get.
                    this.saved = D.config.mergeGlobal(next);
                    this.form = formFromSettings(this.saved);
                    this.savedAt = nowText();
                    // The report quotes the settings, so it is stale the moment
                    // they change.
                    if (this.diag) this.diag.settings = this.saved;
                    if (root.dispatchEvent && typeof root.CustomEvent === 'function')
                        root.dispatchEvent(new root.CustomEvent('hangar:settings-saved', { detail: this.saved }));
                    return true;
                } catch (e) {
                    // A non-fatal write outcome is not a red box. The edit stays in
                    // the form either way, so nothing the user typed is lost.
                    const routed = routeError(e);
                    this.error = routed.error;
                    this.partial = routed.partial;
                    this.errorFrom = 'save';
                    return false;
                } finally {
                    this.saving = false;
                }
            },

            revert() {
                this.form = formFromSettings(this.saved);
                this.savedAt = null;
            },

            async remountSnapshots() {
                if (this.remountBusy || this.saving || this.loading || this.problems().length) return false;
                this.remountBusy = true;
                this.remountMessage = '';
                this.remountError = '';
                try {
                    // Apply what the user actually entered; remounting with the
                    // previous saved path while edits are pending is misleading.
                    if (this.dirty() && !await this.save()) return false;
                    if (!root.dispatchEvent || typeof root.CustomEvent !== 'function')
                        throw new Error('The Logbook mount controller is unavailable.');
                    const request = { claimed: false, resolve: null, reject: null };
                    const done = new Promise((resolve, reject) => {
                        request.resolve = resolve;
                        request.reject = reject;
                    });
                    root.dispatchEvent(new root.CustomEvent('hangar:remount-snapshots',
                        { detail: request }));
                    if (!request.claimed)
                        throw new Error('The Logbook mount controller is not ready. Reload Hangar.');
                    const outcome = await done;
                    this.remountMessage = outcome.message || 'Snapshot mount refreshed.';
                    return true;
                } catch (e) {
                    if (D.errors && typeof D.errors.logPluginError === 'function')
                        D.errors.logPluginError('settings:remount', e);
                    this.remountError = errorText(e);
                    return false;
                } finally {
                    this.remountBusy = false;
                }
            },

            async forceUnmountSnapshots() {
                if (this.unmountBusy || this.remountBusy) return false;
                this.unmountBusy = true;
                this.remountMessage = '';
                this.remountError = '';
                try {
                    if (!D.logbook || typeof D.logbook.forceUnmountAll !== 'function')
                        throw new Error('The snapshot unmount controller is unavailable.');
                    const extraRoots = [];
                    if (this.saved && this.saved.mountRoot) extraRoots.push(this.saved.mountRoot);
                    let repoIds = [];
                    if (D.config && typeof D.config.listRepos === 'function') {
                        try { repoIds = await D.config.listRepos(); } catch (_e) { repoIds = []; }
                    }
                    const result = await D.logbook.forceUnmountAll({
                        mountRoot: this.form && this.form.mountRoot ? this.form.mountRoot : undefined,
                        extraRoots: extraRoots,
                        repoIds: repoIds
                    });
                    if (root.dispatchEvent && typeof root.CustomEvent === 'function')
                        root.dispatchEvent(new root.CustomEvent('hangar:force-unmounted', { detail: result }));
                    const unmountedCount = result && Array.isArray(result.unmounted) ? result.unmounted.length : 0;
                    const unitCount = result && Array.isArray(result.units) ? result.units.length : 0;
                    if (unmountedCount > 0) {
                        this.remountMessage = 'Force-unmounted ' + unmountedCount + ' snapshot mount' +
                            (unmountedCount === 1 ? '' : 's') + '.';
                    } else if (unitCount > 0) {
                        this.remountMessage = 'Stopped ' + unitCount + ' snapshot mount unit' +
                            (unitCount === 1 ? '' : 's') + '.';
                    } else {
                        this.remountMessage = 'No active snapshot mounts were found.';
                    }
                    return true;
                } catch (e) {
                    if (D.errors && typeof D.errors.logPluginError === 'function')
                        D.errors.logPluginError('settings:force-unmount', e);
                    this.remountError = errorText(e);
                    return false;
                } finally {
                    this.unmountBusy = false;
                }
            },

            // --- debug console errors ------------------------------------

            refreshDebugErrors() {
                if (D.errors && typeof D.errors.getConsoleErrors === 'function') {
                    this.debugErrors = D.errors.getConsoleErrors();
                } else {
                    this.debugErrors = [];
                }
                return this.debugErrors;
            },

            toggleDebug() {
                this.debugOpen = !this.debugOpen;
                this.debugCopyState = '';
                if (this.debugOpen) this.refreshDebugErrors();
                return this.debugOpen;
            },

            debugButtonLabel() {
                if (this.debugOpen) return 'Hide debug';
                const n = Array.isArray(this.debugErrors) ? this.debugErrors.length : 0;
                return n > 0 ? 'Debug (' + n + ')' : 'Debug';
            },

            debugReport() {
                if (D.errors && typeof D.errors.formatConsoleErrors === 'function')
                    return D.errors.formatConsoleErrors(this.debugErrors);
                return 'No console errors captured in this session.';
            },

            clearDebugErrors() {
                this.debugCopyState = '';
                if (D.errors && typeof D.errors.clearConsoleErrors === 'function')
                    D.errors.clearConsoleErrors();
                this.debugErrors = [];
            },

            async copyDebugErrors() {
                const clip = D.clipboard ||
                    (typeof navigator !== 'undefined' && navigator && navigator.clipboard) || null;
                if (!clip || typeof clip.writeText !== 'function') {
                    this.debugCopyState = 'failed';
                    return false;
                }
                try {
                    await clip.writeText(this.debugReport());
                    this.debugCopyState = 'copied';
                    return true;
                } catch (e) {
                    this.debugCopyState = 'failed';
                    return false;
                }
            },

            // --- GitHub main-branch self updates ----------------------------
            async updateCommand(args, privileged) {
                if (typeof cockpit === 'undefined' || !cockpit || !cockpit.spawn)
                    throw new Error('Cockpit is not available.');
                const output = await cockpit.spawn(['/usr/libexec/hangar/hangar-update'].concat(args),
                    { err: 'message', superuser: privileged ? 'require' : 'try' });
                return JSON.parse(String(output).trim());
            },
            async loadUpdateState() {
                this.updateError = '';
                try {
                    this.updateState = Object.assign({}, this.updateState,
                        await this.updateCommand(['state'], false));
                } catch (e) {
                    this.updateError = errorText(e);
                }
            },
            async checkUpdates() {
                if (this.updateBusy) return;
                this.updateBusy = true;
                this.updateError = '';
                this.updateMessage = '';
                try {
                    this.updateState = Object.assign({}, this.updateState,
                        await this.updateCommand(['check'], false));
                    if (!this.updateState.available) this.updateMessage = 'Already up to date.';
                } catch (e) {
                    this.updateError = errorText(e);
                } finally {
                    this.updateBusy = false;
                }
            },
            async applyUpdate() {
                if (this.updateBusy || !this.updateState.available) return;
                this.updateBusy = true;
                this.updateError = '';
                this.updateMessage = '';
                try {
                    const result = await this.updateCommand(['apply'], true);
                    this.updateState.installed = result.commit;
                    this.updateState.available = false;
                    this.updateMessage = result.updated
                        ? 'Hangar updated. Reload Cockpit to use the new version.'
                        : 'Already up to date.';
                } catch (e) {
                    this.updateError = errorText(e);
                } finally {
                    this.updateBusy = false;
                }
            },
            async setAutoUpdates(enabled) {
                if (this.updateBusy) return;
                this.updateBusy = true;
                this.updateError = '';
                try {
                    const result = await this.updateCommand(['auto', enabled ? 'on' : 'off'], true);
                    this.updateState.automatic = !!result.automatic;
                } catch (e) {
                    this.updateError = errorText(e);
                    this.updateState.automatic = !enabled;
                } finally {
                    this.updateBusy = false;
                }
            },

            // --- diagnostics ---------------------------------------------

            // Every step is individually caught: one probe that cannot run must not
            // cost the user the answers the others produced. The finally is what
            // stops a throw anywhere here from leaving "Checking…" on screen and
            // Re-check disabled for the life of the page.
            async loadDiagnostics() {
                this.diagLoading = true;
                this.copyState = '';
                const notes = [];
                const info = {
                    version: null, family: UNKNOWN, tools: [],
                    fuse: null, settings: this.saved, generatedAt: nowText(), notes: notes
                };

                try {
                    try {
                        info.version = await D.readVersion();
                    } catch (e) {
                        notes.push('The installed version could not be read.');
                    }
                    try {
                        info.family = await D.provision.detectFamilyLive();
                    } catch (e) {
                        info.family = UNKNOWN;
                        notes.push('The distribution family could not be detected.');
                    }
                    try {
                        info.tools = await D.provision.probeAll();
                    } catch (e) {
                        info.tools = [];
                        // A partial probe still probed something, and the note has to
                        // say which — "could not be probed" with no reason is a dead end.
                        const files = unreadableFrom(e);
                        notes.push('Installed tools could not be probed: ' + errorText(e) +
                            (files.length ? ' (' + files.join(', ') + ')' : ''));
                    }

                    info.fuse = fuseState(info.tools);
                    this.diag = info;
                    return info;
                } finally {
                    this.diagLoading = false;
                }
            },

            tools() { return toolRows(this.diag && this.diag.tools); },
            fuse() { return (this.diag && this.diag.fuse) || fuseState([]); },
            report() { return diagnosticsText(this.diag); },

            // navigator.clipboard needs a secure context and a user gesture, and
            // has neither under node — so a failure sets a state the template
            // answers by telling the user to select the report themselves. The
            // text is on screen either way.
            async copyReport() {
                const clip = D.clipboard ||
                    (typeof navigator !== 'undefined' && navigator && navigator.clipboard) || null;
                if (!clip || typeof clip.writeText !== 'function') {
                    this.copyState = 'failed';
                    return false;
                }
                try {
                    await clip.writeText(this.report());
                    this.copyState = 'copied';
                    return true;
                } catch (e) {
                    this.copyState = 'failed';
                    return false;
                }
            }
        };
    }

    // ------------------------------------------------------------- template
    //
    // index.html ships #hangar-settings empty, so the screen brings its own markup.
    // A first-party constant string with no interpolation — same trust boundary as
    // boot.js injecting the modal partials.

    const TEMPLATE = [
        // No x-init="init()": Alpine 3 calls init() itself when the x-data object
        // defines one. Writing it out ran init TWICE — every listener registered
        // twice, and a dialog that received its own open event twice resolved the
        // caller's promise with null before the user had pressed anything.
        '<div x-data="hangarSettingsUi()">',

        '  <div class="d-flex align-items-center gap-2 mb-3">',
        '    <h2 class="h6 mb-0">Settings</h2>',
        '    <span x-show="dirty()" class="badge text-bg-warning">Unsaved changes</span>',
        '    <span x-show="savedAt" class="badge text-bg-success">Saved</span>',
        '    <span class="flex-grow-1"></span>',
        '    <span x-show="loading" class="text-secondary small">Loading…</span>',
        '  </div>',

        // x-show sets an inline `display: none`, but Bootstrap's `.d-flex` is
        // `display: flex !important` and wins — so the two must never share an
        // element or the alert is permanently visible. Toggle on a plain wrapper.
        '  <div x-show="error">',
        '    <div class="alert alert-danger d-flex align-items-center gap-3" role="alert">',
        '      <div class="flex-grow-1">',
        '        <strong>Settings could not be read or written.</strong>',
        '        <div class="small" x-text="errorText(error)"></div>',
        '      </div>',
        // The remediation is the whole point of a typed error: an action, not a
        // toast. It retries what failed rather than reloading over the user's edits.
        '      <button type="button" class="btn btn-sm btn-danger"',
        '              x-show="errorRemediation()"',
        '              @click="remediate()" x-text="remediationText()"></button>',
        '    </div>',
        '  </div>',

        // A non-fatal outcome is a PARTIAL SUCCESS and wears amber, never red —
        // and it names the files it could not read, because "partial" on its own
        // gives the user nothing to act on.
        '  <div x-show="partial" class="alert alert-warning" role="status">',
        '    <strong>Some settings were read, but not all of them.</strong>',
        '    <div class="small" x-text="errorText(partial)"></div>',
        '    <div class="small mt-2" x-show="unreadable().length">These could not be read:</div>',
        '    <ul class="small mb-0" x-show="unreadable().length">',
        '      <template x-for="f in unreadable()" :key="f">',
        '        <li class="hangar-mono" x-text="f"></li>',
        '      </template>',
        '    </ul>',
        '  </div>',

        // --- the form ---------------------------------------------------
        '  <form class="mb-4" style="max-width: 44rem" @submit.prevent="save()">',

        '    <div class="mb-3">',
        '      <label class="form-label" for="hangar-mount-root">Snapshot mount folder</label>',
        '      <div class="d-flex align-items-start gap-2">',
        '        <input class="form-control" id="hangar-mount-root" type="text"',
        '               x-model="form.mountRoot" @input="touched()"',
        '               :class="hasProblem(\'mountRoot\') ? \'is-invalid\' : \'\'"',
        '               :aria-invalid="hasProblem(\'mountRoot\') ? \'true\' : \'false\'"',
        '               aria-describedby="hangar-mount-root-help">',
        '        <button type="button" class="btn btn-outline-secondary text-nowrap"',
        '                :disabled="remountBusy || unmountBusy || saving || loading || problems().length > 0"',
        '                @click="remountSnapshots()"',
        '                title="Save changed settings, then restart the current snapshot mount"',
        '                x-text="remountBusy ? \'Remounting…\' : \'Remount\'"></button>',
        '        <button type="button" class="btn btn-outline-danger text-nowrap"',
        '                :disabled="unmountBusy || remountBusy"',
        '                @click="forceUnmountSnapshots()"',
        '                title="Force-kill hangar mount units and lazily detach any active or stale FUSE mounts"',
        '                x-text="unmountBusy ? \'Unmounting…\' : \'Force unmount\'"></button>',
        '      </div>',
        '      <div class="small text-success mt-1" role="status" x-show="remountMessage" x-text="remountMessage"></div>',
        '      <div class="small text-danger mt-1" role="alert" x-show="remountError" x-text="remountError"></div>',
        '      <div class="form-text" id="hangar-mount-root-help">',
        '        Where the Logbook mounts a snapshot while you browse it. One subfolder',
        '        per repository is created underneath, and removed again on unmount.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'mountRoot\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="mb-3">',
        '      <label class="form-label" for="hangar-idle-timeout">Unmount after (seconds)</label>',
        '      <input class="form-control" id="hangar-idle-timeout" type="number"',
        '             min="0" step="1" x-model.number="form.mountIdleTimeoutSec" @input="touched()"',
        '             :class="hasProblem(\'mountIdleTimeoutSec\') ? \'is-invalid\' : \'\'"',
        '             :aria-invalid="hasProblem(\'mountIdleTimeoutSec\') ? \'true\' : \'false\'"',
        '             aria-describedby="hangar-idle-timeout-help">',
        '      <div class="form-text" id="hangar-idle-timeout-help">',
        '        <span x-text="describeTimeout(form.mountIdleTimeoutSec)"></span>',
        '        Use 0 to keep snapshots mounted until you unmount them.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'mountIdleTimeoutSec\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="mb-3">',
        '      <label class="form-label" for="hangar-size-age">Measure repository sizes every (hours)</label>',
        '      <input class="form-control" id="hangar-size-age" type="number"',
        '             min="0" step="1" x-model.number="form.repoSizeMaxAgeHours" @input="touched()"',
        '             :class="hasProblem(\'repoSizeMaxAgeHours\') ? \'is-invalid\' : \'\'"',
        '             :aria-invalid="hasProblem(\'repoSizeMaxAgeHours\') ? \'true\' : \'false\'"',
        '             aria-describedby="hangar-size-age-help">',
        '      <div class="form-text" id="hangar-size-age-help">',
        '        <span x-text="describeSizeAge(form.repoSizeMaxAgeHours)"></span>',
        '        Reading a repository size can take a minute or two on a remote',
        '        destination, so the Overview shows the last measurement and its',
        '        date. Use 0 to only measure on demand.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'repoSizeMaxAgeHours\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="form-check mb-3">',
        '      <input class="form-check-input" id="hangar-allow-local-access" type="checkbox"',
        '             x-model="form.allowLocalAccess" @change="touched()"',
        '             aria-describedby="hangar-allow-local-access-help">',
        '      <label class="form-check-label" for="hangar-allow-local-access">Allow local access</label>',
        '      <div class="form-text" id="hangar-allow-local-access-help">',
        '        New Logbook mounts let local Linux users browse all snapshots according to the saved Unix permissions.',
        '      </div>',
        '    </div>',

        '    <div class="form-check mb-3">',
        '      <input class="form-check-input" id="hangar-prevent-auto-mount" type="checkbox"',
        '             x-model="form.preventAutoMount" @change="touched()"',
        '             aria-describedby="hangar-prevent-auto-mount-help">',
        '      <label class="form-check-label" for="hangar-prevent-auto-mount">Prevent automatic mounting</label>',
        '      <div class="form-text" id="hangar-prevent-auto-mount-help">',
        '        Do not mount repositories automatically when opening Hangar or switching to the Logbook.',
        '        Use the Mount button in the Logbook when you want to mount a repository.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'preventAutoMount\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="form-check mb-3">',
        '      <input class="form-check-input" id="hangar-logbook-require-mount" type="checkbox"',
        '             x-model="form.logbookRequireMount" @change="touched()"',
        '             aria-describedby="hangar-logbook-require-mount-help">',
        '      <label class="form-check-label" for="hangar-logbook-require-mount">Only load Logbook contents when mounted</label>',
        '      <div class="form-text" id="hangar-logbook-require-mount-help">',
        '        Do not read snapshots, sizes, diffs, or file lists in the Logbook until the repository',
        '        is mounted. Prevents slow background reads and unmounted fallback.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'logbookRequireMount\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="form-check mb-3">',
        '      <input class="form-check-input" id="hangar-notify" type="checkbox"',
        '             x-model="form.notifyOnFailure" @change="touched()"',
        '             aria-describedby="hangar-notify-help">',
        '      <label class="form-check-label" for="hangar-notify">Report failed backups</label>',
        '      <div class="form-text" id="hangar-notify-help">',
        '        A failed run always lands in the journal. With this on, hangar also',
        '        raises it where the desktop can show it.',
        '      </div>',
        '      <template x-for="p in problemsFor(\'notifyOnFailure\')" :key="p">',
        '        <div class="invalid-feedback d-block" x-text="p"></div>',
        '      </template>',
        '    </div>',

        '    <div class="d-flex align-items-center gap-2">',
        '      <button type="submit" class="btn btn-primary btn-sm" :disabled="!canSave()">Save</button>',
        '      <button type="button" class="btn btn-outline-secondary btn-sm"',
        '              :disabled="!canRevert()" @click="revert()">Discard changes</button>',
        '      <span x-show="saving" class="text-secondary small">Saving…</span>',
        '    </div>',
        '  </form>',

        // --- self update --------------------------------------------------
        '  <section aria-labelledby="hangar-update-title">',
        '    <h3 class="h6" id="hangar-update-title">Hangar updates</h3>',
        '    <div class="form-text mb-2">Checks the latest commit on Whatevser/hangar-plus main,',
        '      like binup. Configuration and repository keys are not replaced.</div>',
        '    <div class="form-check form-switch mb-2">',
        '      <input class="form-check-input" type="checkbox" id="hangar-autoupdate"',
        '             :checked="updateState.automatic" :disabled="updateBusy"',
        '             @change="setAutoUpdates($event.target.checked)">',
        '      <label class="form-check-label" for="hangar-autoupdate">Automatic updates (twice daily)</label>',
        '    </div>',
        '    <div class="d-flex gap-2 align-items-center flex-wrap mb-2">',
        '      <button type="button" class="btn btn-sm btn-outline-secondary" :disabled="updateBusy"',
        '              @click="checkUpdates()">Check GitHub</button>',
        '      <button type="button" class="btn btn-sm btn-primary" :disabled="updateBusy || !updateState.available"',
        '              @click="applyUpdate()">Install update</button>',
        '      <span class="small text-secondary" x-show="updateBusy">Working…</span>',
        '    </div>',
        '    <div class="small hangar-mono" x-show="updateState.installed">Installed commit: ',
        '      <span x-text="updateState.installed.slice(0, 12)"></span></div>',
        '    <div class="small hangar-mono" x-show="updateState.latest">Latest commit: ',
        '      <span x-text="updateState.latest.slice(0, 12)"></span></div>',
        '    <div class="alert alert-danger py-2 mt-2" role="alert" x-show="updateError" x-text="updateError"></div>',
        '    <div class="alert alert-info py-2 mt-2" role="status" x-show="updateMessage" x-text="updateMessage"></div>',
        '  </section>',

        // --- diagnostics --------------------------------------------------
        '  <section aria-labelledby="hangar-diagnostics-title">',
        '    <div class="d-flex align-items-center gap-2 mb-2">',
        '      <h3 class="h6 mb-0" id="hangar-diagnostics-title">Diagnostics</h3>',
        '      <span x-show="diagLoading" class="text-secondary small">Checking…</span>',
        '      <span class="flex-grow-1"></span>',
        '      <button type="button" class="btn btn-sm btn-outline-secondary"',
        '              @click="toggleDebug()"',
        '              :aria-expanded="debugOpen ? \'true\' : \'false\'"',
        '              aria-controls="hangar-debug-panel"',
        '              x-text="debugButtonLabel()"></button>',
        '      <button type="button" class="btn btn-sm btn-outline-secondary"',
        '              @click="loadDiagnostics()" :disabled="diagLoading">Re-check</button>',
        '      <button type="button" class="btn btn-sm btn-outline-secondary"',
        '              @click="copyReport()">Copy for a bug report</button>',
        '    </div>',

        '    <div x-show="debugOpen" id="hangar-debug-panel" class="border rounded p-3 mb-3">',
        '      <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">',
        '        <strong class="small" id="hangar-debug-log-label">Console errors</strong>',
        '        <span class="badge" :class="debugErrors.length > 0 ? \'text-bg-danger\' : \'text-bg-secondary\'"',
        '              x-text="debugErrors.length"></span>',
        '        <span class="flex-grow-1"></span>',
        '        <button type="button" class="btn btn-sm btn-outline-secondary"',
        '                @click="refreshDebugErrors()">Refresh</button>',
        '        <button type="button" class="btn btn-sm btn-outline-secondary"',
        '                :disabled="debugErrors.length === 0"',
        '                @click="copyDebugErrors()">Copy errors</button>',
        '        <button type="button" class="btn btn-sm btn-outline-secondary"',
        '                :disabled="debugErrors.length === 0"',
        '                @click="clearDebugErrors()">Clear</button>',
        '      </div>',
        '      <div x-show="debugCopyState === \'copied\'" class="text-success small mb-2" role="status">',
        '        Copied console errors to the clipboard.</div>',
        '      <div x-show="debugCopyState === \'failed\'" class="text-warning-emphasis small mb-2" role="status">',
        '        This browser would not let hangar use the clipboard — select the errors below and copy them.</div>',
        '      <pre class="hangar-rawlog mb-0" id="hangar-debug-log" tabindex="0"',
        '           role="region" aria-labelledby="hangar-debug-log-label"',
        '           x-text="debugReport()"></pre>',
        '    </div>',

        '    <div x-show="copyState === \'copied\'" class="text-success small mb-2" role="status">',
        '      Copied to the clipboard.</div>',
        '    <div x-show="copyState === \'failed\'" class="text-warning-emphasis small mb-2" role="status">',
        '      This browser would not let hangar use the clipboard — select the report below and copy it.</div>',

        '    <dl class="row mb-3 small">',
        '      <dt class="col-sm-3">Hangar version</dt>',
        '      <dd class="col-sm-9 hangar-mono" x-text="(diag && diag.version) || \'unknown\'"></dd>',
        '      <dt class="col-sm-3">Distribution family</dt>',
        '      <dd class="col-sm-9 hangar-mono" x-text="(diag && diag.family) || \'unknown\'"></dd>',
        '      <dt class="col-sm-3">FUSE</dt>',
        '      <dd class="col-sm-9">',
        '        <span x-text="fuse().label"></span>',
        '        <div class="text-secondary" x-text="fuse().detail"></div>',
        '      </dd>',
        '    </dl>',

        '    <div class="table-responsive mb-3">',
        '      <table class="table table-sm align-middle mb-0">',
        '        <thead><tr><th scope="col">Tool</th><th scope="col">Needed</th>',
        '          <th scope="col">Version</th><th scope="col">State</th>',
        '          <th scope="col">Reported</th></tr></thead>',
        '        <tbody>',
        '          <template x-for="t in tools()" :key="t.tool">',
        '            <tr>',
        '              <th scope="row" class="fw-normal hangar-mono" x-text="t.tool"></th>',
        '              <td class="text-secondary" x-text="t.need"></td>',
        '              <td class="hangar-mono" x-text="t.version"></td>',
        '              <td><span class="badge" :class="statusClass(t.status)" x-text="t.status"></span></td>',
        '              <td class="text-secondary small" x-text="t.banner"></td>',
        '            </tr>',
        '          </template>',
        '        </tbody>',
        '      </table>',
        '    </div>',

        // <pre> is not a labelable element, so a <label for> here would be inert
        // for a screen reader. A named, focusable region is the pattern that
        // actually works for a scrollable block of text.
        '    <div class="form-label small" id="hangar-diagnostics-report-label">Plain-text report</div>',
        '    <pre class="hangar-rawlog mb-0" id="hangar-diagnostics-report" tabindex="0"',
        '         role="region" aria-labelledby="hangar-diagnostics-report-label"',
        '         x-text="report()"></pre>',
        '  </section>',
        '</div>'
    ].join('\n');

    // Guarded so the module still loads under node with no DOM. index.html parses
    // the feature scripts while the document is still 'loading', and boot.js only
    // fetches Alpine once its partials resolve — so this always lands first.
    function mount(doc) {
        const d = doc || root.document || null;
        if (!d || typeof d.getElementById !== 'function') return false;
        const host = d.getElementById('hangar-settings');
        if (!host || host.getAttribute('data-hangar-mounted')) return false;
        host.setAttribute('data-hangar-mounted', '1');
        host.insertAdjacentHTML('beforeend', TEMPLATE);
        return true;
    }

    if (root.document && typeof root.addEventListener === 'function') {
        if (root.document.readyState === 'loading')
            root.addEventListener('DOMContentLoaded', function () { mount(); });
        else mount();
    }

    root.hangarSettingsUi = hangarSettingsUi;

    const HangarSettingsUi = {
        EDITABLE, NEVER_IDLE, MIN_IDLE_SEC, MAX_IDLE_SEC, MAX_PATH_LEN,
        NEVER_REFRESH_SIZE, MIN_SIZE_AGE_HOURS, MAX_SIZE_AGE_HOURS,
        VERSION_PATH, REMEDIATION_LABEL, STATUS_CLASS, TEMPLATE,
        toNumber, pathProblems, timeoutProblems, notifyProblems, sizeAgeProblems,
        fieldProblems, validateSettings,
        formFromSettings, settingsFromForm,
        sameValue, isDirty, changedFields,
        parseVersionFile, versionText, bannerText, toolStatus, toolRows, fuseState,
        pad, diagnosticsText,
        remediationLabel, errorText, describeTimeout, describeSizeAge, statusClass,
        isPartial, unreadableFrom, routeError,
        readInstalledVersion, mount, hangarSettingsUi
    };
    root.HangarSettingsUi = HangarSettingsUi;
    if (typeof module !== 'undefined' && module.exports) module.exports = HangarSettingsUi;
})(typeof window !== 'undefined' ? window : globalThis);
