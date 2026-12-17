import { EventPayload, KeyEvent, MappedKeys, MODIFIERS, MouseButton, MouseButtonEvent, MouseMoveEvent, MouseWheelEvent, RawKey, RawKeyEvent } from "@/types/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createJSONStorage, persist } from "zustand/middleware";
import { tauriStorage } from "./storage";
import { createSyncedStore } from "./sync";


export const KEY_EVENT_STORE = "key_event_store";
const SCROLL_LINGER_MS = 300;
// A key that stays "pressed" this long lost its KeyRelease on the way in (#516): the low-level hook is inactive on the
// secure desktop (UAC prompt, lock screen), Alt+Tab into an elevated window drops the release, and LowLevelHooksTimeout
// can drop a callback. Auto-repeat never reaches the store (event.rs ignores a key that is already pressed), so a key
// really held longer than this is released too: 60s is far beyond any shortcut a viewer needs to read.
const STUCK_KEY_MS = 60_000;

interface KeyGroup {
    keys: KeyEvent[];
    createdAt: number;
    archivedAt?: number;
}

export interface KeyEventState {
    // ───────────── physical state ─────────────
    pressedKeys: string[];
    /** when each key in `pressedKeys` was last pressed, to reap keys whose release was lost (#516) */
    pressedKeysAt: Record<string, number>;
    pressedMouseButton: MouseButton | null;
    mouse: {
        x: number;
        y: number;
        wheel: number;
        lastScrollAt?: number;
        dragStart?: { x: number; y: number; };
        dragging: boolean;
    };
    // ───────────── visual state ─────────────
    settingsOpen: boolean;
    groups: KeyGroup[];
    // ───────────── config ─────────────
    dragThreshold: number;
    filter: "none" | "modifiers" | "custom";
    allowedKeys: string[];
    showEventHistory: boolean;
    maxHistory: number;
    showMouseEvents: boolean;
    lingerDurationMs: number;
    toggleShortcut: string[];
}

interface KeyEventActions {
    // ───────────── setters ─────────────
    setDragThreshold(value: KeyEventState["dragThreshold"]): void;
    setFilter(value: KeyEventState["filter"]): void;
    setAllowedKeys(keys: KeyEventState["allowedKeys"]): void;
    setShowEventHistory(value: KeyEventState["showEventHistory"]): void;
    setMaxHistory(value: KeyEventState["maxHistory"]): void;
    setShowMouseEvents(value: KeyEventState["showMouseEvents"]): void;
    setLingerDurationMs(value: KeyEventState["lingerDurationMs"]): void;
    setToggleShortcut(value: KeyEventState["toggleShortcut"]): void;
    // ───────────── event actions ─────────────
    onEvent(event: EventPayload): void;
    onKeyPress(event: RawKeyEvent): void;
    ignoreEvent(pressedKeys: string[]): boolean;
    onKeyRelease(event: RawKeyEvent): void;
    onMouseMove(event: MouseMoveEvent): void;
    onMouseButtonPress(event: MouseButtonEvent): void;
    onMouseButtonRelease(event: MouseButtonEvent): void;
    onMouseWheel(event: MouseWheelEvent): void;
    tick(): void;
}

export type KeyEventStore = KeyEventState & KeyEventActions;

const createKeyEventStore = createSyncedStore<KeyEventStore>(
    KEY_EVENT_STORE,
    (set, get) => ({
        pressedKeys: <string[]>[],
        pressedKeysAt: {},
        pressedMouseButton: null,
        mouse: { x: 0, y: 0, wheel: 0, dragging: false },
        groups: <KeyGroup[]>[],
        listening: true,
        settingsOpen: false,
        dragThreshold: 50,
        filter: "modifiers",
        allowedKeys: [
            RawKey.ControlLeft,
            RawKey.MetaLeft,
            RawKey.Alt
        ],
        showEventHistory: false,
        maxHistory: 5,
        showMouseEvents: true,
        lingerDurationMs: 5_000,
        toggleShortcut: [RawKey.ShiftLeft, RawKey.F10],

        setDragThreshold(value: number) {
            set({ dragThreshold: value });
        },
        setFilter(value: "none" | "modifiers" | "custom") {
            set({ filter: value });
        },
        setAllowedKeys(keys: string[]) {
            set({ allowedKeys: keys });
        },
        setShowEventHistory(value: boolean) {
            set({ showEventHistory: value });
        },
        setShowMouseEvents(value: boolean) {
            set({ showMouseEvents: value });
        },
        setMaxHistory(value: number) {
            set({ maxHistory: value });
        },
        setLingerDurationMs(value: number) {
            set({ lingerDurationMs: value });
        },
        setToggleShortcut(value: string[]) {
            set({ toggleShortcut: value });
        },
        onEvent(event: EventPayload) {
            const state = get();
            switch (event.type) {
                case "KeyEvent":
                    if (!MappedKeys.has(event.name)) return;
                    if (event.pressed) {
                        state.onKeyPress(event);
                    } else {
                        state.onKeyRelease(event);
                    }
                    break;

                case "MouseMoveEvent":
                    state.onMouseMove(event);
                    break;

                case "MouseButtonEvent":
                    if (event.button === "Other") return;
                    if (event.pressed) {
                        state.onMouseButtonPress(event);
                    } else {
                        state.onMouseButtonRelease(event);
                    }
                    break;

                case "MouseWheelEvent":
                    if (!state.showMouseEvents) return;
                    state.onMouseWheel(event);
                    break;
            }
        },
        onKeyPress(event: RawKeyEvent) {
            const state = get();
            // 0. track physical state
            const pressedKeys = [...state.pressedKeys];
            pressedKeys.push(event.name);
            const pressedKeysAt = { ...state.pressedKeysAt, [event.name]: Date.now() };

            // 1. filter event
            if (state.filter !== "none" && state.ignoreEvent(pressedKeys)) {
                set({ pressedKeys, pressedKeysAt });
                return;
            }

            let groups = [...state.groups];
            const last = groups.length - 1;
            const key = new KeyEvent(event.name);

            // 2. check if pressed again
            const existingKey = last >= 0 ? groups[last].keys.find(gKey => gKey.name === key.name) : undefined;
            if (existingKey) {
                // history mode, add new group
                if (state.showEventHistory && groups[last].keys.length > 1) {
                    groups[last] = { ...groups[last], archivedAt: Date.now() };
                    const groupKeys: KeyEvent[] = [];
                    groups[last].keys.forEach(gKey => {
                        if (gKey.in(pressedKeys)) {
                            groupKeys.push(new KeyEvent(gKey.name));
                        }
                    });
                    groups.push({ keys: groupKeys, createdAt: state.showEventHistory ? Date.now() : 0 });
                }
                // replace mode, only currently pressed keys
                // or
                // history mode, last group has only this key
                else {
                    let groupKeys = <KeyEvent[]>[];
                    groups[last].keys.forEach(gKey => {
                        if (gKey.name === key.name) {
                            // update existing key's pressed count and time
                            existingKey.press();
                            groupKeys.push(existingKey);
                        } else if (gKey.in(pressedKeys)) {
                            groupKeys.push(gKey);
                        }
                    });
                    groups[last].keys = groupKeys;
                }
            }
            // 3. add to group
            else {
                const createdAt = state.showEventHistory ? Date.now() : 0;
                // add new group
                if (pressedKeys.length === 1 || last < 0) {
                    if (state.showEventHistory) {
                        if (last >= 0) {
                            groups[last] = { ...groups[last], archivedAt: createdAt };
                        }
                        groups.push({ keys: [key], createdAt });
                    } else {
                        groups = [{ keys: [key], createdAt }];
                    }
                }
                // key combination
                else {
                    if (state.showEventHistory && groups[last].keys.some(gKey => !gKey.in(pressedKeys))) {
                        // history mode, partial combination, add new group
                        groups[last] = { ...groups[last], archivedAt: createdAt };
                        const groupKeys = groups[last].keys.filter(gKey => gKey.in(pressedKeys));
                        groupKeys.push(key);
                        groups.push({ keys: groupKeys, createdAt });
                    } else {
                        groups[last].keys.push(key);
                    }
                }
            }
            // ensure max history
            if (state.showEventHistory && groups.length > state.maxHistory) {
                groups = groups.slice(groups.length - state.maxHistory);
            }

            set({ pressedKeys, pressedKeysAt, groups });
        },
        ignoreEvent(pressedKeys) {
            const state = get();
            if (state.filter === "modifiers") {
                return !MODIFIERS.has(pressedKeys[0]);
            }
            else if (state.filter === "custom") {
                return !state.allowedKeys.includes(pressedKeys[0]);
            }
            return false;
        },
        onKeyRelease(event: RawKeyEvent) {
            const state = get();
            // track physical state
            const pressedKeys = state.pressedKeys.filter(keyName => keyName !== event.name);
            const pressedKeysAt = { ...state.pressedKeysAt };
            delete pressedKeysAt[event.name];

            // update last pressed time
            const groups = [...state.groups];
            const last = groups.length - 1;

            const kIndex = last >= 0 ? groups[last].keys.findIndex(key => key.name === event.name) : undefined;
            if (kIndex !== undefined && kIndex >= 0) {
                groups[last].keys[kIndex].lastPressedAt = Date.now();
                set({ pressedKeys, pressedKeysAt, groups });
            } else {
                set({ pressedKeys, pressedKeysAt });
            }
        },
        onMouseMove(event: MouseMoveEvent) {
            const state = get();
            const mouse = { ...state.mouse };
            // update position
            mouse.x = event.x;
            mouse.y = event.y;
            // check dragging
            if (state.showMouseEvents && mouse.dragStart && !mouse.dragging) {
                const dx = mouse.x - mouse.dragStart.x;
                const dy = mouse.y - mouse.dragStart.y;
                const dragDistance = Math.hypot(dx, dy);

                if (dragDistance > state.dragThreshold) {
                    mouse.dragging = true;

                    const buttonName = state.pressedMouseButton?.toString();
                    const last = state.groups.length - 1;

                    // Drag is shown if other keys are in the group (combination) or drag is allowed
                    const hasOtherGroupKeys = last >= 0 && state.groups[last].keys.some(key => key.name !== buttonName);
                    const dragAllowed = state.filter !== "custom" || state.allowedKeys.includes("Drag");

                    if (!hasOtherGroupKeys && !dragAllowed) {
                        // drag isn't visualized, keep the mouse button as a regular hold
                        set({ mouse });
                        return;
                    }

                    // replace mouse button with drag
                    const pressedKeys = state.pressedKeys.filter(keyName => keyName !== buttonName);
                    const groups = [...state.groups];

                    const dragKeyIndex = last >= 0
                        ? groups[last].keys.findIndex(key => key.name === buttonName)
                        : -1;

                    pressedKeys.push("Drag");

                    const dragKey = new KeyEvent("Drag");

                    if (last >= 0) {
                        const updatedKeys = [...groups[last].keys];
                        updatedKeys.splice(dragKeyIndex >= 0 ? dragKeyIndex : updatedKeys.length, 1, dragKey);

                        groups[last] = {
                            ...groups[last],
                            keys: updatedKeys
                        };
                    } else {
                        groups.push({ keys: [dragKey], createdAt: state.showEventHistory ? Date.now() : 0 });
                    }

                    set({ mouse, pressedKeys, groups, });

                    return;
                }
            }
            set({ mouse });
        },
        onMouseButtonPress(event: MouseButtonEvent) {
            const state = get();
            // set drag start position
            const mouse = {
                ...state.mouse,
                dragStart: { x: state.mouse.x, y: state.mouse.y },
            };

            // simulate mouse button press as key
            if (state.showMouseEvents) {
                state.onKeyPress({ type: "KeyEvent", name: event.button.toString(), pressed: true });
            }

            set({
                pressedMouseButton: event.button,
                mouse
            });
        },
        onMouseButtonRelease(event: MouseButtonEvent) {
            const state = get();
            // reset drag state
            const mouse = {
                ...state.mouse,
                dragging: false,
                dragStart: undefined
            };

            if (state.showMouseEvents) {
                // check if drag was visualized
                if (state.mouse.dragging && state.pressedKeys.includes("Drag")) {
                    // simulate drag release as key
                    state.onKeyRelease({ type: "KeyEvent", name: "Drag", pressed: false });
                } else {
                    // simulate mouse button release as key
                    state.onKeyRelease({ type: "KeyEvent", name: event.button.toString(), pressed: false });
                }
            }

            set({
                pressedMouseButton: null,
                mouse
            });
        },
        onMouseWheel(event: MouseWheelEvent) {
            // bug: history mode, ctrl + scroll, scroll
            const state = get();
            const wheel = Math.sign(event.delta_y);

            if (wheel === 0) return;

            const raw_key = wheel > 0 ? RawKey.ScrollUp : RawKey.ScrollDown;
            const previous_raw_key = state.mouse.wheel > 0 ? RawKey.ScrollUp : RawKey.ScrollDown;

            if (
                state.showMouseEvents &&
                state.mouse.wheel !== 0 &&
                state.mouse.wheel !== wheel &&
                state.pressedKeys.includes(previous_raw_key)
            ) {
                state.onKeyRelease({ type: "KeyEvent", name: previous_raw_key, pressed: false });
            }

            // update mouse wheel state
            const mouse = {
                ...state.mouse,
                wheel, // -1 for down, 1 for up
                lastScrollAt: Date.now()
            };
            // simulate mouse wheel as key press
            if (state.showMouseEvents && !get().pressedKeys.includes(raw_key)) {
                state.onKeyPress({ type: "KeyEvent", name: raw_key, pressed: true });
            }

            set({ mouse });
        },
        tick() {
            const now = Date.now();

            // reap keys whose release was lost (#516). Before the settingsOpen early return, so a stuck key also recovers
            // while the settings window is open. Going through onKeyRelease() keeps one code path and refreshes
            // lastPressedAt, so the keycap fades out after the normal linger instead of blinking away.
            for (const name of get().pressedKeys) {
                const pressedAt = get().pressedKeysAt[name];
                if (pressedAt !== undefined && now - pressedAt > STUCK_KEY_MS) {
                    get().onKeyRelease({ type: "KeyEvent", name, pressed: false });
                }
            }

            const state = get();
            let notify = false;

            const groups = <KeyGroup[]>[];

            // handle scroll linger
            if (state.mouse.lastScrollAt && now - state.mouse.lastScrollAt > SCROLL_LINGER_MS) {
                if (state.pressedKeys.includes(RawKey.ScrollUp)) {
                    state.onKeyRelease({ type: "KeyEvent", name: RawKey.ScrollUp, pressed: false });
                }
                if (state.pressedKeys.includes(RawKey.ScrollDown)) {
                    state.onKeyRelease({ type: "KeyEvent", name: RawKey.ScrollDown, pressed: false });
                }
                set({ mouse: { ...state.mouse, wheel: 0, lastScrollAt: undefined } });
            }

            // don't remove keys while styling
            if (state.settingsOpen) return;

            // remove keys that have exceeded linger duration
            for (const group of state.groups) {
                const updatedKeys = group.keys.filter((key) => {
                    if (group.archivedAt === undefined && state.pressedKeys.includes(key.name)) {
                        return true;
                    }

                    const lastActivity = Math.max(key.lastPressedAt, group.archivedAt ?? 0);
                    return now - lastActivity < state.lingerDurationMs;
                });

                if (updatedKeys.length !== group.keys.length) {
                    notify = true;
                }
                if (updatedKeys.length > 0) {
                    groups.push({ keys: updatedKeys, createdAt: group.createdAt, archivedAt: group.archivedAt });
                }
            }

            if (notify) {
                set({ groups });
            }
        }
    }),
    (config) => persist(config, {
        name: KEY_EVENT_STORE,
        storage: createJSONStorage(() => tauriStorage),
        partialize: (state) => {
            const { pressedKeys, pressedKeysAt, pressedMouseButton, mouse, groups, settingsOpen, ...persistedState } = state;
            return persistedState;
        },
    }),
);

export const useKeyEvent = createKeyEventStore(getCurrentWindow().label === "settings");