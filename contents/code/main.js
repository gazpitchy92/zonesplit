const MAX_PER_ZONE = 4;

// Gap in pixels between tiled windows and work area edges.
const GAP = 20;

// Time a new window stays invisible while it is positioned, and fade length.
const REVEAL_DELAY = 300;
const FADE_DURATION = 150;
const FADE_STEP = 15;

// How often, and how many times, a zoned window's geometry is re-checked.
// Stops apps which restore their own geometry from escaping the zone.
const SETTLE_INTERVAL = 100;
const SETTLE_TICKS = 20;

// Monitors excluded from zone navigation.
const IGNORED_OUTPUTS = [
    "DP-4"
];

// Zoned windows, in the order they were added.
let zoned = [];

function find(window) {
    return zoned.find(entry => entry.window === window);
}

function members(output, desktop, side) {
    return zoned.filter(entry =>
        entry.output === output &&
        entry.desktop === desktop &&
        entry.side === side
    );
}

// Build a continuous sequence of slots across all monitors.
function getSlots() {
    const outputs = workspace.screens
        .filter(output => !IGNORED_OUTPUTS.includes(output.name))
        .slice()
        .sort((a, b) => {
            const areaA = a.geometry;
            const areaB = b.geometry;

            if (areaA.x !== areaB.x) {
                return areaA.x - areaB.x;
            }

            return areaA.y - areaB.y;
        });

    const slots = [];

    outputs.forEach(output => {
        slots.push({ output: output, side: "left" });
        slots.push({ output: output, side: "right" });
    });

    return slots;
}

// Determine which half of its current monitor contains the window.
function getCurrentSlotIndex(window, slots) {
    const output = window.output;
    const area = output.geometry;
    const geometry = window.frameGeometry;

    const centerX = geometry.x + geometry.width / 2;
    const side = centerX < area.x + area.width / 2 ? "left" : "right";

    return slots.findIndex(slot =>
        slot.output === output &&
        slot.side === side
    );
}

function matches(a, b) {
    return Math.abs(a.x - b.x) <= 2 &&
        Math.abs(a.y - b.y) <= 2 &&
        Math.abs(a.width - b.width) <= 2 &&
        Math.abs(a.height - b.height) <= 2;
}

// Keep re-applying an entry's zone geometry while the window settles.
function settle(entry) {
    entry.ticks = 0;
    entry.settling = true;

    if (!entry.timer) {
        entry.timer = new QTimer();
        entry.timer.interval = SETTLE_INTERVAL;
        entry.timer.timeout.connect(() => {
            entry.ticks++;

            if (zoned.indexOf(entry) === -1 || entry.ticks > SETTLE_TICKS) {
                entry.settling = false;
                entry.timer.stop();
                return;
            }

            if (!entry.window.move && !entry.window.resize &&
                !matches(entry.window.frameGeometry, entry.rect)) {
                entry.window.frameGeometry = entry.rect;
            }
        });
    }

    entry.timer.start();
}

// Apply a zone geometry. A maximized window only records it for later.
function place(entry, rect) {
    entry.rect = rect;

    if (entry.maximized) {
        return;
    }

    entry.window.frameGeometry = rect;
    settle(entry);
}

// Whether a maximized or fullscreen window is occupying a monitor.
function isOccupied(output, desktop, ignore, fullScreenOnly) {
    return workspace.windowList().some(w =>
        w !== ignore &&
        w.normalWindow &&
        !w.minimized &&
        !w.deleted &&
        w.output === output &&
        (w.onAllDesktops || w.desktops.indexOf(desktop) !== -1) &&
        // 3 is maximized both horizontally and vertically.
        (w.fullScreen || (!fullScreenOnly && w.maximizeMode === 3))
    );
}

// Un-maximize anything on a monitor and zone it, making room for an incoming
// window. incomingSide is the side that window is moving to, if known.
function restoreMaximized(output, desktop, incoming, incomingSide) {
    const maximized = workspace.windowList().filter(w =>
        w !== incoming &&
        w.normalWindow &&
        !w.minimized &&
        !w.fullScreen &&
        !w.deleted &&
        w.maximizeMode === 3 &&
        w.moveable && w.resizeable &&
        w.output === output &&
        (w.onAllDesktops || w.desktops.indexOf(desktop) !== -1)
    );

    maximized.forEach(window => {
        const previous = find(window);
        let side;

        if (incomingSide) {
            side = incomingSide === "left" ? "right" : "left";
        } else if (previous && previous.output === output) {
            side = previous.side;
        }

        release(window);

        if (!side || members(output, desktop, side).length >= MAX_PER_ZONE) {
            side = getAvailableSide(output, desktop);
        }

        if (!side) {
            return;
        }

        window.setMaximize(false, false);

        zoned.push({
            window: window,
            output: output,
            desktop: desktop,
            side: side
        });

        relayout(output, desktop, side);
    });
}

function relayout(output, desktop, side) {
    const list = members(output, desktop, side);

    if (list.length === 0) {
        return;
    }

    const area = workspace.clientArea(KWin.MaximizeArea, output, desktop);
    const gap = Math.max(0, GAP);

    // Inset the work area so nothing touches a screen or panel edge.
    const innerX = Math.round(area.x + gap);
    const innerY = Math.round(area.y + gap);
    const innerWidth = area.width - gap * 2;
    const innerHeight = area.height - gap * 2;

    if (innerWidth <= 0 || innerHeight <= 0) {
        return;
    }

    // Split the inset area in half, leaving a gap between columns.
    const splitWidth = Math.max(1, Math.floor((innerWidth - gap) / 2));
    const x = side === "left" ? innerX : innerX + splitWidth + gap;
    const width = innerWidth - splitWidth - gap;

    if (width <= 0) {
        return;
    }

    // Stack the zone's windows vertically.
    const count = list.length;
    const usableHeight = innerHeight - gap * (count - 1);

    if (usableHeight <= 0) {
        return;
    }

    const slotHeight = usableHeight / count;

    list.forEach((entry, index) => {
        const top = Math.round(innerY + index * (slotHeight + gap));
        const bottom = Math.round(innerY + index * (slotHeight + gap) + slotHeight);

        place(entry, {
            x: x,
            y: top,
            width: width,
            height: Math.max(1, bottom - top)
        });
    });
}

function release(window) {
    const entry = find(window);

    if (!entry) {
        return;
    }

    zoned = zoned.filter(other => other !== entry);

    relayout(entry.output, entry.desktop, entry.side);
}

function moveToZone(direction) {
    const window = workspace.activeWindow;

    if (!window || !window.normalWindow || window.fullScreen ||
        !window.moveable || !window.resizeable) {
        return;
    }

    const desktop = window.desktops.length > 0
        ? window.desktops[0]
        : workspace.currentDesktop;

    const slots = getSlots();
    const current = find(window);

    // Determine the current slot.
    let currentIndex;

    if (current) {
        currentIndex = slots.findIndex(slot =>
            slot.output === current.output &&
            slot.side === current.side
        );
    } else {
        currentIndex = getCurrentSlotIndex(window, slots);
    }

    if (currentIndex === -1) {
        return;
    }

    // Start with the next slot in the requested direction.
    const targetIndex = currentIndex + direction;

    if (targetIndex < 0 || targetIndex >= slots.length) {
        return;
    }

    // Find the next available slot.
    let target = null;

    for (
        let i = targetIndex;
        i >= 0 && i < slots.length;
        i += direction
    ) {
        const slot = slots[i];

        if (members(slot.output, desktop, slot.side).length < MAX_PER_ZONE) {
            target = slot;
            break;
        }
    }

    if (!target) {
        return;
    }

    // Remove the window from its previous zone.
    release(window);

    // Remove existing KWin tiling.
    if (window.tile) {
        window.tile.unmanage(window);
    }

    window.setMaximize(false, false);

    restoreMaximized(target.output, desktop, window, target.side);

    // Register the new zone.
    zoned.push({
        window: window,
        output: target.output,
        desktop: desktop,
        side: target.side
    });

    // Reposition all windows in the destination zone. Setting the geometry
    // also moves the window to the target monitor in a single step.
    relayout(target.output, desktop, target.side);
}

// Select the least populated side on a monitor.
function getAvailableSide(output, desktop) {
    return ["left", "right"]
        .sort((a, b) =>
            members(output, desktop, a).length -
            members(output, desktop, b).length
        )
        .find(side =>
            members(output, desktop, side).length < MAX_PER_ZONE
        );
}

// Move the other windows off a monitor which is being maximized on.
// Windows with nowhere to go stay where they are.
function pushOthers(maximized) {
    const source = maximized.output;

    if (IGNORED_OUTPUTS.includes(source.name)) {
        return;
    }

    const desktop = maximized.desktops.length > 0
        ? maximized.desktops[0]
        : workspace.currentDesktop;

    const home = source.geometry;

    // The other monitors, nearest first.
    const outputs = workspace.screens
        .filter(output => output !== source && !IGNORED_OUTPUTS.includes(output.name))
        .sort((a, b) =>
            Math.hypot(a.geometry.x - home.x, a.geometry.y - home.y) -
            Math.hypot(b.geometry.x - home.x, b.geometry.y - home.y)
        );

    const order = workspace.stackingOrder;

    const others = workspace.windowList().filter(w =>
        w !== maximized &&
        w.normalWindow &&
        !w.transient &&
        !w.minimized &&
        !w.fullScreen &&
        !w.deleted &&
        w.maximizeMode !== 3 &&
        w.moveable && w.resizeable &&
        w.output === source &&
        (w.onAllDesktops || w.desktops.indexOf(desktop) !== -1)
    );

    // Most recently used first.
    others.sort((a, b) =>
        order.indexOf(b) - order.indexOf(a)
    );

    others.forEach(window => {
        const output = outputs.find(other =>
            !isOccupied(other, desktop, window) &&
            getAvailableSide(other, desktop)
        );

        if (!output) {
            return;
        }

        const side = getAvailableSide(output, desktop);

        release(window);

        if (window.tile) {
            window.tile.unmanage(window);
        }

        window.setMaximize(false, false);

        zoned.push({
            window: window,
            output: output,
            desktop: desktop,
            side: side
        });

        relayout(output, desktop, side);
    });
}

// Put the active window in the emptier zone on its current monitor,
// or on the nearest monitor with space if both zones are full or
// a fullscreen window is on it.
function zoneActiveWindow() {
    const window = workspace.activeWindow;

    if (!window || !window.normalWindow || window.fullScreen ||
        !window.moveable || !window.resizeable ||
        IGNORED_OUTPUTS.includes(window.output.name)) {
        return;
    }

    const desktop = window.desktops.length > 0
        ? window.desktops[0]
        : workspace.currentDesktop;

    // Don't count the window itself when comparing zones.
    release(window);

    const home = window.output.geometry;

    // Current monitor first, then the others by distance from it.
    const outputs = workspace.screens
        .filter(output => !IGNORED_OUTPUTS.includes(output.name))
        .slice()
        .sort((a, b) =>
            Math.hypot(a.geometry.x - home.x, a.geometry.y - home.y) -
            Math.hypot(b.geometry.x - home.x, b.geometry.y - home.y)
        );

    const output = outputs.find(other =>
        !isOccupied(other, desktop, window, true) &&
        getAvailableSide(other, desktop)
    );

    if (!output) {
        return;
    }

    restoreMaximized(output, desktop, window);

    const side = getAvailableSide(output, desktop);

    if (!side) {
        return;
    }

    if (window.tile) {
        window.tile.unmanage(window);
    }

    window.setMaximize(false, false);

    zoned.push({
        window: window,
        output: output,
        desktop: desktop,
        side: side
    });

    relayout(output, desktop, side);
}

// Tile every window independently on its current monitor.
function tileAllMonitors() {
    const desktop = workspace.currentDesktop;

    const outputs = workspace.screens
        .filter(output => !IGNORED_OUTPUTS.includes(output.name));

    const order = workspace.stackingOrder;

    outputs.forEach(output => {
        const candidates = workspace.windowList().filter(w =>
            w.normalWindow &&
            !w.minimized &&
            !w.fullScreen &&
            !w.deleted &&
            w.moveable && w.resizeable &&
            w.output === output &&
            (w.onAllDesktops || w.desktops.indexOf(desktop) !== -1)
        );

        // Most recently used first.
        candidates.sort((a, b) =>
            order.indexOf(b) - order.indexOf(a)
        );

        const touched = new Set();

        candidates.forEach(window => {
            // Already zoned on this monitor: leave it alone.
            const existing = find(window);

            if (existing && existing.output === output) {
                return;
            }

            // Find the least populated available side.
            const side = getAvailableSide(output, desktop);

            if (!side) {
                window.minimized = true;
                return;
            }

            release(window);

            if (window.tile) {
                window.tile.unmanage(window);
            }

            window.setMaximize(false, false);

            zoned.push({
                window: window,
                output: output,
                desktop: desktop,
                side: side
            });

            touched.add(side);
        });

        // Relayout this monitor's affected zones.
        touched.forEach(side =>
            relayout(output, desktop, side)
        );
    });
}

// Prioritise the selected monitor, distributing overflow
// evenly between monitors to its left and right.
function tileAllFromCurrentMonitor() {
    const desktop = workspace.currentDesktop;
    const active = workspace.activeWindow;

    const outputs = workspace.screens
        .filter(output => !IGNORED_OUTPUTS.includes(output.name))
        .slice()
        .sort((a, b) => {
            if (a.geometry.x !== b.geometry.x) {
                return a.geometry.x - b.geometry.x;
            }

            return a.geometry.y - b.geometry.y;
        });

    // Use the active window's monitor, falling back to active screen.
    const primary = active ? active.output : workspace.activeScreen;

    if (!primary || !outputs.includes(primary)) {
        return;
    }

    const primaryCenter = primary.geometry.x + primary.geometry.width / 2;

    const leftOutputs = outputs
        .filter(output =>
            output !== primary &&
            output.geometry.x + output.geometry.width / 2 < primaryCenter
        )
        .sort((a, b) => b.geometry.x - a.geometry.x);

    const rightOutputs = outputs
        .filter(output =>
            output !== primary &&
            output.geometry.x + output.geometry.width / 2 >= primaryCenter
        )
        .sort((a, b) => a.geometry.x - b.geometry.x);

    const candidates = workspace.windowList().filter(w =>
        w.normalWindow &&
        !w.minimized &&
        !w.fullScreen &&
        !w.deleted &&
        w.moveable && w.resizeable &&
        outputs.includes(w.output) &&
        (w.onAllDesktops || w.desktops.indexOf(desktop) !== -1)
    );

    // Most recently used first.
    const order = workspace.stackingOrder;

    candidates.sort((a, b) =>
        order.indexOf(b) - order.indexOf(a)
    );

    const candidateSet = new Set(candidates);

    // Remove existing zone assignments for these windows.
    zoned = zoned.filter(entry =>
        !candidateSet.has(entry.window)
    );

    // Remove existing native tiling and maximisation.
    candidates.forEach(window => {
        if (window.tile) {
            window.tile.unmanage(window);
        }

        window.setMaximize(false, false);
    });

    // Assign a window to the least populated side on a monitor.
    function place(window, output) {
        const side = getAvailableSide(output, desktop);

        if (!side) {
            return false;
        }

        zoned.push({
            window: window,
            output: output,
            desktop: desktop,
            side: side
        });

        return true;
    }

    // Count all currently assigned windows on a monitor.
    function outputLoad(output) {
        return members(output, desktop, "left").length +
            members(output, desktop, "right").length;
    }

    // Fill the selected monitor first.
    const overflow = [];

    candidates.forEach(window => {
        if (!place(window, primary)) {
            overflow.push(window);
        }
    });

    // Distribute overflow between left and right monitors.
    let nextSide = "left";

    overflow.forEach(window => {
        const availableLeft = leftOutputs.filter(output =>
            outputLoad(output) < MAX_PER_ZONE * 2
        );

        const availableRight = rightOutputs.filter(output =>
            outputLoad(output) < MAX_PER_ZONE * 2
        );

        const leftLoad = leftOutputs.reduce(
            (total, output) => total + outputLoad(output), 0
        );

        const rightLoad = rightOutputs.reduce(
            (total, output) => total + outputLoad(output), 0
        );

        let selectedSide;

        if (availableLeft.length === 0) {
            selectedSide = "right";
        } else if (availableRight.length === 0) {
            selectedSide = "left";
        } else if (leftLoad < rightLoad) {
            selectedSide = "left";
        } else if (rightLoad < leftLoad) {
            selectedSide = "right";
        } else {
            selectedSide = nextSide;
            nextSide = nextSide === "left" ? "right" : "left";
        }

        const available = selectedSide === "left"
            ? availableLeft
            : availableRight;

        // Select the least populated monitor on that side.
        available.sort((a, b) =>
            outputLoad(a) - outputLoad(b)
        );

        let assigned = false;

        for (const output of available) {
            if (place(window, output)) {
                assigned = true;
                break;
            }
        }

        // If that side is full, try the opposite side.
        if (!assigned) {
            const fallback = selectedSide === "left"
                ? availableRight
                : availableLeft;

            fallback.sort((a, b) =>
                outputLoad(a) - outputLoad(b)
            );

            for (const output of fallback) {
                if (place(window, output)) {
                    assigned = true;
                    break;
                }
            }
        }

        // Minimise only if all available zones are full.
        if (!assigned) {
            window.minimized = true;
        }
    });

    // Relayout all affected monitors.
    outputs.forEach(output => {
        ["left", "right"].forEach(side => {
            if (members(output, desktop, side).length > 0) {
                relayout(output, desktop, side);
            }
        });
    });
}

// Move the active window up or down within its zone's stack.
function moveInZone(direction) {
    const window = workspace.activeWindow;
    const entry = window ? find(window) : null;

    if (!entry) {
        return;
    }

    const list = members(entry.output, entry.desktop, entry.side);

    // Nothing to do if it's the only window in the zone.
    if (list.length < 2) {
        return;
    }

    const index = list.indexOf(entry);
    const target = index + direction;

    // Stop at the top and bottom of the column.
    if (target < 0 || target >= list.length) {
        return;
    }

    // Swap the positions of the two entries in the zoned array.
    const other = list[target];
    const entryIndex = zoned.indexOf(entry);
    const otherIndex = zoned.indexOf(other);

    zoned[entryIndex] = other;
    zoned[otherIndex] = entry;

    // Reposition the windows in the zone.
    relayout(entry.output, entry.desktop, entry.side);
}

// Keep a new window invisible while it is positioned, then fade it in.
function fadeIn(window) {
    if (!window.normalWindow) {
        return;
    }

    const opacity = window.opacity;
    const timer = new QTimer();
    let elapsed = 0;

    window.opacity = 0;

    window.closed.connect(() => timer.stop());

    timer.interval = REVEAL_DELAY;
    timer.timeout.connect(() => {
        timer.interval = FADE_STEP;
        elapsed += FADE_STEP;

        window.opacity = opacity * Math.min(1, elapsed / FADE_DURATION);

        if (elapsed >= FADE_DURATION) {
            timer.stop();
        }
    });
    timer.start();
}

function watch(window) {
    window.interactiveMoveResizeStarted.connect(() => {
        // Only a mouse move releases the window, not a resize.
        if (window.move) {
            release(window);
        }
    });

    // Emitted as soon as maximize is requested, so settling stops in time.
    window.maximizedAboutToChange.connect(mode => {
        const entry = find(window);

        if (entry) {
            entry.maximized = mode !== 0;
        }

        // 3 is maximized both horizontally and vertically.
        if (mode === 3 && window.normalWindow) {
            pushOthers(window);
        }

        if (!entry) {
            return;
        }

        if (entry.maximized) {
            entry.settling = false;

            if (entry.timer) {
                entry.timer.stop();
            }
        } else {
            // Restored: return to the zone once KWin has finished.
            settle(entry);
        }
    });

    window.minimizedChanged.connect(() => {
        if (window.minimized) {
            release(window);
        }
    });

    window.fullScreenChanged.connect(() => {
        if (window.fullScreen) {
            release(window);
        }
    });

    window.outputChanged.connect(() => {
        const entry = find(window);

        // Output changes while settling are not a user move.
        if (entry && !entry.settling && entry.output !== window.output) {
            release(window);
        }
    });

    window.desktopsChanged.connect(() => {
        const entry = find(window);

        if (entry && window.desktops.length > 0 &&
            window.desktops.indexOf(entry.desktop) === -1) {
            release(window);
        }
    });
}

workspace.windowList().forEach(watch);
workspace.windowAdded.connect(fadeIn);
workspace.windowAdded.connect(watch);
workspace.windowRemoved.connect(release);

registerShortcut(
    "ZoneSplitLeft",
    "Zone Split: Move window left",
    "Meta+Left",
    () => moveToZone(-1)
);

registerShortcut(
    "ZoneSplitRight",
    "Zone Split: Move window right",
    "Meta+Right",
    () => moveToZone(1)
);

// No key: invoked by open-on-screen.
registerShortcut(
    "ZoneSplitAuto",
    "Zone Split: Move window to emptier zone",
    "",
    zoneActiveWindow
);

registerShortcut(
    "ZoneMoveUp",
    "Zone Split: Move window up in stack",
    "Meta+Up",
    () => moveInZone(-1)
);

registerShortcut(
    "ZoneMoveDown",
    "Zone Split: Move window down in stack",
    "Meta+Down",
    () => moveInZone(1)
);

registerShortcut(
    "ZoneTileAll",
    "Zone Split: Tile all windows on their monitors",
    "Meta+Shift+T",
    tileAllMonitors
);

registerShortcut(
    "ZoneTileAllFromCurrent",
    "Zone Split: Prioritise current monitor",
    "Meta+Ctrl+Shift+T",
    tileAllFromCurrentMonitor
);
