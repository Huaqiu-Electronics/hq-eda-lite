const collections = new Set(["layers", "components", "vias", "traces", "pads", "paths", "outlines", "coppers", "texts", "barcodes"]);
const fields = new Set(["bounds", "stats", "browser"]);
// Validate and build a new scene before publishing any part of the patch.
export function applyScenePatch(scene, patch) {
    if (!scene.syncRevision || scene.syncRevision !== patch.base || typeof patch.revision !== "string")
        throw new Error("scene revision mismatch");
    const next = { ...scene, syncRevision: patch.revision };
    for (const [key, value] of Object.entries(patch.fields)) {
        if (!fields.has(key))
            throw new Error("unknown scene field");
        next[key] = value;
    }
    for (const [key, ranges] of Object.entries(patch.changes)) {
        const source = scene[key];
        if (!collections.has(key) || !Array.isArray(source) || !Array.isArray(ranges))
            throw new Error("unknown scene collection");
        const updated = [];
        let cursor = 0;
        for (const { at, remove, items } of ranges) {
            if (!Number.isSafeInteger(at) || !Number.isSafeInteger(remove) ||
                at < cursor || remove < 0 || at + remove > source.length || !Array.isArray(items))
                throw new Error("invalid scene range");
            for (; cursor < at; cursor++)
                updated.push(source[cursor]);
            for (const item of items)
                updated.push(item);
            cursor = at + remove;
        }
        for (; cursor < source.length; cursor++)
            updated.push(source[cursor]);
        next[key] = updated;
    }
    return next;
}
export function connectSceneEvents(session, getScene, publish, load, onClose) {
    const params = session ? "?" + new URLSearchParams({ session, patch: "1" }) : "";
    const es = new EventSource("/api/pcb/events" + params);
    let loading = false, again = false, closed = false;
    let pending = [];
    let retry;
    function apply(patch) {
        if (getScene().syncRevision !== patch.revision)
            publish(applyScenePatch(getScene(), patch));
    }
    async function reload() {
        if (closed)
            return;
        if (loading) {
            again = true;
            return;
        }
        clearTimeout(retry);
        loading = true;
        try {
            do {
                again = false;
                pending = [];
                await load();
                if (closed)
                    return;
                // The fetched snapshot may already include some events received in flight.
                const current = getScene().syncRevision;
                const included = pending.findIndex(p => p.revision === current);
                for (const patch of pending.slice(included + 1)) {
                    if (patch.base !== getScene().syncRevision) {
                        again = true;
                        break;
                    }
                    apply(patch);
                }
            } while (again);
        }
        catch {
            if (!closed)
                retry = setTimeout(reload, 1000);
        }
        finally {
            pending = [];
            loading = false;
        }
    }
    es.addEventListener("hello", e => {
        const { revision } = JSON.parse(e.data);
        if (session && revision && revision !== getScene().syncRevision)
            void reload();
    });
    es.addEventListener("scene.patch", e => {
        if (!session)
            return;
        try {
            const patch = JSON.parse(e.data);
            if (loading) {
                if (pending.length < 128)
                    pending.push(patch);
                else
                    again = true;
            }
            else
                apply(patch);
        }
        catch {
            void reload();
        }
    });
    es.addEventListener("scene.reload", () => void reload());
    es.addEventListener("session.closed", () => {
        closed = true;
        clearTimeout(retry);
        es.close();
        onClose?.();
    });
    return reload;
}
//# sourceMappingURL=sceneSync.js.map