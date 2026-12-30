// ============================================================================
//  dotnet Assembly Visualizer - ILSpy-style explorer
//  Data comes from POST /api/analysis/analyze:
//    { classes[], inheritance{nodes,edges}, methodGraph{nodes,edges}, deadlocks[][] }
// ============================================================================

let rawAssemblyData = { classes: [], inheritance: { nodes: [], edges: [] }, methodGraph: { nodes: [], edges: [] }, deadlocks: [] };
let hasAssembly = false;
let currentAssemblyName = '';
let maxUploadMb = null;

// Previously analysed assemblies of this session (name -> analysis result).
const loadedAssemblies = new Map();
const loadedFiles = new Map();      // name -> File, so an assembly can be reloaded
const MAX_LOADED_ASSEMBLIES = 8;

const MAX_CALL_NODES = 120;        // cap for a single call graph
const TREE_CHUNK = 300;            // children rendered before a "show more" row
const MAX_CHIPS = 40;

// Derived indexes (rebuilt per assembly)
let typeNodes = new Map();         // typeId -> { id, name, type }
let basesOf = new Map();           // typeId -> [{ id, relation }]
let derivedOf = new Map();         // typeId -> [{ id, relation }]
let nsOf = new Map();              // typeId -> namespace
let typesByNs = new Map();         // ns -> [typeId]
let methodById = new Map();        // methodId -> node
let methodsByClass = new Map();    // typeId -> [node]
let calleesOf = new Map();         // methodId -> [methodId]
let callersOf = new Map();         // methodId -> [methodId]
let edgeCounts = new Map();        // "from\u0001to" -> count
let cycles = [];                   // [{ body: [methodId...] }]  (deduplicated, rotation-normalised)
let cyclesOfMethod = new Map();    // methodId -> [cycle index]
let mayEdges = new Set();          // "from<SEP>to" of the calls on an interface or abstract method
let cyclicEdges = new Set();       // "from\u0001to"

// Navigation state
let state = { view: 'overview', ovTab: 'summary', type: null, method: null, cycleAll: false, cycleIdx: 0, inhMode: 'selected', inhFormat: 'graph' };
let history = [];
let historyIdx = -1;

// Graph instances
let callNetwork = null;
let cycleNetwork = null;
let inhNetwork = null;
const INH_MAX_NODES = 300;
let chips = [];
let explorerNodes = new Map();     // key -> tree handle
let selectedExplorerKey = null;
let layoutTimeout = null;

const SEP = AnalysisModel.SEP;

// ---------- small helpers ----------

// Tab badges (Circular Dependencies, Vulnerabilities) share one look: "-" when there is nothing to report, else the count.
function setTabBadge(badge, count, title) {
    badge.className = 'tab-badge' + (count > 0 ? ' has' : '');
    badge.textContent = count > 0 ? String(count) : '-';
    badge.title = title || '';
}

// Calls a function defined in vuln.js (loaded after this file) if it exists.
function vulnCall(name, ...args) {
    const fn = window[name];
    if (typeof fn === 'function') fn(...args);
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function byId(id) { return document.getElementById(id); }

function truncate(text, max) {
    return text.length > max ? text.substring(0, max - 1) + '…' : text;
}

const shortName = AnalysisModel.shortName;

// "ns.Class.Method(System.String s)" -> { className: "ns.Class", methodName: "Method(System.String s)" }
function splitMethodId(id) {
    const paren = id.indexOf('(');
    const head = paren > -1 ? id.substring(0, paren) : id;
    const tail = paren > -1 ? id.substring(paren) : '';
    const lastDot = head.lastIndexOf('.');
    if (lastDot < 0) return { className: '', methodName: id };
    return { className: head.substring(0, lastDot), methodName: head.substring(lastDot + 1) + tail };
}

function methodInfo(id) {
    const node = methodById.get(id);
    if (node) return { name: node.name, className: node.parentClass, external: false };
    const p = splitMethodId(id);
    return { name: p.methodName, className: p.className || 'External Reference', external: true };
}

function setStatus(text) { byId('statusText').textContent = text; }

// ---------- notifications: small toasts at the top right ----------
// Each toast stays 2.5-5 s (NotifyPolicy), pauses while the pointer is on it, can be closed, and a repeat of the same text refreshes the
// existing toast instead of stacking a copy. At most three are visible; the oldest goes first.
const toasts = [];     // { el, type, text, timer, sticky }

function removeToast(t) {
    clearTimeout(t.timer);
    const i = toasts.indexOf(t);
    if (i >= 0) toasts.splice(i, 1);
    t.el.classList.add('leaving');
    setTimeout(() => t.el.remove(), 200);
}

function armToast(t, ms) {
    clearTimeout(t.timer);
    if (!t.sticky) t.timer = setTimeout(() => removeToast(t), ms);
}

function buildToast(text, type, actions) {
    const host = byId('toastHost');
    for (let n = NotifyPolicy.overflow(toasts.length, 1); n > 0 && toasts.length; n--) removeToast(toasts[0]);

    const node = el('div', 'toast toast-' + type);
    const body = el('div', 'toast-text');
    body.appendChild(el('div', null, text));
    const t = { el: node, type, text, timer: null, sticky: !!actions };
    if (actions) {
        const row = el('div', 'toast-actions');
        actions.forEach(a => {
            const b = el('button', a.primary ? 'primary' : '', a.label);
            b.onclick = () => { removeToast(t); if (a.onClick) a.onClick(); };
            row.appendChild(b);
        });
        body.appendChild(row);
    }
    node.appendChild(body);
    const close = el('button', 'toast-close', '\u00d7');
    close.title = 'Dismiss';
    close.onclick = () => removeToast(t);
    node.appendChild(close);
    node.onmouseenter = () => clearTimeout(t.timer);
    node.onmouseleave = () => armToast(t, 1500);
    host.appendChild(node);
    toasts.push(t);
    return t;
}

function showMessage(text, type = 'info') {
    type = NotifyPolicy.normalizeType(type);
    if (type === 'error') console.error('[notice]', text);
    const same = toasts.find(t => !t.sticky && NotifyPolicy.sameMessage(t, { type, text }));
    if (same) { armToast(same, NotifyPolicy.toastDuration(type, text)); return; }
    armToast(buildToast(text, type, null), NotifyPolicy.toastDuration(type, text));
}

// A question that needs an answer (for example consent to scan automatically): stays until a button is pressed or it is closed.
function showActionToast(text, actions, type = 'info') {
    return buildToast(text, NotifyPolicy.normalizeType(type), actions);
}

function showLoader(text) {
    byId('loaderStatusText').textContent = text;
    byId('canvasLoaderOverlay').style.display = 'flex';
}
function hideLoader() {
    byId('canvasLoaderOverlay').style.display = 'none';
    if (layoutTimeout) { clearTimeout(layoutTimeout); layoutTimeout = null; }
}

function canvasMessage(container, text, buttonText, onButton) {
    container.innerHTML = '';
    const box = el('div', 'canvas-message');
    box.appendChild(el('div', null, text));
    if (buttonText) {
        const btn = el('button', 'canvas-message-btn', buttonText);
        btn.onclick = onButton;
        box.appendChild(btn);
    }
    container.appendChild(box);
}

// ---------- indexes ----------

const canonicalKey = AnalysisModel.canonicalKey;

// All lookup tables come from the pure model (analysis-model.js), which is unit-tested; the globals below are what the views read.
function buildIndexes() {
    const m = AnalysisModel.build(rawAssemblyData);
    typeNodes = m.typeNodes; basesOf = m.basesOf; derivedOf = m.derivedOf; nsOf = m.nsOf; typesByNs = m.typesByNs;
    methodById = m.methodById; methodsByClass = m.methodsByClass; calleesOf = m.calleesOf; callersOf = m.callersOf;
    edgeCounts = m.edgeCounts; cycles = m.cycles; cyclesOfMethod = m.cyclesOfMethod; cyclicEdges = m.cyclicEdges; mayEdges = m.mayEdges;
}

// True when every circular chain through the method needs a "may call".
function isPossibleOnly(methodId) {
    const info = AnalysisModel.cycleInfo({ cyclesOfMethod, cycles }, methodId);
    return !!info && info.possibleOnly;
}

function chainCountText(label) {
    const possible = cycles.filter(c => c.possible).length;
    return `${cycles.length} ${label}${cycles.length === 1 ? '' : 's'}${possible ? ` (${possible} possible)` : ''}`;
}

// ============================================================================
//  Tree widget (used by the explorer and the inheritance view)
// ============================================================================

let pendingDblClick = null;    // see the row click handler in makeTreeNode

function makeTreeNode(opt) {
    const node = el('div', 't-node');
    const row = el('div', 't-row' + (opt.external ? ' external' : ''));
    const arrow = el('span', 't-arrow' + (opt.children ? '' : ' leaf'), '▸');
    row.appendChild(arrow);
    if (opt.icon) row.appendChild(el('span', 'ico ' + opt.icon));
    const label = el('span', 't-label', opt.label);
    row.appendChild(label);
    if (opt.sub) row.appendChild(el('span', 't-sub', opt.sub));
    if (opt.tag) row.appendChild(el('span', 't-tag', opt.tag));
    if (opt.cycleCount) {
        const b = el('span', 't-badge-cycle', '⚠');
        b.title = `Part of ${opt.cycleCount}${opt.cyclePossible ? ' possible' : ''} circular call chain${opt.cycleCount === 1 ? '' : 's'} - click to view`;
        b.onclick = (e) => { e.stopPropagation(); if (opt.onCycleClick) opt.onCycleClick(); };
        row.appendChild(b);
    }
    if (opt.onClose) {
        const x = el('span', 't-close', '✕');
        x.title = opt.closeTitle || 'Remove';
        x.onclick = (e) => { e.stopPropagation(); opt.onClose(handle); };
        row.appendChild(x);
    }
    if (opt.bold) label.style.fontWeight = '600';
    if (opt.title) row.title = opt.title;
    if (/[^\x00-\x7F]/.test(opt.label || '')) {
        // two classes that both look like "a" are not a bug in the tool: say which characters are not plain ASCII
        const odd = [...new Set([...opt.label].filter(c => c.charCodeAt(0) > 127))].map(c => c + ' = U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'));
        row.title = (opt.title ? opt.title + '\n' : '') + 'Contains non-ASCII characters: ' + odd.join(', ');
        label.classList.add('t-nonascii');
    }
    node.appendChild(row);

    let childBox = null, open = false;

    const renderKids = (kids, start) => {
        const end = Math.min(kids.length, start + TREE_CHUNK);
        for (let i = start; i < end; i++) childBox.appendChild(makeTreeNode(kids[i]).el);
        if (end < kids.length) {
            const more = el('div', 't-more', `Show ${Math.min(TREE_CHUNK, kids.length - end)} more of ${kids.length - end} remaining…`);
            more.style.cursor = 'pointer';
            more.onclick = () => { more.remove(); renderKids(kids, end); };
            childBox.appendChild(more);
        }
    };

    const handle = {
        el: node, row, opt,
        get isOpen() { return open; },
        expand() {
            if (!opt.children) return;
            if (!childBox) {
                childBox = el('div', 't-children');
                node.appendChild(childBox);
                const kids = opt.children();
                if (kids.length === 0) childBox.appendChild(el('div', 't-more', '(none)'));
                else renderKids(kids, 0);
            }
            childBox.classList.remove('collapsed');
            arrow.textContent = '▾';
            open = true;
        },
        collapse() {
            if (childBox) childBox.classList.add('collapsed');
            arrow.textContent = '▸';
            open = false;
        },
        toggle() { open ? handle.collapse() : handle.expand(); },
        setSelected(on) { row.classList.toggle('selected', on); }
    };

    arrow.onclick = (e) => { e.stopPropagation(); handle.toggle(); };
    // A double-click arrives as two clicks (detail 1 then 2). The first one selects as before; the second must not
    // select again, and it expands/collapses the node as it stood BEFORE the first click, even if selecting rebuilt
    // the tree (the rebuilt row may already be auto-expanded, so toggling its current state would undo the expand).
    const nodeKey = opt.key || ('label:' + opt.label);
    row.onclick = (e) => {
        const act = UiLogic.rowClickAction(e.detail, pendingDblClick, nodeKey, open, !!opt.children);
        pendingDblClick = act.pending;
        if (act.toggleTo) {
            const target = (opt.key && explorerNodes.get(opt.key)) || handle;
            if (act.toggleTo === 'collapse') target.collapse(); else target.expand();
        }
        if (act.select && opt.onSelect) opt.onSelect(handle);
    };
    row.onmousedown = (e) => { if (e.detail > 1) e.preventDefault(); };     // no text selection on double-click
    if (opt.onContextMenu) row.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); opt.onContextMenu(e, handle); };
    if (opt.key) explorerNodes.set(opt.key, handle);
    if (opt.expanded) handle.expand();
    return handle;
}

// ============================================================================
//  Explorer (left tree)
// ============================================================================

function typeIcon(typeId) {
    const t = typeNodes.get(typeId);
    return t && t.type === 'Interface' ? 'ico-iface' : 'ico-class';
}

// Picking a class or a method from anywhere (explorer, graph node, list) keeps the view when it is one that shows the selection.
function selectClass(typeId) { navigate({ view: AnalysisModel.viewAfterSelect(state.view, 'type'), type: typeId, method: null, cycleIdx: 0 }); }
function selectMethod(methodId) {
    const m = methodById.get(methodId);
    if (!m) return;
    navigate({ view: AnalysisModel.viewAfterSelect(state.view, 'method'), type: m.parentClass, method: methodId, cycleIdx: 0 });
}

function typeLinkOpt(ref, extra) {
    const t = typeNodes.get(ref.id);
    return {
        icon: t ? typeIcon(ref.id) : 'ico-ext',
        label: t ? t.name : shortName(ref.id),
        sub: t ? (nsOf.get(ref.id) || '') : ref.id,
        tag: ref.relation ? ref.relation.toLowerCase() : undefined,
        external: !t,
        title: ref.id,
        onSelect: t ? () => selectClass(ref.id) : undefined,
        ...extra
    };
}

function methodOpt(m) {
    const n = (cyclesOfMethod.get(m.id) || []).length;
    return {
        key: 'm:' + m.id,
        icon: 'ico-method',
        label: m.name,
        title: m.id,
        cycleCount: n,
        cyclePossible: isPossibleOnly(m.id),
        onCycleClick: () => navigate({ view: 'cycles', type: m.parentClass, method: m.id, cycleIdx: 0 }),
        onSelect: () => selectMethod(m.id)
    };
}

function typeOpt(typeId) {
    const t = typeNodes.get(typeId);
    return {
        key: 't:' + typeId,
        icon: typeIcon(typeId),
        label: t.name,
        title: typeId,
        children: () => {
            const kids = [];
            const bases = basesOf.get(typeId) || [];
            const derived = derivedOf.get(typeId) || [];
            if (bases.length) kids.push({ icon: 'ico-folder', label: 'Base Types', sub: String(bases.length), children: () => bases.map(b => typeLinkOpt(b)) });
            if (derived.length) kids.push({ icon: 'ico-folder', label: 'Derived Types', sub: String(derived.length), children: () => derived.map(b => typeLinkOpt(b)) });
            (methodsByClass.get(typeId) || []).forEach(m => kids.push(methodOpt(m)));
            return kids;
        },
        onSelect: () => selectClass(typeId)
    };
}

function buildExplorer() {
    explorerNodes = new Map();
    selectedExplorerKey = null;
    const tree = byId('explorerTree');
    tree.innerHTML = '';
    byId('explorerTitle').textContent = loadedAssemblies.size > 1 ? 'Assemblies (' + loadedAssemblies.size + ')' : 'Assemblies';

    if (!loadedAssemblies.size) {
        tree.appendChild(el('div', 'empty-note', 'No assemblies loaded. Click "Open" or drop a .dll / .exe onto the page.'));
        return;
    }

    // Every loaded assembly is listed (like ILSpy); the active one is expanded to its namespaces and types.
    const nsList = hasAssembly ? Array.from(typesByNs.keys()).filter(ns => !ns.startsWith('<')).sort() : [];   // hide compiler-generated pseudo-namespaces
    loadedAssemblies.forEach((data, name) => {
        const active = hasAssembly && name === currentAssemblyName;
        const opt = {
            key: active ? 'asm' : 'asm:' + name,
            icon: 'ico-asm',
            label: name,
            sub: data.classes.length + ' types',
            title: name + ' - right-click for Reload / Remove',
            bold: active,
            onClose: () => removeAssembly(name),
            closeTitle: 'Remove "' + name + '" from the list',
            onContextMenu: (e) => showAssemblyMenu(e, name),
            onSelect: (h) => { if (active) h.toggle(); else activateAssembly(name); }
        };
        if (active) {
            opt.expanded = true;
            opt.children = () => nsList.map(ns => ({
                key: 'n:' + ns,
                icon: 'ico-ns',
                label: ns || '(Global Namespace)',
                sub: String(typesByNs.get(ns).length),
                title: ns || '(Global Namespace)',
                children: () => typesByNs.get(ns).map(typeOpt)
            }));
        }
        tree.appendChild(makeTreeNode(opt).el);
    });
}

function revealInExplorer(key) {
    if (selectedExplorerKey && explorerNodes.has(selectedExplorerKey)) explorerNodes.get(selectedExplorerKey).setSelected(false);
    selectedExplorerKey = null;
    if (!key) return;

    let typeId = null, methodId = null;
    if (key.startsWith('m:')) { methodId = key.substring(2); typeId = (methodById.get(methodId) || {}).parentClass; }
    else if (key.startsWith('t:')) typeId = key.substring(2);

    if (typeId && typeNodes.has(typeId)) {
        const ns = nsOf.get(typeId) || '';
        const nsNode = explorerNodes.get('n:' + ns);
        if (nsNode) nsNode.expand();
        if (methodId) { const tn = explorerNodes.get('t:' + typeId); if (tn) tn.expand(); }
    }
    const h = explorerNodes.get(key);
    if (h) {
        h.setSelected(true);
        selectedExplorerKey = key;
        h.row.scrollIntoView({ block: 'nearest' });
    }
}

function renderSearchResults(query) {
    const tree = byId('explorerTree');
    tree.innerHTML = '';
    const q = query.toLowerCase();
    const types = [], methods = [];
    typeNodes.forEach((t, id) => { if (types.length < 100 && id.toLowerCase().includes(q) && (nsOf.has(id))) types.push(id); });
    for (const m of methodById.values()) {
        if (methods.length >= 100) break;
        if (m.id.toLowerCase().includes(q)) methods.push(m);
    }
    if (!types.length && !methods.length) { tree.appendChild(el('div', 'empty-note', 'No matches.')); return; }
    if (types.length) {
        tree.appendChild(el('div', 'pane-title', `Types (${types.length}${types.length === 100 ? '+' : ''})`));
        types.forEach(id => {
            const opt = typeOpt(id); delete opt.children; delete opt.key;
            opt.sub = nsOf.get(id) || '';
            tree.appendChild(makeTreeNode(opt).el);
        });
    }
    if (methods.length) {
        tree.appendChild(el('div', 'pane-title', `Methods (${methods.length}${methods.length === 100 ? '+' : ''})`));
        methods.forEach(m => {
            const opt = methodOpt(m); delete opt.key;
            opt.sub = shortName(m.parentClass);
            tree.appendChild(makeTreeNode(opt).el);
        });
    }
}

// ============================================================================
//  Navigation (with back / forward)
// ============================================================================

function sameState(a, b) {
    return a.view === b.view && a.ovTab === b.ovTab && a.type === b.type && a.method === b.method &&
        a.cycleAll === b.cycleAll && a.cycleIdx === b.cycleIdx && a.inhMode === b.inhMode && a.inhFormat === b.inhFormat;
}

function navigate(patch, push = true) {
    // 'architecture' and 'metrics' are screens of the Overview tab
    if (patch.view) { const r = ViewRegistry.resolve(patch.view); if (r.tab) patch = { ...patch, view: r.view, ovTab: r.tab }; }
    const next = { ...state, ...patch };
    // picking another class or method means "show me that one": a "show all chains" choice made for the previous selection ends here
    if (('type' in patch || 'method' in patch) && !('cycleAll' in patch)) next.cycleAll = false;
    if (sameState(next, state) && push) { applyState(); return; }
    state = next;
    if (push) {
        history = history.slice(0, historyIdx + 1);
        history.push({ ...state });
        historyIdx = history.length - 1;
    }
    applyState();
}

function goHistory(delta) {
    const target = historyIdx + delta;
    if (target < 0 || target >= history.length) return;
    historyIdx = target;
    state = { ...history[historyIdx] };
    applyState();
}

function updateNavButtons() {
    byId('btnBack').disabled = historyIdx <= 0;
    byId('btnForward').disabled = historyIdx >= history.length - 1;
}

// The Code Navigator is one tab with two screens: a selected method shows its calls, otherwise the selected class shows its inheritance.
function navMode() { return state.method ? 'calls' : 'inheritance'; }
function inMode(mode) { return state.view === 'navigator' && navMode() === mode; }

// The Overview tab has three screens, chosen with the switch at the top of the page.
function renderOverviewTab() {
    if (state.ovTab === 'architecture') renderArchitecture();
    else if (state.ovTab === 'metrics') renderMetrics();
    else renderOverview();
}

function renderOverviewSwitch() {
    const bar = byId('overviewSwitch');
    bar.innerHTML = '';
    bar.style.display = state.view === 'overview' && hasAssembly ? 'flex' : 'none';
    const seg = el('div', 'seg');
    ViewRegistry.OVERVIEW_TABS.forEach(t => {
        const b = el('button', 'seg-btn' + (state.ovTab === t.key ? ' active' : ''), t.label);
        b.id = 'ovTab' + t.key.charAt(0).toUpperCase() + t.key.slice(1);
        b.onclick = () => navigate({ view: 'overview', ovTab: t.key });
        seg.appendChild(b);
    });
    bar.appendChild(seg);
}

function applyState() {
    const activeSection = state.view === 'navigator' ? (navMode() === 'calls' ? 'viewCalls' : 'viewInheritance')
        : state.view === 'overview' ? ViewRegistry.overviewSection(state.ovTab) : ViewRegistry.sections(state.view)[0];
    ViewRegistry.ids().forEach(v => {
        ViewRegistry.sections(v).forEach(sec => byId(sec).classList.toggle('active', sec === activeSection));
        const tab = byId(ViewRegistry.tabId(v));
        tab.classList.toggle('active', state.view === v);
        // without an assembly only the views that bring their own input are usable: the others are greyed out, with the reason
        const off = !hasAssembly && !ViewRegistry.isStandalone(v);
        tab.classList.toggle('disabled', off);
        if (tab.dataset.title === undefined) tab.dataset.title = tab.title;
        tab.title = off ? 'Open an assembly first' : tab.dataset.title;
    });
    renderOverviewSwitch();
    byId('inhModeSelected').classList.toggle('active', state.inhMode === 'selected');
    byId('inhModeAll').classList.toggle('active', state.inhMode === 'all');
    byId('inhFmtGraph').classList.toggle('active', state.inhFormat === 'graph');
    byId('inhFmtTree').classList.toggle('active', state.inhFormat === 'tree');

    revealInExplorer(state.method ? 'm:' + state.method : (state.type ? 't:' + state.type : null));
    renderTitle();
    renderContextBar();

    if (inMode('inheritance')) renderInheritance();
    else if (inMode('calls')) renderCalls();
    else if (state.view === 'vulns') renderVulns();
    else if (state.view === 'risky') renderRisky();
    else if (state.view === 'overview') renderOverviewTab();
    else if (state.view === 'compare') renderCompare();
    else renderCycles();
    updateNavButtons();
}

function cycleLink(methodId) {
    const n = (cyclesOfMethod.get(methodId) || []).length;
    if (!n) return null;
    const a = el('span', 'cycle-link', `⚠ ${isPossibleOnly(methodId) ? 'Possible ' : ''}Circular Dependency Detected${n > 1 ? ` (${n})` : ''}`);
    a.title = 'Show the circular call chain(s) this method belongs to';
    a.onclick = () => { const m = methodById.get(methodId); navigate({ view: 'cycles', type: m ? m.parentClass : state.type, method: methodId, cycleIdx: 0 }); };
    return a;
}

// The selection stays visible in every view and each part is a link: the class opens Inheritance, the method opens Method Calls,
// the warning opens the circular chain the method belongs to.
function renderContextBar() {
    const bar = byId('contextBar');
    bar.innerHTML = '';
    if (!hasAssembly) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';

    const method = state.method ? methodById.get(state.method) : null;
    const typeId = state.type || (method ? method.parentClass : null);
    bar.appendChild(el('span', 'cb-label', 'Selected'));
    if (!typeId && !method) {
        bar.appendChild(el('span', 'cb-hint', 'nothing yet - pick a class in the explorer to see its inheritance, or a method to see its calls'));
        return;
    }

    const t = typeNodes.get(typeId);
    const typeLink = el('a', 'cb-link', t ? t.name : shortName(typeId));
    typeLink.title = typeId + ' - show its inheritance and code';
    typeLink.onclick = () => { if (t) navigate({ view: 'navigator', type: typeId, method: null }); };
    bar.appendChild(typeLink);
    const ns = nsOf.get(typeId);
    if (ns) bar.appendChild(el('span', 'cb-hint', 'in ' + ns));

    if (method) {
        bar.appendChild(el('span', 'cb-sep', '›'));
        const mLink = el('a', 'cb-link', method.name);
        mLink.title = method.id + ' - show its callers and callees';
        mLink.onclick = () => navigate({ view: 'navigator', type: method.parentClass, method: method.id });
        bar.appendChild(mLink);
        const info = AnalysisModel.cycleInfo({ cyclesOfMethod, cycles }, method.id);
        if (info) {
            const warn = el('span', 'cb-cycle', (info.possibleOnly ? '⚠ possible circular dependency' : '⚠ circular dependency') + (info.count > 1 ? ' (' + info.count + ')' : ''));
            warn.title = 'This method is part of a circular call chain - click to see it';
            warn.onclick = () => navigate({ view: 'cycles', cycleIdx: 0 });
            bar.appendChild(warn);
        }
    }
    else {
        const chains = AnalysisModel.cycleChains({ type: typeId, method: null, cycleAll: false }, { cycles, methodsByClass }).chains;
        const n = chains.length;
        if (n) {
            const possible = chains.every(c => cycles[c.index].possible) ? 'possible ' : '';
            const warn = el('span', 'cb-cycle', '⚠ in ' + n + ' ' + possible + 'circular chain' + (n === 1 ? '' : 's'));
            warn.title = 'Some methods of this class are part of a circular call chain - click to see the chains through this class';
            warn.onclick = () => navigate({ view: 'cycles', cycleIdx: 0 });
            bar.appendChild(warn);
        }
    }

    // the same selection in the other views: one click, nothing else changes
    const hasType = !!typeNodes.get(typeId);
    const targets = [['navigator', 'Code Navigator', hasType || !!method], ['cycles', 'Cycles', true]];
    const open = el('span', 'cb-open');
    open.appendChild(el('span', 'cb-label', 'Open in'));
    targets.forEach(([view, label, enabled]) => {
        const b = el('a', 'cb-view' + (state.view === view ? ' current' : '') + (enabled ? '' : ' disabled'), label);
        b.id = 'cbOpen' + view.charAt(0).toUpperCase() + view.slice(1);
        b.title = enabled ? 'Show the selected ' + (method ? 'method' : 'class') + ' in ' + label : 'Not available for this selection';
        if (enabled && state.view !== view) b.onclick = () => navigate({ view, ...(view === 'cycles' ? { cycleAll: false, cycleIdx: 0 } : {}) });
        open.appendChild(b);
    });
    bar.appendChild(open);
    const clear = el('span', 'cb-clear', 'clear selection');
    clear.onclick = () => navigate({ type: null, method: null });
    bar.appendChild(clear);
}

function renderTitle() {
    const t = byId('viewTitle');
    t.innerHTML = '';
    if (state.view === 'overview' && state.ovTab === 'summary') {
        const v = ViewRegistry.get('overview');
        t.appendChild(el('span', 'vt-name', v.title));
        t.appendChild(el('span', 'vt-sub', v.subtitle));
        return;
    }
    if (state.view === 'compare') {
        t.appendChild(el('span', 'vt-name', 'Compare Versions'));
        t.appendChild(el('span', 'vt-sub', 'Compare two versions of an assembly: what changed in the public API and what can break callers'));
        return;
    }
    if (state.view === 'overview' && state.ovTab === 'architecture') {
        t.appendChild(el('span', 'vt-name', 'Architecture'));
        t.appendChild(el('span', 'vt-sub', 'How the namespaces of the loaded assembly depend on each other, and where they depend on each other in a circle'));
        return;
    }
    if (state.view === 'overview' && state.ovTab === 'metrics') {
        t.appendChild(el('span', 'vt-name', 'Code Metrics'));
        t.appendChild(el('span', 'vt-sub', 'Complexity, size, callers and unreferenced methods of the loaded assembly'));
        return;
    }
    if (state.view === 'risky') {
        t.appendChild(el('span', 'vt-name', 'Risky APIs'));
        t.appendChild(el('span', 'vt-sub', 'Calls to APIs that deserve a security review (deserialization, processes, code loading, weak crypto, native code, TLS checks)'));
        return;
    }
    if (state.view === 'vulns') {
        t.appendChild(el('span', 'vt-name', 'Vulnerabilities'));
        t.appendChild(el('span', 'vt-sub', 'Known vulnerabilities (CVE) in the dependencies of the loaded assembly - Critical and High first'));
        return;
    }
    if (!hasAssembly) { t.appendChild(el('span', 'vt-sub', 'No assembly loaded')); return; }

    if (state.view === 'cycles') {
        t.appendChild(el('span', 'vt-name', 'Circular Dependencies'));
        t.appendChild(el('span', 'vt-sub', `${chainCountText('distinct circular call chain')} in ${currentAssemblyName}`));
        return;
    }
    if (inMode('calls')) {
        const info = methodInfo(state.method);
        const toInheritance = () => { if (typeNodes.has(info.className)) navigate({ view: 'navigator', type: info.className, method: null }); };
        const back = el('span', 'crumb', '◀ Inheritance');
        back.title = 'Back to the inheritance view of ' + info.className;
        back.onclick = toInheritance;
        t.appendChild(back);
        t.appendChild(el('span', 'ico ico-method'));
        const name = el('span', 'vt-name', truncate(info.name, 90));
        name.title = info.className + '.' + info.name;
        t.appendChild(name);
        const decl = el('span', 'vt-sub crumb', 'declared in ' + info.className);
        decl.title = 'Open this type in the inheritance view';
        decl.onclick = toInheritance;
        t.appendChild(decl);
        return;
    }
    if (state.type) {
        const tn = typeNodes.get(state.type);
        t.appendChild(el('span', 'ico ' + typeIcon(state.type)));
        t.appendChild(el('span', 'vt-name', tn ? tn.name : shortName(state.type)));
        t.appendChild(el('span', 'vt-sub', `${tn && tn.type === 'Interface' ? 'interface' : 'class'} · ${nsOf.get(state.type) || '(Global Namespace)'}`));
        return;
    }
    t.appendChild(el('span', 'vt-sub', 'Select a type or method in the explorer.'));
}

// ============================================================================
//  Inheritance view
// ============================================================================

function methodLeafOpt(m) {
    const o = methodOpt(m);
    delete o.key;                       // the explorer owns the registered keys
    return o;
}

function methodsOf(typeId) {
    return methodsByClass.get(typeId) || [];
}

function methodsFolderOpt(typeId) {
    const methods = methodsOf(typeId);
    if (!methods.length) return null;
    return { icon: 'ico-folder', label: 'Methods', sub: String(methods.length), children: () => methods.map(methodLeafOpt) };
}

// ---------- depth model (shared with the Method View through graph-utils.js) ----------

const DEPTH_OPTION_CAP = 15;        // most numbered depth choices a dropdown offers (an "All" choice covers the rest)
let inhDepthPref = 3;               // what the user picked; kept while it stays available
let callDepthPref = 2;

const baseIds = (id) => (basesOf.get(id) || []).map(r => r.id);
const derivedIds = (id) => (derivedOf.get(id) || []).map(r => r.id);

// Types that start the "whole assembly" hierarchy: derive-from nothing in this assembly, but have subtypes here.
function inheritanceRoots() {
    const roots = [];
    typeNodes.forEach((t, id) => {
        if (!nsOf.has(id)) return;
        const hasBase = (basesOf.get(id) || []).some(b => typeNodes.has(b.id));
        if (!hasBase && (derivedOf.get(id) || []).length) roots.push(id);
    });
    roots.sort((a, b) => typeNodes.get(a).name.localeCompare(typeNodes.get(b).name));
    return roots;
}

// Real number of levels available for what is currently shown (from the actual graph, not a fixed list).
function inheritanceReach() {
    if (!hasAssembly) return 1;
    if (state.inhMode === 'all') return GraphUtils.reachableDepth(inheritanceRoots(), (id) => derivedIds(id).filter(c => typeNodes.has(c)), 1000);
    if (!state.type) return 1;
    return Math.max(GraphUtils.reachableDepth([state.type], baseIds, 1000), GraphUtils.reachableDepth([state.type], derivedIds, 1000));
}

function fillDepthSelect(select, reach, pref) {
    const shown = Math.min(Math.max(1, reach), DEPTH_OPTION_CAP);
    select.innerHTML = '';
    GraphUtils.depthChoices(shown).forEach(d => select.appendChild(new Option(String(d), String(d))));
    if (reach > shown) select.appendChild(new Option('all', 'all'));
    const want = pref === 'all' ? (reach > shown ? 'all' : String(shown)) : String(Math.min(pref, shown));
    select.value = want;
}

function refreshInhDepthOptions() {
    fillDepthSelect(byId('inhDepth'), inheritanceReach(), inhDepthPref);
}

function inhDepthValue() {
    const v = byId('inhDepth').value;
    return v === 'all' ? 1000 : (parseInt(v, 10) || 1);
}

function callReach() {
    if (!hasAssembly || !state.method) return 1;
    const down = byId('optCallees').checked ? GraphUtils.reachableDepth([state.method], (id) => calleesOf.get(id), 1000) : 0;
    const up = byId('optCallers').checked ? GraphUtils.reachableDepth([state.method], (id) => callersOf.get(id), 1000) : 0;
    return Math.max(down, up, 1);
}

function refreshCallDepthOptions() {
    fillDepthSelect(byId('callDepth'), callReach(), callDepthPref);
}

function callDepthValue() {
    const v = byId('callDepth').value;
    return v === 'all' ? 1000 : (parseInt(v, 10) || 1);
}

function inheritanceOpt(ref, direction, ancestors, level = 1) {
    const t = typeNodes.get(ref.id);
    const loop = ancestors.has(ref.id);
    const nextAnc = new Set(ancestors); nextAnc.add(ref.id);
    const list = direction === 'up' ? (basesOf.get(ref.id) || []) : (derivedOf.get(ref.id) || []);
    return typeLinkOpt(ref, {
        sub: t ? (nsOf.get(ref.id) || '') : ref.id,
        children: (methodsOf(ref.id).length || (!loop && list.length)) ? () => {
            const kids = [];
            const folder = methodsFolderOpt(ref.id);
            if (folder) kids.push(folder);
            if (!loop) list.forEach(r => kids.push(inheritanceOpt(r, direction, nextAnc, level + 1)));
            return kids;
        } : undefined,
        // Depth = how many levels of the hierarchy are opened automatically (you can still expand further by hand).
        expanded: !loop && list.length > 0 && level < inhDepthValue(),
        onSelect: t ? () => selectClass(ref.id) : undefined
    });
}

// ---------- inheritance: graph ----------

function inhNodeStyle(id, selected) {
    const t = typeNodes.get(id);
    const iface = !!t && t.type === 'Interface';
    const external = !t;
    const C = Theme.colors();                          // graph colours come from the active theme (css/theme.css)
    const kind = iface ? C.iface : C.cls;
    let color = external ? C.ext : kind;
    if (selected) color = { background: kind.background, border: C.selBd, highlight: { background: kind.highlight.background, border: C.selHbd } };
    return {
        id, label: t ? t.name : shortName(id), shape: iface ? 'ellipse' : 'box', margin: 12,
        borderWidth: selected ? 3 : 1.5, color,
        font: { face: 'Segoe UI, sans-serif', size: 15, color: external ? C.fontExt : C.font },
        title: `${id}${external ? '\n(not in this assembly)' : ''}`
    };
}

function renderInheritanceGraph() {
    const canvas = byId('inhCanvas');
    canvas.innerHTML = '';
    byId('inhHint').textContent = '';

    if (!hasAssembly) { canvasMessage(canvas, 'Upload a .NET assembly to begin: click "Open" or drop a .dll file anywhere on this page.'); return; }

    const depth = inhDepthValue();
    // typeId -> depth (negative = base types above, positive = derived types below). Depth 0 is the start of the traversal.
    let levels = new Map();
    let truncated = false;

    if (state.inhMode === 'all') {
        const r = GraphUtils.bfsLevels(inheritanceRoots(), (id) => derivedIds(id).filter(c => typeNodes.has(c)), depth, { maxNodes: INH_MAX_NODES });
        levels = r.levels; truncated = r.truncated;
        if (levels.size === 0) { canvasMessage(canvas, 'No type in this assembly derives from or implements another type of the same assembly.'); return; }
    } else {
        if (!state.type) { canvasMessage(canvas, 'Select a type in the explorer to draw its inheritance graph.'); return; }
        levels.set(state.type, 0);
        const down = GraphUtils.bfsLevels([state.type], derivedIds, depth, { levels, sign: 1, maxNodes: INH_MAX_NODES });
        const up = GraphUtils.bfsLevels([state.type], baseIds, depth, { levels, sign: -1, maxNodes: INH_MAX_NODES });
        truncated = down.truncated || up.truncated;
    }

    const nodes = [], edges = [];
    levels.forEach((lvl, id) => {
        const n = inhNodeStyle(id, state.inhMode !== 'all' && id === state.type);
        n.level = lvl;
        nodes.push(n);
    });
    levels.forEach((_, id) => (basesOf.get(id) || []).forEach(b => {
        if (!levels.has(b.id)) return;
        const implementsRel = !!b.relation && b.relation.toLowerCase() === 'implements';
        edges.push({
            from: id, to: b.id, arrows: 'to',
            label: b.relation ? b.relation.toLowerCase() : undefined,
            dashes: implementsRel ? [6, 4] : false,
            color: { color: Theme.colors().edge, highlight: Theme.colors().edgeH },
            font: { size: 12, color: Theme.colors().label, strokeWidth: 3, strokeColor: Theme.colors().labelStroke, align: 'middle' },
            smooth: { enabled: true, type: 'cubicBezier', forceDirection: 'vertical', roundness: 0.5 }
        });
    }));

    let reached = 0;
    levels.forEach(l => { reached = Math.max(reached, Math.abs(l)); });
    byId('inhHint').textContent = `${nodes.length} types · ${edges.length} relations · depth ${depth >= 1000 ? "all" : depth}` +
        (truncated ? ` · limited to ${INH_MAX_NODES} types - use "Selected type" for the full picture`
            : (reached < depth ? ` · nothing deeper than ${reached} level${reached === 1 ? '' : 's'}` : ' · double-click a type to centre on it'));

    const options = {
        layout: { hierarchical: { enabled: true, direction: 'UD', sortMethod: 'directed', levelSeparation: 110, nodeSpacing: 240, treeSpacing: 240, blockShifting: true, edgeMinimization: true, parentCentralization: true } },
        physics: false,
        interaction: { hover: true, tooltipDelay: 200 },
        edges: { selectionWidth: 2 }
    };
    inhNetwork = new vis.Network(canvas, { nodes, edges }, options);
    inhNetwork.once('afterDrawing', () => inhNetwork && inhNetwork.fit({ animation: false, maxZoomLevel: 1.2 }));
    inhNetwork.on('click', (p) => { if (p.nodes.length) setStatus(p.nodes[0]); });
    inhNetwork.on('doubleClick', (p) => {
        if (!p.nodes.length) return;
        const id = p.nodes[0];
        if (!typeNodes.has(id)) { showMessage('That type is outside the analysed assembly.', 'info'); return; }
        navigate({ view: 'navigator', inhMode: 'selected', type: id, method: null });
    });
}

function renderMembersPanel() {
    const panel = byId('inhMembers');
    const show = state.inhFormat !== 'tree' && state.inhMode !== 'all' && !!state.type && hasAssembly;
    panel.style.display = show ? 'flex' : 'none';
    if (!show) return;
    const methods = methodsOf(state.type);
    byId('inhMembersTitle').textContent = 'Methods (' + methods.length + ') - click to open';
    const list = byId('inhMembersList');
    list.innerHTML = '';
    if (!methods.length) { list.appendChild(el('div', 'empty-note', 'This type has no executable methods.')); return; }
    methods.forEach(m => list.appendChild(makeTreeNode(methodLeafOpt(m)).el));
}

function renderInheritance() {
    refreshInhDepthOptions();
    if (inhNetwork) { inhNetwork.destroy(); inhNetwork = null; }
    const graph = state.inhFormat !== 'tree';
    byId('inhGraphRow').style.display = graph ? 'flex' : 'none';
    byId('inheritanceBody').style.display = graph ? 'none' : 'block';
    byId('inhLegend').style.display = graph ? 'flex' : 'none';
    byId('btnFitInh').style.display = graph ? 'inline-block' : 'none';
    byId('btnExportInh').style.display = graph ? 'inline-block' : 'none';
    byId('inhDepthLabel').style.display = 'flex';
    if (graph) { byId('inhHint').textContent = ''; renderInheritanceGraph(); }
    else { byId('inhHint').textContent = 'Click a type to navigate to it · ▸ expands'; renderInheritanceTree(); }
    renderMembersPanel();
    renderInheritanceCode();
}

// The C# code of the selected class sits under the graph (or the tree), so structure and code are read together.
let inhCodeOn = true;
try { inhCodeOn = localStorage.getItem('av.inhCode') !== '0'; } catch { /* storage unavailable: keep it on */ }
function renderInheritanceCode() {
    byId('btnInhCode').classList.toggle('active', inhCodeOn);
    byId('inhCode').style.display = inhCodeOn ? 'flex' : 'none';
    if (inhCodeOn) renderSource(byId('inhCodeScroll'), 'type');
}

// Method Calls: the graph of the selected method with its C# code below (the class code while only a class is selected).
function renderCallsCode() {
    byId('btnCallCode').classList.toggle('active', inhCodeOn);
    byId('callCode').style.display = inhCodeOn ? 'flex' : 'none';
    if (inhCodeOn) renderSource(byId('callCodeScroll'), state.method ? 'method' : 'type');
}

// One switch for both views: the code panel is on or off everywhere.
function toggleCodePanel() {
    inhCodeOn = !inhCodeOn;
    try { localStorage.setItem('av.inhCode', inhCodeOn ? '1' : '0'); } catch { /* not remembered */ }
    applyState();
}
byId('btnInhCode').onclick = toggleCodePanel;
byId('btnCallCode').onclick = toggleCodePanel;

function renderInheritanceTree() {
    const body = byId('inheritanceBody');
    body.innerHTML = '';
    if (!hasAssembly) { body.appendChild(el('div', 'empty-note', 'Upload a .NET assembly to begin: click "Open" or drop a .dll file anywhere on this page.')); return; }

    if (state.inhMode === 'all') {
        const roots = [];
        typeNodes.forEach((t, id) => {
            if (!nsOf.has(id)) return;
            const bases = (basesOf.get(id) || []).filter(b => typeNodes.has(b.id));
            if (bases.length === 0) roots.push(id);
        });
        roots.sort((a, b) => typeNodes.get(a).name.localeCompare(typeNodes.get(b).name));
        const withKids = roots.filter(id => (derivedOf.get(id) || []).length);
        const section = el('div', 'inh-section');
        section.appendChild(el('div', 'inh-head', `Type hierarchies (${withKids.length} root types with subtypes; ${roots.length - withKids.length} standalone types hidden)`));
        const anc = new Set();
        const wrapper = makeTreeNode({
            icon: 'ico-asm', label: currentAssemblyName, expanded: true,
            children: () => withKids.map(id => inheritanceOpt({ id }, 'down', anc))
        });
        section.appendChild(wrapper.el);
        body.appendChild(section);
        return;
    }

    if (!state.type) { body.appendChild(el('div', 'empty-note', 'Select a type in the explorer to see its base types and derived types.')); return; }

    const self = el('div', 'inh-section inh-self');
    {
        const count = methodsOf(state.type).length;
        const label = (nsOf.get(state.type) || '') + (count ? ' · ' + count + ' method' + (count === 1 ? '' : 's') : '');
        self.appendChild(makeTreeNode(typeLinkOpt({ id: state.type }, {
            sub: label, onSelect: undefined, tag: undefined,
            children: count ? () => methodsOf(state.type).map(methodLeafOpt) : undefined
        })).el);
    }
    body.appendChild(self);

    const anc = new Set([state.type]);
    const bases = basesOf.get(state.type) || [];
    const derived = derivedOf.get(state.type) || [];

    const sBase = el('div', 'inh-section');
    sBase.appendChild(el('div', 'inh-head', `Base Types (${bases.length})`));
    if (bases.length === 0) sBase.appendChild(el('div', 'empty-note', 'No base types or interfaces in this assembly (derives from System.Object).'));
    bases.forEach(b => sBase.appendChild(makeTreeNode({ ...inheritanceOpt(b, 'up', anc) }).el));
    body.appendChild(sBase);

    const sDer = el('div', 'inh-section');
    sDer.appendChild(el('div', 'inh-head', `Derived Types (${derived.length})`));
    if (derived.length === 0) sDer.appendChild(el('div', 'empty-note', 'No types in this assembly derive from or implement this type.'));
    derived.forEach(b => sDer.appendChild(makeTreeNode({ ...inheritanceOpt(b, 'down', anc) }).el));
    body.appendChild(sDer);
}

// ============================================================================
//  Method calls view
// ============================================================================

function destroyCallNetwork() {
    if (callNetwork) { callNetwork.destroy(); callNetwork = null; }
    chips = [];
    byId('chipLayer').innerHTML = '';
}

function nodeStyle(id, selected) {
    const info = methodInfo(id);
    const cyclic = cyclesOfMethod.has(id);
    const label = `${cyclic ? '⚠ ' : ''}${shortName(info.className)}\n➔ ${truncate(info.name, 40)}`;
    const C = Theme.colors();
    let color = C.ok;
    if (info.external) color = C.ext;
    if (cyclic) color = C.bad;
    if (selected) color = { background: color.background, border: C.selBd, highlight: { background: cyclic ? C.bad.highlight.background : C.ok.highlight.background, border: C.selHbd } };
    return {
        id, label, shape: 'box', margin: 10,
        borderWidth: selected ? 3 : 1.5,
        color, font: { face: 'Segoe UI, sans-serif', size: 14, multi: false, color: cyclic ? C.fontBad : C.font },
        title: `${info.className}.${info.name}${cyclic ? `\n⚠ part of a ${isPossibleOnly(id) ? 'possible ' : ''}circular call chain` : ''}${info.external ? '\n(external / not in this assembly)' : ''}`
    };
}

function buildCallGraph(center, depth, wantCallers, wantCallees) {
    // Same traversal as the Inheritance view: depth 0 = the selected method, a method appears once at its shortest distance.
    const { levels, truncated } = GraphUtils.callLevels(center, { calleesOf, callersOf, isMay: (from, to) => mayEdges.has(from + SEP + to) },
        { depth, callees: wantCallees, callers: wantCallers, maxNodes: MAX_CALL_NODES });

    const nodes = [], edges = [];
    levels.forEach((lvl, id) => {
        const n = nodeStyle(id, id === center);
        n.level = lvl;
        nodes.push(n);
    });
    levels.forEach((_, id) => {
        for (const c of (calleesOf.get(id) || [])) {
            if (!levels.has(c)) continue;
            const key = id + SEP + c;
            const count = edgeCounts.get(key) || 1;
            const cyc = cyclicEdges.has(key);
            const may = mayEdges.has(key);
            edges.push({
                from: id, to: c, arrows: 'to',
                label: may ? 'may call' : count > 1 ? `×${count}` : undefined,
                color: cyc ? { color: Theme.colors().edgeBad, highlight: Theme.colors().edgeBadH } : { color: Theme.colors().edgeM, highlight: Theme.colors().edgeMH },
                dashes: may ? [2, 4] : cyc ? [7, 4] : false,     // dotted: only the run time knows whether this call happens
                width: cyc ? 2 : 1,
                font: { size: 10, color: Theme.colors().label, strokeWidth: 3, strokeColor: Theme.colors().labelStroke },
                smooth: (levels.get(id) >= levels.get(c))
                    ? { enabled: true, type: 'curvedCW', roundness: 0.45 }          // back-edges (recursion / cycles) arc over the forward flow
                    : { enabled: true, type: 'cubicBezier', forceDirection: 'horizontal', roundness: 0.5 }
            });
        }
    });
    let reached = 0;
    levels.forEach(l => { reached = Math.max(reached, Math.abs(l)); });
    return { nodes, edges, truncated, reached };
}

// Shown only when the dependency analysis found this method in a circular call chain.
function renderMethodNote() {
    const note = byId('methodNote');
    note.innerHTML = '';
    const n = inMode('calls') ? (cyclesOfMethod.get(state.method) || []).length : 0;
    if (!n) { note.style.display = 'none'; return; }
    note.appendChild(document.createTextNode(isPossibleOnly(state.method)
        ? 'This method has a possible circular dependency, through a call on an interface or abstract method. Click '
        : 'This method may have a circular dependency. Click '));
    const link = el('a', 'mn-link', 'Circular Dependency View');
    link.href = '#';
    link.title = 'Show the ' + n + ' circular call chain' + (n === 1 ? '' : 's') + ' through this method';
    link.onclick = (e) => { e.preventDefault(); navigate({ view: 'cycles', cycleIdx: 0 }); };
    note.appendChild(link);
    note.appendChild(document.createTextNode(' to investigate.'));
    note.style.display = 'block';
}

function renderCalls() {
    renderCallsGraph();
    renderCallsCode();
}

function renderCallsGraph() {
    destroyCallNetwork();
    hideLoader();
    renderMethodNote();
    const canvas = byId('callCanvas');
    canvas.innerHTML = '';
    byId('callStats').textContent = '';

    if (!hasAssembly) { canvasMessage(canvas, 'Upload a .NET assembly to begin.'); return; }

    if (!state.method) {
        if (!state.type) { canvasMessage(canvas, 'Select a method in the explorer (expand a type) to see its callers and callees.'); return; }
        // method picker for the selected type
        const methods = methodsByClass.get(state.type) || [];
        canvas.innerHTML = '';
        const box = el('div', 'scroll-body');
        box.style.position = 'absolute'; box.style.inset = '0';
        if (!methods.length) box.appendChild(el('div', 'empty-note', 'This type has no executable methods.'));
        else {
            box.appendChild(el('div', 'inh-head', `Methods of ${typeNodes.get(state.type).name} (${methods.length}) - pick one:`));
            methods.forEach(m => box.appendChild(makeTreeNode((() => { const o = methodOpt(m); delete o.key; return o; })()).el));
        }
        canvas.appendChild(box);
        return;
    }

    refreshCallDepthOptions();
    const depth = callDepthValue();
    const g = buildCallGraph(state.method, depth, byId('optCallers').checked, byId('optCallees').checked);
    // "direct" counts are the certain calls; may calls are counted separately
    const callees = (calleesOf.get(state.method) || []).filter(c => !mayEdges.has(state.method + SEP + c)).length;
    const callers = (callersOf.get(state.method) || []).filter(c => !mayEdges.has(c + SEP + state.method)).length;
    const may = g.edges.filter(e => mayEdges.has(e.from + SEP + e.to)).length;
    byId('callStats').textContent = `${g.nodes.length} methods · ${g.edges.length - may} calls${may ? ` · ${may} may call` : ''} · ${callers} direct caller${callers === 1 ? '' : 's'}, ${callees} direct callee${callees === 1 ? '' : 's'}` + ` · depth ${depth >= 1000 ? "all" : depth}` +
        (g.truncated ? ` · limited to ${MAX_CALL_NODES} nodes - lower the depth`
            : (g.reached < depth ? ` · nothing deeper than ${g.reached} level${g.reached === 1 ? '' : 's'}` : ''));

    // Positions come from the shared layered layout: spacing follows node sizes, nodes per level and edges between
    // levels (see graph-utils.js), instead of one fixed gap that over-spreads small graphs and crowds large ones.
    g.nodes.forEach(n => { n.widthConstraint = { maximum: 300 }; });
    const laid = GraphUtils.layoutLayered(g.nodes, g.edges, { direction: 'LR', charWidth: 7.2, maxNodeWidth: 320, lineHeight: 18, nodePadding: 10 });
    g.nodes.forEach(n => { const p = laid.positions.get(n.id); n.x = p.x; n.y = p.y; });
    const options = {
        layout: { hierarchical: { enabled: false } },
        physics: false,
        interaction: { hover: true, tooltipDelay: 200, navigationButtons: false },
        edges: { selectionWidth: 2 }
    };
    canvas.innerHTML = '';
    if (g.nodes.length > 1) showLoader(`Laying out ${g.nodes.length} methods…`);
    setTimeout(() => {
        if (!inMode('calls')) { hideLoader(); return; }
        callNetwork = new vis.Network(canvas, { nodes: g.nodes, edges: g.edges }, options);
        callNetwork.once('afterDrawing', () => { hideLoader(); callNetwork && callNetwork.fit({ animation: false, maxZoomLevel: 1.2 }); });
        layoutTimeout = setTimeout(hideLoader, 8000);

        // Circular Dependency chips (HTML overlay positioned above cyclic nodes)
        const layer = byId('chipLayer');
        layer.innerHTML = '';
        chips = [];
        g.nodes.filter(n => cyclesOfMethod.has(n.id)).slice(0, MAX_CHIPS).forEach(n => {
            const isMain = n.id === state.method;
            const possible = isPossibleOnly(n.id);
            const chip = el('div', 'cyc-chip' + (isMain ? ' main' : ''), isMain
                ? (possible ? '⚠ Possible Circular Dependency' : '⚠ Circular Dependency Detected')
                : (possible ? '⚠ Possible circular' : '⚠ Circular'));
            chip.title = 'Click to view the circular call chain(s) through this method';
            chip.onclick = () => { const m = methodById.get(n.id); navigate({ view: 'cycles', type: m ? m.parentClass : state.type, method: n.id, cycleIdx: 0 }); };
            layer.appendChild(chip);
            chips.push({ id: n.id, el: chip });
        });
        const updateChips = () => {
            if (!callNetwork) return;
            chips.forEach(c => {
                try {
                    const bb = callNetwork.getBoundingBox(c.id);
                    const p = callNetwork.canvasToDOM({ x: (bb.left + bb.right) / 2, y: bb.top });
                    c.el.style.left = p.x + 'px';
                    c.el.style.top = (p.y - 3) + 'px';
                    c.el.style.display = 'block';
                } catch { c.el.style.display = 'none'; }
            });
        };
        callNetwork.on('afterDrawing', updateChips);

        callNetwork.on('click', (p) => {
            if (p.nodes.length) setStatus(p.nodes[0]);
        });
        callNetwork.on('doubleClick', (p) => {
            if (p.nodes.length && p.nodes[0] !== state.method) {
                const id = p.nodes[0];
                const info = methodInfo(id);
                if (info.external) { showMessage('That method is outside the analysed assembly.', 'info'); return; }
                navigate({ view: 'navigator', type: info.className, method: id });
            }
        });
    }, 30);
}

function fitCallGraph() {
    const net = state.view === 'cycles' ? cycleNetwork : (inMode('inheritance') ? inhNetwork : callNetwork);
    if (net) net.fit({ animation: { duration: 300 }, maxZoomLevel: 1.2 });
}

function exportGraphPng() {
    const canvas = document.querySelector(state.view === 'cycles' ? '#cycleCanvas canvas' : (inMode('inheritance') ? '#inhCanvas canvas' : '#callCanvas canvas'));
    if (!canvas) { showMessage('Nothing to export yet - draw a graph first.', 'info'); return; }
    const out = document.createElement('canvas');
    out.width = canvas.width; out.height = canvas.height;
    const ctx = out.getContext('2d');
    ctx.fillStyle = Theme.colors().canvas;          // the image gets the background of the theme it was drawn in
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0);
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = `${state.view}-graph.png`;
    a.click();
}

// ============================================================================
//  Circular dependency view
// ============================================================================

// The chains of the selected method, of the selected class (through any of its methods), or all of them.
function cycleScope() {
    return AnalysisModel.cycleChains({ type: state.type, method: state.method, cycleAll: state.cycleAll }, { cycles, methodsByClass });
}
function filteredCycleList() { return cycleScope().chains; }

function selectionLabel() {
    const m = state.method ? methodInfo(state.method) : null;
    if (m) return truncate(m.name.replace(/\(.*$/, '') + '()', 36);
    const t = state.type ? typeNodes.get(state.type) : null;
    return t ? truncate(t.name, 36) : '';
}

function methodToken(id, cls) {
    const info = methodInfo(id);
    const span = el('span', 'chain-method' + (cls ? ' ' + cls : ''), truncate(info.name.replace(/\(.*$/, '') + '()', 40));
    span.title = `${info.className}.${info.name}\nClick to open in Method Calls`;
    span.onclick = () => {
        if (info.external) { showMessage('That method is outside the analysed assembly.', 'info'); return; }
        navigate({ view: 'navigator', type: info.className, method: id });
    };
    return span;
}

function renderCycles() {
    if (cycleNetwork) { cycleNetwork.destroy(); cycleNetwork = null; }
    const list = byId('cycleList'), chain = byId('cycleChain'), canvas = byId('cycleCanvas');
    list.innerHTML = ''; chain.innerHTML = ''; canvas.innerHTML = '';
    const filter = byId('cycleFilter');

    if (!hasAssembly) { list.appendChild(el('div', 'empty-note', 'Upload a .NET assembly to begin.')); filter.style.display = 'none'; return; }

    const scope = cycleScope();
    const items = scope.chains;
    if (scope.kind !== 'all') {
        filter.style.display = 'inline-block';
        filter.innerHTML = '';
        filter.appendChild(document.createTextNode((scope.kind === 'method' ? 'Through method: ' : 'Through class: ') + selectionLabel() + ' '));
        const x = el('button', null, '×'); x.title = 'Show all circular chains';
        x.onclick = () => navigate({ cycleAll: true, cycleIdx: 0 });
        filter.appendChild(x);
    } else if (state.type || state.method) {
        filter.style.display = 'inline-block';
        filter.innerHTML = '';
        filter.appendChild(document.createTextNode('All chains '));
        const only = el('button', 'filter-only', 'only ' + selectionLabel());
        only.title = 'Show only the chains through the selected ' + (state.method ? 'method' : 'class');
        only.onclick = () => navigate({ cycleAll: false, cycleIdx: 0 });
        filter.appendChild(only);
    } else filter.style.display = 'none';

    byId('cycleStats').textContent = `${items.length} of ${cycles.length} chain${cycles.length === 1 ? '' : 's'} shown`;

    if (!items.length) {
        list.appendChild(el('div', 'empty-note', cycles.length ? (scope.kind === 'class' ? 'No circular chains go through the methods of this class.' : 'No circular chains for this method.') : '✓ No circular call chains were detected in this assembly.'));
        return;
    }
    if (state.cycleIdx >= items.length) state.cycleIdx = 0;

    // group by the class of the chain's first method (or one group when filtered to a method)
    let lastGroup = null;
    const ordered = scope.kind !== 'all' ? items : items.slice().sort((a, b) => methodInfo(a.body[0]).className.localeCompare(methodInfo(b.body[0]).className));
    const positionOf = new Map(items.map((it, i) => [it, i]));
    ordered.forEach((it, n) => {
        const group = scope.kind !== 'all' ? `Chains through ${selectionLabel()}` : methodInfo(it.body[0]).className;
        if (group !== lastGroup) { list.appendChild(el('div', 'cyc-group-head', group)); lastGroup = group; }
        const pos = positionOf.get(it);
        const row = el('div', 'cyc-item' + (pos === state.cycleIdx ? ' selected' : ''));
        const top = el('div', 'ci-top');
        top.appendChild(el('span', null, `Chain #${it.index + 1}${cycles[it.index].possible ? ' · possible' : ''}`));
        top.appendChild(el('span', null, `${it.body.length} call${it.body.length === 1 ? '' : 's'}`));
        row.appendChild(top);
        row.appendChild(el('div', 'ci-path', it.body.concat([it.body[0]]).map(m => methodInfo(m).name.replace(/\(.*$/, '') + '()').join(' → ')));
        row.onclick = () => navigate({ cycleIdx: pos });
        list.appendChild(row);
    });

    const active = items[state.cycleIdx];
    renderCycleDetail(active.body, chain, canvas, cycles[active.index]);
}

function renderCycleDetail(body, chain, canvas, cycle) {
    // Text chain: A → B → C → A, with the start and the loop-back marked.
    body.forEach((id, i) => {
        const step = el('span', 'chain-step');
        step.appendChild(methodToken(id, i === 0 ? 'start' : ''));
        if (i === 0) step.appendChild(el('span', 'chain-note start', 'start'));
        const cls = el('span', 'chain-class', ` (${shortName(methodInfo(id).className)})`);
        step.appendChild(cls);
        step.appendChild(el('span', 'chain-arrow', '→'));
        chain.appendChild(step);
    });
    const back = el('span', 'chain-step');
    back.appendChild(methodToken(body[0], 'start'));
    back.appendChild(el('span', 'chain-note loop', '↺ loops back to start'));
    chain.appendChild(back);
    if (cycle.possible) {
        const more = cycle.tangled > body.length ? ` ${cycle.tangled} methods are tangled together this way; this is the shortest loop.` : '';
        chain.appendChild(el('div', 'chain-possible', 'Possible: this chain goes through a call on an interface or abstract method, so it only closes if that implementation is the one that runs.' + more));
    }

    // Graph: nodes on a circle, clockwise from the top; start node highlighted.
    const n = body.length;
    const radius = Math.max(110, n * 38);
    const nodes = body.map((id, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
        const st = nodeStyle(id, false);
        st.x = Math.cos(angle) * radius * 1.5; st.y = Math.sin(angle) * radius;
        st.fixed = true;
        st.color = i === 0 ? Theme.colors().good : Theme.colors().bad;
        st.borderWidth = i === 0 ? 3 : 2;
        st.label = (i === 0 ? '▶ start\n' : '') + `${shortName(methodInfo(id).className)}\n➔ ${truncate(methodInfo(id).name, 36)}`;
        return st;
    });
    const edges = body.map((id, i) => {
        const to = body[(i + 1) % n];
        const closing = i === n - 1;
        const may = mayEdges.has(id + SEP + to);
        return {
            from: id, to, arrows: 'to', width: 2.5,
            label: (closing ? `${i + 1} ↺` : String(i + 1)) + (may ? ' may call' : ''),
            color: { color: Theme.colors().edgeBad, highlight: Theme.colors().edgeBadH },
            dashes: may ? [2, 4] : closing ? [7, 4] : false,
            font: { size: 13, color: Theme.colors().fontBad, strokeWidth: 3, strokeColor: Theme.colors().labelStroke },
            smooth: n === 1 ? { type: 'curvedCW', roundness: 0.6 } : { type: 'curvedCW', roundness: 0.18 }
        };
    });
    canvas.innerHTML = '';
    const holder = el('div'); holder.style.position = 'absolute'; holder.style.inset = '0';
    canvas.appendChild(holder);
    cycleNetwork = new vis.Network(holder, { nodes, edges }, { physics: false, interaction: { hover: true, tooltipDelay: 200 } });
    cycleNetwork.once('afterDrawing', () => cycleNetwork && cycleNetwork.fit({ animation: false, maxZoomLevel: 1.2 }));
    cycleNetwork.on('doubleClick', (p) => {
        if (!p.nodes.length) return;
        const info = methodInfo(p.nodes[0]);
        if (!info.external) navigate({ view: 'navigator', type: info.className, method: p.nodes[0] });
    });
}

// ============================================================================
//  Loading an assembly
// ============================================================================

// ---------- assembly list: context menu, reload, remove ----------

function hideContextMenu() {
    const m = byId('ctxMenu');
    if (m) m.style.display = 'none';
}

function showAssemblyMenu(e, name) {
    const m = byId('ctxMenu');
    m.innerHTML = '';
    const add = (text, fn, danger) => {
        const item = el('div', 'ctx-item' + (danger ? ' danger' : ''), text);
        item.onclick = (ev) => { ev.stopPropagation(); hideContextMenu(); fn(); };
        m.appendChild(item);
    };
    m.appendChild(el('div', 'ctx-title', name));
    add('⟳  Reload', () => reloadAssembly(name));
    add('✕  Remove', () => removeAssembly(name), true);
    if (loadedAssemblies.size > 1) {
        m.appendChild(el('div', 'ctx-sep'));
        add('Remove all other assemblies', () => removeOtherAssemblies(name), true);
    }
    m.style.display = 'block';
    const x = Math.min(e.clientX, window.innerWidth - m.offsetWidth - 6);
    const y = Math.min(e.clientY, window.innerHeight - m.offsetHeight - 6);
    m.style.left = Math.max(4, x) + 'px';
    m.style.top = Math.max(4, y) + 'px';
}

function clearAssembly() {
    hasAssembly = false;
    currentAssemblyName = '';
    rawAssemblyData = { classes: [], inheritance: { nodes: [], edges: [] }, methodGraph: { nodes: [], edges: [] }, deadlocks: [] };
    buildIndexes();
    // a newly opened assembly starts at the overview; picking a class or method then opens Inheritance / Method Calls
    state = { view: 'overview', ovTab: 'summary', type: null, method: null, cycleAll: false, cycleIdx: 0, inhMode: state.inhMode, inhFormat: state.inhFormat };
    history = [{ ...state }];
    historyIdx = 0;
    byId('currentDllName').textContent = 'No assembly loaded';
    byId('currentDllName').title = '';
    byId('searchBox').value = '';
    byId('searchBox').disabled = true;
    const badge = byId('cycleCount');
    setTabBadge(badge, 0, 'No circular call chains');
    buildExplorer();
    vulnCall('vulnOnAssemblyChanged');
    vulnCall('riskyOnAssemblyChanged');
    applyState();
    setStatus('Ready');
}

function removeAssembly(name) {
    if (!loadedAssemblies.has(name)) return;
    const wasActive = hasAssembly && name === currentAssemblyName;
    loadedAssemblies.delete(name);
    loadedFiles.delete(name);
    vulnCall('vulnForgetAssembly', name);
    if (wasActive) {
        const remaining = Array.from(loadedAssemblies.keys());
        if (remaining.length) activateAssembly(remaining[remaining.length - 1]);
        else clearAssembly();
    } else {
        buildExplorer();
        revealInExplorer(state.method ? 'm:' + state.method : (state.type ? 't:' + state.type : null));
    }
    showMessage('Removed "' + name + '" from the list.', 'info');
}

function removeOtherAssemblies(keepName) {
    Array.from(loadedAssemblies.keys()).forEach(n => { if (n !== keepName) { loadedAssemblies.delete(n); loadedFiles.delete(n); vulnCall('vulnForgetAssembly', n); } });
    if (!(hasAssembly && currentAssemblyName === keepName)) activateAssembly(keepName);
    else { buildExplorer(); revealInExplorer(state.method ? 'm:' + state.method : (state.type ? 't:' + state.type : null)); }
    showMessage('Kept only "' + keepName + '".', 'info');
}

async function reloadAssembly(name) {
    const file = loadedFiles.get(name);
    if (!file) {
        showMessage('"' + name + '" can no longer be read from memory - choose the file again with Open.', 'error');
        return;
    }
    await loadFile(file, { reload: true });
}

function activateAssembly(name) {
    rawAssemblyData = loadedAssemblies.get(name);
    currentAssemblyName = name;
    hasAssembly = true;
    buildIndexes();

    byId('currentDllName').textContent = name;
    byId('currentDllName').title = name;
    byId('searchBox').disabled = false;
    byId('searchBox').value = '';
    const badge = byId('cycleCount');
    setTabBadge(badge, cycles.length, chainCountText('circular call chain'));

    // a newly opened assembly starts at the overview; picking a class or method then opens Inheritance / Method Calls
    state = { view: 'overview', ovTab: 'summary', type: null, method: null, cycleAll: false, cycleIdx: 0, inhMode: state.inhMode, inhFormat: state.inhFormat };
    history = [{ ...state }];
    historyIdx = 0;
    buildExplorer();
    vulnCall('vulnOnAssemblyChanged');
    vulnCall('riskyOnAssemblyChanged');
    applyState();
    setStatus(`${name}: ${rawAssemblyData.classes.length} types, ${rawAssemblyData.methodGraph.nodes.length} methods, ${chainCountText('circular chain')}`);
}

// ---------- global loading overlay (upload -> parse -> draw) ----------
// Progress is only shown as a percentage where it is real (bytes uploaded). Parsing happens on the server in one
// step with no progress signal, so that part is an indeterminate bar plus an elapsed-time counter.
const appLoader = (() => {
    let timer = null, startedAt = 0;
    const tick = () => { byId('appLoaderElapsed').textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)} s`; };
    return {
        show(title, stage) {
            startedAt = performance.now();
            byId('appLoaderTitle').textContent = title;
            this.stage(stage, null);
            byId('appLoader').hidden = false;
            tick();
            clearInterval(timer);
            timer = setInterval(tick, 100);
        },
        // fraction: 0..1 for real progress, null for indeterminate
        stage(text, fraction) {
            byId('appLoaderStage').textContent = text || '';
            const bar = byId('appLoaderBar');
            bar.classList.toggle('indeterminate', fraction == null);
            byId('appLoaderFill').style.width = fraction == null ? '' : `${Math.round(fraction * 100)}%`;
        },
        hide() {
            clearInterval(timer); timer = null;
            byId('appLoader').hidden = true;
        },
        get visible() { return !byId('appLoader').hidden; }
    };
})();

// Lets the browser paint between stages. rAF never fires in a background tab, so a timer backs it up (otherwise a load would stall until the tab is shown).
const nextFrame = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(() => setTimeout(go, 0)); setTimeout(go, 60); });

// POST with upload progress. Resolves to { ok, status, text }; rejects with a TypeError on a network failure.
function postFile(url, formData, onUploadProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        xhr.responseType = 'text';
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onUploadProgress(e.loaded / e.total); };
        xhr.upload.onload = () => onUploadProgress(1);
        xhr.onload = () => resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, text: xhr.responseText });
        xhr.onerror = () => reject(Object.assign(new Error('network error'), { network: true }));
        xhr.ontimeout = () => reject(Object.assign(new Error('timeout'), { network: true }));
        xhr.onabort = () => reject(Object.assign(new Error('aborted'), { network: true }));
        xhr.send(formData);
    });
}

function errorTextFromBody(status, text) {
    if (text) {
        try {
            const body = JSON.parse(text);
            if (body && body.errors) {
                const msgs = Object.values(body.errors).flat();
                if (msgs.length) return msgs.join(' ');
            }
            if (body && (body.detail || body.title)) return body.detail || body.title;
        } catch { /* plain text body */ }
        return text;
    }
    if (status === 413) return `File too large (limit ${maxUploadMb ?? '?'} MB).`;
    return `The server answered with status ${status}.`;
}


async function loadFile(file, opts = {}) {
    if (!file) return false;
    if (!/\.(dll|exe)$/i.test(file.name)) { showMessage(`"${file.name}" is not a .dll or .exe file.`, 'error'); return false; }
    if (maxUploadMb && file.size > maxUploadMb * 1024 * 1024) {
        showMessage(`"${file.name}" is ${(file.size / 1048576).toFixed(1)} MB; the upload limit is ${maxUploadMb} MB.`, 'error');
        return false;
    }

    setStatus(`Analysing ${file.name}…`);
    document.body.style.cursor = 'progress';
    appLoader.show(`Loading ${file.name}`, 'Uploading…');
    const formData = new FormData();
    formData.append('file', file);
    const perf = { file: file.name, sizeKB: Math.round(file.size / 1024) };
    const t0 = performance.now();

    try {
        await nextFrame();
        const res = await postFile('/api/analysis/analyze', formData, (f) => {
            if (f >= 1) { const s = UiLogic.loaderStage('parse'); appLoader.stage(s.text, s.fraction); }
            else { const s = UiLogic.loaderStage('upload', f); appLoader.stage(s.text, s.fraction); }
        });
        perf.uploadAndServerMs = performance.now() - t0;
        if (!res.ok) throw new Error(errorTextFromBody(res.status, res.text));

        appLoader.stage('Reading the result…', null);
        await nextFrame();
        let t = performance.now();
        const data = JSON.parse(res.text);
        perf.jsonParseMs = performance.now() - t;
        perf.responseMB = res.text.length / 1048576;
        if (!data || !data.methodGraph || !data.inheritance) throw new Error('The server returned an unexpected response.');

        loadedAssemblies.set(file.name, data);     // an existing entry keeps its position in the list
        loadedFiles.set(file.name, file);
        let dropped = null;
        while (loadedAssemblies.size > MAX_LOADED_ASSEMBLIES) {
            dropped = loadedAssemblies.keys().next().value;
            loadedAssemblies.delete(dropped);
            loadedFiles.delete(dropped);
            vulnCall('vulnForgetAssembly', dropped);
        }

        appLoader.stage('Building the explorer and first view…', null);
        await nextFrame();
        t = performance.now();
        activateAssembly(file.name);
        perf.activateMs = performance.now() - t;
        perf.totalMs = performance.now() - t0;
        perf.server = data.timings;
        window.__avPerf = perf;
        console.info('[perf] load', perf);

        // what the analysis could not read is said out loud: a damaged or reference-only file must not look like a clean one
        const problems = AnalysisModel.describeDiagnostics(data.diagnostics);
        if (problems) showMessage('"' + file.name + '": ' + problems, 'error');
        const obfuscated = AnalysisModel.describeObfuscation(data.obfuscation);
        if (obfuscated) showMessage('"' + file.name + '": ' + obfuscated, 'info');
        const verb = opts.reload ? 'Reloaded' : 'Parsed';
        showMessage(`${verb} ${data.classes.length} types, ${data.methodGraph.nodes.length} methods, ${chainCountText('circular chain')}.` +
            (dropped ? ` The oldest assembly ("${dropped}") was removed from the list (limit ${MAX_LOADED_ASSEMBLIES}).` : ''), 'success');
        return true;
    } catch (err) {
        if (!(err && err.network)) console.error(err);          // a real script error keeps its stack in the console and its own text in the message
        const reason = err && err.network
            ? (opts.reload
                ? 'the file could not be read again (moved, renamed or changed?). Use Open to choose it again.'
                : (maxUploadMb && file.size > maxUploadMb * 1048576
                    ? `the file (${(file.size / 1048576).toFixed(0)} MB) exceeds the server's upload limit (${maxUploadMb} MB).`
                    : 'the server did not answer - it may have stopped or restarted. Check that the app is still running, reload this page and open the file again.'))
            : err.message;
        showMessage(`Could not ${opts.reload ? 'reload' : 'analyse'} "${file.name}": ${reason}`, 'error');
        setStatus('Ready');
        return false;
    } finally {
        appLoader.hide();
        document.body.style.cursor = '';
    }
}

// ============================================================================
//  Wiring
// ============================================================================

// ---------- opening more than one DLL: archives (.nupkg / .zip), folders, several files ----------

const isArchive = (name) => /\.(nupkg|zip)$/i.test(name);
const asFile = (item) => item.file || item;

// Turns whatever the user picked or dropped into [{ path, size, getFile() }].
async function entriesFromInputs(inputs) {
    const entries = [];
    for (const item of inputs) {
        const file = asFile(item);
        if (isArchive(file.name)) {
            appLoader.show('Reading ' + file.name, 'Listing the archive…');
            await nextFrame();
            const zipEntries = await PackageInput.readZipEntries(file);
            for (const z of zipEntries) {
                entries.push({
                    path: z.path, size: z.size,
                    getFile: async () => new File([await z.read()], z.path.slice(z.path.lastIndexOf('/') + 1))
                });
            }
        } else {
            // dropped folders carry item.path; the folder picker carries webkitRelativePath ("Folder/sub/File.dll")
            let path = item.path || (file.webkitRelativePath ? file.webkitRelativePath.replace(/^[^/]+\//, '') : file.name);
            entries.push({ path, size: file.size, getFile: async () => file });
        }
    }
    return entries;
}

async function openInputs(inputs) {
    inputs = Array.from(inputs || []);
    if (!inputs.length) return false;

    // one plain DLL: exactly the old behaviour
    if (inputs.length === 1 && /\.(dll|exe)$/i.test(asFile(inputs[0]).name)) return loadFile(asFile(inputs[0]));

    let entries;
    try { entries = await entriesFromInputs(inputs); }
    catch (err) {
        appLoader.hide();
        showMessage('Could not open that: ' + err.message, 'error');
        return false;
    }
    return openEntries(entries);
}

// Chooses what to open from a list of [{ path, getFile() }] (a folder, a package, an archive) and opens it.
async function openEntries(entries) {
    let plan;
    try { plan = PackageInput.plan(entries, { max: MAX_LOADED_ASSEMBLIES }); }
    catch (err) {
        appLoader.hide();
        showMessage('Could not open that: ' + err.message, 'error');
        return false;
    }
    appLoader.hide();

    if (!plan.assemblies.length) {
        showMessage('No .NET assembly (.dll / .exe) was found in what you opened.' + (plan.skipped.length ? ' Skipped: ' + plan.skipped.slice(0, 3).map(s => s.path + ' (' + s.reason + ')').join('; ') + '.' : ''), 'error');
        return false;
    }

    const byPath = new Map(entries.map(e => [e.path.replace(/\\/g, '/'), e]));
    const depsCache = new Map();
    let opened = 0, failed = 0, withDeps = 0;
    for (const path of plan.assemblies) {
        const entry = byPath.get(path);
        let file;
        try { file = await entry.getFile(); } catch (err) { failed++; showMessage('Could not unpack "' + path + '": ' + err.message, 'error'); continue; }
        if (await loadFile(file)) {
            opened++;
            const depsPath = plan.deps[path];
            if (depsPath && byPath.has(depsPath)) {
                if (!depsCache.has(depsPath)) depsCache.set(depsPath, await byPath.get(depsPath).getFile());
                vulnCall('vulnSetDeps', file.name, depsCache.get(depsPath));
                withDeps++;
            }
        } else failed++;
    }

    const parts = ['Opened ' + opened + ' assembl' + (opened === 1 ? 'y' : 'ies')];
    if (withDeps) parts.push('.deps.json picked up for the vulnerability scan (exact versions)');
    const notOpened = plan.skipped.filter(s => /limit/.test(s.reason));
    if (notOpened.length) parts.push(notOpened.length + ' more not opened (' + notOpened[0].reason + ')');
    if (failed) parts.push(failed + ' could not be read');
    if (opened) showMessage(parts.join(' · ') + '.', failed ? 'info' : 'success');
    return opened > 0;
}

byId('dllFile').addEventListener('change', async (e) => {
    await openInputs(e.target.files);
    e.target.value = '';
});
byId('dirFile').addEventListener('change', async (e) => {
    await openInputs(e.target.files);
    e.target.value = '';
});
// The Folder button. Where the browser has the directory picker (Chrome, Edge) it is used: the browser asks only to let the page *view* the folder,
// the app lists the names, and then reads just the assemblies (and the .deps.json for the vulnerability scan) it needs - the .pdb and everything
// else stays untouched. Other browsers, or a folder the picker refuses, use the classic folder input (its "upload N files" prompt is the browser's own).
async function openFolder() {
    if (typeof window.showDirectoryPicker !== 'function') { byId('dirFile').click(); return; }
    let handle;
    try { handle = await window.showDirectoryPicker({ mode: 'read' }); }
    catch (err) {
        if (err && err.name === 'AbortError') return;                  // the user closed the dialog
        byId('dirFile').click();                                       // for example a system folder the picker does not allow
        return;
    }
    appLoader.show('Reading ' + handle.name, 'Listing the folder…');
    await nextFrame();
    let entries;
    try { entries = await PackageInput.entriesFromDirectory(handle); }
    catch (err) { appLoader.hide(); showMessage('Could not open that: ' + err.message, 'error'); return; }
    await openEntries(entries);
}
byId('btnOpenFolder').onclick = openFolder;

document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', () => {
    const view = tab.dataset.view;
    if (!hasAssembly && !ViewRegistry.isStandalone(view)) return;
    navigate({ view, ...(view === 'cycles' ? { cycleAll: false, cycleIdx: 0 } : {}) });
}));
byId('inhModeSelected').onclick = () => navigate({ inhMode: 'selected' });
byId('inhModeAll').onclick = () => navigate({ inhMode: 'all' });
byId('inhFmtGraph').onclick = () => navigate({ inhFormat: 'graph' });
byId('inhFmtTree').onclick = () => navigate({ inhFormat: 'tree' });
byId('inhDepth').addEventListener('change', () => { inhDepthPref = byId('inhDepth').value === 'all' ? 'all' : parseInt(byId('inhDepth').value, 10); if (inMode('inheritance')) renderInheritance(); });
byId('btnFitInh').onclick = fitCallGraph;
byId('btnExportInh').onclick = exportGraphPng;

byId('btnBack').onclick = () => goHistory(-1);
byId('btnForward').onclick = () => goHistory(+1);
window.addEventListener('keydown', (e) => {
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goHistory(-1); }
    if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goHistory(+1); }
});

byId('callDepth').addEventListener('change', () => { callDepthPref = byId('callDepth').value === 'all' ? 'all' : parseInt(byId('callDepth').value, 10); if (inMode('calls')) renderCalls(); });
['optCallers', 'optCallees'].forEach(id => byId(id).addEventListener('change', () => { if (inMode('calls')) renderCalls(); }));
byId('btnFit').onclick = fitCallGraph;
byId('btnExport').onclick = exportGraphPng;

let searchTimer = null;
byId('searchBox').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => {
        if (q.length < 2) { buildExplorer(); revealInExplorer(state.method ? 'm:' + state.method : (state.type ? 't:' + state.type : null)); return; }
        renderSearchResults(q);
    }, 150);
});

document.addEventListener('click', hideContextMenu);
document.addEventListener('contextmenu', (e) => { if (!e.target.closest || !e.target.closest('#explorerTree .t-row')) hideContextMenu(); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });
window.addEventListener('blur', hideContextMenu);
window.addEventListener('resize', hideContextMenu);
byId('explorerTree').addEventListener('scroll', hideContextMenu);

// Explorer splitter
(function () {
    const splitter = byId('splitter'), explorer = byId('explorer');
    let dragging = false;
    splitter.addEventListener('mousedown', (e) => { dragging = true; splitter.classList.add('drag'); e.preventDefault(); });
    window.addEventListener('mousemove', (e) => { if (dragging) explorer.style.width = Math.max(180, Math.min(e.clientX, window.innerWidth * 0.7)) + 'px'; });
    window.addEventListener('mouseup', () => { dragging = false; splitter.classList.remove('drag'); });
})();

// Drag & drop a DLL anywhere on the page.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    dragDepth++;
    document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    await openInputs(await collectDropped(e.dataTransfer));
});

// Files from a drop; folders are walked (the plain files list does not include a dropped folder's contents).
async function collectDropped(dt) {
    if (!dt) return [];
    const items = Array.from(dt.items || []).map(i => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (!items.length || items.every(i => !i)) return Array.from(dt.files || []);

    const out = [];
    const readAll = (reader) => new Promise((resolve, reject) => {
        const all = [];
        const next = () => reader.readEntries(batch => { if (!batch.length) resolve(all); else { all.push(...batch); next(); } }, reject);
        next();
    });
    const walk = async (entry, prefix) => {
        if (entry.isFile) {
            const file = await new Promise((res, rej) => entry.file(res, rej));
            out.push({ file, path: prefix + entry.name });
        } else if (entry.isDirectory && out.length < 5000) {
            for (const child of await readAll(entry.createReader())) await walk(child, prefix + entry.name + '/');
        }
    };
    for (const entry of items) if (entry) await walk(entry, '');
    // a single dropped folder: drop its own name from the paths so "App/App.dll" is treated like "App.dll"
    const tops = new Set(out.map(o => o.path.split('/')[0]));
    if (tops.size === 1 && out.every(o => o.path.includes('/'))) out.forEach(o => { o.path = o.path.slice(o.path.indexOf('/') + 1); });
    return out;
}

fetch('/api/analysis/limits').then(r => r.ok ? r.json() : null).then(info => {
    if (!info) return;
    maxUploadMb = info.maxFileSizeMB;
    byId('uploadHint').textContent = `.dll / .exe, max ${maxUploadMb} MB`;
}).catch(() => { /* hint is optional */ });

// Theme switch in the toolbar: Light / Dark / System (the choice is remembered in this browser).
(function () {
    const sel = byId('themeSelect');
    sel.value = Theme.pref();
    sel.onchange = () => Theme.set(sel.value);
    document.addEventListener('themechange', (e) => { sel.value = e.detail.pref; });   // stays right when the theme is changed from elsewhere
})();

// A theme change redraws the open view: the graphs are drawn with colours read from the theme.
document.addEventListener('themechange', () => { if (typeof hasAssembly !== 'undefined' && hasAssembly) applyState(); });

// The first render needs every view's script (metrics.js, risky.js ... load after this file), so it waits until all of them have run.
// Rendering earlier threw "renderMetrics is not defined", which also stopped the rest of this file from running.
function startUp() {
    try {
        buildExplorer();
        applyState();
    } finally {
        document.body.classList.add('app-ready');         // the first screen is complete: show the workspace (see styles.css)
    }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startUp); else startUp();

