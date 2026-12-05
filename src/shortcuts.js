const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
const MODIFIER_ALIAS = {
    ctrl: 'Ctrl', control: 'Ctrl',
    alt: 'Alt', option: 'Alt',
    shift: 'Shift',
    meta: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta', super: 'Meta'
};
const MODIFIER_ONLY_KEYS = new Set(['Ctrl', 'Alt', 'Shift']);

const SPECIAL_CODES = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
    Minus: 'Minus', Equal: 'Equal', BracketLeft: 'BracketLeft', BracketRight: 'BracketRight',
    Backslash: 'Backslash', Semicolon: 'Semicolon', Quote: 'Quote', Backquote: 'Backquote',
    Comma: 'Comma', Period: 'Period', Slash: 'Slash'
};

const SPECIAL_KEYS = {
    ' ': 'Space', spacebar: 'Space', space: 'Space', enter: 'Enter', tab: 'Tab',
    backspace: 'Backspace', delete: 'Delete', del: 'Delete',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
    arrowup: 'ArrowUp', up: 'ArrowUp', arrowdown: 'ArrowDown', down: 'ArrowDown',
    arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowright: 'ArrowRight', right: 'ArrowRight',
    '-': 'Minus', minus: 'Minus', '=': 'Equal', equal: 'Equal',
    '[': 'BracketLeft', bracketleft: 'BracketLeft', ']': 'BracketRight', bracketright: 'BracketRight',
    '\\': 'Backslash', backslash: 'Backslash', ';': 'Semicolon', semicolon: 'Semicolon',
    "'": 'Quote', quote: 'Quote', '`': 'Backquote', backquote: 'Backquote',
    ',': 'Comma', comma: 'Comma', '.': 'Period', period: 'Period', '/': 'Slash', slash: 'Slash'
};

const DISPLAY_KEYS = {
    Space: '空格',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/'
};

export const SHORTCUT_ACTIONS = Object.freeze([
    { id: 'toggleMask', label: '开关遮罩', scope: 'global', feature: 'core', allowModifierOnly: false },
    { id: 'editMask', label: '遮罩位置调节', scope: 'global', feature: 'core', allowModifierOnly: false },
    { id: 'peek', label: '按住临时查看中文', scope: 'global', feature: 'core', allowModifierOnly: true },
    { id: 'capture', label: '一键记录此句', scope: 'global', feature: 'study', allowModifierOnly: false },
    { id: 'notebook', label: '开关记录库', scope: 'global', feature: 'study', allowModifierOnly: false }
]);
export const CORE_SHORTCUT_IDS = Object.freeze(SHORTCUT_ACTIONS.filter(action => action.feature === 'core').map(action => action.id));
export const STUDY_SHORTCUT_IDS = Object.freeze(SHORTCUT_ACTIONS.filter(action => action.feature === 'study').map(action => action.id));

export const DEFAULT_SHORTCUTS = Object.freeze({
    capture: 'C',
    notebook: 'Alt+B',
    toggleMask: 'Alt+A',
    editMask: 'Alt+Z',
    peek: 'Alt'
});

function normalizeMainKey(token) {
    if (typeof token !== 'string') return null;
    if (token === ' ') return 'Space';
    const trimmed = token.trim();
    if (!trimmed) return null;
    if (/^[a-zA-Z]$/.test(trimmed)) return trimmed.toUpperCase();
    if (/^[0-9]$/.test(trimmed)) return trimmed;
    if (/^F([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
    return SPECIAL_KEYS[trimmed.toLowerCase()] || null;
}

/**
 * Normalize a shortcut string into canonical form (e.g. "Ctrl+Shift+S", "Space", "Alt", or "" for disabled).
 * Returns null if the input is invalid.
 */
export function normalizeShortcut(value, { allowModifierOnly = false } = {}) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return '';
    if (raw.length > 64) return null;
    // Allow literal "+" only if not used as delimiter; split on "+" with optional spaces.
    const parts = raw.split(/\s*\+\s*/);
    if (parts.some(part => !part)) return null;
    if (parts.length === 1) {
        const mod = MODIFIER_ALIAS[parts[0].toLowerCase()];
        if (mod) return allowModifierOnly && MODIFIER_ONLY_KEYS.has(mod) ? mod : null;
        return normalizeMainKey(parts[0]);
    }
    const mods = new Set();
    for (let i = 0; i < parts.length - 1; i++) {
        const mod = MODIFIER_ALIAS[parts[i].toLowerCase()];
        if (!mod || mods.has(mod)) return null;
        mods.add(mod);
    }
    const key = normalizeMainKey(parts[parts.length - 1]);
    if (!key) return null;
    const ordered = MODIFIER_ORDER.filter(mod => mods.has(mod));
    return [...ordered, key].join('+');
}

export function normalizeShortcutsMap(input) {
    const output = { ...DEFAULT_SHORTCUTS };
    if (!input || typeof input !== 'object' || Array.isArray(input)) return output;
    const overrides = new Map();
    for (const action of SHORTCUT_ACTIONS) {
        if (!Object.hasOwn(input, action.id)) continue;
        const normalized = normalizeShortcut(input[action.id], { allowModifierOnly: action.allowModifierOnly });
        if (normalized !== null) overrides.set(action.id, normalized);
    }
    // Saved bindings take precedence if a new default would claim the same key.
    const reserved = new Set(overrides.values());
    for (const { id } of SHORTCUT_ACTIONS) {
        output[id] = overrides.get(id) ?? (reserved.has(DEFAULT_SHORTCUTS[id]) ? '' : DEFAULT_SHORTCUTS[id]);
    }
    return output;
}

function keyTokenFromEvent(event) {
    const code = typeof event?.code === 'string' ? event.code : '';
    if (/^Key([A-Z])$/.test(code)) return code.slice(3);
    if (/^(?:Digit|Numpad)([0-9])$/.test(code)) return code.slice(-1);
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    if (SPECIAL_CODES[code]) return SPECIAL_CODES[code];
    const key = typeof event?.key === 'string' ? event.key : '';
    if (!key) return null;
    const mod = MODIFIER_ALIAS[key.toLowerCase()];
    if (mod) return mod;
    return normalizeMainKey(key);
}

/** Convert a KeyboardEvent into a canonical shortcut string, or null if unsupported/incomplete. */
export function eventToShortcut(event, { allowModifierOnly = false } = {}) {
    if (!event) return null;
    const token = keyTokenFromEvent(event);
    if (!token) return null;
    if (MODIFIER_ORDER.includes(token)) {
        if (!allowModifierOnly || !MODIFIER_ONLY_KEYS.has(token)) return null;
        const otherMods =
            (token !== 'Ctrl' && Boolean(event.ctrlKey)) ||
            (token !== 'Alt' && Boolean(event.altKey)) ||
            (token !== 'Shift' && Boolean(event.shiftKey)) ||
            Boolean(event.metaKey);
        return otherMods ? null : token;
    }
    const mods = [];
    if (event.ctrlKey) mods.push('Ctrl');
    if (event.altKey) mods.push('Alt');
    if (event.shiftKey) mods.push('Shift');
    if (event.metaKey) mods.push('Meta');
    return mods.length ? `${mods.join('+')}+${token}` : token;
}

/** Check whether a keydown event matches a canonical shortcut binding. */
export function matchesShortcut(event, spec, { allowModifierOnly = false } = {}) {
    if (!spec) return false;
    const actual = eventToShortcut(event, { allowModifierOnly });
    return actual !== null && actual === spec;
}

/** Check whether a keyup event releases the key bound to hold-to-peek. */
export function matchesPeekRelease(event, spec) {
    if (!spec) return false;
    const token = keyTokenFromEvent(event);
    if (!token) return false;
    if (MODIFIER_ONLY_KEYS.has(spec)) return token === spec;
    const parts = spec.split('+');
    return parts.includes(token);
}

/** Format a canonical shortcut string for display in Chinese UI. */
export function formatShortcut(spec) {
    if (!spec) return '已禁用';
    return spec.split('+').map(part => DISPLAY_KEYS[part] || part).join(' + ');
}

/** Find duplicate non-empty shortcuts. */
export function findShortcutConflict(shortcuts, allowedIds = null) {
    const allowed = allowedIds && new Set(allowedIds);
    const seen = new Map();
    for (const action of SHORTCUT_ACTIONS) {
        if (allowed && !allowed.has(action.id)) continue;
        const value = shortcuts?.[action.id];
        if (!value) continue;
        if (seen.has(value)) {
            return { first: seen.get(value), second: action, shortcut: value };
        }
        seen.set(value, action);
    }
    return null;
}
