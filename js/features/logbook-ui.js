// features/logbook-ui.js — the Logbook screen: scrubber, file tree, restore.
//
// The screen is the point of the whole plugin: scroll back through moments, find
// the file, take it. Everything that decides *what* is shown — row shaping, badge
// resolution, the selection label, the restore plan — is a pure function at the
// top of this file, so the interesting logic is unit tested without a DOM, a
// mount, or a repository. The component below is deliberately thin glue over
// those functions plus core/logbook.js.
//
// index.html ships an empty #hangar-logbook and boot.js only injects the modal
// partials, so the screen markup lives here and mounts itself before Alpine
// starts. That keeps the feature one file instead of a file plus an entry in a
// loader list nobody remembers to update.
'use strict';
(function (root) {
    const E = root.HangarErrors ||
        (typeof require === 'function' ? require('../core/errors.js') : null);
    const L = root.HangarLogbook ||
        (typeof require === 'function' ? require('../core/logbook.js') : null);
    const R = root.HangarRestic ||
        (typeof require === 'function' ? require('../engine/restic.js') : null);
    const Cfg = root.HangarConfig ||
        (typeof require === 'function' ? require('../core/config.js') : null);
    const Repos = root.HangarRepos ||
        (typeof require === 'function' ? require('../core/repos.js') : null);
    const Secrets = root.HangarSecrets ||
        (typeof require === 'function' ? require('../core/secrets.js') : null);

    // app.js registers these on the global after every feature has loaded, so it
    // is resolved per call rather than captured here.
    function dialogs() { return root.HangarDialogs || {}; }

    const CONTAINER_ID = 'hangar-logbook';
    const RESTORE_MODAL_ID = 'hangar-restore';

    // Alternate-location restore is first because it is the one that cannot
    // destroy anything; §8 of the design makes the destructive path the one the
    // user has to reach for.
    const RESTORE_MODES = ['alternate', 'original'];
    const DEFAULT_RESTORE_MODE = 'alternate';
    const DEFAULT_RESTORE_TARGET = '/var/tmp/hangar-restore';
    const RESTORE_PREFS_KEY = 'hangar:restore-preferences:v1';
    const MAX_RESTORE_RECENTS = 12;
    const DISK_MODAL_ID = 'hangar-disk-export';
    const DISK_FORMATS = ['raw', 'img', 'vhdx', 'vhd', 'qcow2', 'vdi', 'vmdk'];

    // Browser-local UI preferences, not privileged repository settings. Ignore
    // corrupt/invalid stored paths and do not let storage failures block restore.
    function safeRestorePath(path) {
        return typeof path === 'string' && path.startsWith('/') &&
            path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path) && path !== '/';
    }

    function normalizeRestorePrefs(input) {
        const o = input && typeof input === 'object' ? input : {};
        const seen = new Set();
        const paths = [];
        (Array.isArray(o.paths) ? o.paths : []).forEach((path) => {
            if (!safeRestorePath(path) || seen.has(path) || paths.length >= MAX_RESTORE_RECENTS) return;
            seen.add(path);
            paths.push(path);
        });
        return { paths, dropParent: o.dropParent === true };
    }

    function readRestorePrefs(storage) {
        try {
            const store = storage || root.localStorage;
            return normalizeRestorePrefs(JSON.parse(store.getItem(RESTORE_PREFS_KEY) || '{}'));
        } catch (_) {
            return normalizeRestorePrefs(null);
        }
    }

    function writeRestorePrefs(prefs, storage) {
        const normalized = normalizeRestorePrefs(prefs);
        try {
            const store = storage || root.localStorage;
            store.setItem(RESTORE_PREFS_KEY, JSON.stringify(normalized));
        } catch (_) { /* private browsing or blocked localStorage */ }
        return normalized;
    }

    function diskExportPath(baseName, format) {
        const name = str(baseName).trim();
        if (!DISK_FORMATS.includes(format) || !name.startsWith('/') || name === '/' ||
            /[\x00-\x1f\x7f]/.test(name) || name.length > 4000 ||
            name.endsWith('/') || /\.(raw|img|vhdx|vhd|qcow2|vdi|vmdk)$/i.test(name))
            return '';
        return name + '.' + format;
    }

    const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    function fail(message, detail) {
        return E.create(E.KIND.GENERIC, message, detail === undefined ? null : detail);
    }

    // ---- pure: paths --------------------------------------------------------

    // Guarded like engine/restic.js: a value with a throwing toString (a
    // null-prototype object from parsed JSON, a Proxy) would otherwise escape as
    // an untyped TypeError past every typed error path below.
    function str(v) {
        if (v === null || v === undefined) return '';
        try {
            return String(v);
        } catch (e) {
            return '';
        }
    }

    // Anything that would truncate a path at a syscall or split a line in output
    // this screen parses back.
    const UNSAFE_RE = /[\u0000\r\n]/;

    // Collapses repeated separators so '/etc//' and '/etc' are the same node —
    // otherwise a badge keyed on one spelling never matches a row on the other.
    function normalizePath(p) {
        const s = str(p).replace(/\/{2,}/g, '/');
        if (s === '' || s === '/') return '/';
        return s.replace(/\/+$/, '') || '/';
    }

    function joinPath(base, name) {
        const b = normalizePath(base);
        const n = str(name).replace(/^\/+/, '');
        if (n === '') return b;
        return b === '/' ? '/' + n : b + '/' + n;
    }

    function parentOf(path) {
        const p = normalizePath(path);
        if (p === '/') return '/';
        const cut = p.lastIndexOf('/');
        return cut <= 0 ? '/' : p.slice(0, cut);
    }

    function breadcrumbsFor(path) {
        const p = normalizePath(path);
        const out = [{ label: 'Snapshot root', path: '/' }];
        if (p === '/') return out;
        let acc = '';
        p.split('/').forEach((seg) => {
            if (seg === '') return;
            acc += '/' + seg;
            out.push({ label: seg, path: acc });
        });
        return out;
    }

    // ---- pure: formatting ---------------------------------------------------

    // BINARY units, identical to js/features/overview.js and js/features/jobs-ui.js.
    // hangar showed the same repository three ways on three screens — 34.9 GiB
    // added, 14.8 GiB on disk, 40.1 GB in the snapshot — and the last of those
    // differed from the others in UNIT as well as in meaning, which turned three
    // honest numbers into a puzzle. One convention everywhere, and it is restic's:
    // `restic forget --prune` reports GiB, so what hangar shows matches what the
    // same repository reports at a shell.
    const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
    const STEP = 1024;

    function formatBytes(bytes) {
        // Number(true) is 1, so an unguarded boolean would render as a 1-byte file.
        if (typeof bytes === 'boolean') return '0 B';
        const raw = Number(bytes);
        if (!Number.isFinite(raw) || raw <= 0) return '0 B';
        // Clamped rather than divided down: past MAX_SAFE_INTEGER the division
        // chain reaches exponential notation ('1e+285 PB'), which is not a size a
        // human can read and is not a size a filesystem can hold either.
        const n = Math.min(raw, Number.MAX_SAFE_INTEGER);
        if (n < STEP) return Math.round(n) + ' B';
        let value = n;
        let unit = 0;
        while (value >= STEP && unit < UNITS.length - 1) {
            value /= STEP;
            unit++;
        }
        const rounded = Math.round(value * 10) / 10;
        const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
        return text + ' ' + UNITS[unit];
    }

    // Accepts what the three sources actually produce: an ISO string (restic),
    // epoch seconds as a string (`find -printf %T@`), or a Date.
    //
    // Every branch re-checks the constructed Date. isFinite() is not enough: a
    // magnitude past 8.64e15 is outside the Date range and the Invalid Date it
    // produces is truthy, so it would travel all the way to getUTCDate() and print
    // a label reading 'NaN undefined NaN'. core/logbook.js guards the same trap.
    function toDateSafe(value) {
        if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
        if (typeof value === 'number' && isFinite(value))
            return valid(new Date(value < 1e12 ? value * 1000 : value));
        const s = str(value).trim();
        if (s === '') return null;
        if (/^\d+(\.\d+)?$/.test(s)) return valid(new Date(Math.round(parseFloat(s) * 1000)));
        return valid(new Date(s));
    }

    function valid(d) { return isNaN(d.getTime()) ? null : d; }

    function pad2(n) { return n < 10 ? '0' + n : String(n); }

    // UTC, for the same reason core/logbook.js bands in UTC: a label derived from
    // the browser's zone would disagree with the snapshot directory name the user
    // is looking at. The column is labelled UTC in the markup.
    function absoluteLabel(value) {
        const d = toDateSafe(value);
        if (!d) return 'unknown';
        return d.getUTCDate() + ' ' + MONTHS_SHORT[d.getUTCMonth()] + ' ' +
            d.getUTCFullYear() + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    }

    function clockLabel(value) {
        const d = toDateSafe(value);
        if (!d) return '--:--';
        return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    }

    // ---- pure: the scrubber -------------------------------------------------

    function momentFor(snapshot, now) {
        const time = snapshot && typeof snapshot === 'object' ? snapshot.time : snapshot;
        const id = (snapshot && snapshot.id) ? String(snapshot.id) : '';
        return {
            id: id,
            shortId: (snapshot && snapshot.shortId) ? String(snapshot.shortId) : id.slice(0, 8),
            time: time === undefined ? null : time,
            absolute: absoluteLabel(time),
            clock: clockLabel(time),
            relative: L.formatRelative(time, now),
            host: (snapshot && snapshot.hostname) ? String(snapshot.hostname) : '',
            paths: (snapshot && Array.isArray(snapshot.paths)) ? snapshot.paths.map(String) : [],
            snapshot: snapshot
        };
    }

    // Snapshots -> the bands the scrubber renders, newest first. The banding
    // itself belongs to core/logbook.js; this only decorates it with the two
    // labels each moment shows.
    function timelineModel(snapshots, now) {
        return L.buildTimeline(snapshots, now).map((band) => ({
            key: band.key,
            label: band.label,
            granularity: band.granularity,
            moments: band.snapshots.map((s) => momentFor(s, now))
        }));
    }

    // ---- pure: the file tree ------------------------------------------------

    const FIND_TYPES = { d: 'dir', f: 'file', l: 'link' };

    // `find -printf` rather than `ls -l`: the field order is ours, so nothing has
    // to be recovered from a locale-dependent column layout, and a name
    // containing spaces stays intact.
    const FIND_FORMAT = '%y\\t%s\\t%T@\\t%f\\n';

    function listDirArgv(fsPath) {
        const p = str(fsPath);
        if (p === '') throw fail('a directory path is required to list it');
        // A NUL truncates the path at the syscall and a newline splits the reply
        // this screen parses back line by line, so either would list a directory
        // other than the one the breadcrumb claims.
        if (UNSAFE_RE.test(p))
            throw fail('that directory name contains a character the Logbook cannot list',
                { path: JSON.stringify(p) });
        return ['find', p, '-mindepth', '1', '-maxdepth', '1', '-printf', FIND_FORMAT];
    }

    // One entry per line: type, size, mtime, name — name last because it is the
    // only field that can contain a tab.
    function parseFindOutput(text, dirPath) {
        const out = [];
        const raw = str(text);
        if (raw.trim() === '') return out;
        raw.split(/\r?\n/).forEach((line) => {
            if (line === '') return;
            const parts = line.split('\t');
            if (parts.length < 4) return;              // noise, or a truncated tail
            const name = parts.slice(3).join('\t');
            if (name === '' || name === '.' || name === '..') return;
            const size = Number(parts[1]);
            out.push({
                name: name,
                type: FIND_TYPES[parts[0]] || 'other',
                size: Number.isFinite(size) ? size : 0,
                mtime: parts[2],
                path: joinPath(dirPath === undefined ? '/' : dirPath, name)
            });
        });
        return out;
    }

    // The no-FUSE path. `restic ls --json --recursive` returns the whole tree, so
    // the directory being viewed is selected here rather than by re-running
    // restic for every folder the user opens.
    function lsEntriesFor(nodes, dirPath) {
        const dir = normalizePath(dirPath === undefined ? '/' : dirPath);
        const out = [];
        (Array.isArray(nodes) ? nodes : []).forEach((n) => {
            if (!n || typeof n !== 'object') return;
            const path = normalizePath(n.path);
            if (path === '/' || parentOf(path) !== dir) return;
            const name = str(n.name) || path.slice(path.lastIndexOf('/') + 1);
            if (name === '') return;
            const size = Number(n.size);
            out.push({
                name: name,
                type: n.type === 'dir' ? 'dir' : (n.type === 'symlink' ? 'link' : 'file'),
                size: Number.isFinite(size) ? size : 0,
                mtime: n.mtime || null,
                path: path
            });
        });
        return out;
    }

    function badgeClassFor(badge) {
        const b = str(badge);
        if (b === 'added' || b === 'modified' || b === 'removed') return 'hangar-badge ' + b;
        return '';
    }

    function isDirEntry(e) { return e && e.type === 'dir'; }

    // Folders first, then case-insensitive by name: the order a file manager uses,
    // and the one a user scanning for a filename expects.
    function compareEntries(a, b) {
        const da = isDirEntry(a) ? 0 : 1;
        const db = isDirEntry(b) ? 0 : 1;
        if (da !== db) return da - db;
        const la = str(a.name).toLowerCase();
        const lb = str(b.name).toLowerCase();
        if (la < lb) return -1;
        if (la > lb) return 1;
        return str(a.name) < str(b.name) ? -1 : (str(a.name) > str(b.name) ? 1 : 0);
    }

    function badgeAt(badges, path) {
        if (!badges || typeof badges !== 'object') return null;
        // badges from diffToBadges is a null-prototype map, so hasOwnProperty has
        // to be borrowed rather than called on it.
        return Object.prototype.hasOwnProperty.call(badges, path) ? str(badges[path]) : null;
    }

    // Directory entries -> the rows the tree renders, with change badges resolved
    // against the diff to the adjacent older snapshot.
    function treeRowsFor(entries, badges) {
        const list = (Array.isArray(entries) ? entries : [])
            .filter((e) => e && typeof e === 'object' && str(e.name) !== '');
        const rows = list.map((e) => {
            const path = normalizePath(e.path !== undefined && e.path !== null && e.path !== ''
                ? e.path : '/' + str(e.name));
            const dir = isDirEntry(e);
            const size = Number(e.size);
            const badge = badgeAt(badges, path);
            return {
                name: str(e.name),
                path: path,
                key: path,
                type: str(e.type) || 'file',
                isDir: dir,
                isLink: e.type === 'link',
                size: Number.isFinite(size) ? size : 0,
                // A directory's own inode size is noise to a user deciding what to
                // restore, so it is not shown.
                sizeLabel: dir ? '' : formatBytes(size),
                mtime: e.mtime === undefined ? null : e.mtime,
                mtimeLabel: absoluteLabel(e.mtime),
                badge: badge,
                badgeClass: badgeClassFor(badge)
            };
        });
        rows.sort(compareEntries);
        return rows;
    }

    // ---- pure: selection ----------------------------------------------------

    function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

    // "3 files, 1 folder (2.4 MB)" — the label above the Restore button, so it has
    // to state exactly what the button will act on.
    function selectionSummary(selected) {
        const list = (Array.isArray(selected) ? selected : [])
            .filter((r) => r && typeof r === 'object');
        if (!list.length) return 'Nothing selected';

        let files = 0;
        let folders = 0;
        let bytes = 0;
        list.forEach((r) => {
            if (r.isDir || r.type === 'dir') {
                folders++;
                return;
            }
            files++;
            const n = Number(r.size);
            if (Number.isFinite(n) && n > 0) bytes += n;
        });

        const parts = [];
        if (files) parts.push(plural(files, 'file', 'files'));
        if (folders) parts.push(plural(folders, 'folder', 'folders'));
        // Folder contents are not walked, so a folder-only selection has no
        // trustworthy size and claiming one would understate the restore.
        return parts.join(', ') + (bytes > 0 ? ' (' + formatBytes(bytes) + ')' : '');
    }

    // ---- pure: the restore plan ---------------------------------------------

    // An entry that names nothing is dropped rather than coerced. normalizePath()
    // turns null into '/', so coercing here would silently promote a hole in the
    // selection into "the whole snapshot" — which in original mode means restoring
    // over the running system.
    function includePathsFrom(selection) {
        const seen = Object.create(null);
        const out = [];
        (Array.isArray(selection) ? selection : []).forEach((r) => {
            if (r === null || r === undefined) return;
            const raw = typeof r === 'object' ? (r.path || r.name) : r;
            if (raw === null || raw === undefined || str(raw).trim() === '') return;
            const path = normalizePath(raw);
            if (path === '' || seen[path]) return;
            seen[path] = true;
            out.push(path);
        });
        return out;
    }

    // A descriptor, not a command line: it is handed straight to
    // HangarRestic.run('restore', ...), which is the only module allowed to know
    // what restic's flags are called.
    //
    // `mode` defaults to 'alternate' because that is the mode that cannot
    // overwrite anything; 'original' always carries a destructive warning, which
    // the modal turns into a danger confirmation.
    function restorePlan(selection, mode, target, opts) {
        const o = opts || {};
        const m = (mode === undefined || mode === null || mode === '') ? DEFAULT_RESTORE_MODE : String(mode);
        if (RESTORE_MODES.indexOf(m) < 0)
            throw fail('Unknown restore mode: ' + m, { mode: m, modes: RESTORE_MODES });

        const include = includePathsFrom(selection);
        const warnings = [];
        const problems = [];

        if (!include.length) problems.push('Select at least one file or folder to restore.');

        let dest;
        if (m === 'original') {
            // restic writes paths relative to --target, so the original location
            // is target '/'. The include list keeps it to the selection.
            dest = '/';
            warnings.push('Files will be written back to their original locations, ' +
                'replacing whatever is there now.');
            if (include.indexOf('/') >= 0)
                warnings.push('The selection includes the snapshot root, so this restores the ' +
                    'whole snapshot over the running system.');
        } else {
            const raw = ((target === undefined || target === null) ? str(o.target) : str(target)).trim();
            dest = raw === '' ? '' : normalizePath(raw);
            if (raw === '') problems.push('Choose a directory to restore into.');
            else if (UNSAFE_RE.test(raw)) {
                problems.push('The restore directory must not contain line breaks or control characters.');
                dest = '';
            } else if (raw.charAt(0) !== '/')
                problems.push('The restore directory must be an absolute path.');
            else if (dest === '/')
                warnings.push('Restoring into "/" writes over the original locations, ' +
                    'exactly as an original-location restore would.');
        }

        const destructive = m === 'original' || dest === '/';
        const dropParent = m === 'alternate' && o.dropParent === true;
        const sourceFolder = dropParent && include.length ? parentOf(include[0]) : '';
        if (dropParent && (destructive || include.some((path) => path === '/' || parentOf(path) !== sourceFolder)))
            problems.push('Choose items from one folder and a destination other than the filesystem root.');
        const snapshot = str(o.snapshot);
        if (snapshot === '') problems.push('No moment is selected.');

        return {
            op: 'restore',
            mode: m,
            snapshot: snapshot,
            target: dest,
            include: include,
            sourceFolder: sourceFolder,
            verify: !!o.verify,
            destructive: destructive,
            warnings: warnings,
            problems: problems,
            valid: problems.length === 0
        };
    }

    // ---- pure: empty states -------------------------------------------------
    //
    // The Logbook is the LAST screen a user opens — you browse snapshots after you
    // have a repository, a job and a run. So an empty Logbook is almost never "the
    // Logbook is broken"; it is a step earlier in the chain that has not happened.
    // "Nothing to show here." describes that without helping, and leaves the user
    // looking at a Restore button that cannot do anything.
    //
    // Pure, so the wording and the routing are testable without a browser.
    function emptyGuidance(state) {
        const s = state || {};
        if (s.busy) return null;                      // still loading: say nothing yet
        const repos = Array.isArray(s.repos) ? s.repos : [];
        const snapshots = Array.isArray(s.snapshots) ? s.snapshots : [];

        if (!repos.length) {
            return {
                reason: 'no-repos',
                title: 'No repositories yet',
                text: 'The Logbook shows what was in a backup at a chosen moment, so it ' +
                    'needs a repository to read from — the encrypted destination your ' +
                    'backups are written to.',
                actionLabel: 'Add a repository',
                tab: 'repos'
            };
        }
        if (s.requireMount && s.reader !== 'mount') {
            return {
                reason: 'not-mounted',
                title: 'Repository is not mounted',
                text: 'Logbook loading is paused until this repository is mounted. ' +
                    'Press Mount to connect to the backup and browse snapshots.',
                actionLabel: 'Mount repository',
                action: 'mount',
                tab: ''
            };
        }
        if (!snapshots.length) {
            return {
                reason: 'no-snapshots',
                title: 'Nothing has been backed up yet',
                text: 'This repository exists but holds no snapshots, so there is no moment ' +
                    'to scroll back to. A job decides what gets backed up and when; the ' +
                    'first run creates the first snapshot.',
                actionLabel: 'Create a backup job',
                tab: 'jobs'
            };
        }
        // Repositories and snapshots both exist — an empty folder is just an empty
        // folder and needs no advice.
        return null;
    }

    // ---- pure: error presentation -------------------------------------------

    // A typed failure becomes a button, never a toast (design §8).
    const REMEDIATION_LABELS = {
        'unlock': 'Unlock repository',
        'reprompt': 'Enter password',
        'init': 'Initialise repository',
        'list-unreadable': 'Show unreadable files',
        'free-space': 'Check free space',
        // Cockpit's own header owns the switch; this page cannot flip it, so
        // the button says where to look instead of pretending it can.
        'grant-access': 'How to grant access',
        // Deliberately not 'Try again': retrying an expired sign-in fails
        // identically, every time, which is how the failure stays invisible.
        'reauthorize': 'Sign in again',
        'retry': 'Try again'
    };

    function remediationLabel(action) {
        return REMEDIATION_LABELS[str(action)] || '';
    }

    function errorView(e) {
        if (!e) return null;
        const action = E.remediationFor(e);
        return {
            kind: E.isHangarError(e) ? e.kind : E.KIND.UNKNOWN,
            message: str(e && e.message) || 'Something went wrong.',
            fatal: E.isFatal(e),
            action: action,
            actionLabel: remediationLabel(action)
        };
    }

    // A non-fatal outcome — READ_ERRORS above all — is a partial success and must
    // never wear the failure colour (design §8). The class is derived here rather
    // than in the template so the rule is unit tested rather than eyeballed.
    function errorAlertClass(view) {
        if (!view) return '';
        return view.fatal ? 'alert alert-danger' : 'alert alert-warning';
    }

    function noticeAlertClass(kind) {
        const k = str(kind);
        if (k === 'warning') return 'alert alert-warning';
        if (k === 'info') return 'alert alert-info';
        return 'alert alert-success';
    }

    // restic `error` messages name the file in `item`; `message` is the reason.
    // Both are kept so the list reads "/var/lib/x — permission denied" rather than
    // a bare path the user cannot act on.
    function unreadableFromMessages(messages) {
        const seen = Object.create(null);
        const out = [];
        (Array.isArray(messages) ? messages : []).forEach((m) => {
            if (m === null || m === undefined) return;
            let text;
            if (typeof m === 'object') {
                const item = str(m.item).trim();
                const why = str(m.message || (m.error && m.error.message)).trim();
                text = item && why ? item + ' — ' + why : (item || why);
            } else {
                text = str(m).trim();
            }
            if (text === '' || seen[text]) return;
            seen[text] = true;
            out.push(text);
        });
        return out;
    }

    // The same list, recovered from a typed error rather than from a run result:
    // classifyExit() keeps the raw stderr in `detail`, and that is the only place
    // the unreadable files survive when restic exited 3 on a non-streaming op.
    function unreadableFromError(e) {
        if (!e || typeof e !== 'object') return [];
        const detail = e.detail;
        if (!detail || typeof detail !== 'object') return [];
        const collected = [];
        if (Array.isArray(detail.errors)) detail.errors.forEach((m) => collected.push(m));
        if (Array.isArray(detail.unreadable)) detail.unreadable.forEach((m) => collected.push(m));
        if (typeof detail.stderr === 'string' && detail.stderr !== '') {
            R.parseJsonLines(detail.stderr).forEach((m) => {
                if (m && m.message_type === 'error') collected.push(m);
            });
        }
        return unreadableFromMessages(collected);
    }

    // ---- impure: thin transport ---------------------------------------------

    function hasCockpit() {
        return typeof cockpit !== 'undefined' && !!cockpit && typeof cockpit.spawn === 'function';
    }

    // Opening the channel can fail outright (no superuser bridge, protocol error).
    // Callers only ever .catch() this, so a synchronous throw would escape every
    // error path they have.
    function spawnText(argv) {
        if (!hasCockpit())
            return Promise.reject(fail('cockpit is unavailable', { argv: argv }));
        try {
            return Promise.resolve(cockpit.spawn(argv, { superuser: 'require', err: 'message' }));
        } catch (e) {
            return Promise.reject(fail((e && e.message) || 'Could not start the command',
                { argv: argv }));
        }
    }

    // HangarRestic.run() folds a JSON-*lines* stream into a progress summary,
    // which is exactly wrong for snapshots/ls/diff: those emit a single JSON
    // document that the fold discards. Argument building, exit classification and
    // parsing still go through the engine — only the transport is local.
    function resticText(op, opts) {
        let argv;
        try {
            argv = [(opts && opts.binary) || 'restic'].concat(R.buildArgs(op, opts || {}));
        } catch (e) {
            return Promise.reject(e);
        }
        return spawnText(argv).catch((ex) => {
            // An already-typed failure is one restic never got to see — the channel
            // was refused, or there is no cockpit. Passing it through classifyExit
            // would relabel it 'restic exited with an unexpected status' and lose
            // the only sentence that told the user what actually went wrong.
            if (E.isHangarError(ex)) throw ex;
            throw R.classifyExit(ex && ex.exit_status, (ex && (ex.message || ex.problem)) || '');
        });
    }

    function downloadName(row) {
        return (row.name || 'snapshot') + (row.isDir ? '.zip' : '');
    }

    function downloadUrl(transport, repoId, snapshot, row) {
        if (!transport || !transport.csrf_token)
            throw fail('Cockpit is not ready to start a download.');
        const name = downloadName(row);
        const utf8Name = encodeURIComponent(name).replace(/['()*]/g,
            (c) => '%' + c.charCodeAt(0).toString(16));
        const asciiName = name.replace(/[^\x20-\x7e]|["\\/]/g, '_');
        const channel = {
            host: transport.host,
            payload: 'stream',
            binary: 'raw',
            superuser: 'require',
            err: 'message',
            spawn: ['/usr/libexec/hangar/hangar-run', '--download', repoId, snapshot,
                row.isDir ? 'zip' : 'file', row.path],
            external: {
                'content-disposition': 'attachment; filename="' + asciiName +
                    '"; filename*=UTF-8\'\'' + utf8Name,
                'content-type': row.isDir ? 'application/zip' : 'application/octet-stream'
            }
        };
        const query = JSON.stringify(channel).replace(/[^\x00-\x7f]/g,
            (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
        const prefix = new URL(transport.uri('channel/' + transport.csrf_token)).pathname;
        return prefix + '?' + root.btoa(query);
    }

    // ---- the screen component ----------------------------------------------

    function hangarLogbookUi() {
        return {
            // What to tell the user when there is nothing to browse, and which
            // step to send them to. Null once there are snapshots.
            guidance() {
                return emptyGuidance({
                    repos: this.repos,
                    snapshots: this.snapshots,
                    busy: this.busy,
                    requireMount: this.logbookRequireMount,
                    reader: this.reader
                });
            },

            // repositories
            repos: [],
            repoId: '',
            repo: null,

            // scrubber
            snapshots: [],
            bands: [],
            moment: null,

            // tree
            cwd: '/',
            entries: [],
            badges: {},
            rows: [],
            crumbs: [{ label: 'Snapshot root', path: '/' }],
            selected: [],

            // What the selected snapshot holds. Read separately from the tree
            // because `restic stats` walks the whole snapshot and the file list
            // must not wait on it.
            momentStats: null,          // { totalSize, totalFileCount } | null
            momentStatsFor: '',         // the snapshot id those numbers describe
            momentStatsBusy: false,

            // how the tree was read, and why
            reader: 'none',            // 'mount' | 'ls' | 'none'
            fallbackReason: '',
            mountPoint: '',
            allowLocalAccess: false,
            preventAutoMount: false,
            logbookRequireMount: false,
            mountActionBusy: false,
            _unmounting: null,

            // status
            //
            // `busy` is derived from a DEPTH, not set directly: picking a
            // repository starts loadSnapshots which starts loadTree, so several
            // loads are in flight at once. With a plain boolean the first one to
            // finish declares the screen idle while the others are still working
            // — and because Alpine applies x-show on an animation frame, a
            // show/hide/show flurry can even settle on the wrong one and leave
            // "Mounting the repository…" on screen over a finished tree.
            busy: false,
            busyLabel: '',
            busyDepth: 0,
            error: null,
            unreadable: [],
            unreadableTitle: '',
            showUnreadable: false,
            notice: '',
            noticeKind: 'success',
            progress: null,
            // The VHD export runs as an independent systemd service, NOT a
            // Cockpit child process. Status survives tab close and re-login.
            vhdJob: { state: 'idle' },
            vhdConnection: '',
            vhdShowLog: false,
            vhdStartPending: false,
            vhdAbortPending: false,
            _vhdTimer: null,
            _vhdPolling: false,
            _vhdStopped: false,

            idleSec: 900,
            mountRootSetting: '',
            visible: false,
            _idle: null,

            // --- lifecycle ---------------------------------------------------

            async init() {
                try {
                    const settings = await Cfg.readGlobal();
                    this.applyMountSettings(settings);
                } catch (e) {
                    // Defaults are enough to browse; a broken global config is the
                    // Settings screen's problem, not the Logbook's.
                }
                if (root.addEventListener) {
                    // A FUSE mount outlives the page by design, so leaving without
                    // dropping it would strand it until the idle timer fires.
                    root.addEventListener('hangar:settings-saved', (event) => this.applyMountSettings(event.detail));
                    root.addEventListener('hangar:remount-snapshots', (event) => {
                        const request = event && event.detail;
                        if (!request) return;
                        request.claimed = true;
                        this.remountSnapshots().then(request.resolve, request.reject);
                    });
                    root.addEventListener('hangar:force-unmounted', () => {
                        this.clearIdle();
                        this.reader = 'none';
                        this.mountPoint = '';
                        this.fallbackReason = '';
                        if (this.logbookRequireMount) this.clearLoadedContent();
                    });
                    root.addEventListener('pagehide', () => {
                        this.releaseMount();
                        this.stopVhdMonitor();
                    });
                }
                this.startVhdMonitor();
                await this.loadRepos();
            },

            // Driven by x-effect on the parent's `tab`, so it must be cheap and
            // idempotent — it runs on every reactive change, not only on a switch.
            onScreenChange(tab) {
                const nowVisible = tab === 'logbook';
                if (nowVisible === this.visible) return;
                this.visible = nowVisible;
                if (nowVisible) {
                    this.touchIdle();
                    // The snapshot list was read when this screen first loaded. A
                    // backup that finished afterwards — from the timer, from the
                    // Jobs screen, from a shell — left this showing a repository
                    // that no longer exists, and the empty state made it worse:
                    // "Nothing has been backed up yet" about a repository that had
                    // just been filled with 475,000 files.
                    this.refreshOnShow();
                } else if (!this.preventAutoMount && Number(this.idleSec) !== 0) {
                    this.releaseMount();
                }
            },

            clearLoadedContent() {
                this.snapshots = [];
                this.bands = [];
                this.moment = null;
                this.entries = [];
                this.badges = {};
                this.rows = [];
                this.crumbs = [{ label: 'Snapshot root', path: '/' }];
                this.selected = [];
                this.cwd = '/';
                this.momentStats = null;
                this.momentStatsFor = '';
                this.momentStatsBusy = false;
                this._lsNodes = null;
            },

            // Read-only systemd probe: discovers an existing mount without ever
            // starting a new one.
            async syncMountState() {
                if (!this.repoId || !this.repo) return false;
                try {
                    const state = await L.isMounted(this.repoId, this.mountRoot());
                    if (state && state.mounted) {
                        const point = L.mountPoint(this.repoId, this.mountRoot());
                        const ready = await L.waitForMount(point, { timeoutMs: 2000, intervalMs: 200 });
                        if (ready) {
                            this.mountPoint = point;
                            this.reader = 'mount';
                            this.fallbackReason = '';
                            return true;
                        }
                    }
                } catch (_e) { /* systemd unavailable or unit missing */ }
                if (this.reader === 'mount') {
                    this.reader = 'none';
                    this.mountPoint = '';
                }
                return false;
            },

            // Cheap on purpose: `restic snapshots` and nothing else unless the set
            // actually changed. Re-selecting a moment remounts and re-lists, which
            // would throw away the folder the user was looking at every time they
            // glanced at another tab.
            async refreshOnShow() {
                if (!this.repoId || this.busy) return false;
                if (this.logbookRequireMount && this.reader !== 'mount') {
                    const mounted = await this.syncMountState();
                    if (!mounted) {
                        if (!this.preventAutoMount && this.visible) {
                            return this.mountRepository();
                        }
                        return false;
                    }
                }
                let fresh;
                try {
                    fresh = R.parseSnapshots(await resticText('snapshots', this.resticOpts()));
                } catch (e) {
                    return false;           // a failed refresh must not break browsing
                }
                const ids = (list) => (list || []).map((s) => str(s && s.id)).sort().join(',');
                if (ids(fresh) === ids(this.snapshots)) {
                    if (this.moment && this.reader === 'none') await this.loadTree();
                    return false;
                }

                this.snapshots = fresh;
                this.bands = timelineModel(this.snapshots, Date.now());
                const stillThere = this.moment &&
                    fresh.some((s) => str(s.id) === str(this.moment.id));
                if (stillThere) {
                    if (this.reader === 'none') await this.loadTree();
                    return true;
                }
                const first = this.bands.length ? this.bands[0].moments[0] : null;
                if (first) await this.selectMoment(first);
                else { this.moment = null; this.rows = []; this.entries = []; }
                return true;
            },

            // A configured timeout past the 32-bit millisecond ceiling is clamped by
            // setTimeout to 1ms, which would drop the mount the instant the screen
            // opened. Bounded to a day: longer than that is a forgotten mount, not
            // an idle one.
            // Empty means "use the built-in default"; core/logbook.js decides what
            // that is, so the default lives in exactly one place.
            // The shared folder/file picker. Two behaviours, deliberately:
            //   * a single-value field is REPLACED;
            //   * a multi-line field (one path per line) gets the choice APPENDED, because
            //     replacing a list of paths with one would quietly discard the rest.
            // Cancelling changes nothing in either case.
            async browsePath(fieldKey, opts) {
                const D = root.HangarDialogs;
                if (!D || typeof D.pickPath !== 'function') return false;
                const o = opts || {};
                const multi = !!o.multi;
                // The restore dialog keeps its fields flat rather than under a
                // `form` object, so callers there pass bag:'self'.
                const bag = o.bag === 'self' ? this : (o.bag ? this[o.bag] : this.form);
                if (!bag) return false;
                const currentRaw = String(bag[fieldKey] || '');
                const lines = currentRaw.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
                const picked = await D.pickPath({
                    mode: o.mode || 'dir',
                    title: o.title || '',
                    current: multi ? (lines[lines.length - 1] || '') : currentRaw.trim()
                });
                if (picked === null || picked === undefined) return false;
                if (!multi) { bag[fieldKey] = picked; return true; }
                if (lines.indexOf(picked) < 0) lines.push(picked);
                bag[fieldKey] = lines.join('\n');
                return true;
            },

            applyMountSettings(settings) {
                const s = settings && typeof settings === 'object' ? settings : {};
                const mountRoot = s.mountRoot || '';
                const allowLocalAccess = s.allowLocalAccess === true;
                const preventAutoMount = s.preventAutoMount === true;
                const logbookRequireMount = s.logbookRequireMount === true;
                if (this.mountRootSetting !== mountRoot || this.allowLocalAccess !== allowLocalAccess)
                    this.releaseMount();
                if (s.mountIdleTimeoutSec !== undefined && s.mountIdleTimeoutSec !== null) {
                    const sec = Number(s.mountIdleTimeoutSec);
                    if (Number.isFinite(sec) && sec >= 0) this.idleSec = sec;
                }
                this.mountRootSetting = mountRoot;
                this.allowLocalAccess = allowLocalAccess;
                this.preventAutoMount = preventAutoMount;
                this.logbookRequireMount = logbookRequireMount;
                if (Number(this.idleSec) === 0) this.clearIdle();
                if (logbookRequireMount && this.reader !== 'mount') {
                    this.reader = 'none';
                    this.fallbackReason = '';
                    this.clearLoadedContent();
                }
            },

            mountRoot() { return this.mountRootSetting || ''; },

            idleMs() {
                const sec = Number(this.idleSec);
                if (!Number.isFinite(sec)) return 900 * 1000;
                return Math.min(Math.max(60, sec), 86400) * 1000;
            },

            touchIdle() {
                this.clearIdle();
                if (Number(this.idleSec) === 0) return;
                if (!root.setTimeout) return;
                this._idle = root.setTimeout(() => {
                    this._idle = null;
                    this.releaseMount();
                    if (this.logbookRequireMount) this.clearLoadedContent();
                    this.noticeKind = 'info';
                    this.notice = 'The repository was unmounted after being idle.';
                }, this.idleMs());
                if (this._idle && typeof this._idle.unref === 'function') this._idle.unref();
            },

            clearIdle() {
                if (this._idle && root.clearTimeout) root.clearTimeout(this._idle);
                this._idle = null;
            },

            releaseMount() {
                this.clearIdle();
                if (this.reader !== 'mount' || !this.repoId) return;
                this.reader = 'none';
                this.mountPoint = '';
                const pending = L.unmount(this.repoId, this.mountRoot()).catch(() => null);
                this._unmounting = pending;
                return pending;
            },

            // Settings explicitly requests a fresh mount at the saved mount root.
            // Do not just refresh the UI: systemd's existing mount process still
            // serves its original path/options until the service is stopped.
            async remountSnapshots() {
                if (this.busy) throw fail('Logbook is busy; retry after the current operation.');
                if (!this.repoId || !this.repo)
                    return { mounted: false, message: 'No repository selected; settings apply on the next mount.' };
                await this._unmounting;
                const current = await L.isMounted(this.repoId, this.mountRoot());
                if (current.mounted || ['activating', 'deactivating', 'failed'].includes(current.activeState))
                    await L.unmount(this.repoId, this.mountRoot()).catch(() => null);
                this.reader = 'none';
                this.mountPoint = '';
                this.fallbackReason = '';
                if (this.moment) {
                    await this.loadTree({ manual: true });
                } else {
                    await this.ensureMount({ manual: true });
                    if (this.reader === 'mount' && (this.logbookRequireMount || !this.snapshots.length))
                        await this.loadSnapshots();
                }
                if (this.reader !== 'mount')
                    throw fail('Remount failed: ' + (this.fallbackReason || 'snapshot mount was not ready.'));
                this.touchIdle();
                return { mounted: true, message: 'Remounted at ' + this.mountPoint };
            },

            async mountRepository() {
                if (!this.repoId || !this.repo || this.busy || this.mountActionBusy) return false;
                this.mountActionBusy = true;
                this.beginBusy('Mounting the repository…');
                this.clearStatus();
                this.fallbackReason = '';
                try {
                    if (this.reader === 'ls') this.reader = 'none';
                    const mounted = await this.ensureMount({ manual: true });
                    if (!mounted) {
                        this.handleError(fail(this.fallbackReason || 'The repository could not be mounted.'));
                        return false;
                    }
                    this.touchIdle();
                    this.noticeKind = 'success';
                    this.notice = 'Mounted at ' + this.mountPoint + '.';
                    if (!this.snapshots.length) {
                        await this.loadSnapshots();
                    } else if (this.moment) {
                        await this.loadTree();
                    }
                    return true;
                } catch (e) {
                    this.handleError(e);
                    return false;
                } finally {
                    this.mountActionBusy = false;
                    this.endBusy();
                }
            },

            async unmountRepository() {
                if (!this.repoId || this.busy || this.mountActionBusy) return false;
                this.mountActionBusy = true;
                this.beginBusy('Unmounting the repository…');
                this.clearStatus();
                try {
                    await Promise.resolve(this.releaseMount());
                    if (this.logbookRequireMount) this.clearLoadedContent();
                    this.noticeKind = 'info';
                    this.notice = 'The repository was unmounted.';
                    return true;
                } catch (e) {
                    this.handleError(e);
                    return false;
                } finally {
                    this.mountActionBusy = false;
                    this.endBusy();
                }
            },

            // --- status plumbing ----------------------------------------------

            // The one place a failure becomes screen state. A non-fatal kind —
            // READ_ERRORS above all — is a partial success, so the files it could
            // not read are pulled out of the typed error and listed instead of the
            // whole thing being coloured as a failure (design §8).
            handleError(e) {
                if (E && typeof E.logPluginError === 'function' && e)
                    E.logPluginError('logbook', e);
                const view = errorView(e);
                this.error = view;
                if (view && !view.fatal) {
                    const files = unreadableFromError(e);
                    if (files.length) {
                        this.unreadable = files;
                        this.unreadableTitle = 'Some files could not be read.';
                        // Open, not folded away: the rule is that a partial result
                        // *lists* what it skipped. The remediation button then
                        // folds it back once the user has read it.
                        this.showUnreadable = true;
                    }
                }
                return view;
            },

            errorClass() { return errorAlertClass(this.error); },

            noticeClass() { return noticeAlertClass(this.noticeKind); },

            clearStatus() {
                this.error = null;
                this.notice = '';
                this.noticeKind = 'success';
                this.unreadable = [];
                this.unreadableTitle = '';
                this.showUnreadable = false;
            },

            // '42% · 1.2 GB of 3 GB' during a restore. Rendered rather than merely
            // stored: a long restore with no visible progress is indistinguishable
            // from a hung one.
            progressLabel() {
                const p = this.progress;
                if (!p || typeof p !== 'object') return '';
                const pct = Number(p.percent_done);
                const parts = [];
                if (Number.isFinite(pct)) parts.push(Math.round(Math.min(1, Math.max(0, pct)) * 100) + '%');
                const done = Number(p.bytes_done);
                const total = Number(p.total_bytes);
                if (Number.isFinite(done) && done > 0)
                    parts.push(formatBytes(done) + (Number.isFinite(total) && total > 0
                        ? ' of ' + formatBytes(total) : ''));
                return parts.join(' · ');
            },

            // Paired: every beginBusy needs an endBusy in a `finally`, and the
            // label is cleared with the last one so nothing stale is left behind.
            beginBusy(label) {
                this.busyDepth += 1;
                this.busyLabel = label;
                this.busy = true;
            },

            endBusy() {
                this.busyDepth = Math.max(0, this.busyDepth - 1);
                if (this.busyDepth > 0) return;
                this.busy = false;
                this.busyLabel = '';
            },

            // --- repositories and snapshots -----------------------------------

            // The button behind ADMIN_REQUIRED. hangar cannot flip Cockpit's own
            // switch from inside the page, so this asks the shell to re-check —
            // the user turns access on in the header, presses this, and the screen
            // reloads rather than the whole page.
            async grantAccess() {
                if (typeof root.dispatchEvent === 'function' && typeof root.CustomEvent === 'function')
                    root.dispatchEvent(new root.CustomEvent('hangar:recheck-access'));
                return this.loadRepos();
            },

            async loadRepos() {
                this.beginBusy('Looking for repositories…');
                try {
                    const ids = await Cfg.listRepos();
                    const repos = [];
                    const broken = [];
                    for (const id of ids) {
                        try {
                            const r = await Cfg.readRepo(id);
                            if (r) repos.push(Object.assign({ id: id }, r));
                            else broken.push(Cfg.CONF_DIR + '/repos/' + id + '.json — empty');
                        } catch (e) {
                            // One unreadable definition must not hide the others —
                            // but it must not vanish either, or a repository the
                            // user configured is simply missing with no explanation.
                            broken.push(Cfg.CONF_DIR + '/repos/' + id + '.json — ' +
                                (str(e && e.message) || 'could not be read'));
                        }
                    }
                    this.repos = repos;
                    // After selectRepo, which resets the status area: the warning
                    // is about this listing, not about the repository it picked.
                    if (repos.length && !this.repoId) await this.selectRepo(repos[0].id);
                    if (broken.length) {
                        this.unreadable = broken;
                        this.unreadableTitle = 'Some repository definitions could not be read.';
                    }
                } catch (e) {
                    this.handleError(e);
                } finally {
                    this.endBusy();
                }
            },

            async selectRepo(id) {
                if (this.repoId && this.repoId !== id) await this.releaseMount();
                this.clearStatus();
                this.repoId = id;
                this.repo = this.repos.filter((r) => r.id === id)[0] || null;
                this.reader = 'none';
                this.mountPoint = '';
                this.fallbackReason = '';
                this.clearLoadedContent();
                if (this.logbookRequireMount) {
                    const mounted = await this.syncMountState();
                    if (mounted) await this.loadSnapshots();
                    else if (!this.preventAutoMount && this.visible) await this.mountRepository();
                    return;
                }
                await this.loadSnapshots();
            },

            repoUrl() {
                return this.repo ? Repos.buildUrl(this.repo) : '';
            },

            resticOpts(extra) {
                return Object.assign({
                    repoUrl: this.repoUrl(),
                    passwordFile: Secrets.keyPath(this.repoId)
                }, extra || {});
            },

            async loadSnapshots() {
                if (!this.repo) return;
                if (this.logbookRequireMount && this.reader !== 'mount') return;
                this.beginBusy('Reading snapshots…');
                this.error = null;
                try {
                    const text = await resticText('snapshots', this.resticOpts());
                    this.snapshots = R.parseSnapshots(text);
                    this.bands = timelineModel(this.snapshots, Date.now());
                    const first = this.bands.length ? this.bands[0].moments[0] : null;
                    if (first) await this.selectMoment(first);
                } catch (e) {
                    this.handleError(e);
                } finally {
                    this.endBusy();
                }
            },

            // --- the scrubber -------------------------------------------------

            isActive(m) {
                return !!this.moment && this.moment.id === m.id;
            },

            async selectMoment(m) {
                this.moment = m;
                this.selected = [];
                this.cwd = '/';
                this.touchIdle();
                // Deliberately not awaited: the tree is what the user came for,
                // and the size can arrive a second later.
                this.loadMomentStats();
                await this.loadBadges();
                await this.loadTree();
            },

            // The snapshot immediately older than the selected one, which is what
            // the change badges are relative to.
            previousMoment() {
                const flat = [];
                this.bands.forEach((b) => b.moments.forEach((m) => flat.push(m)));
                for (let i = 0; i < flat.length; i++)
                    if (this.moment && flat[i].id === this.moment.id) return flat[i + 1] || null;
                return null;
            },

            async loadBadges() {
                this.badges = {};
                if (this.logbookRequireMount && this.reader !== 'mount') return;
                const prev = this.previousMoment();
                if (!prev || !this.moment || !this.moment.id) return;
                try {
                    const text = await resticText('diff', this.resticOpts({
                        snapshotA: prev.id, snapshotB: this.moment.id
                    }));
                    this.badges = L.diffToBadges(R.parseDiff(text));
                } catch (e) {
                    // Badges are decoration. Losing them must not cost the user the
                    // file tree, which is the thing they came for.
                    this.badges = {};
                }
            },

            // restore-size, not raw-data: a user looking at a snapshot is asking
            // "how much is in here", which is the size of the files as they were —
            // not how many bytes this snapshot happens to occupy after
            // deduplication against its neighbours.
            //
            // Never blocks the tree and never raises: a size that cannot be read
            // is a missing label, not a failed screen.
            async loadMomentStats() {
                const m = this.moment;
                const id = m && str(m.id);
                if (!id || !this.repo || (this.logbookRequireMount && this.reader !== 'mount')) {
                    this.momentStats = null; this.momentStatsFor = ''; return false;
                }
                if (this.momentStatsFor === id && this.momentStats) return true;

                this.momentStats = null;
                this.momentStatsFor = id;
                this.momentStatsBusy = true;
                try {
                    const text = await resticText('stats', this.resticOpts({
                        mode: 'restore-size', snapshotIds: [id]
                    }));
                    // Still the snapshot the user is looking at? They can scrub
                    // faster than a NAS answers.
                    if (this.momentStatsFor !== id) return false;
                    this.momentStats = R.parseStats(text);
                    return true;
                } catch (e) {
                    if (this.momentStatsFor === id) this.momentStats = null;
                    return false;
                } finally {
                    if (this.momentStatsFor === id) this.momentStatsBusy = false;
                }
            },

            // "34.9 GiB · 475,099 files", or '' while unknown.
            momentSizeLabel() {
                if (this.momentStatsBusy) return 'measuring…';
                const st = this.momentStats;
                if (!st || !Number.isFinite(st.totalSize)) return '';
                const files = Number.isFinite(st.totalFileCount) && st.totalFileCount > 0
                    ? ' \u00b7 ' + st.totalFileCount.toLocaleString() + ' files' : '';
                // Named, because the Overview and Repositories screens show two
                // OTHER sizes for the same repository — what the last run added,
                // and what it occupies on disk after deduplication. All three are
                // right; only labels tell a reader which is which.
                return formatBytes(st.totalSize) + files + ' in this snapshot';
            },

            // --- the file tree ------------------------------------------------

            async ensureMount(opts) {
                const manual = !!(opts && opts.manual);
                if (this.reader === 'ls' && !manual) return false;      // already fell back
                if (!this.repo) return false;

                // A transient mount unit carries no environment file, so a backend
                // that needs credentials would mount and then fail to read. Falling
                // back up front beats an empty tree the user cannot explain.
                const env = Repos.envFor(this.repo);
                if (env && Object.keys(env).length) {
                    const reason = 'this repository needs backend credentials that cannot be ' +
                        'handed to a mount unit safely';
                    if (this.logbookRequireMount) {
                        this.reader = 'none';
                        this.mountPoint = '';
                        this.fallbackReason = reason;
                    } else {
                        this.fallback(reason);
                    }
                    return false;
                }

                try {
                    const targetPoint = L.mountPoint(this.repoId, this.mountRoot());
                    if (typeof L.isMountInsideRepo === 'function' &&
                        L.isMountInsideRepo(targetPoint, this.repoUrl())) {
                        throw fail('Cannot mount at ' + targetPoint + ' because it is inside the ' +
                            'repository directory (' + this.repoUrl() + '). Choose a Snapshot mount ' +
                            'folder outside the repository in Settings.');
                    }

                    await this._unmounting;
                    const state = await L.isMounted(this.repoId, this.mountRoot());
                    if (!state.mounted) {
                        if (this.preventAutoMount && !manual) {
                            const reason = 'automatic mounting is disabled in Settings';
                            if (this.logbookRequireMount) {
                                this.reader = 'none';
                                this.mountPoint = '';
                                this.fallbackReason = reason;
                            } else {
                                this.fallback(reason);
                            }
                            return false;
                        }
                        // StopUnit queues the stop. Wait for it to finish before
                        // recreating the transient service with the same name.
                        if (state.activeState === 'deactivating')
                            await spawnText(['systemctl', 'stop', L.mountUnitService(this.repoId)]);
                        this.busyLabel = 'Mounting the repository…';
                        await L.mount({
                            repoId: this.repoId,
                            allowOther: this.allowLocalAccess,
                            repoUrl: this.repoUrl(),
                            passwordFile: Secrets.keyPath(this.repoId),
                            // buildMountArgv insists on a positive integer, and a
                            // fractional mountIdleTimeoutSec from config would
                            // otherwise reject the mount and drop us to the slow
                            // path for a reason no user could guess.
                            maxRuntimeSec: Math.round(Math.max(600, this.idleMs() / 250)),
                            // Settings -> Mount folder. Without threading it here the
                            // setting validates and saves but changes nothing, which
                            // is worse than not offering it.
                            mountRoot: this.mountRoot()
                        });
                    }
                    this.mountPoint = targetPoint;

                    // The unit is running; that is not the same as FUSE serving a
                    // tree. Listing now races the mount and reports a missing path
                    // for a snapshot that is perfectly fine.
                    this.busyLabel = 'Waiting for the snapshot to appear…';
                    const ready = await L.waitForMount(this.mountPoint, { repoId: this.repoId });
                    if (!ready) {
                        const detail = typeof L.readMountFailure === 'function'
                            ? await L.readMountFailure(this.repoId)
                            : '';
                        // Stop the unit directly: `this.reader` is not yet 'mount',
                        // so releaseMount() alone would skip stopping it and leak
                        // the transient service.
                        await L.unmount(this.repoId, this.mountRoot()).catch(() => null);
                        const reason = detail || 'the snapshot did not appear in the mount in time';
                        if (E && typeof E.logPluginError === 'function')
                            E.logPluginError('logbook:mount', fail(reason));
                        if (this.logbookRequireMount) {
                            this.reader = 'none';
                            this.mountPoint = '';
                            this.fallbackReason = reason;
                        } else {
                            this.fallback(reason);
                        }
                        return false;
                    }
                    this.reader = 'mount';
                    return true;
                } catch (e) {
                    if (E && typeof E.logPluginError === 'function')
                        E.logPluginError('logbook:mount', e);
                    const reason = (e && e.message) || 'the repository could not be mounted';
                    if (this.logbookRequireMount) {
                        this.reader = 'none';
                        this.mountPoint = '';
                        this.fallbackReason = reason;
                    } else {
                        this.fallback(reason);
                    }
                    return false;
                }
            },

            // FUSE is optional on every distro hangar targets, so the slower path
            // is normal rather than exceptional — but the user is told, because
            // "why is this suddenly slow" is otherwise unanswerable.
            fallback(reason) {
                this.reader = 'ls';
                this.fallbackReason = reason;
                this.mountPoint = '';
            },

            mountedFolder() {
                if (this.reader !== 'mount' || !this.mountPoint || !this.moment) return '';
                const id = this.moment.shortId;
                if (!/^[0-9a-f]{8}$/i.test(id || '')) return '';
                const base = this.mountPoint + '/ids/' + id;
                return this.cwd === '/' ? base : base + this.cwd;
            },

            async copyMountedFolder(input) {
                input.select();
                try {
                    await root.navigator.clipboard.writeText(input.value);
                    this.noticeKind = 'info';
                    this.notice = 'Mounted folder path copied.';
                    this.touchIdle();
                } catch (_e) {
                    input.focus();
                    input.select();
                }
            },

            async loadTree(opts) {
                const manual = !!(opts && opts.manual);
                if (!this.moment) return;
                if (this.logbookRequireMount && this.reader !== 'mount' && !manual) return;
                this.beginBusy('Reading the snapshot…');
                this.error = null;
                try {
                    const mounted = this.reader === 'mount' ? true : await this.ensureMount({ manual: manual });
                    if (this.logbookRequireMount && !mounted) return;
                    this.entries = mounted ? await this.readMounted() : await this.readWithLs();
                    this.rows = treeRowsFor(this.entries, this.badges);
                    this.crumbs = breadcrumbsFor(this.cwd);
                } catch (e) {
                    this.handleError(e);
                    this.rows = [];
                    // The trail still has to match what is on screen, or the user
                    // navigates relative to a directory they are not looking at.
                    this.crumbs = breadcrumbsFor(this.cwd);
                } finally {
                    this.endBusy();
                }
            },

            async readMounted() {
                const text = await spawnText(listDirArgv(this.mountedFolder()));
                return parseFindOutput(text, this.cwd);
            },

            async readWithLs() {
                const text = await resticText('ls', this.resticOpts({
                    snapshot: this.moment.id, recursive: true, long: true
                }));
                const parsed = L.parseLsJson(text);
                this._lsNodes = parsed.nodes;
                return lsEntriesFor(parsed.nodes, this.cwd);
            },

            async open(row) {
                if (!row.isDir) return;
                this.cwd = row.path;
                this.selected = [];
                this.touchIdle();
                // The fallback already holds the whole tree, so re-reading restic
                // for a folder the user just opened would be pure waiting.
                if (this.reader === 'ls' && this._lsNodes) {
                    this.entries = lsEntriesFor(this._lsNodes, this.cwd);
                    this.rows = treeRowsFor(this.entries, this.badges);
                    this.crumbs = breadcrumbsFor(this.cwd);
                    return;
                }
                await this.loadTree();
            },

            async goTo(path) {
                this.cwd = normalizePath(path);
                this.selected = [];
                if (this.reader === 'ls' && this._lsNodes) {
                    this.entries = lsEntriesFor(this._lsNodes, this.cwd);
                    this.rows = treeRowsFor(this.entries, this.badges);
                    this.crumbs = breadcrumbsFor(this.cwd);
                    return;
                }
                await this.loadTree();
            },

            // --- selection ----------------------------------------------------

            isSelected(row) {
                if (!row || typeof row !== 'object') return false;
                return this.selected.some((r) => r && r.path === row.path);
            },

            toggle(row) {
                // A row with no path cannot be restored — it would become '/' in the
                // include list, which is the whole snapshot.
                if (!row || typeof row !== 'object' || !row.path) return;
                this.touchIdle();
                this.selected = this.isSelected(row)
                    ? this.selected.filter((r) => r && r.path !== row.path)
                    : this.selected.concat([row]);
            },

            selectionLabel() {
                return selectionSummary(this.selected);
            },

            canDownload() {
                const row = this.selected[0];
                return !!this.moment && this.selected.length === 1 &&
                    (row.type === 'file' || row.isDir) && !row.isLink;
            },

            download() {
                if (!this.canDownload() || this.busy) return;
                this.clearStatus();
                try {
                    const row = this.selected[0];
                    const link = root.document.createElement('a');
                    link.href = downloadUrl(cockpit.transport, this.repoId, this.moment.id, row);
                    // A native download streams straight to disk, even for large snapshots.
                    link.download = downloadName(row);
                    root.document.body.appendChild(link);
                    link.click();
                    link.remove();
                } catch (e) {
                    this.handleError(e);
                }
            },

            // --- durable, reconnectable bootable disk export -----------------
            vhdIsRunning() {
                return this.vhdJob && ['running', 'cancelling'].includes(this.vhdJob.state);
            },

            vhdPercent() {
                const p = this.vhdJob && this.vhdJob.percent;
                return typeof p === 'number' && Number.isFinite(p)
                    ? Math.round(Math.max(0, Math.min(1, p)) * 100) : null;
            },

            vhdProgressText() {
                const j = this.vhdJob || {};
                const p = this.vhdPercent();
                const bytes = Number(j.bytes_done), total = Number(j.total_bytes);
                const pieces = [];
                if (p !== null) pieces.push(p + '% of this phase');
                if (Number.isFinite(bytes) && bytes > 0)
                    pieces.push(formatBytes(bytes) +
                        (Number.isFinite(total) && total > 0 ? ' / ' + formatBytes(total) : ''));
                return pieces.join(' · ');
            },

            vhdElapsed() {
                const started = Number(this.vhdJob && this.vhdJob.started);
                if (!Number.isFinite(started) || started <= 0) return '';
                const secs = Math.max(0, Math.floor(Date.now() / 1000 - started));
                const minutes = Math.floor(secs / 60);
                return minutes ? minutes + 'm ' + (secs % 60) + 's elapsed' : secs + 's elapsed';
            },

            async vhdRequest(args) {
                if (!hasCockpit())
                    throw fail('Cockpit connection unavailable. The export continues independently.');
                // Files from a GitHub archive can be 0644 inside the Cockpit plugin.
                // Run with Python so a first upgrade needs no extra chmod.
                const text = await cockpit.spawn(['/usr/bin/python3',
                    '/usr/share/cockpit/hangar/libexec/hangar-vhd-job'].concat(args),
                    { superuser: 'require', err: 'message' });
                return JSON.parse(text);
            },

            async refreshVhdStatus() {
                if (this._vhdPolling) return;
                this._vhdPolling = true;
                try {
                    const job = await this.vhdRequest(['status']);
                    this.vhdJob = job;
                    this.vhdConnection = '';
                    if (['completed', 'failed', 'cancelled'].includes(job.state))
                        this.vhdAbortPending = false;
                } catch (e) {
                    // Never interpret the loss of the browser connection as the
                    // worker failing. systemd continues independently.
                    this.vhdConnection = 'Cannot read live status from Cockpit. ' +
                        'The background job is not stopped; status will reconnect automatically.';
                } finally {
                    this._vhdPolling = false;
                }
            },

            startVhdMonitor() {
                if (!root.document || typeof root.setTimeout !== 'function') return;
                this._vhdStopped = false;
                if (this._vhdTimer !== null) return;
                const tick = async () => {
                    this._vhdTimer = null;
                    if (this._vhdStopped) return;
                    await this.refreshVhdStatus();
                    if (!this._vhdStopped)
                        this._vhdTimer = root.setTimeout(tick, this.vhdIsRunning() ? 1200 : 4500);
                };
                this._vhdTimer = root.setTimeout(tick, 0);
            },

            stopVhdMonitor() {
                this._vhdStopped = true;
                if (this._vhdTimer !== null && typeof root.clearTimeout === 'function')
                    root.clearTimeout(this._vhdTimer);
                this._vhdTimer = null;
            },

            destroy() { this.stopVhdMonitor(); },

            async createVhdx() {
                if (this.vhdIsRunning() || this.vhdStartPending || this.busy || !this.moment) return;
                if (!modalPresent(DISK_MODAL_ID)) {
                    this.handleError(fail('Disk export dialog is missing. Reload Hangar and try again.'));
                    return;
                }
                const chosen = await diskExportDialog({ snapshot: this.moment.id });
                if (!chosen) return;
                if (typeof root.confirm !== 'function' || !root.confirm(
                    'Create a DECRYPTED UEFI disk at ' + chosen.path + '? ' +
                    'The job runs independently of Cockpit and boot is not tested. Continue?')) return;
                this.vhdStartPending = true;
                this.clearStatus();
                try {
                    this.vhdJob = await this.vhdRequest(['start', this.repoId,
                        this.moment.id, chosen.path]);
                    this.vhdShowLog = false;
                    this.vhdConnection = '';
                } catch (e) {
                    // A disconnected browser can lose the start response after
                    // systemd already accepted the job. Re-read persisted state
                    // before reporting any failure.
                    const disconnected = /disconnect|terminated|transport|no-host/i.test(
                        String((e && e.problem) || ''));
                    if (!disconnected) this.handleError(e);
                    await this.refreshVhdStatus();
                    if (this.vhdIsRunning()) this.error = null;
                    else if (disconnected) this.vhdConnection =
                        'Connection lost while starting the export. Reconnecting to check whether it started…';
                } finally {
                    this.vhdStartPending = false;
                }
            },

            async abortVhdx() {
                if (!this.vhdIsRunning() || this.vhdAbortPending ||
                    this.vhdJob.state === 'cancelling') return;
                if (typeof root.confirm === 'function' && !root.confirm(
                    'Abort this disk export? Restoring/conversion will stop, and temporary loop mounts ' +
                    'will be cleaned up. The backup snapshot is not affected.')) return;
                this.vhdAbortPending = true;
                try {
                    this.vhdJob = await this.vhdRequest(['cancel']);
                    this.vhdConnection = '';
                } catch (e) {
                    this.handleError(e);
                } finally {
                    this.vhdAbortPending = false;
                    await this.refreshVhdStatus();
                }
            },

            // --- restore ------------------------------------------------------

            async restore() {
                if (!this.selected.length || !this.moment) return;
                // The dialog answers through an event listener that only exists if
                // boot.js injected the partial. Without it the await never settles,
                // so the button would look broken rather than report a problem.
                if (!modalPresent(RESTORE_MODAL_ID)) {
                    this.handleError(fail('The restore dialog did not load, so nothing can be restored yet. ' +
                        'Reload the page and try again.'));
                    return;
                }
                const plan = await restoreDialog({
                    selection: this.selected,
                    snapshot: this.moment.id,
                    momentLabel: this.moment.absolute,
                    summary: this.selectionLabel()
                });
                if (!plan) return;                          // dismissed
                await this.runRestore(plan);
            },

            async runRestore(plan) {
                this.beginBusy('Restoring…');
                this.clearStatus();
                this.progress = null;
                try {
                    const fromFolder = plan.sourceFolder && plan.sourceFolder !== '/';
                    const result = await R.run('restore', this.resticOpts({
                        snapshot: fromFolder ? plan.snapshot + ':' + plan.sourceFolder : plan.snapshot,
                        target: plan.target,
                        // The picker supplies literal filenames. restic --include
                        // interprets backslashes and shell-style pattern characters.
                        include: plan.include.map((path) => fromFolder ? path.slice(plan.sourceFolder.length) : path)
                            .map((path) => path.replace(/[\\*?\[\]]/g, '\\$&')),
                        verify: true
                    }), (p) => { this.progress = p; });

                    // Exit 3 wrote the files it could read. That is a partial
                    // success with a list, not a failure: it is a warning naming
                    // what was skipped, never the red alert (design §8).
                    const status = result && result.status;
                    if (status === 'partial') {
                        this.unreadable = unreadableFromMessages(result.errors);
                        this.unreadableTitle = 'Some files could not be restored.';
                        this.showUnreadable = true;
                        this.noticeKind = 'warning';
                        this.notice = 'Restored to ' + plan.target +
                            ', but some files could not be restored.';
                    } else if (status === 'cancelled') {
                        // Cancelling is a decision, not a failure.
                        this.noticeKind = 'info';
                        this.notice = 'The restore was cancelled.';
                    } else if (status === 'ok' && result.summary &&
                        !result.summary.total_files && !result.summary.files_restored &&
                        !result.summary.files_skipped) {
                        throw fail('Restic found no matching files or folders to restore.');
                    } else if (status === 'ok') {
                        this.noticeKind = 'success';
                        this.notice = 'Restored to ' + plan.target + '.';
                    } else {
                        throw fail('Restic did not confirm that the restore completed.');
                    }
                } catch (e) {
                    this.handleError(e);
                    this.unreadable = unreadableFromError(e);
                    this.unreadableTitle = 'Restore errors';
                    this.showUnreadable = this.unreadable.length > 0;
                } finally {
                    this.endBusy();
                    this.progress = null;
                }
            },

            // Used by the delete button's accessible name, so a screen reader
            // announces WHICH snapshot is about to be destroyed.
            momentLabel() {
                if (!this.moment) return 'no snapshot';
                return absoluteLabel(this.moment.time) || str(this.moment.id).slice(0, 8);
            },

            // --- deleting a snapshot -------------------------------------------
            //
            // restic separates unlinking a snapshot from reclaiming its space:
            // `forget` is instant and frees nothing, `prune` rewrites the pack
            // files and is the slow part (four minutes for 150 GiB over CIFS in
            // one measured run). Doing only the first would leave a user watching
            // a repository that never shrinks, so both run here and the dialog
            // says plainly that the second one takes a while.
            //
            // The mount is released first. A live Logbook mount holds a shared
            // lock on the repository, prune needs an exclusive one, and the
            // failure is an opaque "repository is already locked by PID …" about
            // a lock hangar itself is holding.
            async deleteMoment(moment) {
                const m = moment || this.moment;
                if (!m || !this.repoId) return false;
                const id = str(m.id || (m.snapshot && m.snapshot.id));
                if (!id) return false;

                const D = dialogs();
                if (!D || typeof D.confirmDialog !== 'function') return false;
                const when = absoluteLabel(m.time) || str(m.id).slice(0, 8);
                const ok = await D.confirmDialog({
                    title: 'Delete this snapshot?',
                    message: 'The snapshot from ' + when + ' will be removed from ' +
                        this.repoId + ' and the space it holds will be reclaimed.',
                    detail: 'This cannot be undone. Files that exist only in this snapshot ' +
                        'are gone for good. Reclaiming the space rewrites the repository ' +
                        'and can take several minutes.',
                    danger: true,
                    confirmLabel: 'Delete snapshot'
                });
                if (!ok) return false;

                this.beginBusy('Deleting the snapshot…');
                this.clearStatus();
                try {
                    // Before the lock is needed, not after it is refused.
                    await Promise.resolve(this.releaseMount()).catch(() => null);
                    this.reader = 'none';
                    this.mountPoint = '';

                    // snapshotIds, not `snapshots`: buildArgs reads that name, and
                    // a forget that reached restic with no id and no policy would
                    // be a very different command.
                    await R.run('forget', this.resticOpts({ snapshotIds: [id], prune: true }));

                    this.noticeKind = 'success';
                    this.notice = 'The snapshot from ' + when + ' was deleted.';
                    this.rows = [];
                    this.entries = [];
                    this.moment = null;
                    await this.loadSnapshots();
                    return true;
                } catch (e) {
                    this.handleError(e);
                    return false;
                } finally {
                    this.endBusy();
                }
            },

            // --- remediation --------------------------------------------------

            // Every remediation HangarErrors can emit is answered here. An action
            // that only clears the error and retries is still spelled out, because
            // silently doing nothing on a button the user pressed is the failure
            // mode this whole design is trying to avoid.
            async remediate() {
                const action = this.error && this.error.action;
                if (!action) return;

                if (action === 'list-unreadable') {
                    this.showUnreadable = !this.showUnreadable;
                    if (this.showUnreadable && !this.unreadable.length) {
                        this.unreadable = ['restic did not name the files it could not read; ' +
                            'the run log in journald has the detail.'];
                        this.unreadableTitle = 'Some files could not be read.';
                    }
                    return;
                }

                if (action === 'reauthorize') {
                    // The Logbook is read-only about credentials: signing in again
                    // needs the user's own browser and belongs beside the
                    // destination on the Repositories screen. Saying so is a fix
                    // the user can act on; a spinner that ends in the same error
                    // is not.
                    this.noticeKind = 'warning';
                    this.notice = 'This destination\'s sign-in has expired. Re-authorise it on the ' +
                        'Repositories screen, then open the Logbook again: ' + Repos.describe(this.repo);
                    return;
                }

                if (action === 'free-space') {
                    // hangar cannot free space on the user's behalf, and pretending
                    // to would be worse than naming the destination that is full.
                    this.noticeKind = 'warning';
                    this.notice = 'Free space on the backup destination, then try again: ' +
                        Repos.describe(this.repo);
                    return;
                }

                this.beginBusy('Working…');
                let done = false;
                try {
                    if (action === 'unlock') {
                        await R.run('unlock', this.resticOpts());
                        done = true;
                    } else if (action === 'init') {
                        await R.run('init', this.resticOpts());
                        done = true;
                    } else if (action === 'reprompt') {
                        const prompt = dialogs().passwordDialog;
                        if (typeof prompt !== 'function')
                            throw fail('The password dialog did not load. Reload the page and try again.');
                        const pw = await prompt({
                            repoLabel: this.repoId,
                            error: this.error.message
                        });
                        // Dismissing the prompt fixed nothing, so the error stays.
                        // Clearing it here would claim the password was accepted.
                        if (pw) {
                            await Secrets.writeKey(this.repoId, pw);
                            done = true;
                        }
                    } else {
                        done = true;                    // 'retry' and anything new
                    }
                    if (done) this.error = null;
                } catch (e) {
                    this.handleError(e);
                    done = false;
                } finally {
                    this.endBusy();
                }
                if (done && !this.error) await this.loadSnapshots();
            }
        };
    }

    // ---- disk export modal ---------------------------------------------------
    function hangarDiskExport() {
        return {
            baseName: '',
            format: 'raw',
            _resolve: null,
            init() {
                const element = root.document && root.document.getElementById(DISK_MODAL_ID);
                if (element) element.addEventListener('hidden.bs.modal', () => this.cancel());
                if (!root.addEventListener) return;
                root.addEventListener('hangar:disk-export', (ev) => {
                    const o = (ev && ev.detail) || {};
                    this.baseName = '/var/tmp/hangar-' + str(o.snapshot).slice(0, 12);
                    this.format = 'raw';
                    this._resolve = o.resolve || null;
                    showModal(DISK_MODAL_ID);
                });
            },
            outputPath() { return diskExportPath(this.baseName, this.format); },
            valid() { return !!this.outputPath(); },
            problem() {
                if (this.valid()) return '';
                if (/\.(raw|img|vhdx|vhd|qcow2|vdi|vmdk)$/i.test(str(this.baseName).trim()))
                    return 'Enter the filename without an extension; choose it from the dropdown.';
                return 'Enter an absolute destination filename (without an extension).';
            },
            submit() {
                const path = this.outputPath();
                if (!path) return;
                const resolve = this._resolve;
                this._resolve = null;
                hideModal(DISK_MODAL_ID);
                if (resolve) resolve({ path, format: this.format });
            },
            cancel() {
                const resolve = this._resolve;
                this._resolve = null;
                if (resolve) resolve(null);
            }
        };
    }

    function diskExportDialog(opts) {
        return new Promise((resolve) => {
            if (!root.dispatchEvent || typeof root.CustomEvent !== 'function') {
                resolve(null);
                return;
            }
            root.dispatchEvent(new root.CustomEvent('hangar:disk-export',
                { detail: Object.assign({}, opts, { resolve }) }));
        });
    }

    // ---- the restore modal component ---------------------------------------

    // Its own component rather than state on the screen, matching confirm.html and
    // password.html: the partial is injected once by boot.js and driven by an
    // event, so nothing has to reach across component boundaries.
    function hangarRestore() {
        return {
            open: false,
            mode: DEFAULT_RESTORE_MODE,
            target: DEFAULT_RESTORE_TARGET,
            dropParent: false,
            recentTargets: [],
            historyOpen: false,
            selection: [],
            snapshot: '',
            momentLabel: '',
            summary: '',
            dialogError: '',
            _resolve: null,

            init() {
                if (!root.addEventListener) return;
                root.addEventListener('hangar:restore', (ev) => {
                    const o = (ev && ev.detail) || {};
                    this.selection = Array.isArray(o.selection) ? o.selection : [];
                    this.snapshot = str(o.snapshot);
                    this.momentLabel = str(o.momentLabel);
                    this.summary = o.summary || selectionSummary(this.selection);
                    const prefs = readRestorePrefs();
                    this.mode = DEFAULT_RESTORE_MODE;
                    this.recentTargets = prefs.paths;
                    this.target = o.defaultTarget || prefs.paths[0] || DEFAULT_RESTORE_TARGET;
                    this.dropParent = prefs.dropParent;
                    this.historyOpen = false;
                    this.dialogError = '';
                    this._resolve = o.resolve || null;
                    this.open = true;
                    showModal(RESTORE_MODAL_ID);
                });
            },

            // The list the modal shows is the list restic will be given, not the
            // raw selection: an entry that names nothing is dropped by the plan, so
            // showing it here would promise a file that is not going to be written.
            // The restore destination is the one path in this dialog, and typing it by
            // hand is how a restore lands somewhere unintended. Kept separate from the
            // screen's browsePath because this dialog keeps its fields flat rather than
            // under a `form` object.
            async browseTarget() {
                const D = dialogs();
                if (typeof D.pickPath !== 'function') return false;
                const picked = await D.pickPath({
                    mode: 'dir',
                    current: this.target || '',
                    title: 'Choose where to restore to'
                });
                if (picked === null || picked === undefined) return false;
                this.target = picked;
                return true;
            },

            pickRecent(path) {
                if (!safeRestorePath(path)) return;
                this.target = path;
                this.historyOpen = false;
            },

            forgetRecent(path) {
                const saved = readRestorePrefs();
                saved.paths = saved.paths.filter((entry) => entry !== path);
                this.recentTargets = writeRestorePrefs(saved).paths;
                if (!this.recentTargets.length) this.historyOpen = false;
            },

            selectionPaths() { return includePathsFrom(this.selection); },

            plan() {
                try {
                    return restorePlan(this.selection, this.mode, this.target, {
                        snapshot: this.snapshot, dropParent: this.dropParent
                    });
                } catch (e) {
                    return {
                        valid: false, destructive: false,
                        problems: [str(e && e.message) || 'That restore cannot be planned.'],
                        warnings: [], include: [], target: ''
                    };
                }
            },

            warnings() { return this.plan().warnings; },
            problems() { return this.plan().problems; },
            valid() { return this.plan().valid; },

            async submit() {
                this.dialogError = '';
                const plan = this.plan();
                if (!plan.valid) return;
                // The destructive path is confirmed separately, in the shared
                // danger dialog, so it cannot be reached by muscle memory on a
                // button that usually does something safe.
                if (plan.destructive) {
                    const confirm = dialogs().confirmDialog;
                    // Fail closed and say so. Proceeding without the confirmation
                    // would overwrite the running system on a single click.
                    if (typeof confirm !== 'function') {
                        this.dialogError = 'The confirmation dialog did not load, so an ' +
                            'original-location restore cannot be confirmed. Reload the page, ' +
                            'or restore into a different directory instead.';
                        return;
                    }
                    let okay = false;
                    try {
                        okay = await confirm({
                            danger: true,
                            title: 'Restore over the original files?',
                            message: 'This writes ' + plan.include.length +
                                ' selected item(s) back to their original locations.',
                            detail: 'Anything currently at those paths is replaced.',
                            confirmLabel: 'Replace files'
                        });
                    } catch (e) {
                        this.dialogError = str(e && e.message) ||
                            'The confirmation dialog failed, so nothing was restored.';
                        return;
                    }
                    if (!okay) return;
                }
                if (plan.mode === 'alternate') {
                    const prefs = readRestorePrefs();
                    if (safeRestorePath(plan.target))
                        prefs.paths = [plan.target, ...prefs.paths.filter((p) => p !== plan.target)];
                    prefs.dropParent = this.dropParent;
                    this.recentTargets = writeRestorePrefs(prefs).paths;
                }
                hideModal(RESTORE_MODAL_ID);
                this.open = false;
                const resolve = this._resolve;
                this._resolve = null;
                if (resolve) resolve(plan);
            },

            cancel() {
                hideModal(RESTORE_MODAL_ID);
                this.open = false;
                this.dialogError = '';
                const resolve = this._resolve;
                this._resolve = null;
                if (resolve) resolve(null);
            }
        };
    }

    function restoreDialog(opts) {
        return new Promise((resolve) => {
            if (!root.dispatchEvent) {
                resolve(null);
                return;
            }
            root.dispatchEvent(new CustomEvent('hangar:restore',
                { detail: Object.assign({}, opts, { resolve: resolve }) }));
        });
    }

    // ---- DOM helpers (guarded; no-ops under node) ---------------------------

    // The restore dialog answers through an event listener that only exists once
    // boot.js has injected the partial, so "is the element there" is the only
    // honest test of whether awaiting it will ever settle.
    function modalPresent(id) {
        if (!root.document || typeof root.document.getElementById !== 'function') return false;
        return !!root.document.getElementById(id);
    }

    function showModal(id) {
        const el = root.document && root.document.getElementById(id);
        if (!el || !root.bootstrap) return;
        root.bootstrap.Modal.getOrCreateInstance(el).show();
    }

    function hideModal(id) {
        const el = root.document && root.document.getElementById(id);
        if (!el || !root.bootstrap) return;
        root.bootstrap.Modal.getOrCreateInstance(el).hide();
    }

    // ---- the screen markup --------------------------------------------------

    // A string rather than a fetched partial: boot.js only injects modals, and a
    // second loader for screens would be a second thing to keep in sync.
    function template() {
        return '' +
// No x-init="init()": Alpine 3 calls init() itself when the x-data object
// defines one. Writing it out ran init TWICE — every listener registered
// twice, and a dialog that received its own open event twice resolved the
// caller's promise with null before the user had pressed anything.
'<div class="hangar-logbook" x-data="hangarLogbookUi()" x-effect="onScreenChange(tab)">' +

'  <div class="hangar-tree d-flex flex-column">' +

'    <template x-if="repos.length">' +
'    <div class="d-flex align-items-center gap-2 p-2 border-bottom flex-wrap">' +
'      <label class="form-label mb-0 small text-secondary" for="hangar-logbook-repo">Repository</label>' +
'      <select id="hangar-logbook-repo" class="form-select form-select-sm w-auto"' +
'              x-model="repoId" @change="selectRepo(repoId)">' +
'        <template x-for="r in repos" :key="r.id">' +
'          <option :value="r.id" x-text="r.id"></option>' +
'        </template>' +
'      </select>' +
'      <button type="button" class="btn btn-sm btn-primary text-nowrap"' +
'              :disabled="!repoId || busy || mountActionBusy"' +
'              @click="reader === \'mount\' ? unmountRepository() : mountRepository()"' +
'              x-text="mountActionBusy ? (reader === \'mount\' ? \'Unmounting…\' : \'Mounting…\') : (reader === \'mount\' ? \'Unmount\' : \'Mount\')"></button>' +

'      <nav aria-label="Snapshot path" class="flex-grow-1">' +
'        <ol class="breadcrumb mb-0 small">' +
'          <template x-for="(c, i) in crumbs" :key="c.path">' +
'            <li class="breadcrumb-item">' +
'              <button type="button" class="btn btn-link btn-sm p-0 align-baseline"' +
'                      @click="goTo(c.path)" x-text="c.label"></button>' +
'            </li>' +
'          </template>' +
'        </ol>' +
'      </nav>' +

'      <button type="button" class="btn btn-sm btn-primary"' +
'              :disabled="!selected.length || busy" @click="restore()">Restore…</button>' +
'      <button type="button" class="btn btn-sm btn-primary"' +
'              title="Select one file or folder. Folders download as ZIP archives."' +
'              :disabled="!canDownload() || busy" @click="download()">Download</button>' +
'      <button type="button" class="btn btn-sm" :class="vhdIsRunning() ? \'btn-danger\' : \'btn-primary\'"' +
'              title="Export a bootable disk (RAW, VHD, QCOW2, VDI, VMDK); click again to abort."' +
'              :disabled="vhdStartPending || vhdAbortPending || vhdJob.state === \'cancelling\' || (!vhdIsRunning() && (!moment || busy))"' +
'              @click="vhdIsRunning() ? abortVhdx() : createVhdx()"' +
'              x-text="vhdJob.state === \'cancelling\' ? \'Aborting…\' : (vhdIsRunning() ? \'Abort disk\' : (vhdStartPending ? \'Starting…\' : \'Create disk…\'))"></button>' +

     // Deliberately last, outline rather than solid, and disabled while anything
     // else is in flight: it is the one control on this screen that destroys
     // something.
'      <button type="button" class="btn btn-sm btn-outline-danger"' +
'              :disabled="!moment || busy || vhdIsRunning()" @click="deleteMoment()"' +
'              :aria-label="\'Delete the snapshot from \' + momentLabel()">Delete snapshot…</button>' +
'      <span class="small text-secondary" x-text="selectionLabel()"></span>' +

     // The size of the snapshot being browsed, next to the selection summary so
     // "what is in here" and "what have I picked" read together.
'      <span class="small text-secondary ms-auto hangar-mono" x-show="momentSizeLabel()"' +
'            :title="\'Total size of everything in the snapshot from \' + momentLabel()"' +
'            x-text="momentSizeLabel()"></span>' +
'    </div>' +
'    </template>' +

'    <div x-show="mountedFolder() && !busy" class="px-2 pb-2">' +
'      <label for="hangar-mounted-folder" class="small text-secondary">Mounted folder on this host</label>' +
'      <div class="input-group input-group-sm">' +
'        <input id="hangar-mounted-folder" type="text" class="form-control hangar-mono"' +
'               readonly :value="mountedFolder()" x-ref="mountedFolder">' +
'        <button type="button" class="btn btn-primary"' +
'                @click="copyMountedFolder($refs.mountedFolder)">Copy path</button>' +
'      </div>' +
'    </div>' +


'    <section x-show="vhdJob && vhdJob.state !== \'idle\'" class="m-2 p-3 border rounded" aria-label="Bootable disk export progress" role="status" aria-live="polite">' +
'      <div class="d-flex align-items-center gap-2 flex-wrap">' +
'        <strong>Bootable disk export</strong>' +
'        <span class="badge" :class="vhdJob.state === \'failed\' ? \'text-bg-danger\' : (vhdJob.state === \'completed\' ? \'text-bg-success\' : \'text-bg-secondary\')" x-text="vhdJob.state"></span>' +
'        <span class="small text-secondary ms-auto" x-text="vhdElapsed()"></span>' +
'      </div>' +
'      <div class="small hangar-mono text-break" x-text="vhdJob.output"></div>' +
'      <div class="small fw-semibold mt-2" x-text="vhdJob.phase"></div>' +
'      <div class="small" x-text="vhdJob.detail"></div>' +
'      <template x-if="vhdPercent() !== null">' +
'        <div class="progress mt-2" role="progressbar" :aria-valuenow="vhdPercent()" aria-valuemin="0" aria-valuemax="100" :aria-label="vhdJob.phase">' +
'          <div class="progress-bar" :style="\'width: \' + vhdPercent() + \'%\'"></div>' +
'        </div>' +
'      </template>' +
'      <div class="small hangar-mono mt-1" x-show="vhdProgressText()" x-text="vhdProgressText()"></div>' +
'      <div class="alert alert-warning small mt-2 mb-0" x-show="vhdJob.warning" role="alert" x-text="vhdJob.warning"></div>' +
'      <div class="alert alert-danger small mt-2 mb-0" x-show="vhdJob.state === \'failed\'" role="alert" x-text="vhdJob.error"></div>' +
'      <div class="alert alert-warning small mt-2 mb-0" x-show="vhdConnection" x-text="vhdConnection"></div>' +
'      <button type="button" class="btn btn-sm btn-primary mt-2" x-show="vhdJob.log" @click="vhdShowLog = !vhdShowLog" x-text="vhdShowLog ? \'Hide log\' : \'Show log\'"></button>' +
'      <pre class="hangar-rawlog small mt-2 mb-0" x-show="vhdShowLog && vhdJob.log" x-text="vhdJob.log"></pre>' +
'    </section>' +

'    <div x-show="busy" class="p-2 small text-secondary" role="status" aria-live="polite">' +
'      <span x-text="busyLabel"></span>' +
'      <span class="hangar-mono ms-2" x-show="progressLabel()" x-text="progressLabel()"></span>' +
'    </div>' +

'    <div x-show="reader === \'ls\'" class="alert alert-info m-2 py-2 px-3 small mb-0">' +
'      Browsing without a mount, which is slower: <span x-text="fallbackReason"></span>.' +
'    </div>' +

'    <div x-show="vhdConnection && (!vhdJob || vhdJob.state === \'idle\')" class="alert alert-warning m-2 py-2 px-3 small mb-0" role="status" x-text="vhdConnection"></div>' +

'    <div x-show="notice" :class="noticeClass()" class="m-2 py-2 px-3 small mb-0"' +
'         role="status" aria-live="polite" x-text="notice"></div>' +

     // A partial result is a warning that names what was skipped — never the
     // failure colour. The list itself is behind the "Show unreadable files"
     // remediation so a thousand-line list cannot bury the rest of the screen.
'    <div x-show="unreadable.length" class="alert alert-warning m-2 py-2 px-3 small mb-0"' +
'         role="status" aria-live="polite">' +
'      <div class="d-flex align-items-center gap-3">' +
'        <strong class="flex-grow-1" x-text="unreadableTitle || \'Some files could not be read.\'"></strong>' +
'        <button type="button" class="btn btn-sm btn-primary"' +
'                @click="showUnreadable = !showUnreadable" :aria-expanded="showUnreadable"' +
'                aria-controls="hangar-logbook-unreadable"' +
'                x-text="showUnreadable ? \'Hide the list\' : \'Show the list\'"></button>' +
'      </div>' +
'      <ul id="hangar-logbook-unreadable" class="mb-0 mt-1 hangar-mono" x-show="showUnreadable">' +
'        <template x-for="u in unreadable" :key="u"><li x-text="u"></li></template>' +
'      </ul>' +
'    </div>' +

'    <div x-show="error" :class="errorClass()" class="m-2 py-2 px-3 mb-0" role="alert">' +
'      <div class="d-flex align-items-center gap-3">' +
'        <div class="flex-grow-1 small" x-text="error && error.message"></div>' +
'        <button type="button" class="btn btn-sm"' +
'                :class="error && error.fatal ? \'btn-outline-danger\' : \'btn-primary\'"' +
'                x-show="error && error.action" @click="remediate()"' +
'                x-text="error && error.actionLabel"></button>' +
'      </div>' +
'    </div>' +

'    <div class="flex-grow-1 overflow-auto">' +
'      <template x-if="guidance()">' +
'        <div class="hangar-empty" role="status">' +
'          <h3 class="h5" x-text="guidance().title"></h3>' +
'          <p class="mb-3 mx-auto" style="max-width: 34rem;" x-text="guidance().text"></p>' +
'          <button type="button" class="btn btn-primary"' +
'                  :disabled="busy || mountActionBusy"' +
'                  @click="guidance().action === \'mount\' ? mountRepository() : (tab = guidance().tab)"' +
'                  x-text="guidance().actionLabel"></button>' +
'        </div>' +
'      </template>' +
// An empty FOLDER inside a repository that does have snapshots is just empty —
// no advice needed, and offering some would be noise.
'      <div x-show="!rows.length && !busy && !guidance()" class="hangar-empty">' +
'        This folder was empty at the moment you are looking at.' +
'      </div>' +
'      <table class="table table-sm table-hover mb-0" x-show="rows.length">' +
'        <thead>' +
'          <tr>' +
'            <th scope="col" class="w-auto"><span class="visually-hidden">Selected</span></th>' +
'            <th scope="col">Name</th>' +
'            <th scope="col" class="text-end">Size</th>' +
'            <th scope="col">Modified (UTC)</th>' +
'          </tr>' +
'        </thead>' +
'        <tbody>' +
'          <template x-for="row in rows" :key="row.key">' +
'            <tr>' +
'              <td>' +
'                <input type="checkbox" class="form-check-input" :id="\'sel-\' + row.key"' +
'                       :checked="isSelected(row)" @change="toggle(row)">' +
'                <label class="visually-hidden" :for="\'sel-\' + row.key"' +
'                       x-text="\'Select \' + row.name"></label>' +
'              </td>' +
'              <td>' +
'                <button type="button" class="btn btn-link btn-sm p-0 align-baseline"' +
'                        x-show="row.isDir" @click="open(row)" x-text="row.name"></button>' +
'                <span x-show="!row.isDir" x-text="row.name"></span>' +
'                <span x-show="row.badge" :class="row.badgeClass" x-text="row.badge"></span>' +
'              </td>' +
'              <td class="text-end hangar-mono" x-text="row.sizeLabel"></td>' +
'              <td class="hangar-mono" x-text="row.mtimeLabel"></td>' +
'            </tr>' +
'          </template>' +
'        </tbody>' +
'      </table>' +
'    </div>' +
'  </div>' +

     // A listbox may only own options and groups, so each band is a labelled
     // group rather than a bare div — otherwise the options are orphaned and a
     // screen reader announces a listbox with nothing in it. The band heading is
     // hidden from the accessibility tree because the group label already says it.
'  <div class="hangar-scrubber" role="listbox" aria-label="Snapshot moments">' +
'    <div x-show="!bands.length" class="small text-secondary p-2"' +
'         x-text="guidance() ? guidance().title : \'No snapshots yet.\'"></div>' +
'    <template x-for="band in bands" :key="band.key">' +
'      <div role="group" :aria-label="band.label">' +
'        <div class="hangar-band-label" aria-hidden="true" x-text="band.label"></div>' +
'        <template x-for="m in band.moments" :key="m.id || m.absolute">' +
'          <button type="button" class="hangar-moment" role="option"' +
'                  :class="{ active: isActive(m) }" :aria-selected="isActive(m)"' +
'                  @click="selectMoment(m)">' +
'            <span x-text="m.absolute"></span>' +
'            <span class="rel" x-text="m.relative"></span>' +
'          </button>' +
'        </template>' +
'      </div>' +
'    </template>' +
'  </div>' +

'</div>';
    }

    // Idempotent: a container that already has markup belongs to whoever put it
    // there, and overwriting it would tear down a live Alpine tree. The assigned
    // string is the first-party constant above — no interpolation, no user data —
    // which is the same footing as boot.js injecting the modal partials.
    function mount(container) {
        const el = container ||
            (root.document && root.document.getElementById(CONTAINER_ID));
        if (!el || el.firstElementChild) return false;
        el.innerHTML = template();
        return true;
    }

    function autoMount() {
        if (!root.document) return;
        if (root.document.readyState === 'loading')
            root.document.addEventListener('DOMContentLoaded', function () { mount(); });
        else mount();
    }

    // Nothing above ran on load; this is the single deferred hook, and it is a
    // no-op under node because there is no document.
    autoMount();

    root.hangarLogbookUi = hangarLogbookUi;
    root.hangarRestore = hangarRestore;
    root.hangarDiskExport = hangarDiskExport;

    const API = {
        // pure
        treeRowsFor, selectionSummary, restorePlan, downloadUrl,
        timelineModel, momentFor, lsEntriesFor, parseFindOutput, listDirArgv,
        breadcrumbsFor, parentOf, joinPath, normalizePath,
        formatBytes, absoluteLabel, clockLabel, badgeClassFor, remediationLabel,
        errorView, errorAlertClass, noticeAlertClass, emptyGuidance,
        unreadableFromMessages, unreadableFromError,
        compareEntries, includePathsFrom, template,
        // components and glue
        hangarLogbookUi, hangarRestore, restoreDialog,
        hangarDiskExport, diskExportDialog, diskExportPath,
        normalizeRestorePrefs, readRestorePrefs, writeRestorePrefs, mount,
        RESTORE_MODES, DEFAULT_RESTORE_MODE, DEFAULT_RESTORE_TARGET,
        CONTAINER_ID, RESTORE_MODAL_ID, DISK_MODAL_ID, RESTORE_PREFS_KEY
    };
    Object.assign(hangarLogbookUi, API);
    if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
